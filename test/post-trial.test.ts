import { test } from "node:test";
import assert from "node:assert/strict";

import {
  attendedCardText,
  computeNoShowRebook,
  computePostTrialSequence,
  decideClaim,
  parsePostTrialClaim,
  POST_TRIAL_CLAIM_VERB,
  postTrialCopy,
  postTrialTemplateName,
  processPostTrial,
  POST_TRIAL_KINDS,
} from "../src/cron/post-trial.js";
import { classifyResult, isLostResult } from "../src/services/airtable.js";
import { capiEventsForResult } from "../src/services/meta-capi.js";
import { parseInteractionPayload } from "../src/services/slack-timeouts.js";
import { claimPendingFollowup } from "../src/db/queries-admin.js";
import { runDueFollowups, syncBookings } from "../src/cron/followups.js";
import { noShowCopy } from "../src/cron/nudges.js";
import { cdmxToEpoch, cdmxParts, cdmxDateStr, DAY } from "../src/cron/time.js";
import type { Contact, Env } from "../src/types.js";

// ---- tiny scriptable fake D1 (mirrors cron.test.ts / nudges.test.ts) ----

type Handler = (sql: string, binds: unknown[]) => {
  first?: unknown;
  all?: unknown[];
  changes?: number;
};

function fakeDb(handler: Handler): {
  db: D1Database;
  calls: { sql: string; binds: unknown[] }[];
} {
  const calls: { sql: string; binds: unknown[] }[] = [];
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt: D1PreparedStatement = {
      bind(...v: unknown[]) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        calls.push({ sql, binds });
        return (handler(sql, binds).first ?? null) as T | null;
      },
      async run() {
        calls.push({ sql, binds });
        return { results: [], meta: { changes: handler(sql, binds).changes ?? 1 } };
      },
      async all<T>() {
        calls.push({ sql, binds });
        return { results: (handler(sql, binds).all ?? []) as T[], meta: {} };
      },
    };
    return stmt;
  };
  return { db: { prepare: make }, calls };
}

function envWith(db: D1Database): Env {
  return {
    DB: db,
    AIRTABLE_BASE_ID: "appTest",
    AIRTABLE_TRIALS_TABLE: "Trials",
  } as unknown as Env;
}

function contact(over: Partial<Contact>): Contact {
  return {
    phone: "5215512345678",
    name: "Ana",
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}

/** Stub the WA HTTP layer so sendText/sendTemplate succeed without real network. */
function stubFetchOk(): void {
  (globalThis as { fetch: unknown }).fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { messages: [{ id: `wamid.${Math.random()}` }] };
    },
    async text() {
      return "";
    },
  });
}

// A trial on a Wednesday evening: 2026-09-16 19:00 CDMX.
const WED_TRIAL = cdmxToEpoch(2026, 9, 16, 19, 0, 0);

// ---- classification -------------------------------------------------------

test("classifyResult: bare 'Asistió' is attended, every accent/case variant", () => {
  assert.equal(classifyResult("Asistió"), "attended");
  assert.equal(classifyResult("asistio"), "attended");
  assert.equal(classifyResult("ASISTIÓ"), "attended");
  assert.equal(classifyResult("  Asistió  "), "attended");
});

test("classifyResult: 'No asistió' is never mistaken for attended", () => {
  assert.equal(classifyResult("No asistió"), "no_show");
  assert.equal(classifyResult("no asistio"), "no_show");
  assert.equal(classifyResult("NO   ASISTIÓ"), "no_show");
});

test("classifyResult: enrollment still wins over both", () => {
  assert.equal(classifyResult("Se inscribió"), "enrolled");
  assert.equal(classifyResult("Asistió, Se inscribió"), "enrolled");
  assert.equal(classifyResult("No asistió, Se inscribió"), "enrolled");
});

test("classifyResult: a multi-select join with a BARE asistio reads attended", () => {
  // Someone ticked both — the touch that assumes they came is the safe one.
  assert.equal(classifyResult("Asistió, No asistió"), "attended");
  assert.equal(classifyResult("No asistió, Asistió"), "attended");
});

test("classifyResult: unrelated values and empties stay null", () => {
  assert.equal(classifyResult("Reprogramó"), null);
  assert.equal(classifyResult("Pendiente"), null);
  assert.equal(classifyResult("Perdido"), null);
  assert.equal(classifyResult(""), null);
  assert.equal(classifyResult(null), null);
  assert.equal(classifyResult(undefined), null);
});

test("classifyResult: 'Dijo que se va a inscribir' is an INTENTION, never enrolled", () => {
  // One letter apart after normalization: "se inscribio" vs "…a inscribir".
  assert.equal(classifyResult("Dijo que se va a inscribir"), null);
  assert.equal(classifyResult("dijo que se va a inscribir"), null);
  // Next to "Asistió" it is the hottest lead there is — and still `attended`.
  assert.equal(classifyResult("Asistió, Dijo que se va a inscribir"), "attended");
  assert.equal(classifyResult("Dijo que se va a inscribir, Asistió"), "attended");
});

test("isLostResult reads 'Perdido' out of any join, and nothing else", () => {
  assert.equal(isLostResult("Perdido"), true);
  assert.equal(isLostResult("Asistió, Perdido"), true);
  assert.equal(isLostResult("No asistió, Perdido"), true);
  assert.equal(isLostResult("perdido"), true);
  assert.equal(isLostResult("Asistió"), false);
  assert.equal(isLostResult("Reprogramó"), false);
  assert.equal(isLostResult(null), false);
  // "Perdido" never changes what the outcome itself says.
  assert.equal(classifyResult("Asistió, Perdido"), "attended");
  assert.equal(classifyResult("No asistió, Perdido"), "no_show");
  assert.equal(classifyResult("Se inscribió, Perdido"), "enrolled");
});

// ---- post-trial timing (pure) --------------------------------------------

test("computePostTrialSequence: evening trial → d0, then 11:00 d3/d6", () => {
  const marked = WED_TRIAL + 30 * 60; // marked half an hour after class
  const steps = computePostTrialSequence(WED_TRIAL, marked);
  const by = Object.fromEntries(steps.map((s) => [s.kind, s.dueAt]));
  // 19:00 + 3h = 22:00, past the 21:00 close → 09:30 the next morning.
  assert.equal(by["post_trial_d0"], cdmxToEpoch(2026, 9, 17, 9, 30, 0));
  assert.equal(by["post_trial_d3"], cdmxToEpoch(2026, 9, 19, 11, 0, 0));
  assert.equal(by["post_trial_d6"], cdmxToEpoch(2026, 9, 22, 11, 0, 0));
  assert.deepEqual(
    steps.map((s) => s.kind),
    [...POST_TRIAL_KINDS],
  );
});

test("computePostTrialSequence: a morning class gets its d0 the same afternoon", () => {
  const trial = cdmxToEpoch(2026, 9, 16, 11, 0, 0);
  const steps = computePostTrialSequence(trial, trial + 3600);
  const d0 = steps.find((s) => s.kind === "post_trial_d0")!;
  assert.equal(d0.dueAt, cdmxToEpoch(2026, 9, 16, 14, 30, 0)); // card 14:00 (11:00 + 3h), d0 30 min later
});

test("computePostTrialSequence: a 7:00 am class never writes before 09:30", () => {
  const trial = cdmxToEpoch(2026, 9, 16, 7, 0, 0); // card 10:00, d0 10:30
  const early = cdmxToEpoch(2026, 9, 16, 5, 30, 0); // a 5:30 am class: +3h = 08:30
  assert.equal(
    computePostTrialSequence(trial, trial)[0]!.dueAt,
    cdmxToEpoch(2026, 9, 16, 10, 30, 0),
  );
  assert.equal(
    computePostTrialSequence(early, early)[0]!.dueAt,
    cdmxToEpoch(2026, 9, 16, 9, 30, 0),
  );
});

test("computePostTrialSequence: late-evening Saturday trial rolls d0 into Sunday", () => {
  const sat = cdmxToEpoch(2026, 9, 19, 20, 0, 0); // Saturday 8pm
  const steps = computePostTrialSequence(sat, sat + 600);
  const by = Object.fromEntries(steps.map((s) => [s.kind, s.dueAt]));
  assert.equal(by["post_trial_d0"], cdmxToEpoch(2026, 9, 20, 9, 30, 0)); // Sunday
  assert.equal(by["post_trial_d3"], cdmxToEpoch(2026, 9, 22, 11, 0, 0)); // Tuesday
  assert.equal(by["post_trial_d6"], cdmxToEpoch(2026, 9, 25, 11, 0, 0)); // Friday
});

test("computePostTrialSequence: a Sunday trial crosses the month boundary cleanly", () => {
  const sun = cdmxToEpoch(2026, 9, 27, 10, 0, 0); // Sunday 2026-09-27
  const by = Object.fromEntries(
    computePostTrialSequence(sun, sun + 60).map((s) => [s.kind, s.dueAt]),
  );
  assert.equal(by["post_trial_d3"], cdmxToEpoch(2026, 9, 30, 11, 0, 0));
  assert.equal(by["post_trial_d6"], cdmxToEpoch(2026, 10, 3, 11, 0, 0));
  assert.equal(cdmxParts(by["post_trial_d6"]!).month, 10);
});

test("computePostTrialSequence: marked 3 days late keeps only what is still ahead", () => {
  const marked = WED_TRIAL + 3 * DAY; // Saturday evening
  const kinds = computePostTrialSequence(WED_TRIAL, marked).map((s) => s.kind);
  assert.deepEqual(kinds, ["post_trial_d6"]); // d0 stale, d3 (Saturday 11:00) past
});

test("computePostTrialSequence: the 48h cutoff is what drops d0, not the clock alone", () => {
  const marked = WED_TRIAL + 2 * DAY + 3600; // Friday 20:00 — past 48h
  const late = WED_TRIAL + 2 * DAY - 12 * 3600; // Thursday ~07:00: past 48h? no
  assert.deepEqual(
    computePostTrialSequence(WED_TRIAL, late).map((s) => s.kind),
    ["post_trial_d0", "post_trial_d3", "post_trial_d6"],
  );
  assert.deepEqual(
    computePostTrialSequence(WED_TRIAL, marked).map((s) => s.kind),
    ["post_trial_d3", "post_trial_d6"],
  );
});

test("computePostTrialSequence: a trial older than 6 days arms nothing", () => {
  assert.deepEqual(computePostTrialSequence(WED_TRIAL, WED_TRIAL + 6 * DAY + 60), []);
  // …and neither does a nonsense record dated far in the future.
  assert.deepEqual(computePostTrialSequence(WED_TRIAL, WED_TRIAL - 3 * DAY), []);
  assert.deepEqual(computePostTrialSequence(NaN, WED_TRIAL), []);
});

test("every computed post-trial time sits inside 09:00–21:00 CDMX", () => {
  for (let h = 0; h < 24; h++) {
    const trial = cdmxToEpoch(2026, 9, 16, h, 0, 0);
    for (const step of computePostTrialSequence(trial, trial)) {
      const p = cdmxParts(step.dueAt);
      const minute = p.hour * 60 + p.minute;
      assert.ok(minute >= 9 * 60 && minute < 21 * 60, `${step.kind} @ ${p.hour}:${p.minute}`);
    }
  }
});

// ---- no-show rebook timing (pure) ----------------------------------------

test("computeNoShowRebook: 11:00 CDMX three days after the missed class", () => {
  const r = computeNoShowRebook(WED_TRIAL, WED_TRIAL + 12 * 3600);
  assert.equal(r?.kind, "no_show_d3");
  assert.equal(r?.dueAt, cdmxToEpoch(2026, 9, 19, 11, 0, 0));
});

test("computeNoShowRebook: nothing left to schedule when the moment has passed", () => {
  assert.equal(computeNoShowRebook(WED_TRIAL, WED_TRIAL + 4 * DAY), null);
  assert.equal(computeNoShowRebook(WED_TRIAL, WED_TRIAL + 9 * DAY), null);
  assert.equal(computeNoShowRebook(NaN, WED_TRIAL), null);
});

// ---- copy -----------------------------------------------------------------

test("post-trial copy: d0 asks how it felt, legacy d2 reads the d3 line, d5 the d6 feedback ask", () => {
  const c = contact({ name: "Ana" });
  const d0 = postTrialCopy(c, "post_trial_d0");
  assert.ok(d0.startsWith("¡Hola Ana!"), d0);
  assert.ok(/¿Cómo te fue en la clase\?$/.test(d0), d0); // d0 only asks (Evan, 2026-12-21)
  assert.ok(!/inscri|https?:/.test(d0), d0);
  const d2 = postTrialCopy(c, "post_trial_d2");
  assert.ok(/¿Te animas a unirte/.test(d2) && d2.includes("https://mdcondesa.com/inscripcion/"), d2); // legacy d2 → d3 copy (2026-10-15)
  const d5 = postTrialCopy(c, "post_trial_d5");
  assert.ok(/podríamos mejorar/.test(d5) && !/https?:\/\//.test(d5), d5); // d6: feedback, no link
});

test("post-trial copy names NO price, discount or deadline, in either language", () => {
  // The inscription discount is SAME-DAY-ONLY at the academy (owner,
  // 2026-09-21): a follow-up that holds it open for 48h is a promise the gym
  // cannot keep. These messages open a conversation; humans quote the numbers.
  const bodies = [
    ...POST_TRIAL_KINDS.map((k) => postTrialCopy(contact({ name: "Ana" }), k)),
    ...POST_TRIAL_KINDS.map((k) => postTrialCopy(contact({ lang: "en" }), k)),
  ];
  for (const body of bodies) {
    assert.equal(/\$\s*[\d,]+/.test(body), false, `price in: ${body}`);
    assert.equal(/\d+\s*(horas|hours|hrs)\b/i.test(body), false, `deadline in: ${body}`);
    assert.equal(
      /descuento|sin costo|gratis|free|discount|vence|plazo|deadline/i.test(body),
      false,
      `offer language in: ${body}`,
    );
  }
});

test("post-trial copy: an unknown push name leaves the greeting clean", () => {
  const body = postTrialCopy(contact({ name: "ana@gmail.com" }), "post_trial_d0");
  assert.ok(body.startsWith("¡Hola!"), body);
  assert.ok(!body.includes("gmail"), body);
});

test("post-trial copy: English contacts get the English variants", () => {
  const body = postTrialCopy(contact({ lang: "en", name: "Mike" }), "post_trial_d0");
  assert.ok(body.startsWith("Hi Mike!"), body);
});

test("no-show copy: the two touches differ and both close with a CTA + link", () => {
  const c = contact({});
  const now = cdmxToEpoch(2026, 9, 16, 12, 0, 0);
  const first = noShowCopy(c, "adults", "first", " Ana", "https://x.test/b", now);
  const d3 = noShowCopy(c, "adults", "d3", " Ana", "https://x.test/b", now);
  assert.notEqual(first, d3);
  for (const body of [first, d3]) {
    assert.ok(body.includes("https://x.test/b"), body);
    assert.ok(!body.includes("{cta}"), body);
  }
});

test("postTrialTemplateName: v2 kinds, _kids / _baby per program, legacy no_show_d3 → no_show_d2 (never the 'ayer' template)", () => {
  assert.equal(postTrialTemplateName("post_trial_d0"), "post_trial_d0");
  assert.equal(postTrialTemplateName("post_trial_d5"), "post_trial_d5");
  assert.equal(postTrialTemplateName("post_trial_d2"), "post_trial_d2");
  assert.equal(postTrialTemplateName("post_trial_d3"), "post_trial_d3");
  assert.equal(postTrialTemplateName("post_trial_d6", null, "kids"), "post_trial_d6_kids");
  assert.equal(postTrialTemplateName("post_trial_d6", null, "teens"), "post_trial_d6_kids");
  assert.equal(postTrialTemplateName("post_trial_d3", null, "mini"), "post_trial_d3_kids");
  assert.equal(postTrialTemplateName("no_show_hoy", null, "baby"), "no_show_hoy_baby");
  assert.equal(postTrialTemplateName("no_show_d2", null, "baby"), "no_show_d2_baby");
  assert.equal(postTrialTemplateName("no_show_d7", null, "kids"), "no_show_d7_kids");
  // d0: kids / baby have no _ayer twin; adults keep it.
  assert.equal(postTrialTemplateName("post_trial_d0", null, "baby"), "post_trial_d0_baby");
  assert.equal(postTrialTemplateName("post_trial_d0", null, "kids"), "post_trial_d0_kids");
  // legacy d2 / d5: adults keep the approved v1 templates, minors get d3 / d6.
  assert.equal(postTrialTemplateName("post_trial_d2", null, "baby"), "post_trial_d3_baby");
  assert.equal(postTrialTemplateName("post_trial_d5", null, "kids"), "post_trial_d6_kids");
  assert.equal(postTrialTemplateName("no_show_d7"), "no_show_d7");
  assert.equal(postTrialTemplateName("no_show_d3"), "no_show_d2");
});

// ---- send-time stop conditions -------------------------------------------

function sendDeps(
  sent: string[],
  opts: { windowClosed?: boolean; templateError?: string } = {},
) {
  class Closed extends Error {}
  return {
    sent,
    deps: {
      async sendText(_e: Env, _p: string, body: string) {
        if (opts.windowClosed) throw new Closed();
        sent.push(body);
        return "wamid.1";
      },
      async sendTemplate(_e: Env, _p: string, name: string) {
        if (opts.templateError) throw new Error(opts.templateError);
        sent.push(`[template:${name}]`);
        return "wamid.2";
      },
      templateName: (base: string, lang: string) =>
        lang === "en" ? `${base}_en` : `${base}_es`,
      isWindowClosed: (err: unknown) => err instanceof Closed,
    },
  };
}

/** A fake D1 that answers getContact with `c` and reports no booking rows. */
function contactDb(c: Contact | null, booking = false) {
  return fakeDb((sql) => {
    if (sql.includes("SELECT * FROM contacts")) return { first: c };
    if (sql.includes("SELECT 1 AS n FROM followups")) return { first: booking ? { n: 1 } : null };
    return {};
  });
}

const ROW = { phone: "5215512345678", kind: "post_trial_d0" as const, created_at: 1000 };

test("processPostTrial: happy path sends the free-form body", async () => {
  const { sent, deps } = sendDeps([]);
  const { db } = contactDb(contact({}));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.deepEqual(res, { outcome: "sent" });
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.includes("¿Cómo te fue en la clase?"), sent[0]);
});

test("processPostTrial: an opted-out lead gets silence", async () => {
  const { sent, deps } = sendDeps([]);
  const { db } = contactDb(contact({ status: "opted_out" }));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.deepEqual(res, { outcome: "skipped_optout" });
  assert.equal(sent.length, 0);
});

test("processPostTrial: a lead who enrolled meanwhile stops the whole chain", async () => {
  const { sent, deps } = sendDeps([]);
  const { db } = contactDb(contact({ status: "student" }));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.deepEqual(res, { outcome: "cancelled", stopChain: true });
  assert.equal(sent.length, 0);
});

test("processPostTrial: a reply since the row was armed stops the chain", async () => {
  const { sent, deps } = sendDeps([]);
  const { db } = contactDb(contact({ last_inbound_at: ROW.created_at + 1 }));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.deepEqual(res, { outcome: "cancelled", stopChain: true });
  assert.equal(sent.length, 0);
  // An inbound from BEFORE the arming is not a reason to stop.
  const fresh = sendDeps([]);
  const { db: db2 } = contactDb(contact({ last_inbound_at: ROW.created_at - 1 }));
  assert.deepEqual(
    await processPostTrial(envWith(db2), ROW, fresh.deps, WED_TRIAL),
    { outcome: "sent" },
  );
});

test("processPostTrial: a human takeover (no staff message, no trial) skips this touch only, with an ops note", async () => {
  const { sent, deps } = sendDeps([]);
  const { db } = contactDb(contact({ human_override_until: WED_TRIAL + 3600 }));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.equal(res.outcome, "cancelled");
  assert.ok(!("stopChain" in res && res.stopChain), "the rest of the chain survives");
  assert.ok("note" in res && /post_trial_d0 no enviado a .*5215512345678.*bot en pausa/.test(res.note ?? ""), JSON.stringify(res));
  assert.equal(sent.length, 0);
});

test("processPostTrial: a new future booking stops the chain", async () => {
  const { sent, deps } = sendDeps([]);
  const { db } = contactDb(contact({}), true);
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.deepEqual(res, { outcome: "cancelled", stopChain: true });
  assert.equal(sent.length, 0);
});

test("processPostTrial: a closed window falls back to the per-kind template", async () => {
  const { sent, deps } = sendDeps([], { windowClosed: true });
  const { db } = contactDb(contact({}));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.deepEqual(res, { outcome: "sent" });
  assert.deepEqual(sent, ["[template:post_trial_d0_es]"]);
});

test("processPostTrial: legacy no_show_d3 falls back to no_show_d2 (slot template), never the 'ayer' one", async () => {
  const { sent, deps } = sendDeps([], { windowClosed: true });
  const { db } = contactDb(contact({}));
  const res = await processPostTrial(
    envWith(db),
    { ...ROW, kind: "no_show_d3" },
    deps,
    WED_TRIAL,
  );
  assert.deepEqual(res, { outcome: "sent" });
  assert.deepEqual(sent, ["[template:no_show_d2_es]"]);
});

test("processPostTrial: an unapproved template is reported as approval-pending", async () => {
  const { sent, deps } = sendDeps([], {
    windowClosed: true,
    templateError: "WA send failed (400) [132001]: template name does not exist",
  });
  const { db } = contactDb(contact({}));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.equal(res.outcome, "template_missing");
  assert.equal(res.outcome === "template_missing" && res.template, "post_trial_d0_es");
  assert.equal(res.outcome === "template_missing" && res.missing, true);
  assert.equal(sent.length, 0);
});

test("processPostTrial: a param-count failure is NOT filed as 'not approved yet'", async () => {
  // 132000 is our bug, not Evan's. Reporting it as a missing template is how a
  // whole afternoon gets spent staring at an approved template in WA Manager.
  const { deps } = sendDeps([], {
    windowClosed: true,
    templateError: "WA send failed (400) [132000]: number of parameters does not match",
  });
  const { db } = contactDb(contact({}));
  const res = await processPostTrial(envWith(db), ROW, deps, WED_TRIAL);
  assert.equal(res.outcome === "template_missing" && res.missing, false);
  assert.ok(
    res.outcome === "template_missing" && /132000/.test(res.error),
    "the Graph error text must survive into the Slack note",
  );
});

test("processPostTrial: the template carries exactly ONE body param — the first name", async () => {
  const calls: unknown[][] = [];
  const { deps } = sendDeps([], { windowClosed: true });
  const spied = {
    ...deps,
    async sendTemplate(_e: Env, _p: string, name: string, lang: string, comps?: unknown[]) {
      calls.push([name, lang, comps]);
      return "wamid.x";
    },
  };
  const { db } = contactDb(contact({ name: "Ana Pérez" }));
  await processPostTrial(envWith(db), ROW, spied, WED_TRIAL);
  assert.deepEqual(calls[0], [
    "post_trial_d0_es",
    "es",
    [{ type: "body", parameters: [{ type: "text", text: "Ana" }] }],
  ]);
});

test("processPostTrial: a nameless lead still gets a legal, readable param", async () => {
  const calls: unknown[][] = [];
  const { deps } = sendDeps([], { windowClosed: true });
  const spied = {
    ...deps,
    async sendTemplate(_e: Env, _p: string, _n: string, _l: string, comps?: unknown[]) {
      calls.push([comps]);
      return "wamid.x";
    },
  };
  // A push name greetingName() rejects ⇒ no name at all. Meta rejects "" (131008).
  const { db } = contactDb(contact({ name: "ana@gmail.com" }));
  await processPostTrial(envWith(db), ROW, spied, WED_TRIAL);
  assert.deepEqual(calls[0], [
    [{ type: "body", parameters: [{ type: "text", text: "qué tal" }] }],
  ]);
});

// ---- the cron wiring (through runDueFollowups) ---------------------------

/**
 * Freeze the wall clock at a CDMX midday for the drain tests — runDueFollowups
 * re-checks quiet hours against Date.now(), so a suite run at 23:00 CDMX would
 * otherwise reschedule the row instead of processing it.
 */
async function atMidday(fn: () => Promise<void>): Promise<void> {
  const real = Date.now;
  Date.now = () => cdmxToEpoch(2026, 9, 21, 12, 0, 0) * 1000;
  try {
    await fn();
  } finally {
    Date.now = real;
  }
}

/** Build a due followup row of `kind` for the drain tests. */
function dueRow(kind: string, over: Record<string, unknown> = {}) {
  return {
    id: 9,
    phone: "5215512345678",
    kind,
    due_at: 0,
    status: "scheduled",
    airtable_record_id: "recA",
    note: null,
    created_at: 1000,
    ...over,
  };
}

test("runDueFollowups: a post-trial row sends and is marked sent", async () => {
  await atMidday(async () => {
    stubFetchOk();
    const marks: { id: unknown; status: unknown }[] = [];
    const claims: unknown[] = [];
    const { db } = fakeDb((sql, binds) => {
      if (sql.includes("SELECT * FROM followups WHERE status = 'scheduled'"))
        return { all: [dueRow("post_trial_d0")] };
      if (sql.includes("SELECT * FROM contacts")) return { first: contact({}) };
      if (sql.includes("SELECT 1 AS n FROM followups")) return { first: null };
      // The tick's own claim / release / stale-sweep (security review
      // 2026-10-27) are status writes too; only the final mark is asserted.
      if (sql.startsWith("UPDATE followups SET status = 'sending'")) {
        claims.push(binds[0]);
        return {};
      }
      if (sql.startsWith("UPDATE followups SET status = 'scheduled'")) return {};
      if (sql.startsWith("UPDATE followups SET status")) {
        marks.push({ id: binds[0], status: binds[1] });
        return {};
      }
      return {};
    });
    await runDueFollowups(envWith(db), {
      slack: { async postNote() {}, async postAttendanceCheck() {} },
    });
    assert.deepEqual(claims, [9], "row is claimed before the send");
    assert.deepEqual(marks, [{ id: 9, status: "sent" }]);
  });
});

test("runDueFollowups: a touch skipped for a human override posts a post_trial ops note and keeps the chain", async () => {
  await atMidday(async () => {
    stubFetchOk();
    const marks: { id: unknown; status: unknown }[] = [];
    const notes: { text: string; kind: unknown }[] = [];
    let kindCancels = 0;
    const { db } = fakeDb((sql, binds) => {
      if (sql.includes("SELECT * FROM followups WHERE status = 'scheduled'"))
        return { all: [dueRow("post_trial_d3")] };
      if (sql.includes("SELECT * FROM contacts"))
        return { first: contact({ human_override_until: cdmxToEpoch(2027, 1, 1, 0, 0, 0) }) };
      if (sql.includes("SELECT 1 AS n FROM followups")) return { first: null };
      // The tick's own claim / release / stale-sweep are not the mark under test.
      if (sql.startsWith("UPDATE followups SET status = 'sending'")) return {};
      if (sql.startsWith("UPDATE followups SET status = 'scheduled'")) return {};
      if (sql.startsWith("UPDATE followups SET status") && sql.includes("kind IN")) {
        kindCancels++;
        return {};
      }
      if (sql.startsWith("UPDATE followups SET status")) {
        marks.push({ id: binds[0], status: binds[1] });
        return {};
      }
      return {};
    });
    await runDueFollowups(envWith(db), {
      slack: {
        async postNote(text: string, opts?: { kind?: string }) {
          notes.push({ text, kind: opts?.kind });
        },
        async postAttendanceCheck() {},
      },
    });
    assert.deepEqual(marks, [{ id: 9, status: "cancelled" }]);
    assert.equal(kindCancels, 0, "the rest of the chain is not cancelled");
    const note = notes.find((n) => n.kind === "post_trial");
    assert.ok(note && /post_trial_d3 no enviado .*bot en pausa/.test(note.text), JSON.stringify(notes));
  });
});

test("runDueFollowups: a stopChain outcome cancels the rest of the chain by kind", async () => {
  await atMidday(async () => {
    stubFetchOk();
    let cancelledKinds: string[] | null = null;
    const { db } = fakeDb((sql, binds) => {
      if (sql.includes("SELECT * FROM followups WHERE status = 'scheduled'"))
        return { all: [dueRow("post_trial_d2")] };
      // Enrolled since the row was armed → stopChain.
      if (sql.includes("SELECT * FROM contacts"))
        return { first: contact({ status: "student" }) };
      if (sql.startsWith("UPDATE followups SET status") && sql.includes("kind IN")) {
        cancelledKinds = binds.slice(2).map(String);
        return {};
      }
      return {};
    });
    await runDueFollowups(envWith(db), {
      slack: { async postNote() {}, async postAttendanceCheck() {} },
    });
    assert.deepEqual(cancelledKinds, [
      "post_trial_d0",
      "post_trial_d3",
      "post_trial_d6",
      "post_trial_d2",
      "post_trial_d5",
      "no_show_hoy",
      "no_show_d2",
      "no_show_d7",
      "no_show_d3",
      "post_trial_card",
    ]);
  });
});

// ---- the result watcher end to end (through syncBookings) -----------------

interface WatcherRun {
  scheduled: { kind: string; dueAt: number; recordId: unknown }[];
  cancelledKinds: string[][];
  cancelledAll: number;
  notes: string[];
  kv: Map<string, string>;
  statusWrites: string[];
  sent: string[];
  /** Write order: "cancelAll" / "schedule:<kind>" (student-kit ordering test). */
  ops: string[];
}

/**
 * Drive processResult through syncBookings with one Airtable record. `kv`
 * carries over between runs so the record+value marker behaves as in prod.
 */
async function runWatcher(
  result: string,
  trialEpoch: number,
  over: {
    contact?: Contact | null;
    kv?: Map<string, string>;
    /** true ⇒ a live anti-no-show sequence exists (the lead rebooked). */
    rebooked?: boolean;
  } = {},
): Promise<WatcherRun> {
  stubFetchOk();
  const run: WatcherRun = {
    scheduled: [],
    cancelledKinds: [],
    cancelledAll: 0,
    notes: [],
    kv: over.kv ?? new Map(),
    statusWrites: [],
    sent: [],
    ops: [],
  };
  const c = over.contact === undefined ? contact({}) : over.contact;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      const key = String(binds[0]);
      return { first: run.kv.has(key) ? { value: run.kv.get(key) } : null };
    }
    if (sql.startsWith("INSERT INTO kv")) {
      run.kv.set(String(binds[0]), String(binds[1]));
      return {};
    }
    if (sql.includes("SELECT * FROM contacts")) return { first: c };
    if (sql.includes("SELECT 1 AS n FROM followups"))
      return { first: over.rebooked ? { n: 1 } : null };
    if (sql.includes("INSERT OR IGNORE INTO followups")) {
      run.ops.push(`schedule:${String(binds[1])}`);
      run.scheduled.push({
        kind: String(binds[1]),
        dueAt: Number(binds[2]),
        recordId: binds[3],
      });
      return {};
    }
    // syncBookings retiring one record's own reminder rows (date past /
    // cleared / next to Asistió) — not part of what these tests assert on.
    if (sql.includes("kind IN ('trial_confirm'")) return {};
    if (sql.startsWith("UPDATE followups SET status") && sql.includes("kind IN")) {
      run.cancelledKinds.push(binds.slice(2).map(String));
      return {};
    }
    if (sql.startsWith("UPDATE followups SET status = 'scheduled'")) {
      // The revive must keep the note (qr/resp progress), only status + due_at.
      run.ops.push(/\bnote\b/.test(sql) ? "rearm+note" : "rearm");
      return {};
    }
    if (sql.startsWith("UPDATE followups SET status")) {
      run.ops.push("cancelAll");
      run.cancelledAll++;
      return {};
    }
    if (sql.startsWith("UPDATE contacts SET status")) {
      run.statusWrites.push(String(binds[1]));
      return {};
    }
    return {};
  });
  const airtable = {
    async listRecentBookings() {
      return [
        {
          id: "recA",
          phone: "5215512345678",
          name: "Ana",
          trialDateTimeIso: new Date(trialEpoch * 1000).toISOString(),
          result,
        },
      ];
    },
  };
  await syncBookings(envWith(db), airtable, {
    slack: {
      async postNote(text: string) {
        run.notes.push(text);
      },
    },
  });
  return run;
}

/** A trial a couple of hours ago — the ordinary "front desk just marked it" case. */
/** A trial whose attended card is already due at "now" whatever the wall
 *  clock: the card waits at most 12 h (a 9 pm class → 09:00 next day), so 13 h
 *  ago always posts immediately instead of arming a post_trial_card row. */
function recentTrial(): number {
  return Math.floor(Date.now() / 1000) - 13 * 3600;
}

test("result watcher: 'Asistió' arms the three post-trial rows and pings Slack", async () => {
  const trial = recentTrial();
  const run = await runWatcher("Asistió", trial);
  assert.deepEqual(
    run.scheduled.map((s) => s.kind),
    ["post_trial_d0", "post_trial_d3", "post_trial_d6"],
  );
  // keyed per PHONE + trial date (one chain per family), not per record
  assert.ok(run.scheduled.every((s) => s.recordId === `pt:${cdmxDateStr(trial)}`));
  assert.equal(run.notes.length, 1);
  assert.ok(/asistió y no se inscribió/.test(run.notes[0]!), run.notes[0]);
  assert.ok(/Ana/.test(run.notes[0]!), run.notes[0]);
  // Status is untouched: they are still a lead, not a student.
  assert.deepEqual(run.statusWrites, []);
  // The pre-trial reminders and the lead drip are retired, nothing else.
  assert.equal(run.cancelledAll, 0);
  assert.ok(run.cancelledKinds[0]!.includes("day_before"));
  assert.ok(run.cancelledKinds[0]!.includes("nudge_d2"));
  assert.equal(run.kv.get("resultado:recA"), "attended");
});

test("result watcher: arming 'Asistió' twice is a no-op the second time", async () => {
  const trial = recentTrial();
  const kv = new Map<string, string>();
  const first = await runWatcher("Asistió", trial, { kv });
  const second = await runWatcher("Asistió", trial, { kv });
  assert.equal(first.scheduled.length, 3);
  assert.equal(second.scheduled.length, 0);
  assert.equal(second.notes.length, 0);
});

test("result watcher: 'Se inscribió' after 'Asistió' runs and cancels the chain", async () => {
  const trial = recentTrial();
  const kv = new Map<string, string>();
  await runWatcher("Asistió", trial, { kv });
  const enrolled = await runWatcher("Asistió, Se inscribió", trial, { kv });
  // The marker is per record+VALUE, so the enrolled branch is NOT skipped.
  assert.deepEqual(enrolled.statusWrites, ["student"]);
  assert.ok(enrolled.cancelledAll > 0); // cancelFollowups(all kinds) kills post_trial_*
  assert.equal(enrolled.kv.get("resultado:recA"), "enrolled");
});

test("result watcher: an opted-out attendee gets bookkeeping and nothing else", async () => {
  const run = await runWatcher("Asistió", recentTrial(), {
    contact: contact({ status: "opted_out" }),
  });
  assert.deepEqual(run.scheduled, []);
  assert.deepEqual(run.notes, []);
  assert.equal(run.kv.get("resultado:recA"), "attended");
});

test("result watcher: an attendance marked 7 days late arms nothing and stays quiet", async () => {
  const run = await runWatcher("Asistió", Math.floor(Date.now() / 1000) - 7 * DAY);
  assert.deepEqual(run.scheduled, []);
  assert.deepEqual(run.notes, []);
  assert.equal(run.kv.get("resultado:recA"), "attended");
});

test("result watcher: 'Asistió' → 'Asistió, Perdido' is a NEW value and retires the chain", async () => {
  const trial = recentTrial();
  const kv = new Map<string, string>();
  const armed = await runWatcher("Asistió", trial, { kv });
  assert.equal(armed.scheduled.length, 3);
  assert.equal(kv.get("resultado:recA"), "attended");

  const lost = await runWatcher("Asistió, Perdido", trial, { kv });
  // Without the "+lost" suffix on the marker this run would have been skipped
  // as "already acted on this value" and the three rows would have survived.
  assert.equal(kv.get("resultado:recA"), "attended+lost");
  assert.deepEqual(lost.scheduled, []);
  assert.deepEqual(lost.notes, []);
  const cancelled = lost.cancelledKinds.flat();
  for (const kind of ["post_trial_d0", "post_trial_d2", "post_trial_d5", "no_show_d3"]) {
    assert.ok(cancelled.includes(kind), `${kind} not cancelled: ${cancelled.join()}`);
  }
  // Class reminders are NOT touched — a "Perdido" must not cancel a live booking.
  for (const kind of ["trial_confirm", "day_before", "same_day"]) {
    assert.ok(!cancelled.includes(kind), `${kind} should have survived`);
  }
  assert.equal(lost.cancelledAll, 0);
});

test("result watcher: a bare 'Perdido' stops the drip silently", async () => {
  const run = await runWatcher("Perdido", recentTrial());
  assert.deepEqual(run.scheduled, []);
  assert.deepEqual(run.notes, []);
  assert.equal(run.cancelledAll, 0);
  assert.ok(run.cancelledKinds.flat().includes("nudge_d2"));
  assert.equal(run.kv.get("resultado:recA"), "none+lost");
});

test("result watcher: 'No asistió, Perdido' sends nothing and arms no second touch", async () => {
  const run = await runWatcher("No asistió, Perdido", recentTrial());
  assert.deepEqual(run.scheduled, []);
  assert.equal(run.kv.get("resultado:recA"), "no_show+lost");
});

test("result watcher: 'Se inscribió, Perdido' still enrolls them — they paid", async () => {
  const run = await runWatcher("Se inscribió, Perdido", recentTrial());
  assert.deepEqual(run.statusWrites, ["student"]);
  assert.equal(run.kv.get("resultado:recA"), "enrolled+lost");
});

test("result watcher: 'No asistió, Reprogramó' with a live booking says nothing", async () => {
  const run = await runWatcher("No asistió, Reprogramó", recentTrial(), { rebooked: true });
  assert.deepEqual(run.scheduled, []); // no no-show chain
  assert.equal(run.cancelledAll, 0); // the NEW sequence must survive
  assert.deepEqual(run.cancelledKinds, []);
  assert.equal(run.kv.get("resultado:recA"), "no_show");
});

test("result watcher: an attendee who already rebooked keeps that sequence", async () => {
  const run = await runWatcher("Asistió", recentTrial(), { rebooked: true });
  assert.deepEqual(run.scheduled, []); // the chain would self-cancel anyway
  assert.deepEqual(run.notes, []);
  // Only the lead drip is cleared; the booking reminders stay.
  const cancelled = run.cancelledKinds.flat();
  assert.ok(cancelled.includes("nudge_d2"));
  assert.ok(!cancelled.includes("day_before"));
});

test("result watcher: 'No asistió' arms the no-show chain v2 (nothing sent inline)", async () => {
  const run = await runWatcher("No asistió", recentTrial());
  assert.deepEqual(
    run.scheduled.map((s) => s.kind),
    ["no_show_hoy", "no_show_d2", "no_show_d7"],
  );
  assert.deepEqual(run.sent, []);
  assert.equal(run.cancelledAll, 0); // the chain's own rows survive
  assert.ok(run.cancelledKinds.flat().includes("nudge_d2"));
  assert.equal(run.kv.get("resultado:recA"), "no_show");
});

// ---- "🙋 Yo le escribo" claim ---------------------------------------------

const CLAIM_BASE = {
  name: "Ana",
  phone: "5215512345678",
  user: "evan",
  existing: null,
};

test("the claim button rides the normal action-id plumbing", () => {
  const payload = {
    type: "block_actions",
    trigger_id: "trg9",
    user: { username: "evan" },
    actions: [{ action_id: `${POST_TRIAL_CLAIM_VERB}|5215512345678` }],
  };
  const parsed = parseInteractionPayload(
    "payload=" + encodeURIComponent(JSON.stringify(payload)),
  );
  assert.equal(parsed.kind, "block_actions");
  assert.equal(parsed.user, "evan");
  assert.equal(parsed.actions[0]!.verb, POST_TRIAL_CLAIM_VERB);
  assert.equal(parsed.actions[0]!.arg, "5215512345678");
});

test("decideClaim: a fresh claim records and stops today's message only", () => {
  const d = decideClaim({ ...CLAIM_BASE, d0: { state: "pending" } });
  assert.equal(d.record, true);
  assert.ok(d.text.includes("evan le escribe hoy a Ana (5215512345678)"), d.text);
  assert.ok(d.text.includes("el bot NO manda el mensaje de hoy"), d.text);
  assert.ok(d.text.includes("+3d y +6d siguen"), d.text);
});

test("decideClaim: a second click reports who got there first, records nothing", () => {
  const at = cdmxToEpoch(2026, 9, 21, 18, 5, 0);
  const d = decideClaim({
    ...CLAIM_BASE,
    user: "karla",
    existing: { user: "evan", ts: at },
    d0: { state: "gone" },
  });
  assert.equal(d.record, false);
  assert.ok(d.text.includes("evan ya se lo había apartado (18:05)"), d.text);
  assert.ok(!d.text.includes("karla"), d.text);
});

test("decideClaim: d0 already sent → still recorded, card says when it went out", () => {
  const d = decideClaim({
    ...CLAIM_BASE,
    d0: { state: "sent", at: cdmxToEpoch(2026, 9, 21, 9, 30, 0) },
  });
  assert.equal(d.record, true);
  assert.ok(d.text.includes("ya había salido a las 09:30"), d.text);
  assert.ok(!d.text.includes("NO manda"), d.text);
});

test("decideClaim: an anonymous click still reads as a person", () => {
  const d = decideClaim({ ...CLAIM_BASE, user: "", d0: { state: "pending" } });
  assert.ok(d.text.startsWith("🙋 Alguien del equipo le escribe hoy"), d.text);
});

test("parsePostTrialClaim survives junk", () => {
  assert.deepEqual(parsePostTrialClaim('{"user":"evan","ts":7}'), { user: "evan", ts: 7 });
  assert.equal(parsePostTrialClaim('{"user":"evan"}'), null);
  assert.equal(parsePostTrialClaim("{oops"), null);
  assert.equal(parsePostTrialClaim(null), null);
});

test("claimPendingFollowup cancels ONLY the d0 row and reports who won", async () => {
  const writes: { sql: string; binds: unknown[] }[] = [];
  const { db } = fakeDb((sql, binds) => {
    if (sql.startsWith("UPDATE followups SET status = 'cancelled'")) {
      writes.push({ sql, binds });
      return { changes: 1 };
    }
    return {};
  });
  const res = await claimPendingFollowup(db, "5215512345678", "post_trial_d0");
  assert.deepEqual(res, { cancelled: true, sentAt: null });
  assert.equal(writes.length, 1);
  // Exactly one kind, exactly one phone — d2/d5 are not in the statement.
  assert.deepEqual(writes[0]!.binds, ["5215512345678", "post_trial_d0"]);
  assert.ok(writes[0]!.sql.includes("status = 'scheduled'"), writes[0]!.sql);
});

test("claimPendingFollowup: nothing to cancel → reports the sent time instead", async () => {
  const { db } = fakeDb((sql) => {
    if (sql.startsWith("UPDATE followups SET status = 'cancelled'")) return { changes: 0 };
    if (sql.includes("SELECT status, due_at FROM followups"))
      return { first: { status: "sent", due_at: 1_700_000_000 } };
    return {};
  });
  assert.deepEqual(await claimPendingFollowup(db, "p", "post_trial_d0"), {
    cancelled: false,
    sentAt: 1_700_000_000,
  });
});

test("claimPendingFollowup: a cancelled/absent row reports no send time", async () => {
  const { db } = fakeDb((sql) => {
    if (sql.startsWith("UPDATE followups SET status = 'cancelled'")) return { changes: 0 };
    if (sql.includes("SELECT status, due_at FROM followups"))
      return { first: { status: "cancelled", due_at: 1_700_000_000 } };
    return {};
  });
  assert.deepEqual(await claimPendingFollowup(db, "p", "post_trial_d0"), {
    cancelled: false,
    sentAt: null,
  });
});

test("attendedCardText is the 🔥 line the card leads with", () => {
  const t = attendedCardText("Ana", "5215512345678");
  assert.ok(t.startsWith("🔥 Ana (5215512345678) asistió y no se inscribió"), t);
  assert.ok(t.includes("hoy, +3d, +6d"), t);
});

// ---- the two result readers stay independent but must not contradict -------

test("classifyResult and capiEventsForResult agree across the live option list", () => {
  // The CAPI hook reads the raw Airtable value itself, by design: it runs above
  // every messaging branch, claims under its own kv namespace (`capi:…`, never
  // `resultado:…`), and must keep firing for values the messaging side ignores.
  // Independent code paths are fine; disagreeing about what a value MEANS is
  // not, so pin the two together over the real multi-select options.
  const cases: [string, ReturnType<typeof classifyResult>, string[]][] = [
    ["No asistió", "no_show", []],
    ["Reprogramó", null, []],
    ["Asistió", "attended", ["attended"]],
    ["Dijo que se va a inscribir", null, []],
    ["Perdido", null, []],
    ["Se inscribió", "enrolled", ["attended", "purchase"]],
    // The joins staff actually produce.
    ["Asistió, Dijo que se va a inscribir", "attended", ["attended"]],
    ["Asistió, Se inscribió", "enrolled", ["attended", "purchase"]],
    ["No asistió, Reprogramó", "no_show", []],
    // A lead staff gave up on still ATTENDED — that signal is a fact about the
    // visit and keeps reaching Meta; only the messaging stops.
    ["Asistió, Perdido", "attended", ["attended"]],
    ["No asistió, Perdido", "no_show", []],
  ];
  for (const [raw, expected, capi] of cases) {
    assert.equal(classifyResult(raw), expected, raw);
    assert.deepEqual(capiEventsForResult(raw), capi, raw);
    // Whenever messaging says they came, Meta hears QualifiedLead, and vice versa.
    const came = expected === "attended" || expected === "enrolled";
    assert.equal(capi.includes("attended"), came, raw);
  }
});

test("an enrolment reports QualifiedLead AND Purchase, in that order", () => {
  assert.deepEqual(capiEventsForResult("Se inscribió"), ["attended", "purchase"]);
  assert.deepEqual(capiEventsForResult("Se inscribió, Perdido"), ["attended", "purchase"]);
});

// ---- delayed attended card (2026-09-21) ----

import {
  computePostTrialCardAt,
  postTrialCardTime,
  decodeCardNote,
  encodeCardNote,
  POST_TRIAL_ALL_KINDS,
  POST_TRIAL_CARD_KIND,
} from "../src/cron/post-trial.js";

test("computePostTrialCardAt: class start + 3h; null once that moment passed", () => {
  const start = cdmxToEpoch(2026, 10, 3, 9, 0, 0);
  assert.equal(computePostTrialCardAt(start, start + 300), cdmxToEpoch(2026, 10, 3, 12, 0, 0));
  assert.equal(computePostTrialCardAt(start, start + 4 * 3600), null, "marked late → post now");
  assert.equal(computePostTrialCardAt(NaN, start), null);
});

test("postTrialCardTime: 3h after start; 6 pm → 20:59; 7/8/9 pm → 09:00 next day", () => {
  const at = (d: number, h: number, m = 0) => cdmxToEpoch(2026, 10, d, h, m, 0);
  assert.equal(postTrialCardTime(at(3, 9)), at(3, 12));
  assert.equal(postTrialCardTime(at(3, 11)), at(3, 14));
  assert.equal(postTrialCardTime(at(3, 14)), at(3, 17));
  assert.equal(postTrialCardTime(at(5, 17)), at(5, 20));
  assert.equal(postTrialCardTime(at(5, 18)), at(5, 20, 59));
  assert.equal(postTrialCardTime(at(5, 19)), at(6, 9));
  assert.equal(postTrialCardTime(at(5, 20)), at(6, 9));
  assert.equal(postTrialCardTime(at(5, 21)), at(6, 9));
  assert.equal(postTrialCardTime(at(31, 20)), cdmxToEpoch(2026, 11, 1, 9, 0, 0)); // month rollover
});

test("post-trial d0 always lands after the card (so 🙋 Yo le escribo can stop it)", () => {
  for (const h of [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 18, 19, 20, 21]) {
    const trial = cdmxToEpoch(2026, 10, 5, h, 0, 0);
    const d0 = computePostTrialSequence(trial, trial + 600).find((s) => s.kind === "post_trial_d0")!;
    assert.ok(d0.dueAt > postTrialCardTime(trial), `class ${h}:00`);
  }
});

test("post_trial_card is part of the cancellation surface and its note round-trips", () => {
  assert.ok((POST_TRIAL_ALL_KINDS as readonly string[]).includes(POST_TRIAL_CARD_KIND));
  assert.equal(decodeCardNote(encodeCardNote("Mara")), "Mara");
  assert.equal(decodeCardNote(null), null);
  assert.equal(decodeCardNote("garbage"), null);
});

// ---- d0 "ayer" variant (2026-10-07) --------------------------------------

test("computePostTrialSequence: 18:00 / 19:30 class → d0 next day 09:30 (day word decided at send time)", () => {
  for (const [h, m] of [[18, 0], [19, 30]] as const) {
    const trial = cdmxToEpoch(2026, 10, 6, h, m, 0);
    const d0 = computePostTrialSequence(trial, trial + 3600).find((s) => s.kind === "post_trial_d0")!;
    assert.equal(d0.dueAt, cdmxToEpoch(2026, 10, 7, 9, 30, 0));
    assert.equal(d0.note, undefined);
  }
});

test("post-trial d0 copy: the SEND moment picks hoy vs ayer (a quiet-pushed row never says 'verte hoy' next morning)", () => {
  const trial = cdmxToEpoch(2026, 10, 6, 11, 0, 0);
  const sameDay = postTrialCopy(contact({ name: "Ana" }), "post_trial_d0", null, false, {
    trialEpoch: trial,
    now: cdmxToEpoch(2026, 10, 6, 14, 30, 0),
  });
  assert.ok(sameDay.includes("verte hoy"), sameDay);
  const nextMorning = postTrialCopy(contact({ name: "Ana" }), "post_trial_d0", null, false, {
    trialEpoch: trial,
    now: cdmxToEpoch(2026, 10, 7, 8, 0, 0),
  });
  assert.ok(nextMorning.includes("verte ayer"), nextMorning);
});

test("computePostTrialSequence: 11:00 class → same-day 14:30 d0, no note; d3/d6 never noted", () => {
  const trial = cdmxToEpoch(2026, 10, 6, 11, 0, 0);
  const steps = computePostTrialSequence(trial, trial + 3600);
  const d0 = steps.find((s) => s.kind === "post_trial_d0")!;
  assert.equal(d0.dueAt, cdmxToEpoch(2026, 10, 6, 14, 30, 0));
  assert.equal(d0.note, undefined);
  for (const s of steps.filter((x) => x.kind !== "post_trial_d0")) assert.equal(s.note, undefined);
});

test("computePostTrialSequence: 11:00 class marked next morning → past d0 (fires next tick)", () => {
  const trial = cdmxToEpoch(2026, 10, 6, 11, 0, 0);
  const now = cdmxToEpoch(2026, 10, 7, 8, 0, 0);
  const d0 = computePostTrialSequence(trial, now).find((s) => s.kind === "post_trial_d0")!;
  assert.equal(d0.dueAt, cdmxToEpoch(2026, 10, 6, 14, 30, 0)); // unchanged: already due
  assert.ok(d0.dueAt < now);
});

test("post-trial copy: ayer flag swaps d0 to the 'ayer' body (both langs), not d2", () => {
  const es = postTrialCopy(contact({ name: "Ana" }), "post_trial_d0", null, true);
  assert.ok(es.startsWith("¡Hola Ana! Qué gusto verte ayer"), es);
  const en = postTrialCopy(contact({ lang: "en", name: "Mike" }), "post_trial_d0", null, true);
  assert.ok(en.includes("academy yesterday"), en);
  assert.ok(postTrialCopy(contact({ name: "Ana" }), "post_trial_d0").includes("verte hoy"));
  assert.equal(
    postTrialCopy(contact({}), "post_trial_d2", null, true),
    postTrialCopy(contact({}), "post_trial_d2"),
  );
});

test("postTrialTemplateName: ayer note (even with |attempts suffix) → post_trial_d0_ayer", () => {
  assert.equal(postTrialTemplateName("post_trial_d0", "ayer"), "post_trial_d0_ayer");
  assert.equal(postTrialTemplateName("post_trial_d0", "ayer|attempts:2"), "post_trial_d0_ayer");
  assert.equal(postTrialTemplateName("post_trial_d0", "attempts:1"), "post_trial_d0");
  assert.equal(postTrialTemplateName("post_trial_d0", null), "post_trial_d0");
  assert.equal(postTrialTemplateName("post_trial_d2", "ayer"), "post_trial_d2");
});

test("processPostTrial: ayer note → ayer free-form body", async () => {
  const { sent, deps } = sendDeps([]);
  const { db } = contactDb(contact({}));
  await processPostTrial(envWith(db), { ...ROW, note: "ayer" }, deps, WED_TRIAL);
  assert.ok(sent[0]!.includes("verte ayer"), sent[0]);
});

test("processPostTrial: ayer note + closed window → post_trial_d0_ayer_es template", async () => {
  const { sent, deps } = sendDeps([], { windowClosed: true });
  const { db } = contactDb(contact({}));
  await processPostTrial(envWith(db), { ...ROW, note: "ayer|attempts:1" }, deps, WED_TRIAL);
  assert.deepEqual(sent, ["[template:post_trial_d0_ayer_es]"]);
  const plain = sendDeps([], { windowClosed: true });
  await processPostTrial(envWith(contactDb(contact({})).db), ROW, plain.deps, WED_TRIAL);
  assert.deepEqual(plain.sent, ["[template:post_trial_d0_es]"]);
});

// ---- student kit (2026-10-13) ----------------------------------------------

test("result watcher: 'Se inscribió' arms student_kit AFTER the cancel-all, ~90 s out", async () => {
  const before = Math.floor(Date.now() / 1000);
  const run = await runWatcher("Se inscribió", recentTrial());
  const kit = run.scheduled.find((x) => x.kind === "student_kit");
  assert.ok(kit, JSON.stringify(run.scheduled));
  assert.equal(kit!.recordId, "recA");
  assert.ok(kit!.dueAt >= before + 90 && kit!.dueAt <= before + 95, String(kit!.dueAt - before));
  const iCancel = run.ops.indexOf("cancelAll");
  const iKit = run.ops.indexOf("schedule:student_kit");
  assert.ok(iCancel >= 0 && iKit > iCancel, run.ops.join(","));
  // The re-arm runs right after the insert (covers a re-run after a throw)
  // and leaves the note — progress — untouched.
  assert.equal(run.ops[iKit + 1], "rearm");
});

test("result watcher: no student_kit for an opted-out contact or a stale enrolment", async () => {
  const optedOut = await runWatcher("Se inscribió", recentTrial(), {
    contact: contact({ status: "opted_out" }),
  });
  assert.ok(!optedOut.scheduled.some((x) => x.kind === "student_kit"));
  const stale = await runWatcher("Se inscribió", Math.floor(Date.now() / 1000) - 30 * DAY);
  assert.ok(!stale.scheduled.some((x) => x.kind === "student_kit"));
});
