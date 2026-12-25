// «Fuente web» (2026-12-21): the site's WhatsApp prefill carries a code for
// EVERY visitor; POST /g stores where they first came from under it, inbound
// swaps the code for the source and lead-sync writes it only if empty.
// Pure rules, then /g and the Airtable writes on real in-memory SQLite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  cleanWebSource,
  googleRefKey,
  parseGoogleClickBeacon,
  parseStoredGoogleClick,
  parseStoredWebSource,
  webSourceKey,
  googleClickKey,
} from "../src/services/google-click.js";
import { GREF_SRC_DAILY_CAP, gcGoogleRefs, handleGoogleClickBeacon } from "../src/routes/google-click.js";
import { syncLead, syncWebSource } from "../src/services/lead-sync.js";
import { cdmxDateStr } from "../src/cron/time.js";
import type { Env } from "../src/types.js";

const NOW = Math.floor(Date.now() / 1000);
const SRC = "Google Maps · llegó a /mma/ · 2026-12-21";
const PHONE = "5215500000001";
const CODE = "K7M2QX";

// ---- pure ----

test("cleanWebSource: one line, no control characters or tags, at most 100; junk → null", () => {
  assert.equal(cleanWebSource(SRC), SRC);
  assert.equal(cleanWebSource("  a\n\tb\u0000 <b>c\u2028 "), "a b b c");
  assert.equal(cleanWebSource("ñ".repeat(300))!.length, 100);
  for (const v of [null, undefined, 5, {}, "", " \n ", "<>"]) assert.equal(cleanWebSource(v), null);
});

test("beacon: src alone, src + click, and a bad click is never saved as a source", () => {
  const p = (o: Record<string, unknown>) => parseGoogleClickBeacon(JSON.stringify({ code: CODE, ts: NOW * 1000, ...o }), NOW);
  assert.deepEqual(p({ src: SRC }), { code: CODE, click: null, src: SRC, ts: NOW });
  assert.deepEqual(p({ kind: "gclid", id: "TEST123", src: SRC }), {
    code: CODE, click: { kind: "gclid", id: "TEST123", ts: NOW }, src: SRC, ts: NOW,
  });
  assert.equal(p({}), null);
  assert.equal(p({ src: "  " }), null);
  assert.equal(p({ src: SRC, kind: "gclid" }), null);
  assert.equal(p({ src: SRC, kind: "gclid", id: "bad id" }), null);
  assert.equal(p({ src: SRC, ts: (NOW - 91 * 86400) * 1000 }), null);
  assert.equal(p({ src: SRC, code: "[CURSOS]" }), null);
  assert.equal(p({ src: SRC, code: "[RED]" }), null);
});

test("stored value: a source-only row is not a Google click", () => {
  const only = JSON.stringify({ ts: NOW, src: SRC });
  assert.equal(parseStoredGoogleClick(only), null);
  assert.equal(parseStoredWebSource(only), SRC);
  for (const v of [null, "", "{nope", "null", JSON.stringify({ kind: "gclid", id: "TEST123", ts: NOW })]) {
    assert.equal(parseStoredWebSource(v), null);
  }
});

// ---- real SQLite ----

function openDb(): { raw: DatabaseSync; env: Env; kv: (k: string) => string | null } {
  const raw = new DatabaseSync(":memory:");
  const schema = readFileSync("src/db/schema.sql", "utf8").split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
  for (const s of schema.split(";").map((x) => x.trim()).filter(Boolean)) raw.exec(s);
  const make = (sql: string): D1PreparedStatement => {
    let binds: never[] = [];
    const stmt = {
      bind(...v: never[]) { binds = v; return stmt; },
      async first() { return raw.prepare(sql).get(...binds) ?? null; },
      async run() { return { results: [], meta: { changes: Number(raw.prepare(sql).run(...binds).changes) } }; },
      async all() { return { results: raw.prepare(sql).all(...binds), meta: {} }; },
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  const db = {
    prepare: make,
    batch: async (stmts: D1PreparedStatement[]) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database;
  const env = { DB: db, AIRTABLE_BASE_ID: "appTEST", AIRTABLE_PAT: "pat", AIRTABLE_TRIALS_TABLE: "Leads" } as unknown as Env;
  const kv = (k: string): string | null =>
    (raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(k) as { value: string } | undefined)?.value ?? null;
  return { raw, env, kv };
}

const send = (env: Env, body: Record<string, unknown>) =>
  handleGoogleClickBeacon(new Request("https://w.example/g", { method: "POST", body: JSON.stringify({ code: CODE, ts: NOW * 1000, ...body }) }), env);

test("/g: stores a source without a click; its cap is separate from the ad clicks'", async () => {
  const { raw, env, kv } = openDb();
  assert.equal((await send(env, { src: SRC })).status, 204);
  assert.deepEqual(JSON.parse(kv(googleRefKey(CODE))!), { ts: NOW, src: SRC });
  await send(env, { src: "Otra" });
  assert.equal(parseStoredWebSource(kv(googleRefKey(CODE))), SRC, "write-once");
  const day = cdmxDateStr(NOW);
  assert.equal(kv(`gref_day:${day}`), null);
  raw.prepare(`UPDATE kv SET value = ? WHERE key = ?`).run(String(GREF_SRC_DAILY_CAP), `gref_src_day:${day}`);
  await send(env, { code: "ABCDEF", src: SRC });
  assert.equal(kv(googleRefKey("ABCDEF")), null);
  await send(env, { code: "ABCDEF", kind: "gclid", id: "TEST123", src: SRC });
  assert.deepEqual(JSON.parse(kv(googleRefKey("ABCDEF"))!), { kind: "gclid", id: "TEST123", ts: NOW, src: SRC });
});

test("/g: a click saved by an older page gains its source once, only from the same click", async () => {
  const { env, kv } = openDb();
  await send(env, { kind: "gclid", id: "TEST123" });
  await send(env, { src: SRC });
  await send(env, { kind: "gclid", id: "OTHER123", src: SRC });
  assert.equal(parseStoredWebSource(kv(googleRefKey(CODE))), null);
  await send(env, { kind: "gclid", id: "TEST123", src: SRC });
  await send(env, { kind: "gclid", id: "TEST123", src: "Otra" });
  assert.deepEqual(JSON.parse(kv(googleRefKey(CODE))!), { kind: "gclid", id: "TEST123", ts: NOW, src: SRC });
});

test("gcGoogleRefs: expires source-only codes and both day counters", async () => {
  const { raw, env, kv } = openDb();
  const put = (k: string, v: string) => raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?)`).run(k, v);
  put("gref:AAAAAA", JSON.stringify({ ts: NOW - 91 * 86400, src: SRC }));
  put("gref:BBBBBB", JSON.stringify({ ts: NOW, src: SRC }));
  put("gref_day:2020-01-01", "1");
  put("gref_src_day:2020-01-01", "1");
  put(`gref_src_day:${cdmxDateStr(NOW)}`, "1");
  await gcGoogleRefs(env.DB, NOW);
  assert.deepEqual(["gref:AAAAAA", "gref_day:2020-01-01", "gref_src_day:2020-01-01"].map(kv), [null, null, null]);
  assert.ok(kv("gref:BBBBBB") && kv(`gref_src_day:${cdmxDateStr(NOW)}`));
});

// ---- Airtable ----

/** Runs `sync` for a contact whose message carried SRC (and maybe a click); returns the writes. */
async function writesOf(
  sync: (env: Env) => Promise<void>,
  o: { lead: Record<string, unknown> | null; src?: string; click?: boolean; refuse?: boolean },
): Promise<{ writes: { method: string; fields: Record<string, unknown> }[]; leadId: string | null }> {
  const { raw, env } = openDb();
  raw.prepare(`INSERT INTO contacts(phone, name, lang, status, created_at, updated_at) VALUES(?, 'Ana', 'es', 'lead', 1, 1)`).run(PHONE);
  const put = (k: string, v: string) => raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?)`).run(k, v);
  if (o.src) put(webSourceKey(PHONE), o.src);
  if (o.click) put(googleClickKey(PHONE), JSON.stringify({ kind: "gclid", id: "TEST123", ts: NOW }));
  const writes: { method: string; fields: Record<string, unknown> }[] = [];
  const real = globalThis.fetch;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(input).includes("api.airtable.com"), String(input));
    if (init?.method === "PATCH" || init?.method === "POST") {
      const { fields } = JSON.parse(String(init.body)) as { fields: Record<string, unknown> };
      writes.push({ method: init.method, fields });
      if (o.refuse && "Fuente web" in fields) {
        return json({ error: { type: "UNKNOWN_FIELD_NAME", message: 'Unknown field name: "Fuente web"' } }, 422);
      }
      return json({ id: "recLEAD", fields: { ...(o.lead ?? {}), ...fields } });
    }
    return json({ records: o.lead ? [{ id: "recLEAD", fields: o.lead }] : [] });
  }) as typeof fetch;
  try {
    await sync(env);
  } finally {
    globalThis.fetch = real;
  }
  const c = raw.prepare(`SELECT airtable_lead_id AS id FROM contacts WHERE phone = ?`).get(PHONE) as { id: string | null };
  return { writes, leadId: c.id };
}

const created = (env: Env) => syncLead(env, PHONE, "lead_created");
const known = (env: Env) => syncWebSource(env, PHONE);
const PATCHED = { method: "PATCH", fields: { "Fuente web": SRC } };

test("new lead: created as before, then «Fuente web» in its own PATCH; a Google click keeps its columns", async () => {
  const a = await writesOf(created, { lead: null, src: SRC, click: true });
  assert.equal(a.writes[0]!.method, "POST");
  assert.equal(a.writes[0]!.fields["gclid"], "TEST123");
  assert.deepEqual(a.writes.slice(1), [PATCHED]);
  assert.equal((await writesOf(created, { lead: null })).writes.length, 1, "no source → no extra write");
});

test("known lead: filled when empty, never overwritten, no row → nothing", async () => {
  assert.deepEqual((await writesOf(known, { lead: {}, src: SRC })).writes, [PATCHED]);
  assert.deepEqual((await writesOf(known, { lead: { "Fuente web": "Instagram" }, src: SRC })).writes, []);
  assert.deepEqual((await writesOf(known, { lead: null, src: SRC })).writes, []);
  const synced = await writesOf(created, { lead: { "Fuente web": "Instagram" }, src: SRC });
  assert.ok(synced.writes.every((w) => !("Fuente web" in w.fields)));
});

test("Airtable refuses the column → the lead is still created and linked, nothing throws", async () => {
  const r = await writesOf(created, { lead: null, src: SRC, refuse: true });
  assert.equal(r.leadId, "recLEAD");
  assert.equal(r.writes[0]!.method, "POST");
});
