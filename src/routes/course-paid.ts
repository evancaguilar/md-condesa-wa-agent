// POST /api/course/paid — the course page's paid signal (2026-12-08).
//
// md-condesa-site charges the Curso de Invierno online (functions/api/invierno/
// pagar.js, Mercado Pago). Once a payment is APPROVED the site calls this route,
// server to server, so the bot stops chasing that family and the brain knows
// it already paid. Contract (docs/curso-invierno-2026.md, "Paid signal from
// the site"):
//
//   POST /api/course/paid
//   Authorization: Bearer <COURSE_PAID_SECRET>     (same secret on both sides)
//   Content-Type: application/json
//   {"phone":"5512345678","courseKey":"invierno-2026","paymentId":"123456789",
//    "amount":4970,"option":"Curso completo 9 am – 2 pm","children":1}
//
//   200 {ok:true, duplicate:false, applied, contact, cancelled}  — done
//   200 {ok:true, duplicate:true}                                 — this paymentId was already applied
//   400 {ok:false, error:"bad_json"|"bad_body"|"phone"|"courseKey"|"paymentId"|"amount"|"option"|"children"|"payerName"}
//   401 {ok:false, error:"unauthorized"}     405 method   413 body over 8 KB
//   503 {ok:false, error:"not_configured"}   — COURSE_PAID_SECRET unset (fail closed)
//   500 {ok:false, error:"server"}           — nothing stored; retry
//
// The work itself (idempotency, marker, cancels, Slack line) is
// cron/course-followups.ts recordCoursePaid; the body rules are
// services/course.ts parseCoursePaidBody. Handler deps are injected (tests).

import type { Env } from "../types.js";
import { timingSafeEqual } from "./admin-auth.js";
import { parseCoursePaidBody, type CoursePaidInput } from "../services/course.js";
import { recordCoursePaid, type CoursePaidResult } from "../cron/course-followups.js";
import { postNote, postTaskNote } from "../services/slack.js";
import { markInterestPaid } from "../services/lead-interest-db.js";

export const COURSE_PAID_PATH = "/api/course/paid";
export const COURSE_PAID_MAX_BODY = 8 * 1024;
/** GET, public: how many children paid since the course's presale started, so the page can count its places down. */
export const COURSE_SOLD_PATH = "/api/course/sold";

/**
 * GET /api/course/sold?course=<key> → {ok:true, sold:N}. Public and read-only
 * (the page shows "N lugares disponibles" = its own number minus `sold`); a
 * count only, never a name or a phone. Unknown course ⇒ 404; a failed read ⇒ sold 0.
 */
export async function handleCourseSold(
  method: string,
  courseKey: string | null,
  sold: (courseKey: string) => Promise<number | null>,
): Promise<Response> {
  if (method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  const key = courseKey ?? "";
  const n = /^[a-z0-9-]{1,40}$/.test(key) ? await sold(key).catch(() => 0) : null;
  if (n === null) return json({ ok: false, error: "courseKey" }, 404);
  return new Response(JSON.stringify({ ok: true, sold: n }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" },
  });
}

export interface CoursePaidRouteDeps {
  /** env.COURSE_PAID_SECRET. */
  secret: string | undefined;
  record(input: CoursePaidInput): Promise<CoursePaidResult>;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Pure. Constant-time Bearer check; an unset secret refuses everything. */
export function coursePaidAuthOk(secret: string | undefined, header: string | null): boolean {
  if (!secret) return false;
  const h = header ?? "";
  const got = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!got) return false;
  const enc = new TextEncoder();
  return timingSafeEqual(enc.encode(got), enc.encode(secret));
}

export async function handleCoursePaid(req: Request, deps: CoursePaidRouteDeps): Promise<Response> {
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!deps.secret) return json({ ok: false, error: "not_configured" }, 503);
  if (!coursePaidAuthOk(deps.secret, req.headers.get("Authorization"))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  const text = await req.text().catch(() => "");
  if (text.length > COURSE_PAID_MAX_BODY) return json({ ok: false, error: "too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  const parsed = parseCoursePaidBody(body);
  if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
  try {
    const r = await deps.record(parsed.value);
    return json({ ok: true, ...r }, 200);
  } catch (err) {
    console.error("[course-paid] failed", String(err));
    return json({ ok: false, error: "server" }, 500);
  }
}

/** Production wiring. */
export function makeCoursePaidDeps(env: Env): CoursePaidRouteDeps {
  return {
    secret: env.COURSE_PAID_SECRET,
    record: (input) =>
      recordCoursePaid(
        env,
        input,
        {
          postTaskNote: (t) => postTaskNote(env, t),
          postNote: (t, o) => postNote(env, t, o),
          markPaid: (phone, course) =>
            markInterestPaid(env, phone, { key: `curso:${course.key}`, label: course.name, kind: "curso" }, Math.floor(Date.now() / 1000)),
        },
        Math.floor(Date.now() / 1000),
      ),
  };
}
