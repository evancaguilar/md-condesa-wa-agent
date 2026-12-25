// Read-only audit key (src/routes/audit-api.ts): what it opens, and above all
// what it never opens.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUDIT_KEY_MIN_LENGTH,
  AUDIT_ROUTES,
  AUDIT_SANDBOX_SWITCH,
  auditAuthOk,
  auditKeyUsable,
  handleAuditApi,
  type AuditApiDeps,
} from "../src/routes/audit-api.js";
import { RELEASE_SWITCHES, switchValueOn } from "../src/services/switches.js";

const KEY = "k".repeat(40);
const NOW = 1_798_150_000;

function deps(over: Partial<AuditApiDeps> = {}): AuditApiDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    key: KEY,
    now: () => NOW,
    ping: () => ({ ok: true, rev: "abc" }),
    exportWindow: async (w) => (calls.push(`export:${w.since}-${w.until}`), { window: w, messages: [] }),
    opsLog: async (get) => (calls.push(`ops:${get("kind")}`), { rows: [], migrated: true }),
    switches: async () => (calls.push("switches"), []),
    priceReport: (phones) => (calls.push(`price:${phones}`), { assignments: [] }),
    sandboxOn: async () => false,
    sandboxClaim: async () => true,
    sandbox: async () => (calls.push("sandbox"), new Response(JSON.stringify({ reply: "hola" }), { status: 200 })),
    noteUse: async (path) => void calls.push(`use:${path}`),
    ...over,
  };
}

interface CallInit {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  /** undefined ⇒ the right key; null ⇒ no credential at all. */
  key?: string | null;
  header?: "bearer" | "x";
}
const call = (d: AuditApiDeps, path: string, init: CallInit = {}) => {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const key = init.key === undefined ? KEY : init.key;
  if (key !== null) {
    if (init.header === "x") headers["X-Audit-Key"] = key;
    else headers["Authorization"] = `Bearer ${key}`;
  }
  return handleAuditApi(new Request(`https://bot.test${path}`, { method: init.method ?? "GET", body: init.body, headers }), d);
};

test("audit key: unset or short ⇒ 503 for every path, even with a matching header", async () => {
  assert.equal(auditKeyUsable(undefined), false);
  assert.equal(auditKeyUsable(""), false);
  assert.equal(auditKeyUsable("x".repeat(AUDIT_KEY_MIN_LENGTH - 1)), false);
  assert.equal(auditKeyUsable("x".repeat(AUDIT_KEY_MIN_LENGTH)), true);
  for (const key of [undefined, "", "short-key"]) {
    const d = deps({ key });
    const res = await call(d, "/audit/api/export?since=1", { key: key ?? "" });
    assert.equal(res.status, 503);
    assert.deepEqual(d.calls, [], "nothing was read");
  }
});

test("audit key: wrong, missing or cookie-only credentials ⇒ 401 and nothing is read", async () => {
  assert.equal(auditAuthOk(KEY, `Bearer ${KEY}`, null), true);
  assert.equal(auditAuthOk(KEY, null, KEY), true);
  assert.equal(auditAuthOk(KEY, `Bearer ${KEY}x`, null), false);
  assert.equal(auditAuthOk(KEY, `Bearer ${KEY.slice(0, -1)}`, null), false);
  assert.equal(auditAuthOk(KEY, KEY, null), false, "no Bearer prefix");
  assert.equal(auditAuthOk(KEY, null, null), false);
  assert.equal(auditAuthOk(KEY, "Bearer ", ""), false);
  for (const key of [null, "wrong".repeat(8)]) {
    const d = deps();
    // An unknown path answers the same 401, so a caller without the key cannot map the surface.
    for (const path of ["/audit/api/export?since=1", "/audit/api/nope"]) {
      const res = await call(d, path, { key, headers: { cookie: "md_admin=whatever" } });
      assert.equal(res.status, 401);
    }
    assert.deepEqual(d.calls, []);
  }
});

test("audit key: the surface is exactly five reads and the sandbox", async () => {
  assert.deepEqual(
    AUDIT_ROUTES.map((r) => `${r.method} ${r.path}`),
    [
      "GET /audit/api/ping",
      "GET /audit/api/export",
      "GET /audit/api/ops-log",
      "GET /audit/api/switches",
      "GET /audit/api/experiments/price-first-ask",
      "POST /audit/api/sandbox",
    ],
  );
  const d = deps();
  assert.equal((await call(d, "/audit/api/ping")).status, 200);
  assert.equal((await call(d, "/audit/api/export?since=1798000000&until=1798100000")).status, 200);
  assert.equal((await call(d, "/audit/api/ops-log?kind=audit")).status, 200);
  assert.equal((await call(d, "/audit/api/switches", { header: "x" })).status, 200);
  assert.equal((await call(d, "/audit/api/experiments/price-first-ask?phones=5215500000001")).status, 200);
  assert.deepEqual(
    d.calls.filter((c) => !c.startsWith("use:")),
    ["export:1798000000-1798100000", "ops:audit", "switches", "price:5215500000001"],
  );
  // Every authorised call is noted (the implementation throttles the log line).
  assert.equal(d.calls.filter((c) => c.startsWith("use:")).length, 5);
});

test("audit key: no write verbs, no admin paths, no path tricks", async () => {
  const d = deps({ sandboxOn: async () => true });
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    for (const path of ["/audit/api/export?since=1", "/audit/api/switches", "/audit/api/ops-log", "/audit/api/ping"]) {
      assert.equal((await call(d, path, { method })).status, 405, `${method} ${path}`);
    }
  }
  assert.equal((await call(d, "/audit/api/sandbox", { method: "GET" })).status, 405);
  for (const path of [
    "/audit/api/",
    "/audit/api/switches/",
    "/audit/api/export/../switches",
    "/audit/api/blast/queue",
    "/audit/api/conversations",
    "/audit/api/kb",
    "/audit/api/users",
    "/audit/api/autosend",
  ]) {
    const res = await call(d, path);
    assert.ok(res.status === 404 || res.status === 200, path);
    if (res.status === 200) assert.equal(new URL(`https://bot.test${path}`).pathname, "/audit/api/switches", path);
  }
  assert.ok(!d.calls.includes("sandbox"));
});

test("audit key: export needs `since` and is clamped to 7 days", async () => {
  const d = deps();
  assert.equal((await call(d, "/audit/api/export")).status, 400);
  await call(d, `/audit/api/export?since=${NOW - 30 * 86400}&until=${NOW}`);
  assert.ok(d.calls.includes(`export:${NOW - 7 * 86400}-${NOW}`));
});

test("audit key: the sandbox answers only with its switch on and under the day cap", async () => {
  const sw = RELEASE_SWITCHES.find((s) => s.key === AUDIT_SANDBOX_SWITCH)!;
  assert.ok(sw, "listed, so the owner can flip it from the panel");
  assert.equal(sw.startsOff, true);
  assert.equal(switchValueOn(sw, null), false, "off until the owner turns it on");

  const body = { method: "POST", body: JSON.stringify({ messages: [{ role: "user", body: "hola" }] }) };
  const off = deps();
  assert.equal((await call(off, "/audit/api/sandbox", body)).status, 403);
  assert.ok(!off.calls.includes("sandbox"));

  const capped = deps({ sandboxOn: async () => true, sandboxClaim: async () => false });
  assert.equal((await call(capped, "/audit/api/sandbox", body)).status, 429);
  assert.ok(!capped.calls.includes("sandbox"));

  const on = deps({ sandboxOn: async () => true });
  const res = await call(on, "/audit/api/sandbox", body);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { reply: "hola" });
});
