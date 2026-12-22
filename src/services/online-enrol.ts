// Online sign-ups (2026-12-21): the website (md-condesa-site, /inscripcion/)
// marks a Leads record "Se inscribió" itself right after an approved online
// membership payment. Just before that it calls POST /api/enrolment/online
// (src/routes/online-enrol.ts), which stores kv `online_enrol:<recordId>` =
// epoch seconds. processResult's enrolled branch reads that marker: a fresh one
// (≤ 48 h) means this enrolment just happened, so the welcome + student kit go
// out even when the trial date is missing or older than the 14-day window.
//
// Pure parts (body parsing, freshness decision) + two small kv helpers.
// Switch: kv `online_enrol_welcome` (missing = ON, "0" = off ⇒ the marker is
// still stored but nothing reads it — today's age-gated behaviour).

import { kvGet, kvSet } from "../db/queries.js";

export const ONLINE_ENROL_SWITCH = "online_enrol_welcome";
/** A marker this old or younger makes the enrolment "fresh". */
export const ONLINE_ENROL_FRESH_SEC = 48 * 3600;
/** A marker this far in the future (clock skew) is still accepted. */
const FUTURE_SLACK_SEC = 300;

export const onlineEnrolKey = (recordId: string): string => `online_enrol:${recordId}`;

export interface OnlineEnrolInput {
  recordId: string;
  ref: string;
}

export type OnlineEnrolParse =
  | { ok: true; value: OnlineEnrolInput }
  | { ok: false; error: "bad_body" | "recordId" | "ref" };

const RECORD_RE = /^rec[A-Za-z0-9]{14}$/;
const REF_RE = /^INS-[A-F0-9]{10}$/;

/** Pure. `{recordId, ref}`; unknown fields ignored. */
export function parseOnlineEnrolBody(body: unknown): OnlineEnrolParse {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "bad_body" };
  const b = body as Record<string, unknown>;
  if (typeof b.recordId !== "string" || !RECORD_RE.test(b.recordId)) return { ok: false, error: "recordId" };
  if (typeof b.ref !== "string" || !REF_RE.test(b.ref)) return { ok: false, error: "ref" };
  return { ok: true, value: { recordId: b.recordId, ref: b.ref } };
}

/**
 * Pure. Should the enrolled branch send its welcome + kit?
 *  - the trial is inside the usual window (`ageSec` in [-1 day, maxAge]) → yes,
 *    exactly as before;
 *  - otherwise yes only when the switch is on and the site's marker is a valid
 *    epoch at most 48 h old (a little future skew tolerated).
 * `ageSec` is NaN when the record has no trial date.
 */
export function enrolledReactionFresh(a: {
  ageSec: number;
  maxAgeSec: number;
  dayBeforeSec: number;
  marker: string | null;
  now: number;
  switchOn: boolean;
}): boolean {
  if (Number.isFinite(a.ageSec) && a.ageSec >= -a.dayBeforeSec && a.ageSec <= a.maxAgeSec) return true;
  return a.switchOn && onlineMarkerFresh(a.marker, a.now);
}

/** Pure. A marker value (epoch seconds as text) written within the last 48 h. */
export function onlineMarkerFresh(marker: string | null, now: number): boolean {
  if (marker === null || !/^\d{9,11}$/.test(marker.trim())) return false;
  const at = Number(marker.trim());
  return at <= now + FUTURE_SLACK_SEC && now - at <= ONLINE_ENROL_FRESH_SEC;
}

/**
 * Pure. The new-member guide link for the enrolled welcome. The guide page plays
 * a one-time full-screen celebration on a first visit (owner, 2026-12-21: people
 * who enrol at the front desk deserve the same moment as the website's "listo"
 * screen). Someone who just paid online already saw it, so their link carries
 * `visto=1`, which the page reads as "already seen". Anything that is not an
 * http(s) URL comes back untouched. Free-form welcome only: the student_welcome
 * template has its link baked in.
 */
export function guideLinkFor(url: string, paidOnline: boolean): string {
  if (!paidOnline || !/^https?:\/\//i.test(url)) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("visto", "1");
    return u.toString();
  } catch {
    return url;
  }
}

/** Idempotent: (re)writes the marker with the current time. */
export async function recordOnlineEnrol(db: D1Database, input: OnlineEnrolInput, now: number): Promise<void> {
  await kvSet(db, onlineEnrolKey(input.recordId), String(now));
}

/**
 * The marker + switch for processResult. Never throws: a kv read failure
 * returns `{marker:null}`, i.e. today's behaviour.
 */
export async function loadOnlineEnrol(
  db: D1Database,
  recordId: string,
): Promise<{ marker: string | null; switchOn: boolean }> {
  try {
    const switchOn = (await kvGet(db, ONLINE_ENROL_SWITCH)) !== "0";
    if (!switchOn) return { marker: null, switchOn };
    return { marker: await kvGet(db, onlineEnrolKey(recordId)), switchOn };
  } catch (err) {
    console.warn(`[online-enrol] marker read failed for ${recordId}: ${String(err)}`);
    return { marker: null, switchOn: false };
  }
}
