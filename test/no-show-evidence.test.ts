// Evidence before accusation (2026-12-01): the no-show chain never tells a
// lead who confirmed / was seen / wrote after class that they missed it while
// Airtable's Resultado is empty — it asks staff to mark attendance instead, and
// the result watcher revives the held chain on "No asistió". Plus: the
// adult / kids / baby wording comes from the booked class, not a stale profile.
// Pure tables + real in-memory SQLite (node:sqlite) for the end-to-end trace.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

import {
  NO_EVIDENCE,
  NO_SHOW_EVIDENCE_SWITCH,
  bandFromProgramaCell,
  bookedClassBand,
  decideNoShowTouch,
  heldTaskText,
  noShowEvidence,
  noShowHeldKey,
  noShowResultState,
  type NoShowEvidence,
  type NoShowResultState,
  type NoShowStep,
} from "../src/cron/no-show-evidence.js";
import {
  computeNoShowSequence,
  encodeChainNote,
  chainKey,
  noShowStepsForResult,
  processPostTrial,
} from "../src/cron/post-trial.js";
import { processResult, runDueFollowups } from "../src/cron/followups.js";
import { shiftOutOfQuiet } from "../src/cron/quiet.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { BookingRecord } from "../src/services/airtable.js";
import type { Contact, Env } from "../src/types.js";

const H = 3600;
const PHONE = "5215500000001";
const REC = "recLEADA00001";
// Tue 2026-11-24 09:00 CDMX — an adults-only hour on the grid (MMA / Muay Thai).
const TUE_9 = cdmxToEpoch(2026, 11, 24, 9, 0, 0);
// Fri 2026-11-27 12:00 CDMX — a Baby Fight Club hour.
const FRI_12 = cdmxToEpoch(2026, 11, 27, 12, 0, 0);
// Sat 2026-11-28 11:00 CDMX — adults AND Kids at the same hour.
const SAT_11 = cdmxToEpoch(2026, 11, 28, 11, 0, 0);
// Tue 2026-11-24 16:00 CDMX — Kids and Teens.
const TUE_16 = cdmxToEpoch(2026, 11, 24, 16, 0, 0);

function rec(trial: number | null, result: string | null = null, extra: Partial<BookingRecord> = {}): BookingRecord {
  return {
    id: REC,
    phone: PHONE,
    name: "Lead A",
    trialDateTimeIso: trial === null ? null : new Date(trial * 1000).toISOString(),
    result,
    ...extra,
  };
}

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: "Lead A",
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

// ---- 1. the decision table ----------------------------------------------------

const EVIDENCE: Record<string, NoShowEvidence> = {
  none: NO_EVIDENCE,
  confirmed: { confirmed: true, staffAfterClass: false, leadAfterClass: "none" },
  staff: { confirmed: false, staffAfterClass: true, leadAfterClass: "none" },
  leadOther: { confirmed: false, staffAfterClass: false, leadAfterClass: "other" },
  leadCancel: { confirmed: false, staffAfterClass: false, leadAfterClass: "cancel" },
};

const STEPS: NoShowStep[] = ["hoy", "d2", "d7", "d3"];
const STOPS: NoShowResultState[] = ["attended", "enrolled", "rescheduled", "lost", "moved", "date_cleared", "record_gone"];

test("decideNoShowTouch: every Airtable state × every kind of evidence × every chain step", () => {
  for (const step of STEPS) {
    for (const [ev, evidence] of Object.entries(EVIDENCE)) {
      // A lead message after class is reported both ways the send path sees it.
      const wroteSinceArmed = evidence.leadAfterClass !== "none";
      const run = (result: NoShowResultState, gateOn = true) =>
        decideNoShowTouch({ step, result, evidence, leadWroteSinceArmed: wroteSinceArmed, gateOn });
      const label = `${step} × ${ev}`;

      // Asistió / Se inscribió / Reprogramó / Perdido / moved / cleared / gone: never.
      for (const s of STOPS) assert.deepEqual(run(s), { action: "stop", why: s }, `${label} × ${s}`);

      // No asistió: sends as today (a lead who wrote in still stops — they are in a chat).
      assert.deepEqual(
        run("no_show"),
        wroteSinceArmed ? { action: "stop", why: "lead_wrote" } : { action: "send" },
        `${label} × no_show`,
      );

      // Empty (or unreadable) Resultado: evidence holds, no evidence sends.
      for (const s of ["empty", "unchecked"] as const) {
        const want =
          ev === "confirmed"
            ? { action: "hold", why: "confirmed" }
            : ev === "staff"
              ? { action: "hold", why: "staff_after_class" }
              : ev === "leadOther"
                ? { action: "hold", why: "lead_after_class" }
                : ev === "none"
                  ? { action: "send" }
                  : { action: "stop", why: "lead_wrote" }; // a cancellation is not evidence of coming
        assert.deepEqual(run(s), want, `${label} × ${s}`);
        // Kill switch off ⇒ exactly the old behaviour (send, or the old stop).
        assert.deepEqual(
          run(s, false),
          wroteSinceArmed ? { action: "stop", why: "lead_wrote" } : { action: "send" },
          `${label} × ${s} × gate off`,
        );
      }
    }
  }
});

test("decideNoShowTouch: confirmation outranks a staff message (one reason per hold)", () => {
  const d = decideNoShowTouch({
    step: "hoy",
    result: "empty",
    evidence: { confirmed: true, staffAfterClass: true, leadAfterClass: "none" },
    leadWroteSinceArmed: false,
    gateOn: true,
  });
  assert.deepEqual(d, { action: "hold", why: "confirmed" });
});

test("noShowResultState: the record re-read at send time", () => {
  assert.equal(noShowResultState(undefined, TUE_9), "unchecked");
  assert.equal(noShowResultState(null, TUE_9), "record_gone");
  assert.equal(noShowResultState(rec(null), TUE_9), "date_cleared");
  assert.equal(noShowResultState(rec(TUE_9 + DAY), TUE_9), "moved");
  assert.equal(noShowResultState(rec(TUE_9), TUE_9), "empty");
  assert.equal(noShowResultState(rec(TUE_9, "No asistió"), TUE_9), "no_show");
  assert.equal(noShowResultState(rec(TUE_9, "Asistió"), TUE_9), "attended");
  assert.equal(noShowResultState(rec(TUE_9, "Se inscribió"), TUE_9), "enrolled");
  assert.equal(noShowResultState(rec(TUE_9, "No asistió, Reprogramó"), TUE_9), "rescheduled");
  assert.equal(noShowResultState(rec(TUE_9, "No asistió, Perdido"), TUE_9), "lost");
});

// ---- 2. evidence from the chat -------------------------------------------------

const m = (direction: string, body: string, ts: number) => ({ direction, body, ts });

test("noShowEvidence: «Ahí estaré» that morning, typed or tapped, counts — the day before does not", () => {
  assert.equal(noShowEvidence([m("in", "Ahí estaré", TUE_9 - 2 * H)], TUE_9).confirmed, true);
  assert.equal(noShowEvidence([m("in", "ahi estare!!", TUE_9 - 30 * 60)], TUE_9).confirmed, true);
  assert.equal(noShowEvidence([m("in", "Ahí estaré", TUE_9 - 15 * H)], TUE_9).confirmed, false, "previous evening");
  assert.equal(noShowEvidence([m("in", "Necesito reagendar", TUE_9 - 2 * H)], TUE_9).confirmed, false);
  assert.equal(noShowEvidence([m("out_bot", "Ahí estaré", TUE_9 - 2 * H)], TUE_9).confirmed, false);
});

test("noShowEvidence: a cancellation after the confirmation voids it", () => {
  const e = noShowEvidence(
    [m("in", "Ahí estaré", TUE_9 - 3 * H), m("in", "Al final no voy a poder, perdón", TUE_9 - H)],
    TUE_9,
  );
  assert.equal(e.confirmed, false);
});

test("noShowEvidence: staff after class start (composer or WhatsApp-app echo); before class is outreach", () => {
  assert.equal(noShowEvidence([m("out_human_echo", "¡Gracias por venir!", TUE_9 + H)], TUE_9).staffAfterClass, true);
  assert.equal(noShowEvidence([m("out_human", "[audio]", TUE_9 + 10 * 60)], TUE_9).staffAfterClass, true);
  assert.equal(noShowEvidence([m("out_human", "Te esperamos", TUE_9 - 15 * 60)], TUE_9).staffAfterClass, false);
});

test("noShowEvidence: what the lead wrote after class start", () => {
  assert.equal(noShowEvidence([m("in", "Ya llegué", TUE_9 + 5 * 60)], TUE_9).leadAfterClass, "other");
  assert.equal(noShowEvidence([m("in", "Gracias, me encantó la clase", TUE_9 + 90 * 60)], TUE_9).leadAfterClass, "other");
  assert.equal(noShowEvidence([m("in", "No pude llegar, ¿podemos reagendar?", TUE_9 + H)], TUE_9).leadAfterClass, "cancel");
  assert.equal(noShowEvidence([m("in", "Hola", TUE_9 - H)], TUE_9).leadAfterClass, "none");
  // Admitting the no-show is the opposite of evidence that they came.
  for (const b of ["No pude llegar, perdón", "no llegué, se me complicó", "Hoy no fuimos, una disculpa"]) {
    assert.equal(noShowEvidence([m("in", b, TUE_9 + H)], TUE_9).leadAfterClass, "cancel", b);
  }
});

// ---- 3. wording from the booked class -------------------------------------------

const STALE_CHILD = contact({ qualification: JSON.stringify({ child_age_months: 84 }) });

test("bookedClassBand: an adults-only hour is adults whatever the profile says", () => {
  assert.equal(bookedClassBand({ trialEpoch: TUE_9 }, "kids"), "adults");
  assert.equal(bookedClassBand({ trialEpoch: TUE_9, record: rec(TUE_9, null, { audience: "Kids" }) }, "kids"), "adults");
});

test("bookedClassBand: Baby Fight Club hour → baby; Kids/Teens hour keeps the contact's band", () => {
  assert.equal(bookedClassBand({ trialEpoch: FRI_12 }, "adults"), "baby");
  assert.equal(bookedClassBand({ trialEpoch: TUE_16 }, "teens"), "teens");
  assert.equal(bookedClassBand({ trialEpoch: TUE_16 }, "adults"), "kids");
  assert.equal(bookedClassBand({ trialEpoch: TUE_16, record: rec(TUE_16, null, { audience: ["Teens"] }) }, "kids"), "teens");
});

test("bookedClassBand: mixed Saturday hour → Programa, then child name, then the contact's side", () => {
  assert.equal(bookedClassBand({ trialEpoch: SAT_11, record: rec(SAT_11, null, { audience: "Adultos" }) }, "kids"), "adults");
  assert.equal(bookedClassBand({ trialEpoch: SAT_11, record: rec(SAT_11, null, { audience: "Kids" }) }, "adults"), "kids");
  assert.equal(bookedClassBand({ trialEpoch: SAT_11, record: rec(SAT_11, null, { childName: "Niño A" }) }, "adults"), "kids");
  assert.equal(bookedClassBand({ trialEpoch: SAT_11 }, "mini"), "kids");
  assert.equal(bookedClassBand({ trialEpoch: SAT_11 }, "adults"), "adults");
});

test("bookedClassBand: off-grid time → record, else the contact (unchanged)", () => {
  const offGrid = cdmxToEpoch(2026, 11, 24, 9, 30, 0);
  assert.equal(bookedClassBand({ trialEpoch: offGrid }, "kids"), "kids");
  assert.equal(bookedClassBand({ trialEpoch: offGrid, record: rec(offGrid, null, { audience: "Baby Fight Club (BFC)" }) }, "kids"), "baby");
  assert.equal(bookedClassBand({ trialEpoch: offGrid, record: rec(offGrid, null, { cuestionarioVersion: "adultos" }) }, "kids"), "adults");
  assert.equal(bookedClassBand({ trialEpoch: null }, "teens"), "teens");
  assert.equal(bandFromProgramaCell("Mini Muay Thai"), "mini");
  assert.equal(bandFromProgramaCell(""), null);
});

// ---- 4. send path (processPostTrial) against real SQLite -------------------------

function sqliteDb(): { raw: DatabaseSync; env: Env } {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  for (const stmt of text.split(";").map((s) => s.trim()).filter(Boolean)) {
    try {
      raw.exec(stmt);
    } catch {
      /* ALTERs re-adding a column already in the CREATE */
    }
  }
  for (const sql of INDEX_SQL) raw.exec(sql);
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
      bind(...v: unknown[]) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        return (raw.prepare(sql).get(...(binds as never[])) ?? null) as T | null;
      },
      async run() {
        const r = raw.prepare(sql).run(...(binds as never[]));
        return { results: [], meta: { changes: Number(r.changes) } };
      },
      async all<T>() {
        return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} };
      },
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  const env = { DB: { prepare: make } as unknown as D1Database, AIRTABLE_BASE_ID: "appTest", AIRTABLE_TRIALS_TABLE: "Leads" } as unknown as Env;
  return { raw, env };
}

function seedContact(raw: DatabaseSync, c: Contact): void {
  raw
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, qualification, human_override_until, last_inbound_at, campaign_id, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    )
    .run(c.phone, c.name, c.lang, c.status, c.qualification, c.human_override_until, c.last_inbound_at, c.campaign_id);
}

let wamid = 0;
function seedMessage(raw: DatabaseSync, direction: string, body: string, ts: number): void {
  raw
    .prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`)
    .run(`wamid.t${++wamid}`, PHONE, direction, body, ts);
}

function kv(raw: DatabaseSync, key: string): string | null {
  return ((raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined)?.value) ?? null;
}

async function runRow(
  env: Env,
  kind: "no_show_hoy" | "no_show_d2" | "no_show_d7",
  opts: { trial: number; now: number; record?: BookingRecord | null; createdAt?: number },
) {
  const sent: string[] = [];
  const armed: string[] = [];
  const res = await processPostTrial(
    env,
    { phone: PHONE, kind, created_at: opts.createdAt ?? (kind === "no_show_hoy" ? opts.trial - DAY : opts.trial + 2 * H), note: encodeChainNote({ rec: REC, trial: opts.trial }) },
    {
      async sendText(_e, _p, body) {
        sent.push(body);
        return "w";
      },
      async sendTemplate(_e, _p, name) {
        sent.push(`[template:${name}]`);
        return "w";
      },
      templateName: (b, l) => `${b}_${l}`,
      isWindowClosed: () => false,
      getRecord: async () => (opts.record === undefined ? rec(opts.trial) : opts.record),
      schedule: async (_e, input) => void armed.push(input.kind),
    },
    opts.now,
  );
  return { res, sent, armed };
}

test("processPostTrial: «Ahí estaré» that morning + Resultado empty → nothing to the lead, ONE staff task, ops note, chain held", async () => {
  const { raw, env } = sqliteDb();
  seedContact(raw, contact({ last_inbound_at: TUE_9 - 2 * H }));
  seedMessage(raw, "out_bot", "Hoy es tu clase de prueba", TUE_9 - 3 * H);
  seedMessage(raw, "in", "Ahí estaré", TUE_9 - 2 * H);
  const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H });
  assert.deepEqual(r.sent, []);
  assert.deepEqual(r.armed, [], "d2 / d7 wait for the Airtable mark");
  assert.equal(r.res.outcome, "cancelled");
  assert.ok("stopChain" in r.res && r.res.stopChain);
  const task = "task" in r.res ? r.res.task ?? "" : "";
  assert.ok(task.includes("Lead A (5215500000001)"), task);
  assert.ok(task.includes("clase de prueba adultos del 2026-11-24 a las 09:00"), task);
  assert.ok(task.includes("confirmó que venía") && task.includes("márcala en Airtable"), task);
  assert.ok(!/@here|<!here>/.test(task), "no @here");
  const note = "note" in r.res ? r.res.note ?? "" : "";
  assert.ok(note.startsWith("⏸️ no_show_hoy retenido"), note);
  assert.deepEqual("noteMeta" in r.res ? r.res.noteMeta : null, { reason: "confirmed", held: true, trial: TUE_9 });
  assert.ok(kv(raw, noShowHeldKey(PHONE, TUE_9)));

  // A second held touch for the same class: ops note again, never a second task.
  const again = await runRow(env, "no_show_d2", { trial: TUE_9, now: cdmxToEpoch(2026, 11, 26, 11, 0) });
  assert.deepEqual(again.sent, []);
  assert.ok(!("task" in again.res && again.res.task), JSON.stringify(again.res));
  assert.ok("note" in again.res && /ya estaba/.test(again.res.note ?? ""));
});

test("processPostTrial: same confirmation, but the front desk marked No asistió → sends as today", async () => {
  const { raw, env } = sqliteDb();
  seedContact(raw, contact({ last_inbound_at: TUE_9 - 2 * H }));
  seedMessage(raw, "in", "Ahí estaré", TUE_9 - 2 * H);
  const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H, record: rec(TUE_9, "No asistió") });
  assert.equal(r.res.outcome, "sent");
  assert.ok(/no pudiste llegar/.test(r.sent[0]!), r.sent[0]);
});

test("processPostTrial: no evidence at all → sends as today (real no-shows keep the same-day rebooking message)", async () => {
  const { raw, env } = sqliteDb();
  seedContact(raw, contact({ last_inbound_at: TUE_9 - 20 * H }));
  seedMessage(raw, "in", "Perfecto, gracias", TUE_9 - 20 * H);
  const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H });
  assert.equal(r.res.outcome, "sent");
  assert.deepEqual(r.armed, ["no_show_d2", "no_show_d7"]);
});

test("processPostTrial: kill switch no_show_evidence_gate = 0 → the old behaviour", async () => {
  const { raw, env } = sqliteDb();
  seedContact(raw, contact({ last_inbound_at: TUE_9 - 2 * H }));
  seedMessage(raw, "in", "Ahí estaré", TUE_9 - 2 * H);
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(NO_SHOW_EVIDENCE_SWITCH);
  const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H });
  assert.equal(r.res.outcome, "sent");
  assert.equal(kv(raw, noShowHeldKey(PHONE, TUE_9)), null);
});

test("processPostTrial: staff wrote after class (WhatsApp-app echo, no pause) → held, not 'no pudiste llegar'", async () => {
  const { raw, env } = sqliteDb();
  seedContact(raw, contact({ last_inbound_at: TUE_9 - 20 * H }));
  seedMessage(raw, "out_human_echo", "¡Qué gusto conocerlos! Les paso la info de pago", TUE_9 + H);
  const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H });
  assert.deepEqual(r.sent, []);
  assert.ok("task" in r.res && /alguien del equipo le escribió/.test(r.res.task ?? ""), JSON.stringify(r.res));
});

test("processPostTrial: the lead wrote after class — 'ya llegué' holds for staff, 'no pude llegar' stops as today", async () => {
  {
    const { raw, env } = sqliteDb();
    seedContact(raw, contact({ last_inbound_at: TUE_9 + 5 * 60 }));
    seedMessage(raw, "in", "Ya llegué", TUE_9 + 5 * 60);
    const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H });
    assert.deepEqual(r.sent, []);
    assert.ok("task" in r.res && /escribió después de la clase/.test(r.res.task ?? ""), JSON.stringify(r.res));
  }
  {
    const { raw, env } = sqliteDb();
    seedContact(raw, contact({ last_inbound_at: TUE_9 + H }));
    seedMessage(raw, "in", "No pude llegar, perdón", TUE_9 + H);
    const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H });
    { const { note: _n, noteMeta: _m, ...decision } = r.res as Record<string, unknown>; assert.deepEqual(decision, { outcome: "cancelled", stopChain: true }); }
    assert.equal(kv(raw, noShowHeldKey(PHONE, TUE_9)), null);
  }
});

test("wording: an adult with a stale child age booked into an adults class reads the ADULT no-show copy", async () => {
  const { raw, env } = sqliteDb();
  seedContact(raw, { ...STALE_CHILD, last_inbound_at: TUE_9 - 20 * H });
  const r = await runRow(env, "no_show_hoy", { trial: TUE_9, now: TUE_9 + 2 * H });
  assert.equal(r.res.outcome, "sent");
  assert.ok(/no pudiste llegar a tu clase de prueba/.test(r.sent[0]!), r.sent[0]);
  assert.ok(!/peque|pudieron/.test(r.sent[0]!), r.sent[0]);
  // …and the d2 / d7 touches too.
  const d2 = await runRow(env, "no_show_d2", { trial: TUE_9, now: cdmxToEpoch(2026, 11, 26, 11, 0) });
  assert.ok(/Te seguimos guardando tu día/.test(d2.sent[0]!), d2.sent[0]);
});

test("wording: a Baby Fight Club class reads the baby copy even when the profile says nothing", async () => {
  const { raw, env } = sqliteDb();
  seedContact(raw, contact({ last_inbound_at: FRI_12 - 20 * H }));
  const r = await runRow(env, "no_show_hoy", { trial: FRI_12, now: FRI_12 + 2 * H });
  assert.ok(/Baby Fight Club/.test(r.sent[0]!), r.sent[0]);
});

// ---- 5. the watcher revives a held chain -------------------------------------------

test("noShowStepsForResult: unchanged unless held; held + marked late → d2 on the next tick", () => {
  const t = TUE_9;
  const early = t + 3 * H;
  assert.deepEqual(noShowStepsForResult(t, early, false), computeNoShowSequence(t, early));
  assert.deepEqual(noShowStepsForResult(t, early, true), computeNoShowSequence(t, early));
  const late = cdmxToEpoch(2026, 11, 27, 10, 0); // Fri: hoy and d2 (Thu 11:00) are behind us
  assert.deepEqual(noShowStepsForResult(t, late, false).map((s) => s.kind), ["no_show_d7"]);
  assert.deepEqual(noShowStepsForResult(t, late, true), [
    { kind: "no_show_d2", dueAt: shiftOutOfQuiet(late) },
    { kind: "no_show_d7", dueAt: cdmxToEpoch(2026, 12, 1, 11, 0) },
  ]);
  // d7 less than a day away: the goodbye covers it.
  const veryLate = cdmxToEpoch(2026, 11, 30, 18, 0);
  assert.deepEqual(noShowStepsForResult(t, veryLate, true).map((s) => s.kind), ["no_show_d7"]);
});

test("end to end: held at class + 2 h → staff mark 'No asistió' → the watcher revives no_show_hoy → it goes out", async () => {
  const { raw, env } = sqliteDb();
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    fetched.push(String(init?.body ?? ""));
    return {
      ok: true,
      status: 200,
      async json() {
        return { messages: [{ id: `wamid.out${fetched.length}` }] };
      },
      async text() {
        return "";
      },
    };
  }) as unknown as typeof fetch;
  const tasks: string[] = [];
  const notes: { text: string; meta?: Record<string, unknown> }[] = [];
  const slack = {
    postNote: async (text: string, o?: { meta?: Record<string, unknown> }) => void notes.push({ text, ...(o?.meta ? { meta: o.meta } : {}) }),
    postAttendanceCheck: async () => {},
    postPostTrialCard: async () => {},
    postTaskNote: async (t: string) => void tasks.push(t),
  };
  let airtable: string | null = null;
  const getRecord = async () => rec(TUE_9, airtable);
  try {
    seedContact(raw, contact({ last_inbound_at: TUE_9 - 2 * H }));
    seedMessage(raw, "in", "Ahí estaré", TUE_9 - 2 * H);
    const hoy = computeNoShowSequence(TUE_9, TUE_9 - DAY).find((s) => s.kind === "no_show_hoy")!;
    raw
      .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at) VALUES(?, 'no_show_hoy', ?, 'scheduled', ?, ?, ?)`)
      .run(PHONE, hoy.dueAt, chainKey("ns", TUE_9), encodeChainNote({ rec: REC, trial: TUE_9 }), TUE_9 - DAY);

    // 11:05 — Resultado still empty: held.
    Date.now = () => (TUE_9 + 2 * H + 5 * 60) * 1000;
    await runDueFollowups(env, { slack, getRecord });
    assert.equal(fetched.length, 0, "nothing reached WhatsApp");
    assert.equal(tasks.length, 1);
    assert.ok(tasks[0]!.startsWith("📝 ") && /confirmó que venía/.test(tasks[0]!), tasks[0]);
    const held = notes.find((n) => n.text.startsWith("⏸️"));
    assert.equal(held?.meta?.reason, "confirmed");
    const status = () =>
      (raw.prepare(`SELECT kind, status FROM followups WHERE phone = ? ORDER BY id`).all(PHONE) as { kind: string; status: string }[]).map(
        (r) => ({ kind: r.kind, status: r.status }),
      );
    assert.deepEqual(status(), [{ kind: "no_show_hoy", status: "cancelled" }]);

    // 13:00 — the front desk marks "No asistió": the watcher revives the held row.
    airtable = "No asistió";
    Date.now = () => (TUE_9 + 4 * H) * 1000;
    await processResult(env, { slack }, REC, PHONE, "No asistió", "Lead A", new Date(TUE_9 * 1000).toISOString());
    assert.deepEqual(
      status().map((r) => `${r.kind}:${r.status}`),
      ["no_show_hoy:scheduled", "no_show_d2:scheduled", "no_show_d7:scheduled"],
    );

    // Next tick: the reschedule message goes out (record now says No asistió).
    Date.now = () => (TUE_9 + 4 * H + 5 * 60) * 1000;
    await runDueFollowups(env, { slack, getRecord });
    assert.equal(fetched.length, 1, "the no-show message was delayed, not lost");
    assert.ok(/no pudiste llegar/.test(fetched[0]!), fetched[0]);
    assert.equal(status()[0]!.status, "sent");
    assert.equal(tasks.length, 1, "no second task");
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});

test("end to end: held, then staff mark 'Asistió' → no no-show message ever, post-trial chain armed", async () => {
  const { raw, env } = sqliteDb();
  const realNow = Date.now;
  try {
    seedContact(raw, contact({ last_inbound_at: TUE_9 - 2 * H }));
    raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '{}')`).run(noShowHeldKey(PHONE, TUE_9));
    raw
      .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at) VALUES(?, 'no_show_hoy', ?, 'cancelled', ?, ?, ?)`)
      .run(PHONE, TUE_9 + 2 * H, chainKey("ns", TUE_9), encodeChainNote({ rec: REC, trial: TUE_9 }), TUE_9 - DAY);
    Date.now = () => (TUE_9 + 4 * H) * 1000;
    const slack = { postNote: async () => {}, postAttendanceCheck: async () => {}, postPostTrialCard: async () => {}, postTaskNote: async () => {} };
    await processResult(env, { slack }, REC, PHONE, "Asistió", "Lead A", new Date(TUE_9 * 1000).toISOString());
    const rows = raw.prepare(`SELECT kind, status FROM followups WHERE phone = ? ORDER BY id`).all(PHONE) as { kind: string; status: string }[];
    assert.equal(rows.find((r) => r.kind === "no_show_hoy")!.status, "cancelled");
    assert.ok(rows.some((r) => r.kind === "post_trial_d3" && r.status === "scheduled"), JSON.stringify(rows));
  } finally {
    Date.now = realNow;
  }
});

test("heldTaskText: names the lead, the class and what to do", () => {
  const t = heldTaskText("Lead A (5215500000001)", FRI_12, "baby", "staff_after_class");
  assert.equal(
    t,
    "Lead A (5215500000001) — clase de prueba Baby Fight Club del 2026-11-27 a las 12:00: alguien del equipo le escribió " +
      "después de la clase y nadie marcó la asistencia — márcala en Airtable (Asistió / No asistió). El bot NO le mandó " +
      "el «no pudiste llegar»; si marcas No asistió, sale el de reagendar.",
  );
});
