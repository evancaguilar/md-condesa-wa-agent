// Attendance drives the follow-ups (2026-12-15, trial-class QR check-in).
//
// The kiosk writes "Asistió" to `Resultado Clase Prueba` when the visitor
// scans. From that moment the lead must get the post-trial sequence and never
// a no_show_* message — whichever Leads row carries the mark, whether the
// watcher has run yet, and when the mark arrives late. Cases from the trials
// of Dec 1–14: attended and got "no pudiste llegar"; attended and got nothing.
//
// Real SQLite (schema.sql + INDEX_SQL), fake clock (Date.now), fake Airtable,
// fake Graph (globalThis.fetch). Neutral fixtures: no real names or numbers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

import { processResult, runDueFollowups, syncBookings } from "../src/cron/followups.js";
import {
  chainKey,
  computeNoShowSequence,
  computePostTrialSequence,
  encodeChainNote,
  postTrialCardTime,
  D0_AFTER_CARD,
  trialAttendedKey,
} from "../src/cron/post-trial.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { BookingRecord } from "../src/services/airtable.js";
import type { Env } from "../src/types.js";

const H = 3600;
const MIN = 60;
const PHONE = "5215500000001";
const REC = "recLEADA00001";
/** A second Leads row of the same phone (site-form twin / sibling). */
const TWIN = "recLEADB00002";
// Tue 2026-11-24 09:00 CDMX — an adults-only hour on the grid.
const TUE_9 = cdmxToEpoch(2026, 11, 24, 9, 0, 0);
const NO_SHOW_TEXT = /no pudiste llegar|te seguimos guardando|"no_show_/i;

function rec(id: string, trial: number, result: string | null): BookingRecord {
  return { id, phone: PHONE, name: "Lead A", trialDateTimeIso: new Date(trial * 1000).toISOString(), result };
}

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
  const env = {
    DB: { prepare: make } as unknown as D1Database,
    AIRTABLE_BASE_ID: "appTest",
    AIRTABLE_TRIALS_TABLE: "Leads",
  } as unknown as Env;
  return { raw, env };
}

/** One world per test: db, clock, Graph and Slack fakes, and the booking's rows. */
function world(opts: { lastInboundAt?: number } = {}) {
  const { raw, env } = sqliteDb();
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    sent.push(String(init?.body ?? ""));
    return {
      ok: true,
      status: 200,
      async json() {
        return { messages: [{ id: `wamid.out${sent.length}` }] };
      },
      async text() {
        return "";
      },
    };
  }) as unknown as typeof fetch;
  const cards: string[] = [];
  const tasks: string[] = [];
  const slack = {
    postNote: async () => {},
    postAttendanceCheck: async () => {},
    postPostTrialCard: async (a: { phone: string }) => void cards.push(a.phone),
    postTaskNote: async (t: string) => void tasks.push(t),
  };
  raw
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, last_inbound_at, created_at, updated_at) VALUES(?, 'Lead A', 'es', 'lead', ?, 0, 0)`,
    )
    .run(PHONE, opts.lastInboundAt ?? TUE_9 - 3 * H);
  const fu = raw.prepare(
    `INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)`,
  );
  // What the booking armed the day before: both reminders (already sent by
  // class time) and the first no-show touch at class start + 2 h.
  fu.run(PHONE, "day_before", TUE_9 - 14 * H, "sent", REC, `trial:${TUE_9}`, TUE_9 - DAY);
  fu.run(PHONE, "same_day", TUE_9 - 2 * H, "sent", REC, `trial:${TUE_9}`, TUE_9 - DAY);
  const hoy = computeNoShowSequence(TUE_9, TUE_9 - DAY).find((s) => s.kind === "no_show_hoy")!;
  fu.run(PHONE, "no_show_hoy", hoy.dueAt, "scheduled", chainKey("ns", TUE_9), encodeChainNote({ rec: REC, trial: TUE_9 }), TUE_9 - DAY);

  /** Airtable: result per record id (null = empty). */
  const airtable: Record<string, string | null> = { [REC]: null, [TWIN]: null };
  const getRecord = async (_e: Env, id: string) => rec(id, TUE_9, airtable[id] ?? null);
  return {
    raw,
    env,
    sent,
    cards,
    tasks,
    slack,
    airtable,
    hoyDue: hoy.dueAt,
    at(epoch: number) {
      Date.now = () => epoch * 1000;
    },
    tick: () => runDueFollowups(env, { slack, getRecord }),
    /** The watcher's pass over the records modified since the cursor. */
    sync: (ids: string[]) =>
      syncBookings(env, { listRecentBookings: async () => ids.map((id) => rec(id, TUE_9, airtable[id] ?? null)) }, { slack }),
    mark: (id: string, value: string) => processResult(env, { slack }, id, PHONE, value, "Lead A", new Date(TUE_9 * 1000).toISOString()),
    rows(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const r of raw.prepare(`SELECT kind, status FROM followups WHERE phone = ? ORDER BY id`).all(PHONE) as { kind: string; status: string }[]) {
        out[r.kind] = r.status;
      }
      return out;
    },
    kv: (key: string): string | null =>
      ((raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined)?.value) ?? null,
    restore() {
      Date.now = realNow;
      globalThis.fetch = realFetch;
    },
  };
}

const d0Due = (): number => computePostTrialSequence(TUE_9, TUE_9).find((s) => s.kind === "post_trial_d0")!.dueAt;

test("kiosk scan 15 min BEFORE class, watcher runs before class start → no no-show touch, post-trial chain armed and the same-day message goes out", async () => {
  const w = world();
  try {
    // 08:45 — the visitor scans; the kiosk writes "Asistió". 08:50 — the watcher's pass.
    w.airtable[REC] = "Asistió";
    w.at(TUE_9 - 10 * MIN);
    await w.sync([REC]);
    const armed = w.rows();
    assert.equal(armed.no_show_hoy, "cancelled");
    assert.equal(armed.post_trial_d0, "scheduled");
    assert.equal(armed.post_trial_d3, "scheduled");
    assert.equal(armed.post_trial_d6, "scheduled");
    assert.equal(armed.post_trial_card, "scheduled", "the staff card waits for class start + 3 h");
    assert.equal(w.kv(trialAttendedKey(PHONE, TUE_9)), REC);
    assert.equal(w.kv(`resultado:${REC}`), "attended");

    // 11:05 — where no_show_hoy used to fire: nothing reaches the lead.
    w.at(w.hoyDue + 5 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 0);

    // 12:05 — the card; 12:35 — the lead's "how did it go" message.
    assert.equal(d0Due(), postTrialCardTime(TUE_9) + D0_AFTER_CARD);
    w.at(postTrialCardTime(TUE_9) + 5 * MIN);
    await w.tick();
    assert.deepEqual(w.cards, [PHONE]);
    assert.equal(w.sent.length, 0);
    w.at(d0Due() + 5 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 1, "attended ⇒ the post-trial message, not silence");
    assert.ok(!NO_SHOW_TEXT.test(w.sent[0]!), w.sent[0]);
    assert.equal(w.rows().post_trial_d0, "sent");
    assert.equal(w.tasks.length, 0, "nobody is asked to mark attendance");
  } finally {
    w.restore();
  }
});

test("kiosk scan, watcher has NOT run by class + 2 h → the no-show touch re-reads the record and stays silent; the chain is armed on the next pass", async () => {
  const w = world();
  try {
    w.airtable[REC] = "Asistió";
    w.at(w.hoyDue + 5 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 0);
    assert.equal(w.rows().no_show_hoy, "cancelled");
    await w.sync([REC]);
    assert.equal(w.rows().post_trial_d0, "scheduled");
    w.at(d0Due() + 5 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 1);
    assert.ok(!NO_SHOW_TEXT.test(w.sent[0]!), w.sent[0]);
  } finally {
    w.restore();
  }
});

test("the mark arrives LATE (class + 3 h, after 'no pudiste llegar' went out) → the rest of the no-show chain dies, post-trial takes over", async () => {
  const w = world();
  try {
    // 11:05 — Resultado empty, no evidence in the chat: the first touch goes (as today).
    w.at(w.hoyDue + 5 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 1);
    assert.ok(NO_SHOW_TEXT.test(w.sent[0]!), w.sent[0]);
    assert.equal(w.rows().no_show_d2, "scheduled");
    assert.equal(w.rows().no_show_d7, "scheduled");

    // 12:00 — reception taps the name in "Pruebas de hoy".
    w.airtable[REC] = "Asistió";
    w.at(TUE_9 + 3 * H);
    await w.sync([REC]);
    const r = w.rows();
    assert.equal(r.no_show_d2, "cancelled");
    assert.equal(r.no_show_d7, "cancelled");
    assert.equal(r.post_trial_d0, "scheduled");

    // Through the whole no-show calendar (d2, d7) nothing else from that chain.
    const before = w.sent.length;
    for (const days of [2, 7]) {
      w.at(cdmxToEpoch(2026, 11, 24 + days, 11, 5, 0));
      await w.tick();
    }
    assert.ok(w.sent.slice(before).every((b) => !NO_SHOW_TEXT.test(b)), JSON.stringify(w.sent.slice(before)));
    assert.ok(w.sent.length > before, "the post-trial touches went out instead");
  } finally {
    w.restore();
  }
});

test("the mark arrives the NEXT MORNING (attended, unmarked, chain held) → the same-evening message still goes, a day late, and no no-show touch ever does", async () => {
  const w = world({ lastInboundAt: TUE_9 - 2 * H });
  try {
    // The lead tapped «Ahí estaré» that morning: at class + 2 h the touch is HELD.
    w.raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES('wamid.in1', ?, 'in', 'Ahí estaré', ?)`).run(PHONE, TUE_9 - 2 * H);
    w.at(w.hoyDue + 5 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 0);
    assert.equal(w.tasks.length, 1, "staff are asked to mark attendance");

    // Wed 08:30 — "Asistió" lands (window still open: last inbound Tue 07:00).
    w.airtable[REC] = "Asistió";
    w.at(TUE_9 + DAY - 30 * MIN);
    await w.sync([REC]);
    assert.equal(w.rows().post_trial_d0, "scheduled");
    w.at(TUE_9 + DAY - 20 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 1, "attended and got nothing → now gets the post-trial message");
    assert.ok(!NO_SHOW_TEXT.test(w.sent[0]!), w.sent[0]);
    assert.ok(/ayer/i.test(w.sent[0]!), `day-aware wording: ${w.sent[0]}`);
  } finally {
    w.restore();
  }
});

test("duplicate Leads row: the kiosk marks the TWIN, the no-show chain points at the other row → still no no-show touch, and the attended chain survives", async () => {
  const w = world();
  try {
    // 08:50 — the scan marked the twin row; the chain's own record stays empty.
    w.airtable[TWIN] = "Asistió";
    w.at(TUE_9 - 10 * MIN);
    await w.sync([TWIN]);
    assert.equal(w.rows().post_trial_d0, "scheduled");
    assert.equal(w.kv(trialAttendedKey(PHONE, TUE_9)), TWIN);

    // The other row is re-synced with a touched date and its no-show row comes
    // back to life (rescheduleFollowup revives a cancelled row whose due_at moved).
    w.raw.prepare(`UPDATE followups SET status = 'scheduled' WHERE phone = ? AND kind = 'no_show_hoy'`).run(PHONE);
    w.at(w.hoyDue + 5 * MIN);
    await w.tick();
    assert.equal(w.sent.length, 0, "row REC is empty in Airtable, but the phone attended");
    const r = w.rows();
    assert.equal(r.no_show_hoy, "cancelled");
    assert.equal(r.post_trial_d0, "scheduled", "stopping the no-show row must not cancel the attended chain");
    assert.equal(r.post_trial_d3, "scheduled");
  } finally {
    w.restore();
  }
});

test("duplicate Leads row marked 'No asistió' by staff after the scan → ignored: no no-show chain, the attended chain stays", async () => {
  const w = world();
  try {
    w.airtable[TWIN] = "Asistió";
    w.at(TUE_9 - 10 * MIN);
    await w.sync([TWIN]);
    // 13:00 — the front desk sees the other row still empty and marks it.
    w.airtable[REC] = "No asistió";
    w.at(TUE_9 + 4 * H);
    await w.sync([REC]);
    const r = w.rows();
    assert.equal(r.post_trial_d3, "scheduled");
    assert.equal(r.no_show_hoy, "cancelled");
    assert.equal(r.no_show_d2, undefined);
    assert.equal(r.no_show_d7, undefined);
    assert.equal(w.kv(`resultado:${REC}`), "no_show", "acted on once, not re-read every pass");
    assert.ok(w.sent.every((b) => !NO_SHOW_TEXT.test(b)));
  } finally {
    w.restore();
  }
});

test("wrong tap corrected on the SAME row (Asistió → No asistió) → the no-show chain runs as always", async () => {
  const w = world();
  try {
    w.at(TUE_9 + 3 * H);
    await w.mark(REC, "Asistió");
    assert.equal(w.rows().post_trial_d3, "scheduled");
    w.airtable[REC] = "No asistió";
    w.at(TUE_9 + 3 * H + 30 * MIN);
    await w.mark(REC, "No asistió");
    const r = w.rows();
    assert.equal(r.post_trial_d3, "cancelled");
    assert.equal(r.no_show_d2, "scheduled");
    assert.equal(w.kv(trialAttendedKey(PHONE, TUE_9)), null);
    // The first touch was cancelled by the wrong "Asistió" (a cancelled row is
    // not revived, as before this change); the d2 touch still goes.
    w.at(cdmxToEpoch(2026, 11, 26, 11, 5, 0));
    await w.tick();
    // Two days later the 24 h window is closed: it goes as its template.
    assert.equal(w.sent.length, 1);
    assert.ok(/"no_show_d2_es"/.test(w.sent[0]!), w.sent[0]);
  } finally {
    w.restore();
  }
});
