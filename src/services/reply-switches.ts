// Kill switches of the slot-offer flow (2026-12-03): the hour list that fits
// what the lead said, and the schedule image. kv, missing = ON, "0" = off;
// listed in services/switches.ts so the panel can flip them.
//
// Pure except loadReplySwitches (one kv read, two primary-key rows).

import type { ReplySwitches } from "../types.js";

/** kv keys. */
export const SLOTS_FIT_LEAD_SWITCH = "ctx_slots_fit_lead";
export const SCHEDULE_IMAGE_SWITCH = "schedule_image_enabled";

export const REPLY_SWITCHES_ALL_ON: ReplySwitches = { slotsFitLead: true, scheduleImage: true };

/** Pure. kv rows → switches (a key set to "0" is off; anything else / missing is on). */
export function replySwitchesFromRows(rows: readonly { key: string; value: string | null }[]): ReplySwitches {
  const off = (k: string): boolean => rows.some((r) => r.key === k && (r.value ?? "").trim() === "0");
  return { slotsFitLead: !off(SLOTS_FIT_LEAD_SWITCH), scheduleImage: !off(SCHEDULE_IMAGE_SWITCH) };
}

/** ONE query, two primary-key rows. A failed read means "on" (fail soft). */
export async function loadReplySwitches(db: D1Database): Promise<ReplySwitches> {
  try {
    const { results } = await db
      .prepare(`SELECT key, value FROM kv WHERE key IN (?1, ?2)`)
      .bind(SLOTS_FIT_LEAD_SWITCH, SCHEDULE_IMAGE_SWITCH)
      .all<{ key: string; value: string | null }>();
    return replySwitchesFromRows(results ?? []);
  } catch (err) {
    console.warn("[reply-switches] switch read failed", err);
    return REPLY_SWITCHES_ALL_ON;
  }
}
