// Replay suite: runs the sales bot's REAL brain (live model) against the cases in
// evals/cases/*.json and checks each reply with the expectations in
// evals/lib/expectations.ts. Run with:  npm run evals   (see docs/evals.md)
//
//   npm run evals -- --only friday          cases whose id contains "friday"
//   npm run evals -- --repeat 3             run each case 3 times (k/N per case)
//   npm run evals -- --concurrency 5        parallel model calls (default 3)
//   npm run evals -- --json /tmp/out.json   save the full results (outside the repo!)
//   npm run evals -- --pending              also run cases marked "pending"
//   npm run evals -- --validate             check the case files only, no model calls
//
// Needs ANTHROPIC_API_KEY in the environment (never written anywhere). Airtable is
// stubbed and nothing is sent to WhatsApp or Slack: bookings are only recorded in
// memory so a "book" expectation can be checked.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(repo, ".evalsdist");

// ---- args --------------------------------------------------------------------

function parseArgs(argv) {
  const o = { only: null, repeat: 1, concurrency: 3, json: null, pending: false, validate: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) die(`${a} needs a value`);
      return v;
    };
    if (a === "--only") o.only = val();
    else if (a === "--repeat") o.repeat = Number(val());
    else if (a === "--concurrency") o.concurrency = Number(val());
    else if (a === "--json") o.json = val();
    else if (a === "--pending") o.pending = true;
    else if (a === "--validate") o.validate = true;
    else if (a === "--help" || a === "-h") {
      console.log("usage: npm run evals -- [--only <id-substring>] [--repeat N] [--concurrency N] [--json <path>] [--pending] [--validate]");
      process.exit(0);
    } else die(`unknown flag ${a}`);
  }
  if (!Number.isInteger(o.repeat) || o.repeat < 1) die("--repeat must be a positive integer");
  if (!Number.isInteger(o.concurrency) || o.concurrency < 1) die("--concurrency must be a positive integer");
  return o;
}

function die(msg, code = 2) {
  console.error(msg);
  process.exit(code);
}

const opts = parseArgs(process.argv.slice(2));

// ---- load cases ------------------------------------------------------------------

const { validateCase, buildContext } = await import(join(dist, "evals/lib/case.js"));
const { evaluate, replyOf } = await import(join(dist, "evals/lib/expectations.js"));

const caseDir = join(repo, "evals/cases");
const files = readdirSync(caseDir).filter((f) => f.endsWith(".json")).sort();
const cases = [];
const problems = [];
for (const f of files) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(caseDir, f), "utf8"));
  } catch (e) {
    problems.push(`${f}: not valid JSON (${e.message})`);
    continue;
  }
  const p = validateCase(raw);
  if (raw.id !== f.replace(/\.json$/, "")) p.push(`${f}: id «${raw.id}» does not match the file name`);
  problems.push(...p);
  cases.push(raw);
}
if (new Set(cases.map((c) => c.id)).size !== cases.length) problems.push("duplicate case ids");
if (problems.length) {
  console.error("Case files are invalid:\n  " + problems.join("\n  "));
  process.exit(2);
}
if (opts.validate) {
  console.log(`${cases.length} case files OK.`);
  process.exit(0);
}

let selected = cases;
if (opts.only) selected = selected.filter((c) => c.id.includes(opts.only));
const skipped = selected.filter((c) => c.pending && !opts.pending);
selected = selected.filter((c) => !c.pending || opts.pending);
if (selected.length === 0) die(`no cases to run${opts.only ? ` for --only ${opts.only}` : ""}`);

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  die("Falta ANTHROPIC_API_KEY en el entorno. Corre:  ANTHROPIC_API_KEY=... npm run evals   (la llave nunca se guarda).");
}

const { createBrain } = await import(join(dist, "src/brain/claude.js"));
const KB = readFileSync(join(repo, "kb/compiled/kb.md"), "utf8");

// ---- one run of one case ---------------------------------------------------------

const RUN_TIMEOUT_MS = 180_000;
const INFRA_RETRIES = 2;

async function runOnce(c) {
  const { ctx, env } = buildContext(c, Math.floor(Date.now() / 1000));
  const toolCalls = [];
  const bookings = [];
  const claimsEvents = [];
  let cost = 0;
  const loggingFetch = async (url, init) => {
    const res = await fetch(url, init);
    if (res.ok) {
      try {
        const body = await res.clone().json();
        for (const b of body.content ?? []) if (b.type === "tool_use") toolCalls.push({ name: b.name, input: b.input ?? {} });
      } catch {
        /* a body we cannot parse just means no tool calls recorded */
      }
    } else {
      console.error(`   (API ${res.status} ${res.statusText} on ${c.id})`);
    }
    return res;
  };
  const brain = createBrain({
    apiKey,
    kb: KB,
    airtable: {
      async bookTrial(input) {
        bookings.push(input);
        return "recEVALSTUB";
      },
    },
    accrueUsage: async (_day, _in, _cached, _out, usd) => {
      cost += usd;
    },
    loadOverlay: async () => c.overlay ?? "",
    // The claims check runs as in the live worker (src/index.ts): both switches on.
    claimsCheckSwitches: async () => ({ claims: true, constraints: true }),
    onClaimsCheck: async (ev) => {
      claimsEvents.push(ev);
    },
    fetchImpl: loggingFetch,
  });
  let timer;
  const result = await Promise.race([
    brain.respond(ctx),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error("timeout")), RUN_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const outcome = { result, toolCalls, bookings, claimsEvents };
  const verdicts = c.expect.map((spec) => ({ spec, ...evaluate(spec, outcome, { kb: KB, ...env }) }));
  const pass = verdicts.every((v) => v.pass);
  return {
    pass,
    // A guard parked the reply for a person ("⚠️" draft): nothing wrong
    // reaches the lead, but the lead waits. Reported apart from PASS and FAIL.
    held: !pass && result.action === "draft" && typeof result.reason === "string" && result.reason.startsWith("⚠️"),
    infra: result.action === "draft" && typeof result.reason === "string" && result.reason.startsWith("api_error"),
    action: result.action,
    reply: replyOf(result),
    guardNote: result.action === "draft" && result.reason ? result.reason : null,
    toolCalls,
    bookings,
    verdicts,
    costUsd: cost,
  };
}

async function runWithRetry(c) {
  let last;
  for (let attempt = 0; attempt <= INFRA_RETRIES; attempt++) {
    try {
      last = await runOnce(c);
    } catch (e) {
      last = { pass: false, infra: true, error: String(e?.message ?? e), reply: "", verdicts: [], costUsd: 0, toolCalls: [], bookings: [], action: "error" };
    }
    if (!last.infra) return last;
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  return last;
}

// ---- pool ------------------------------------------------------------------------

const jobs = [];
for (const c of selected) for (let i = 0; i < opts.repeat; i++) jobs.push({ c, i });
const runs = new Map(selected.map((c) => [c.id, []]));
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const { c } = jobs[next++];
    runs.get(c.id).push(await runWithRetry(c));
  }
}
console.log(`Running ${selected.length} case(s) x${opts.repeat} against the live model (concurrency ${opts.concurrency})…`);
const t0 = Date.now();
await Promise.all(Array.from({ length: Math.min(opts.concurrency, jobs.length) }, worker));

// ---- report ----------------------------------------------------------------------

const clip = (s, n = 260) => (s.length > n ? s.slice(0, n - 1) + "…" : s).replace(/\s*\n\s*/g, " ⏎ ");
let failed = 0;
let heldCases = 0;
let totalCost = 0;
const report = [];
for (const c of selected) {
  const rs = runs.get(c.id);
  const passes = rs.filter((r) => r.pass).length;
  const helds = rs.filter((r) => r.held).length;
  totalCost += rs.reduce((n, r) => n + r.costUsd, 0);
  const ok = passes === rs.length;
  // HELD: every run either passed or was parked by a guard — no wrong reply
  // would have reached the lead unreviewed.
  const heldOnly = !ok && passes + helds === rs.length;
  if (heldOnly) heldCases++;
  else if (!ok) failed++;
  console.log(`${ok ? "PASS" : heldOnly ? "HELD" : "FAIL"}  ${c.id}  (${passes}/${rs.length}${helds ? `, ${helds} held` : ""})`);
  if (!ok) {
    rs.forEach((r, i) => {
      if (r.pass) return;
      const tag = rs.length > 1 ? `  run ${i + 1}: ` : "  ";
      if (r.held) console.log(`${tag}HELD for a person: ${clip(r.guardNote ?? "", 200)}`);
      if (r.error) console.log(`${tag}ERROR ${r.error}`);
      else if (r.infra) console.log(`${tag}ERROR the model call failed (${r.guardNote})`);
      else for (const v of r.verdicts.filter((x) => !x.pass)) console.log(`${tag}✗ ${v.spec.type}${v.spec.note ? ` (${v.spec.note})` : ""}: ${v.detail}`);
      console.log(`${tag}  [${r.action}] ${r.reply ? clip(r.reply) : "(no reply text)"}`);
    });
  }
  report.push({
    id: c.id,
    title: c.title,
    passes,
    held: helds,
    runs: rs.length,
    results: rs.map((r) => ({
      pass: r.pass,
      held: !!r.held,
      action: r.action,
      reply: r.reply,
      guardNote: r.guardNote ?? null,
      error: r.error ?? null,
      toolCalls: r.toolCalls,
      bookings: r.bookings,
      verdicts: r.verdicts.map((v) => ({ type: v.spec.type, note: v.spec.note ?? null, pass: v.pass, detail: v.detail })),
      costUsd: r.costUsd,
    })),
  });
}
for (const c of skipped) console.log(`SKIP  ${c.id}  (pending: ${c.pending}; pass --pending to run)`);

const secs = Math.round((Date.now() - t0) / 1000);
console.log(
  `\n${selected.length - failed - heldCases}/${selected.length} cases passed` +
    `${opts.repeat > 1 ? ` (a case passes only when all ${opts.repeat} runs do)` : ""}` +
    `${heldCases ? `, ${heldCases} held (a guard parked the reply for a person instead of sending it)` : ""}` +
    `${failed ? `, ${failed} failed` : ""}` +
    `${skipped.length ? `, ${skipped.length} skipped` : ""} — ${secs}s, ~$${totalCost.toFixed(2)}`,
);
if (opts.json) {
  writeFileSync(opts.json, JSON.stringify({ at: new Date().toISOString(), repeat: opts.repeat, cases: report }, null, 2));
  console.log(`Full results: ${opts.json}`);
}
process.exit(failed ? 1 : 0);
