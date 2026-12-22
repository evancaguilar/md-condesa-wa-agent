// Online sign-ups (2026-12-21): POST /api/enrolment/online stores kv
// `online_enrol:<recordId>` just before the website marks the lead
// "Se inscribió"; processResult's enrolled branch treats a marker ≤ 48 h old as
// a fresh enrolment (welcome + kit) even with no trial date or an old one.
//
//  1. body validation + route (auth, method, size, errors, marker write);
//  2. the pure freshness decision;
//  3. processResult: enrolled, no trial date → welcome only with a fresh marker.
// Neutral fixtures; fake D1.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ONLINE_ENROL_FRESH_SEC,
  ONLINE_ENROL_SWITCH,
  enrolledReactionFresh,
  guideLinkFor,
  loadOnlineEnrol,
  onlineEnrolKey,
  onlineMarkerFresh,
  parseOnlineEnrolBody,
  recordOnlineEnrol,
  type OnlineEnrolInput,
} from "../src/services/online-enrol.js";
import { ONLINE_ENROL_PATH, handleOnlineEnrol, type OnlineEnrolRouteDeps } from "../src/routes/online-enrol.js";
import { RESULT_ENROLLED_MAX_AGE, processResult } from "../src/cron/followups.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import type { Contact, Env } from "../src/types.js";

const SECRET = "test-online-enrol-secret";
const REC = "recAbCdEfGhIjKlMn";
const REF = "INS-0A1B2C3D4E";
const PHONE = "5215500000001";
const DAY = 86400;
const NOW = 1_800_000_000;

// ---- tiny scriptable fake D1 ----

type Handler = (sql: string, binds: unknown[]) => { first?: unknown; all?: unknown[]; changes?: number };

function fakeDb(handler: Handler): { db: D1Database; calls: { sql: string; binds: unknown[] }[] } {
  const calls: { sql: string; binds: unknown[] }[] = [];
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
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
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  return { db: { prepare: make } as unknown as D1Database, calls };
}

// ---- 1. validation + route ----

test("body: recordId and ref must match their shapes; unknown fields ignored", () => {
  assert.deepEqual(parseOnlineEnrolBody({ recordId: REC, ref: REF, extra: 1 }), {
    ok: true,
    value: { recordId: REC, ref: REF },
  });
  assert.deepEqual(parseOnlineEnrolBody(null), { ok: false, error: "bad_body" });
  assert.deepEqual(parseOnlineEnrolBody([REC]), { ok: false, error: "bad_body" });
  assert.deepEqual(parseOnlineEnrolBody({ ref: REF }), { ok: false, error: "recordId" });
  assert.deepEqual(parseOnlineEnrolBody({ recordId: "recShort", ref: REF }), { ok: false, error: "recordId" });
  assert.deepEqual(parseOnlineEnrolBody({ recordId: `${REC}x`, ref: REF }), { ok: false, error: "recordId" });
  assert.deepEqual(parseOnlineEnrolBody({ recordId: REC }), { ok: false, error: "ref" });
  assert.deepEqual(parseOnlineEnrolBody({ recordId: REC, ref: "INS-0a1b2c3d4e" }), { ok: false, error: "ref" });
  assert.deepEqual(parseOnlineEnrolBody({ recordId: REC, ref: "INS-0A1B2C3D4" }), { ok: false, error: "ref" });
});

function req(b: unknown, auth: string | null = `Bearer ${SECRET}`, method = "POST"): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth !== null) headers.Authorization = auth;
  return new Request(`https://bot.example${ONLINE_ENROL_PATH}`, {
    method,
    headers,
    body: method === "GET" ? undefined : typeof b === "string" ? b : JSON.stringify(b),
  });
}

function routeDeps(over: Partial<OnlineEnrolRouteDeps> = {}) {
  const recorded: OnlineEnrolInput[] = [];
  const deps: OnlineEnrolRouteDeps = {
    secret: SECRET,
    async record(input) {
      recorded.push(input);
    },
    ...over,
  };
  return { deps, recorded };
}

async function call(r: Request, deps: OnlineEnrolRouteDeps): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await handleOnlineEnrol(r, deps);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("route: method, secret unset, auth, size, json and body errors", async () => {
  const good = { recordId: REC, ref: REF };
  let { deps, recorded } = routeDeps();
  assert.equal((await call(req(null, `Bearer ${SECRET}`, "GET"), deps)).status, 405);
  assert.deepEqual(await call(req(good), routeDeps({ secret: undefined }).deps), {
    status: 503,
    body: { ok: false, error: "not_configured" },
  });
  assert.deepEqual(await call(req(good, null), deps), { status: 401, body: { ok: false, error: "unauthorized" } });
  assert.equal((await call(req(good, "Bearer wrong"), deps)).status, 401);
  assert.equal((await call(req(good, SECRET), deps)).status, 401, "Bearer prefix required");
  assert.deepEqual(await call(req("x".repeat(8 * 1024 + 1)), deps), { status: 413, body: { ok: false, error: "too_large" } });
  assert.deepEqual(await call(req("{nope"), deps), { status: 400, body: { ok: false, error: "bad_json" } });
  assert.deepEqual(await call(req("[]"), deps), { status: 400, body: { ok: false, error: "bad_body" } });
  assert.deepEqual(await call(req({ recordId: "x", ref: REF }), deps), { status: 400, body: { ok: false, error: "recordId" } });
  assert.deepEqual(await call(req({ recordId: REC, ref: "x" }), deps), { status: 400, body: { ok: false, error: "ref" } });
  assert.equal(recorded.length, 0, "nothing recorded on any error");

  assert.deepEqual(await call(req(good), deps), { status: 200, body: { ok: true } });
  assert.deepEqual(recorded, [good]);

  ({ deps } = routeDeps({
    async record() {
      throw new Error("D1 down");
    },
  }));
  assert.deepEqual(await call(req(good), deps), { status: 500, body: { ok: false, error: "server" } });
});

test("recordOnlineEnrol: writes online_enrol:<recordId> = epoch seconds (upsert, idempotent)", async () => {
  const kv = new Map<string, string>();
  const { db } = fakeDb((sql, binds) => {
    if (/INSERT INTO kv/.test(sql)) kv.set(String(binds[0]), String(binds[1]));
    return {};
  });
  await recordOnlineEnrol(db, { recordId: REC, ref: REF }, NOW);
  await recordOnlineEnrol(db, { recordId: REC, ref: REF }, NOW + 60);
  assert.equal(onlineEnrolKey(REC), `online_enrol:${REC}`);
  assert.deepEqual([...kv.entries()], [[`online_enrol:${REC}`, String(NOW + 60)]]);
});

test("switch is listed in /admin/api/switches", () => {
  assert.equal(ONLINE_ENROL_SWITCH, "online_enrol_welcome");
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === ONLINE_ENROL_SWITCH));
});

// ---- 2. freshness decision ----

const base = { maxAgeSec: RESULT_ENROLLED_MAX_AGE, dayBeforeSec: DAY, now: NOW, switchOn: true };

test("freshness: a trial inside the window sends as before, marker or not", () => {
  assert.equal(enrolledReactionFresh({ ...base, ageSec: 3 * DAY, marker: null }), true);
  assert.equal(enrolledReactionFresh({ ...base, ageSec: 3 * DAY, marker: null, switchOn: false }), true);
  assert.equal(enrolledReactionFresh({ ...base, ageSec: -DAY, marker: null }), true);
});

test("freshness: no trial date or an old trial → only a marker ≤ 48 h old makes it fresh", () => {
  for (const ageSec of [NaN, 30 * DAY, -2 * DAY]) {
    assert.equal(enrolledReactionFresh({ ...base, ageSec, marker: String(NOW - 3600) }), true, `fresh marker, age ${ageSec}`);
    assert.equal(enrolledReactionFresh({ ...base, ageSec, marker: String(NOW - ONLINE_ENROL_FRESH_SEC) }), true, "exactly 48 h");
    assert.equal(enrolledReactionFresh({ ...base, ageSec, marker: String(NOW - ONLINE_ENROL_FRESH_SEC - 1) }), false, "stale > 48 h");
    assert.equal(enrolledReactionFresh({ ...base, ageSec, marker: null }), false, "no marker");
    assert.equal(enrolledReactionFresh({ ...base, ageSec, marker: String(NOW), switchOn: false }), false, "switch off");
  }
});

test("freshness: garbage or far-future markers are not fresh", () => {
  assert.equal(onlineMarkerFresh("yes", NOW), false);
  assert.equal(onlineMarkerFresh("", NOW), false);
  assert.equal(onlineMarkerFresh(String(NOW + 120), NOW), true, "small clock skew tolerated");
  assert.equal(onlineMarkerFresh(String(NOW + 3600), NOW), false);
});

test("loadOnlineEnrol: switch off skips the marker; a kv failure returns no marker instead of throwing", async () => {
  let { db } = fakeDb((sql, binds) => {
    if (/SELECT value FROM kv/.test(sql) && binds[0] === ONLINE_ENROL_SWITCH) return { first: { value: "0" } };
    if (/SELECT value FROM kv/.test(sql)) return { first: { value: String(NOW) } };
    return {};
  });
  assert.deepEqual(await loadOnlineEnrol(db, REC), { marker: null, switchOn: false });
  ({ db } = fakeDb((sql) => {
    if (/SELECT value FROM kv/.test(sql)) throw new Error("D1 overloaded");
    return {};
  }));
  assert.deepEqual(await loadOnlineEnrol(db, REC), { marker: null, switchOn: false });
});

// ---- 3. processResult ----

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: null,
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: Math.floor(Date.now() / 1000),
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}

const slack = { async postNote() {}, async postAttendanceCheck() {} };

async function enrolNoTrialDate(marker: string | null, c: Contact = contact()) {
  const sends: string[] = [];
  const bodies: string[] = [];
  (globalThis as { fetch: unknown }).fetch = async (url: unknown, init?: { body?: unknown }) => {
    sends.push(String(url));
    if (/graph\.facebook\.com/.test(String(url))) bodies.push(String(init?.body ?? ""));
    return {
      ok: true,
      status: 200,
      async json() {
        return { messages: [{ id: `wamid.${Math.random()}` }] };
      },
      async text() {
        return "";
      },
    };
  };
  let resultMark: string | null = null;
  let student = false;
  const { db } = fakeDb((sql, binds) => {
    if (/SELECT value FROM kv/.test(sql)) {
      if (binds[0] === onlineEnrolKey(REC)) return { first: marker === null ? null : { value: marker } };
      return { first: null };
    }
    if (/INSERT INTO kv/.test(sql) && binds[0] === `resultado:${REC}`) resultMark = String(binds[1]);
    if (sql.startsWith("UPDATE contacts SET status") && binds[1] === "student") student = true;
    if (sql.includes("SELECT * FROM contacts")) return { first: c };
    return {};
  });
  const env = { DB: db, AIRTABLE_BASE_ID: "appTest", AIRTABLE_TRIALS_TABLE: "Trials" } as unknown as Env;
  const out = await processResult(env, { slack }, REC, PHONE, "Se inscribió", "Ana", null);
  const waSends = sends.filter((u) => /graph\.facebook\.com/.test(u) && /messages/.test(u));
  return { out, waSends, bodies, resultMark, student };
}

test("processResult: enrolled with NO trial date and a fresh online marker → welcome sent", async () => {
  const now = Math.floor(Date.now() / 1000);
  const r = await enrolNoTrialDate(String(now - 600));
  assert.equal(r.out, "sent");
  assert.ok(r.waSends.length >= 1, "the welcome went out");
  assert.equal(r.resultMark, "enrolled");
  assert.equal(r.student, true);
});

test("processResult: enrolled with NO trial date and no marker → silent (today's behaviour)", async () => {
  const r = await enrolNoTrialDate(null);
  assert.equal(r.out, "skipped");
  assert.equal(r.waSends.length, 0);
  assert.equal(r.resultMark, "enrolled");
  assert.equal(r.student, true);
});

test("processResult: a stale marker (> 48 h) stays silent; opt-out still wins over a fresh one", async () => {
  const now = Math.floor(Date.now() / 1000);
  let r = await enrolNoTrialDate(String(now - ONLINE_ENROL_FRESH_SEC - 600));
  assert.equal(r.out, "skipped");
  assert.equal(r.waSends.length, 0);
  r = await enrolNoTrialDate(String(now), contact({ status: "opted_out" }));
  assert.equal(r.out, "skipped");
  assert.equal(r.waSends.length, 0);
  assert.equal(r.student, false, "opted_out is never overwritten");
});

test("guideLinkFor: only a fresh online payment marks the guide link as already seen", () => {
  const base = "https://mdcondesa.com/bienvenida/";
  assert.equal(guideLinkFor(base, false), base, "front-desk enrolment: plain link, the page celebrates");
  assert.equal(guideLinkFor(base, true), "https://mdcondesa.com/bienvenida/?visto=1");
  assert.equal(
    guideLinkFor("https://mdcondesa.com/bienvenida/?utm_source=whatsapp&utm_content=123", true),
    "https://mdcondesa.com/bienvenida/?utm_source=whatsapp&utm_content=123&visto=1",
  );
  assert.equal(guideLinkFor("", true), "");
  assert.equal(guideLinkFor("no es una liga", true), "no es una liga");
});

test("processResult: the welcome after a website payment carries visto=1 in the guide link", async () => {
  const r = await enrolNoTrialDate(String(Math.floor(Date.now() / 1000)));
  assert.ok(r.waSends.length >= 1);
  assert.ok(
    r.bodies.some((b) => b.includes("bienvenida/?visto=1")),
    "online sign-up: the page must not replay the celebration",
  );
});
