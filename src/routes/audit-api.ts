// Read-only audit key (2026-12-24, docs/audit-key.md).
//
// A review session in the cloud can reach this Worker, but every data route
// under /admin/api/ needs the owner's cookie session, so each review had to go
// through the owner's own browser. This is a second, much narrower door: a long
// random key (Cloudflare secret AUDIT_READ_KEY) that opens a FIXED list of read
// routes and nothing else.
//
//   GET  /audit/api/ping                                   {ok, rev}
//   GET  /audit/api/export?since=<epoch>&until=<epoch>     = /admin/api/export (≤ 7 days per call)
//   GET  /audit/api/ops-log?kind=&level=&from=&to=&limit=  = /admin/api/ops-log (nightly audits: kind=audit)
//   GET  /audit/api/switches                               = GET /admin/api/switches
//   GET  /audit/api/experiments/price-first-ask?phones=    = the owner read of the A/B arms
//   POST /audit/api/sandbox                                = /admin/api/sandbox (real brain, deployed KB,
//        zero side effects). ONLY while the kv switch `audit_key_sandbox` is "1"
//        (it starts off: each call spends brain tokens) and under a daily cap.
//
//   Authorization: Bearer <AUDIT_READ_KEY>      (or  X-Audit-Key: <AUDIT_READ_KEY>)
//
//   401 {error:"unauthorized"}     404 unknown path     405 wrong method
//   403 {error:"sandbox_off"}      429 {error:"sandbox_cap"}
//   503 {error:"not_configured"}   — key unset or shorter than 32 characters (fail closed)
//
// What it can never do: nothing here writes a lead-facing row, sends a message
// or flips a setting, and the key is not accepted under /admin/api/ (that
// dispatcher only knows cookies). The two writes are bookkeeping in kv: one
// "the key was used" line in the ops log per hour, and the sandbox day counter.
// Handler deps are injected (tests).

import type { Env } from "../types.js";
import { timingSafeEqual } from "./admin-auth.js";
import { CLIENT } from "../client.gen.js";
import { kvClaimIfAbsentOrOlder, kvIncrementIfBelow } from "../db/queries.js";
import { clampExportWindow, exportWindow, type ExportWindow } from "../db/export.js";
import { listOpsLog, parseOpsLogParams, writeOpsLog, OPS_KINDS, OPS_LEVELS } from "../services/ops-log.js";
import { loadSwitchStates, switchOn } from "../services/switches.js";
import { priceExperimentReport } from "../services/price-experiment.js";
import { cdmxDateStr } from "../cron/time.js";

export const AUDIT_API_PREFIX = "/audit/api/";
/** Shorter than this is treated as "not set": a guessable key must not open chats. */
export const AUDIT_KEY_MIN_LENGTH = 32;
/** Sandbox turns per CDMX day through the key (each one is a real brain call). */
export const AUDIT_SANDBOX_DAILY_CAP = 80;
export const AUDIT_SANDBOX_SWITCH = "audit_key_sandbox";

export interface AuditApiDeps {
  /** env.AUDIT_READ_KEY */
  key: string | undefined;
  now(): number;
  ping(): unknown;
  exportWindow(w: ExportWindow): Promise<unknown>;
  opsLog(get: (k: string) => string | null, now: number): Promise<unknown>;
  switches(): Promise<unknown>;
  priceReport(phones: string, cdmxDate: string): unknown;
  /** kv switch `audit_key_sandbox` (starts off). */
  sandboxOn(): Promise<boolean>;
  /** Counts one sandbox call for `cdmxDate`; false once the day's cap is spent. */
  sandboxClaim(cdmxDate: string): Promise<boolean>;
  sandbox(req: Request): Promise<Response>;
  /** Bookkeeping: "the key was used" (throttled by the implementation). Never throws. */
  noteUse(path: string, now: number): Promise<void>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Pure. A key is usable only when it is long enough to be unguessable. */
export function auditKeyUsable(key: string | undefined): key is string {
  return typeof key === "string" && key.trim().length >= AUDIT_KEY_MIN_LENGTH;
}

/** Pure. Constant-time check of `Authorization: Bearer …` or `X-Audit-Key: …`. */
export function auditAuthOk(key: string | undefined, authorization: string | null, xAuditKey: string | null): boolean {
  if (!auditKeyUsable(key)) return false;
  const a = authorization ?? "";
  const got = (a.startsWith("Bearer ") ? a.slice(7) : (xAuditKey ?? "")).trim();
  if (!got) return false;
  const enc = new TextEncoder();
  return timingSafeEqual(enc.encode(got), enc.encode(key.trim()));
}

/** The whole surface, so a test can assert nothing else exists. */
export const AUDIT_ROUTES: readonly { method: "GET" | "POST"; path: string }[] = [
  { method: "GET", path: "/audit/api/ping" },
  { method: "GET", path: "/audit/api/export" },
  { method: "GET", path: "/audit/api/ops-log" },
  { method: "GET", path: "/audit/api/switches" },
  { method: "GET", path: "/audit/api/experiments/price-first-ask" },
  { method: "POST", path: "/audit/api/sandbox" },
];

export async function handleAuditApi(req: Request, deps: AuditApiDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const route = AUDIT_ROUTES.find((r) => r.path === path);
  // Auth before anything else, so an unauthenticated caller learns nothing
  // about which paths exist.
  if (!auditKeyUsable(deps.key)) return json({ error: "not_configured" }, 503);
  if (!auditAuthOk(deps.key, req.headers.get("Authorization"), req.headers.get("X-Audit-Key"))) {
    return json({ error: "unauthorized" }, 401);
  }
  if (!route) return json({ error: "not_found" }, 404);
  if (req.method !== route.method) return json({ error: "method_not_allowed" }, 405);

  const now = deps.now();
  await deps.noteUse(path, now);

  switch (path) {
    case "/audit/api/ping":
      return json(deps.ping());
    case "/audit/api/export": {
      const w = clampExportWindow(url.searchParams.get("since"), url.searchParams.get("until"), now);
      if (!w) return json({ error: "since (epoch seconds) is required" }, 400);
      return json(await deps.exportWindow(w));
    }
    case "/audit/api/ops-log":
      return json(await deps.opsLog((k) => url.searchParams.get(k), now));
    case "/audit/api/switches":
      return json({ switches: await deps.switches() });
    case "/audit/api/experiments/price-first-ask":
      return json(deps.priceReport(url.searchParams.get("phones") ?? url.searchParams.get("phone") ?? "", cdmxDateStr(now)));
    case "/audit/api/sandbox": {
      if (!(await deps.sandboxOn())) return json({ error: "sandbox_off" }, 403);
      if (!(await deps.sandboxClaim(cdmxDateStr(now)))) return json({ error: "sandbox_cap" }, 429);
      return deps.sandbox(req);
    }
  }
  return json({ error: "not_found" }, 404);
}

export function makeAuditApiDeps(
  env: Env,
  parts: { rev: string; sandbox(req: Request): Promise<Response> },
): AuditApiDeps {
  return {
    key: env.AUDIT_READ_KEY,
    now: () => Math.floor(Date.now() / 1000),
    ping: () => ({ ok: true, rev: parts.rev, readOnly: true }),
    exportWindow: (w) => exportWindow(env.DB, w),
    opsLog: async (get, now) => {
      const res = await listOpsLog(env.DB, parseOpsLogParams(get, now), now);
      return { ...res, kinds: OPS_KINDS, levels: OPS_LEVELS };
    },
    switches: () => loadSwitchStates(env.DB),
    priceReport: (phones, cdmxDate) => priceExperimentReport(CLIENT.experiments?.priceFirstAsk, phones, cdmxDate),
    sandboxOn: () => switchOn(env.DB, AUDIT_SANDBOX_SWITCH),
    sandboxClaim: (cdmxDate) => kvIncrementIfBelow(env.DB, `audit_sandbox_count:${cdmxDate}`, AUDIT_SANDBOX_DAILY_CAP),
    sandbox: parts.sandbox,
    noteUse: async (path, now) => {
      try {
        // One line an hour is enough for the owner to see the key is in use.
        if (await kvClaimIfAbsentOrOlder(env.DB, "audit_key_seen", now, 3600)) {
          await writeOpsLog(env.DB, { level: "info", kind: "panel", message: `🔑 Llave de auditoría (solo lectura) usada: ${path}` }, now);
        }
      } catch (err) {
        console.warn(`[audit-api] noteUse failed: ${String(err)}`);
      }
    },
  };
}

