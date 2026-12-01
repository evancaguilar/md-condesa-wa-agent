// Work package J (2026-12-01): a reply a COPY guard demoted gets ONE
// self-correction before it waits for a person; two regex-guard false
// positives fixed at the source; an exclusive claim stated with an hour range.
// Synthetic fixtures only (no lead data); grid facts from src/brain/slots.gen.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { findSlotClaimIssues } from "../src/brain/slot-claims.js";
import { comboClaimIssues, comboEndsAt } from "../src/brain/fact-guards.js";
import {
  claimsCheckNote,
  guardRetryInstruction,
  parseExtractorOutput,
  validateClaims,
  type ClaimLeadContext,
  type ClaimsCheckEvent,
} from "../src/brain/schedule-claims.js";
import { createBrain, guardTrace, sendResult, type ApiMessage, type ClaimsSwitches } from "../src/brain/claude.js";
import type { AirtablePort, Contact, ConvoContext, StoredMessage } from "../src/types.js";

const PHONE = "5215500000001";
const TUE_AM = "2026-12-01T06:30:00-06:00"; // Tuesday
const TUE = "2026-12-01";
const FRI = "2026-12-04";

// ---- B1: "no hay <grupo> el <día>" limited to a part of the day ---------------------

const FRIDAY_REPLY =
  "No hay clases por la tarde los viernes — solo en la mañana 🙌 ¿Te late el viernes a las 7 am (Muay Thai seguida de Jiu-Jitsu)?";

test("B1: the real Friday-evening reply is not read as «no adults on Friday»", () => {
  const issues = findSlotClaimIssues(FRIDAY_REPLY, 3 /* Thursday */, { band: "adults", discipline: null });
  assert.deepEqual(issues.map((i) => i.note), []);
});

const LIMITED_DENIALS = [
  "No hay clases por la tarde los viernes.",
  "No hay clases el viernes en la noche.",
  "No hay clases el viernes después de las 10.",
  "No hay Jiu-Jitsu el viernes a las 6 pm.",
  "El viernes no hay clases por la tarde, solo en la mañana.",
  "No hay clases el viernes, solo en la mañana.",
  "No hay Kids el sábado por la tarde.",
];
for (const text of LIMITED_DENIALS) {
  test(`B1: a denial limited to part of the day passes: ${text}`, () => {
    const issues = findSlotClaimIssues(text, 0, { band: "adults", discipline: null }).filter((i) => /dice que no hay/.test(i.note));
    assert.deepEqual(issues.map((i) => i.note), []);
  });
}

test("B1 near-misses: whole-day denials the grid contradicts are still flagged", () => {
  const a = findSlotClaimIssues("No hay Kids el sábado 🙏", 0, { band: "kids", discipline: null });
  assert.ok(a.some((i) => /dice que no hay Kids.* el sábado, pero SÍ hay/.test(i.note)), JSON.stringify(a));
  const b = findSlotClaimIssues("El sábado no hay clases para niños.", 0, { band: "kids", discipline: null });
  assert.ok(b.some((i) => /el sábado, pero SÍ hay/.test(i.note)), JSON.stringify(b));
  // A contrast after the denial does not excuse it.
  const c = findSlotClaimIssues("No hay Kids el sábado, pero sí el lunes a las 4 pm.", 0, { band: "kids", discipline: null });
  assert.ok(c.some((i) => /el sábado, pero SÍ hay/.test(i.note)), JSON.stringify(c));
  // Adults on Friday, unqualified: false (Friday has 7–10 am classes).
  const d = findSlotClaimIssues("No hay clases el viernes.", 0, { band: "adults", discipline: null });
  assert.ok(d.some((i) => /el viernes, pero SÍ hay/.test(i.note)), JSON.stringify(d));
});

test("B1: «el domingo no hay clases para niños» is TRUE on the grid (no Sunday kids rows) and passes", () => {
  const issues = findSlotClaimIssues("El domingo no hay clases para niños.", 0, { band: "kids", discipline: null });
  assert.deepEqual(issues.map((i) => i.note), []);
});

// ---- B2: combo pairing -------------------------------------------------------------

const TUESDAY_REPLY = "Con gusto 🙌 ¿Te queda bien hoy a las 7 pm? Llegas a Jiu-Jitsu y luego sigues con MMA a las 8 pm.";

test("B2: the real Tuesday reply (JJ 7 pm, then MMA 8 pm) is a real combo", () => {
  assert.deepEqual(comboClaimIssues(TUESDAY_REPLY, TUE), []);
  // Same copy, no arrival hour anywhere: 8 pm is read as the SECOND class.
  assert.deepEqual(comboClaimIssues("Hoy llegas a Jiu-Jitsu y luego sigues con MMA a las 8 pm.", TUE), []);
  assert.equal(comboEndsAt(1, "20:00", "jiu", "mma"), true);
});

test("B2 near-misses: impossible combos are still flagged", () => {
  // Box is Tuesday 9 pm only: no Box at 8 pm.
  assert.equal(comboClaimIssues("¿Te queda bien hoy a las 7 pm? Llegas a Jiu-Jitsu y luego sigues con Box a las 8 pm.", TUE).length, 1);
  assert.equal(comboClaimIssues("Hoy llegas a Jiu-Jitsu y luego sigues con Box a las 8 pm.", TUE).length, 1);
  // Friday: nothing after 10 am.
  assert.equal(comboClaimIssues("El viernes llegas a Muay Thai y luego sigues con MMA a las 8 pm.", TUE).length, 1);
  // Parallel at 7 pm (the original A236 incident).
  assert.equal(comboClaimIssues("Hoy a las 7 pm pruebas Jiu-Jitsu y Muay Thai seguidas.", TUE).length, 1);
  // A one-hour arrival on a day with a single class (Friday 10 am).
  assert.equal(comboClaimIssues("El viernes a las 10 am tomas dos clases seguidas.", TUE).length, 1);
});

// ---- exclusive claim with an hour range (coordinator addition) -----------------------

function lead(over: Partial<ClaimLeadContext> = {}): ClaimLeadContext {
  return { todayYmd: "2026-11-30", band: "adults", bandStated: true, ageMonths: null, mentionsAdults: false, ...over };
}
function rawClaim(o: { days: string[]; time?: string; ds?: string[]; pod?: string; ex?: boolean; q?: string }) {
  return {
    quote: o.q ?? "q",
    days: o.days,
    time: o.time ?? "",
    ampm_explicit: true,
    part_of_day: o.pod ?? "none",
    disciplines: o.ds ?? [],
    sequence: false,
    group: "none",
    polarity: "exists",
    exclusive: !!o.ex,
    no_trial: false,
  };
}
function judge(today: string, ...rs: ReturnType<typeof rawClaim>[]) {
  const c = parseExtractorOutput({ claims: rs }, today);
  assert.ok(c);
  return validateClaims(c!, lead({ todayYmd: today }));
}

test("exclusive + hour range: «Solo trabajamos por la mañana entre semana (7-10 am)» is flagged with the evening classes", () => {
  // As the extractor returned it live: time 07:00, exclusive, no part of day, no discipline.
  const issues = judge("2026-11-30", rawClaim({ days: ["lun", "mar", "mie", "jue", "vie"], time: "07:00", ex: true, q: "Solo trabajamos por la mañana entre semana (7-10 am)" }));
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.kind, "not_only");
  assert.match(issues[0]!.note, /lunes también hay: 6:00 pm/);
  assert.match(issues[0]!.note, /martes también hay: .*9:00 pm Box/);
  assert.doesNotMatch(issues[0]!.note, /viernes también hay/);
});

const EXCLUSIVE_TRUE = [
  { name: "«Los viernes solo hay clases en la mañana (7 a 10 am)» as an hour", claims: [rawClaim({ days: ["vie"], time: "07:00", ex: true })] },
  { name: "«Los viernes solo hay clases en la mañana (7 a 10 am)» as a part of day", claims: [rawClaim({ days: ["vie"], pod: "morning", ex: true })] },
  { name: "«Box solo martes y jueves 9 pm y sábado 2 pm»", claims: [rawClaim({ days: ["mar", "jue"], time: "21:00", ds: ["box"], ex: true }), rawClaim({ days: ["sab"], time: "14:00", ds: ["box"], ex: true })] },
  { name: "«hoy solo queda la de las 8 pm» late on a Tuesday", today: TUE, now: 19 * 60 + 30, claims: [rawClaim({ days: [TUE], time: "20:00", ex: true })] },
];
for (const c of EXCLUSIVE_TRUE) {
  test(`exclusive true statements pass: ${c.name}`, () => {
    const today = c.today ?? "2026-11-30";
    const parsed = parseExtractorOutput({ claims: c.claims }, today)!;
    const issues = validateClaims(parsed, lead({ todayYmd: today, ...(c.now !== undefined ? { nowMin: c.now } : {}) }));
    assert.deepEqual(issues.map((i) => i.note), []);
  });
}

// ---- A: guard trace + instruction ---------------------------------------------------------

function contact(): Contact {
  return {
    phone: PHONE,
    name: "Lead A",
    lang: "es",
    status: "lead",
    qualification: JSON.stringify({ program: "adults" }),
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
  } as Contact;
}

function ctx(over: Partial<ConvoContext> = {}): ConvoContext {
  const now = Math.floor(Date.parse(TUE_AM) / 1000);
  return {
    phone: PHONE,
    contact: contact(),
    history: [{ wamid: "w1", phone: PHONE, direction: "in", body: "Quiero probar hoy temprano", ts: now - 60, meta: null } as StoredMessage],
    nowCdmx: TUE_AM,
    weekday: "martes",
    windowOpen: true,
    trainingWheels: false,
    ...over,
  } as ConvoContext;
}

const CAPACITY = "¡Va! 🙌 Tenemos lugar hoy a las 7 am: llegas y pruebas Jiu-Jitsu y Muay Thai seguidas. ¿Me compartes tu nombre?";
const CLEAN = "¡Va! 🙌 Hoy a las 7 am pruebas Jiu-Jitsu y a las 8 am sigues con Muay Thai. ¿Me compartes tu nombre?";

function sendReplyTU(message: string, extra: Record<string, unknown> = {}) {
  return { type: "tool_use" as const, id: "s1", name: "send_reply", input: { message, language: "es", sureness: 90, awaiting_reply: true, ...extra } };
}

test("guardTrace: a capacity reply is a COPY-guard draft; an unbacked booking claim is a booking guard", () => {
  const t = guardTrace(ctx(), sendResult(sendReplyTU(CAPACITY)));
  assert.equal(t.result.action, "draft");
  assert.equal(t.copyNotes.length, 1);
  assert.match(t.copyNotes[0]!, /^⚠️ Cupo/);
  assert.equal(t.bookingGuard, false);
  const u = guardTrace(ctx(), sendResult(sendReplyTU("¡Listo! Ya quedó agendada tu clase de hoy a las 7 am 💪")));
  assert.equal(u.bookingGuard, true);
  const ok = guardTrace(ctx(), sendResult(sendReplyTU(CLEAN)));
  assert.equal(ok.result.action, "send");
  assert.deepEqual(ok.copyNotes, []);
});

test("guardRetryInstruction quotes the reply and the note (approver tail stripped); Spanish and English", () => {
  const es = guardRetryInstruction("es", CAPACITY, ["⚠️ Cupo: el mensaje dice «Tenemos lugar». Quítalo antes de aprobar."]);
  assert.match(es, /^<revision_guardia>/);
  assert.match(es, /Tenemos lugar hoy a las 7 am/);
  assert.match(es, /- Cupo: el mensaje dice/);
  assert.doesNotMatch(es, /⚠️|antes de aprobar/);
  assert.match(es, /una opción por oración/);
  assert.match(es, /sin hablar de lugares, cupo/);
  const en = guardRetryInstruction("en", "We have room today", ["⚠️ x"]);
  assert.match(en, /one option per sentence/);
  assert.match(en, /<\/revision_guardia>$/);
});

test("claimsCheckNote: guard endings get their own head", () => {
  const ev: ClaimsCheckEvent = { phone: PHONE, ending: "guard_fixed", issues: ["⚠️ Cupo: x"], sent: "hola", ms: 1200 };
  assert.match(claimsCheckNote(ev), /^🛡️ Autocorrección de guardia 5215500000001: Cupo: x → el bot se corrigió solo/);
  assert.match(claimsCheckNote({ ...ev, ending: "guard_held", detail: "timeout" }), /borrador ⚠️ original.*\(timeout\)/);
});

// ---- A: wiring through createBrain (fake fetch) ------------------------------------------

type Body = { model: string; system: unknown; tools: unknown; thinking: unknown; messages: ApiMessage[] };

function brainSend(message: string, extra: Record<string, unknown> = {}) {
  return { stop_reason: "tool_use", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ ...sendReplyTU(message, extra), id: `s${Math.random()}` }] };
}
const NO_CLAIMS = { stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: '{"claims":[]}' }] };

function fakeFetch(brain: unknown[]) {
  let bi = 0;
  let ei = 0;
  const bodies: Body[] = [];
  const fn = async (_url: unknown, init?: { body?: string; signal?: AbortSignal }): Promise<Response> => {
    const body = JSON.parse(init?.body ?? "{}") as Body;
    bodies.push(body);
    const isEx = /haiku/.test(body.model);
    const step = isEx ? (ei++, NO_CLAIMS) : brain[Math.min(bi++, brain.length - 1)];
    if (step === "hang") {
      return new Promise<Response>((_res, rej) => {
        const sig = init?.signal;
        if (sig?.aborted) return rej(new Error("aborted"));
        (sig as unknown as { addEventListener(t: string, f: () => void): void } | undefined)?.addEventListener("abort", () => rej(new Error("aborted")));
      });
    }
    if (step === "fail") return { ok: false, status: 500, json: async () => ({}), text: async () => "overloaded" } as unknown as Response;
    return { ok: true, status: 200, json: async () => step, text: async () => JSON.stringify(step) } as unknown as Response;
  };
  return { fetchImpl: fn as unknown as typeof fetch, bodies, brainCalls: () => bi, exCalls: () => ei };
}

function harness(brain: unknown[], over: { switches?: ClaimsSwitches | null; capMs?: number } = {}) {
  const f = fakeFetch(brain);
  const events: ClaimsCheckEvent[] = [];
  const booked: string[] = [];
  const airtable: AirtablePort = {
    async bookTrial(b) {
      booked.push(`${b.trialDate} ${b.trialTime}`);
      return "recX";
    },
  };
  const sw = over.switches === undefined ? { claims: true, constraints: true } : over.switches;
  const b = createBrain({
    apiKey: "k",
    kb: "KB",
    airtable,
    accrueUsage: async () => {},
    fetchImpl: f.fetchImpl,
    onClaimsCheck: async (ev) => {
      events.push(ev);
    },
    ...(sw ? { claimsCheckSwitches: async () => sw } : {}),
    ...(over.capMs !== undefined ? { bookingRetryCapMs: over.capMs } : {}),
  });
  return { brain: b, events, booked, ...f };
}

test("A: guard-held draft → one rewrite → it passes the guards and sends; cache prefix intact", async () => {
  const h = harness([brainSend(CAPACITY), brainSend(CLEAN)]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "send");
  if (r.action === "send") assert.equal(r.message, CLEAN);
  assert.equal(h.brainCalls(), 2);
  assert.deepEqual(h.events.map((e) => e.ending), ["guard_fixed"]);
  assert.match(h.events[0]!.issues[0]!, /Cupo/);
  assert.equal(h.events[0]!.sent, CLEAN);
  const [b0, b1] = h.bodies.filter((b) => !/haiku/.test(b.model));
  assert.equal(JSON.stringify(b1!.system), JSON.stringify(b0!.system));
  assert.equal(JSON.stringify(b1!.tools), JSON.stringify(b0!.tools));
  assert.equal(JSON.stringify(b1!.thinking), JSON.stringify(b0!.thinking));
  // Same history prefix; only the last user turn carries the instruction, at its end.
  assert.equal(b1!.messages.length, b0!.messages.length);
  const last0 = String(b0!.messages[b0!.messages.length - 1]!.content);
  const last1 = String(b1!.messages[b1!.messages.length - 1]!.content);
  assert.ok(last1.startsWith(last0), "first-pass user turn is a prefix of the retry's");
  assert.match(last1.slice(last0.length), /<revision_guardia>[\s\S]*Cupo[\s\S]*<\/revision_guardia>\s*$/);
  // The claims check then ran on the rewrite.
  assert.ok(h.exCalls() >= 1);
});

test("A: the rewrite trips a guard again → the ORIGINAL draft stands unchanged", async () => {
  const h = harness([brainSend(CAPACITY), brainSend("Hoy a las 7 am todavía hay lugar 🙌 ¿Te apunto?")]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "draft");
  if (r.action === "draft") {
    assert.equal(r.message, CAPACITY);
    assert.match(r.reason ?? "", /^⚠️ Cupo/);
    assert.equal(r.sureness, undefined);
  }
  assert.deepEqual(h.events.map((e) => e.ending), ["guard_held"]);
  assert.match(h.events[0]!.detail ?? "", /tripped_again/);
});

test("A: the rewrite times out or errors → the original draft", async () => {
  const t = harness([brainSend(CAPACITY), "hang"], { capMs: 50 });
  const r = await t.brain.respond(ctx());
  assert.equal(r.action, "draft");
  if (r.action === "draft") assert.equal(r.message, CAPACITY);
  assert.deepEqual(t.events.map((e) => [e.ending, e.detail]), [["guard_held", "timeout"]]);

  const e = harness([brainSend(CAPACITY), "fail"]);
  const r2 = await e.brain.respond(ctx());
  assert.equal(r2.action, "draft");
  if (r2.action === "draft") assert.equal(r2.message, CAPACITY);
  assert.equal(e.events[0]!.ending, "guard_held");
  assert.match(e.events[0]!.detail ?? "", /^error: anthropic HTTP 500/);
});

test("A: the rewrite ends without send_reply → the original draft", async () => {
  const esc = { stop_reason: "tool_use", usage: {}, content: [{ type: "tool_use", id: "e1", name: "escalate_to_human", input: { reason: "x", summary: "y" } }] };
  const h = harness([brainSend(CAPACITY), esc]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "draft");
  if (r.action === "draft") assert.equal(r.message, CAPACITY);
  assert.match(h.events[0]!.detail ?? "", /no_reply:escalate/);
});

test("A: a booking made inside the rewrite takes the normal booking path", async () => {
  const book = {
    stop_reason: "tool_use",
    usage: {},
    content: [
      {
        type: "tool_use",
        id: "b1",
        name: "book_trial",
        input: { name: "Lead A", discipline: "jiu", audience: "adult", trial_date: TUE, trial_weekday: "mar", trial_time: "07:00", followup_message: "¡Listo! 🙌 Hoy martes a las 7 am Jiu-Jitsu." },
      },
    ],
  };
  const h = harness([brainSend(CAPACITY), book, brainSend("¡Listo! 🙌")]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "book");
  assert.deepEqual(h.booked, [`${TUE} 07:00`]);
  assert.equal(h.events[0]!.ending, "guard_booked");
});

test("A: switch off / not wired → no extra call; undefined guardRetry means on", async () => {
  const off = harness([brainSend(CAPACITY), brainSend(CLEAN)], { switches: { claims: true, constraints: true, guardRetry: false } });
  assert.equal((await off.brain.respond(ctx())).action, "draft");
  assert.equal(off.brainCalls(), 1);
  assert.deepEqual(off.events, []);
  const unwired = harness([brainSend(CAPACITY), brainSend(CLEAN)], { switches: null });
  assert.equal((await unwired.brain.respond(ctx())).action, "draft");
  assert.equal(unwired.brainCalls(), 1);
  const on = harness([brainSend(CAPACITY), brainSend(CLEAN)], { switches: { claims: true, constraints: true } });
  assert.equal((await on.brain.respond(ctx())).action, "send");
  assert.equal(on.brainCalls(), 2);
});

test("A: the booking retry already ran this turn → no second (guard) retry", async () => {
  // First pass promises a booking (booking retry); the retry asks for the name
  // but talks capacity → a guard-held draft that stays for a person.
  const h = harness([
    brainSend("¡Listo! Ya quedó agendada tu clase de hoy a las 7 am 💪"),
    brainSend("Tenemos lugar hoy a las 7 am 🙌 ¿Me compartes tu nombre?"),
    brainSend(CLEAN),
  ]);
  const r = await h.brain.respond(ctx());
  assert.equal(h.brainCalls(), 2);
  assert.equal(r.action, "draft");
  assert.deepEqual(h.events.filter((e) => e.ending.startsWith("guard_")), []);
});

test("A: an escalation-type draft and a follow-up-writer turn are left alone", async () => {
  const esc = harness([brainSend(CAPACITY, { escalation_reason: "pregunta por clases privadas" }), brainSend(CLEAN)]);
  const r = await esc.brain.respond(ctx());
  assert.equal(r.action, "draft");
  assert.equal(esc.brainCalls(), 1);
  const fu = harness([brainSend(CAPACITY), brainSend(CLEAN)]);
  await fu.brain.respond(ctx({ followupInstruction: "<seguimiento>x</seguimiento>" } as Partial<ConvoContext>));
  assert.equal(fu.brainCalls(), 1);
});

test("A: no budget left for the rewrite plus the claims re-check → no retry", async () => {
  // The first pass "takes" 42 s of the shared 45 s budget (Date.now jumps).
  const realNow = Date.now;
  let skew = 0;
  const f = fakeFetch([brainSend(CAPACITY), brainSend(CLEAN)]);
  const timed: typeof fetch = async (u, i) => {
    const res = await f.fetchImpl(u, i);
    skew = 42_000;
    return res;
  };
  Date.now = () => realNow() + skew;
  try {
    const b = createBrain({
      apiKey: "k",
      kb: "KB",
      airtable: { async bookTrial() { return "r"; } },
      accrueUsage: async () => {},
      fetchImpl: timed,
      claimsCheckSwitches: async () => ({ claims: true, constraints: true }),
    });
    const r = await b.respond(ctx());
    assert.equal(r.action, "draft");
    assert.equal(f.brainCalls(), 1);
  } finally {
    Date.now = realNow;
  }
});

void FRI;
