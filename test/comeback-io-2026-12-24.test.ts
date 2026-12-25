// Comeback follow-up, end to end on SQLite (the schema the worker ships):
// the inbound hook arms the row, the cron sends it on its date (template when
// the 24 h window is closed), and a promised follow-up no longer vanishes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  armComebackFromInbound,
  backfillComebacks,
  processComeback,
  sendPromisedFallback,
  type ComebackSendDeps,
} from "../src/cron/comeback.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { getContact } from "../src/db/queries.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { Env, Followup } from "../src/types.js";

const PHONE = "5215500000001";
const at = (y: number, m: number, d: number, h = 0, mi = 0) => cdmxToEpoch(y, m, d, h, mi, 0);
const SAID = at(2026, 12, 10, 12); // Thu 10 Dec, noon
const JAN4 = at(2027, 1, 4, 10);

function sqliteDb(): { raw: DatabaseSync; db: D1Database } {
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
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return { raw, db: { prepare: make } as unknown as D1Database };
}

async function withClock<T>(now: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => now * 1000;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

let seq = 0;
function setup(status = "lead") {
  const { raw, db } = sqliteDb();
  raw
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, campaign_id, created_at, updated_at) VALUES(?, 'Ana', 'es', ?, NULL, ?, NULL, 0, 0)`,
    )
    .run(PHONE, status, SAID);
  const env = { DB: db } as unknown as Env;
  const say = (body: string, ts: number) =>
    raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, 'in', ?, ?)`).run(`c${++seq}`, PHONE, body, ts);
  const rows = (kind = "comeback") =>
    raw.prepare(`SELECT * FROM followups WHERE phone = ? AND kind = ? ORDER BY id`).all(PHONE, kind) as unknown as Followup[];
  return { raw, env, say, rows };
}

function deps(windowClosed: boolean, opts: { templateError?: string } = {}) {
  const texts: string[] = [];
  const templates: { name: string; lang: string; components: unknown }[] = [];
  const d: ComebackSendDeps = {
    async sendText(_e, _p, body) {
      if (windowClosed) throw new Error("window closed");
      texts.push(body);
      return "wamid";
    },
    async sendTemplate(_e, _p, name, lang, components) {
      if (opts.templateError) throw new Error(opts.templateError);
      templates.push({ name, lang, components });
      return "wamid";
    },
    isWindowClosed: () => windowClosed,
  };
  return { d, texts, templates };
}

test("'hasta enero' arms one comeback; a later date replaces it; the same date never doubles", async () => {
  const s = setup();
  const c = await getContact(s.env.DB, PHONE);
  assert.equal(await armComebackFromInbound(s.env, c, "Gracias, yo creo que hasta enero", SAID), JAN4);
  assert.equal(await armComebackFromInbound(s.env, c, "hasta enero", SAID + 60), JAN4);
  let rows = s.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "scheduled");
  assert.equal(rows[0]!.due_at, JAN4);
  assert.equal(rows[0]!.airtable_record_id, "cb:2027-01-04");
  assert.ok(rows[0]!.note?.startsWith("trial|"));
  // "mejor hasta febrero": the January row closes, February takes over.
  await armComebackFromInbound(s.env, c, "mejor hasta febrero", SAID + DAY);
  rows = s.rows();
  assert.deepEqual(rows.map((r) => r.status), ["cancelled", "scheduled"]);
  assert.equal(rows[1]!.airtable_record_id, "cb:2027-02-08");
});

test("nothing is armed for a student, a booked lead, a question, or with the switch off", async () => {
  const student = setup("student");
  assert.equal(await armComebackFromInbound(student.env, await getContact(student.env.DB, PHONE), "hasta enero", SAID), null);
  const booked = setup();
  booked.raw
    .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, 'same_day', ?, 'scheduled', 'rec1', 0)`)
    .run(PHONE, SAID + DAY);
  assert.equal(await armComebackFromInbound(booked.env, await getContact(booked.env.DB, PHONE), "hasta enero", SAID), null);
  const q = setup();
  assert.equal(await armComebackFromInbound(q.env, await getContact(q.env.DB, PHONE), "¿Tienen curso en enero?", SAID), null);
  const off = setup();
  off.raw.prepare(`INSERT INTO kv(key, value) VALUES('comeback_followups', '0')`).run();
  assert.equal(await armComebackFromInbound(off.env, await getContact(off.env.DB, PHONE), "hasta enero", SAID), null);
  for (const s of [student, booked, q, off]) assert.equal(s.rows().length, 0);
});

test("on its date, window closed: the template goes out with the first name", async () => {
  const s = setup();
  const c = await getContact(s.env.DB, PHONE);
  await armComebackFromInbound(s.env, c, "hasta enero", SAID);
  const { d, texts, templates } = deps(true);
  const now = JAN4 + 120;
  const res = await withClock(now, () => processComeback(s.env, s.rows()[0]!, c, now, d));
  assert.deepEqual(res, { outcome: "sent", via: "template", variant: "trial" });
  assert.equal(texts.length, 0);
  assert.equal(templates.length, 1);
  assert.equal(templates[0]!.name, "comeback_trial_es");
  assert.match(JSON.stringify(templates[0]!.components), /"text":"Ana"/);
});

test("on its date, window open: the same words as free text", async () => {
  const s = setup();
  const c = await getContact(s.env.DB, PHONE);
  await armComebackFromInbound(s.env, c, "hasta enero", SAID);
  const { d, texts, templates } = deps(false);
  const now = JAN4 + 120;
  const res = await withClock(now, () => processComeback(s.env, s.rows()[0]!, c, now, d));
  assert.equal(res.outcome, "sent");
  assert.equal(templates.length, 0);
  assert.match(texts[0]!, /^¡Hola Ana! 👋 .*clase de prueba gratis/);
});

test("the gate still holds at send time: booked since, switch off, template not approved yet", async () => {
  const s = setup();
  const c = await getContact(s.env.DB, PHONE);
  await armComebackFromInbound(s.env, c, "hasta enero", SAID);
  const row = s.rows()[0]!;
  const now = JAN4 + 120;
  // Not approved at Meta yet (132001): reported as missing, nothing claimed as sent.
  const missing = deps(true, { templateError: "WA send failed (400) [132001]: template name does not exist" });
  const r1 = await withClock(now, () => processComeback(s.env, row, c, now, missing.d));
  assert.equal(r1.outcome, "template_missing");
  if (r1.outcome === "template_missing") {
    assert.equal(r1.missing, true);
    assert.equal(r1.template, "comeback_trial_es");
  }
  // Booked a class in the meantime.
  s.raw
    .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, 'same_day', ?, 'scheduled', 'rec1', 0)`)
    .run(PHONE, now + DAY);
  const ok = deps(true);
  assert.deepEqual(await withClock(now, () => processComeback(s.env, row, c, now, ok.d)), { outcome: "cancelled", reason: "booking_live" });
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES('comeback_followups', '0')`).run();
  assert.deepEqual(await withClock(now, () => processComeback(s.env, row, c, now, ok.d)), { outcome: "cancelled", reason: "switch_off" });
  assert.equal(ok.templates.length, 0);
});

test("a promised follow-up with the window closed gets the template, not silence", async () => {
  const s = setup();
  const c = await getContact(s.env.DB, PHONE);
  const { d, templates, texts } = deps(true);
  const now = JAN4;
  const res = await withClock(now, () => sendPromisedFallback(s.env, c, now, d));
  assert.deepEqual(res, { outcome: "sent", via: "template", variant: "trial" });
  assert.equal(templates[0]!.name, "comeback_trial_es");
  assert.equal(texts.length, 0, "the free-form try already failed in the caller");
  // The comeback already went out three days ago: the promise is kept, not repeated.
  const cov = setup();
  cov.raw
    .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, 'comeback', ?, 'sent', 'cb:2027-01-01', 0)`)
    .run(PHONE, now - 3 * DAY);
  const r3 = await withClock(now, async () => sendPromisedFallback(cov.env, await getContact(cov.env.DB, PHONE), now, d));
  assert.deepEqual(r3, { outcome: "cancelled", reason: "covered" });
  assert.equal(templates.length, 1);
  // A student is not chased.
  const st = setup("student");
  const r2 = await withClock(now, async () => sendPromisedFallback(st.env, await getContact(st.env.DB, PHONE), now, d));
  assert.deepEqual(r2, { outcome: "cancelled", reason: "not_lead" });
  assert.equal(templates.length, 1);
});

test("backfill: a dry run lists (last four digits only) and writes nothing; write arms", async () => {
  const s = setup();
  s.say("Gracias, hasta enero", SAID);
  s.say("¿Tienen curso en enero?", SAID + 60);
  const now = at(2026, 12, 24, 14);
  const dry = await backfillComebacks(s.env, { days: 30, write: false, now });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.candidates.length, 1);
  assert.deepEqual(dry.candidates[0], { phone: "…0001", said: "Gracias, hasta enero", date: "2027-01-04", variant: "trial" });
  assert.ok(!JSON.stringify(dry).includes(PHONE));
  assert.equal(s.rows().length, 0);
  const wet = await backfillComebacks(s.env, { days: 30, write: true, now });
  assert.equal(wet.armed, 1);
  assert.equal(s.rows()[0]!.due_at, JAN4);
  // A second pass finds it already armed.
  const again = await backfillComebacks(s.env, { days: 30, write: true, now });
  assert.equal(again.armed, 0);
  assert.equal(again.skipped.alreadyArmed, 1);
});
