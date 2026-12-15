// D1 side of the hand-off hold (pure rules: src/pipeline/handoff.ts).
// Marker = kv `handoff:<phone>` (kv PRIMARY KEY lookups only); the cancel is
// one UPDATE on followups by phone (sqlite_autoindex_followups_1 = UNIQUE(phone,
// kind, airtable_record_id), phone-prefixed). No schema change, no new index.

import {
  HANDOFF_HOLD_KINDS,
  encodeHandoffMarker,
  handoffKey,
  handoffLive,
  handoffNote,
  parseHandoffMarker,
  type HandoffMarker,
  type HandoffSource,
} from "../pipeline/handoff.js";
import { kvGet, kvSet } from "../db/queries.js";

/** The phone's marker, or null. Fails SOFT to null: chatStop still reads the conversation. */
export async function getHandoffMarker(db: D1Database, phone: string): Promise<HandoffMarker | null> {
  try {
    return parseHandoffMarker(await kvGet(db, handoffKey(phone)));
  } catch (err) {
    console.warn(`[handoff] marker read failed for ${phone}: ${String(err)}`);
    return null;
  }
}

/** SQL of the cancel (exported for the index-plan test). */
export function handoffCancelSql(nKinds: number): string {
  const ph = Array.from({ length: nKinds }, (_, i) => `?${i + 2}`).join(", ");
  return `UPDATE followups SET status = 'cancelled'
           WHERE phone = ?1 AND status IN ('scheduled', 'paused') AND kind IN (${ph})`;
}

/** Cancel every pending "you haven't booked" row of the phone; returns how many. */
export async function cancelHandoffFollowups(db: D1Database, phone: string): Promise<number> {
  const r = await db
    .prepare(handoffCancelSql(HANDOFF_HOLD_KINDS.length))
    .bind(phone, ...HANDOFF_HOLD_KINDS)
    .run();
  return Number(r.meta?.changes ?? 0);
}

/**
 * Set (or refresh) the hold: write the marker, cancel the pending nudge rows,
 * and post ONE ops_log note when the hold is new or something was cancelled.
 * `fresh` = there was no hold in force before this call (the caller opens the
 * human task only then, so one hand-off is one task). Never throws: the reply
 * to the lead must still go out.
 */
export async function applyHandoff(
  db: D1Database,
  phone: string,
  source: HandoffSource,
  opts: { text?: string; now?: number; postNote?: (text: string, meta: Record<string, unknown>) => Promise<void> } = {},
): Promise<{ cancelled: number; fresh: boolean }> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  let fresh = false;
  let cancelled = 0;
  try {
    fresh = !handoffLive(await getHandoffMarker(db, phone), now);
    await kvSet(db, handoffKey(phone), encodeHandoffMarker({ ts: now, source, ...(opts.text ? { text: opts.text } : {}) }));
    cancelled = await cancelHandoffFollowups(db, phone);
  } catch (err) {
    console.error(`[handoff] apply failed for ${phone}`, err);
  }
  if ((fresh || cancelled > 0) && opts.postNote) {
    try {
      await opts.postNote(handoffNote(phone, source, cancelled), { phone, source, cancelled });
    } catch (err) {
      console.warn(`[handoff] note failed for ${phone}: ${String(err)}`);
    }
  }
  return { cancelled, fresh };
}

/**
 * Lift the hold (staff «Reactivar seguimiento»): the marker stays as a
 * `cleared` stamp so the conversation rules ignore everything said before it
 * (otherwise the promise still in the thread would hold the drip again).
 * True when a hold was in force — by marker or by the conversation alone
 * (`force`). Never throws.
 */
export async function clearHandoff(
  db: D1Database,
  phone: string,
  opts: { now?: number; force?: boolean } = {},
): Promise<boolean> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  try {
    const m = await getHandoffMarker(db, phone);
    const live = handoffLive(m, now);
    if (!live && !opts.force) return false;
    await kvSet(db, handoffKey(phone), encodeHandoffMarker({ ts: now, source: m?.source ?? "promise", cleared: true }));
    return true;
  } catch (err) {
    console.error(`[handoff] clear failed for ${phone}`, err);
    return false;
  }
}
