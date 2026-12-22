// POST /api/enrolment/online — the website's "fresh online enrolment" signal
// (2026-12-21, docs/airtable-enrolled-hook.md "Online sign-ups").
//
// md-condesa-site (/inscripcion/) charges the membership online and, after an
// APPROVED payment, marks the Leads record "Se inscribió" itself. Right BEFORE
// that it calls this route, server to server, so processResult knows the
// enrolment is fresh and sends the welcome + student kit even when the record
// has no trial date or one older than 14 days.
//
//   POST /api/enrolment/online
//   Authorization: Bearer <COURSE_PAID_SECRET>
//   Content-Type: application/json
//   {"recordId":"recXXXXXXXXXXXXXX","ref":"INS-0123456789"}
//
//   200 {ok:true}                            — marker stored (idempotent)
//   400 {ok:false, error:"bad_json"|"bad_body"|"recordId"|"ref"}
//   401 {ok:false, error:"unauthorized"}     405 method   413 body over 8 KB
//   503 {ok:false, error:"not_configured"}   — COURSE_PAID_SECRET unset (fail closed)
//   500 {ok:false, error:"server"}           — nothing stored; retry
//
// The secret is deliberately the SAME one the site already holds for
// /api/course/paid (COURSE_PAID_SECRET): one server-to-server key between the
// site and the bot, no new secret to set on either side.
//
// Effect: kv `online_enrol:<recordId>` = now (epoch s). It sends nothing and
// touches no contact; the welcome still comes from the "Se inscribió" result
// (cron or push hook). Handler deps are injected (tests).

import type { Env } from "../types.js";
import { coursePaidAuthOk } from "./course-paid.js";
import { parseOnlineEnrolBody, recordOnlineEnrol, type OnlineEnrolInput } from "../services/online-enrol.js";

export const ONLINE_ENROL_PATH = "/api/enrolment/online";
export const ONLINE_ENROL_MAX_BODY = 8 * 1024;

export interface OnlineEnrolRouteDeps {
  /** env.COURSE_PAID_SECRET (shared with the course paid signal on purpose). */
  secret: string | undefined;
  record(input: OnlineEnrolInput): Promise<void>;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export async function handleOnlineEnrol(req: Request, deps: OnlineEnrolRouteDeps): Promise<Response> {
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!deps.secret) return json({ ok: false, error: "not_configured" }, 503);
  if (!coursePaidAuthOk(deps.secret, req.headers.get("Authorization"))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const text = await req.text().catch(() => "");
  if (text.length > ONLINE_ENROL_MAX_BODY) return json({ ok: false, error: "too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  const parsed = parseOnlineEnrolBody(body);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  try {
    await deps.record(parsed.value);
    return json({ ok: true }, 200);
  } catch (err) {
    console.error("[online-enrol] failed", String(err));
    return json({ ok: false, error: "server" }, 500);
  }
}

/** Production wiring. */
export function makeOnlineEnrolDeps(env: Env): OnlineEnrolRouteDeps {
  return {
    secret: env.COURSE_PAID_SECRET,
    record: (input) => recordOnlineEnrol(env.DB, input, Math.floor(Date.now() / 1000)),
  };
}
