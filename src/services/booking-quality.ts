// Kill switches of the booking-quality release (2026-12-15).
//
// Deep dive Dec 1–14: adult ad leads showed up 7 % of the time (organic 52 %).
// Five behaviours came out of it, each with its own kv switch (missing = ON,
// "0" = off), all listed in services/switches.ts so the panel can flip them:
//
//   location_check     book_trial waits until a cold ad lead has read the
//                      address + zone line (services/location-check.ts)
//   blast_tap_confirm  a quick-reply tap on a template never books by itself,
//                      and a "no puedo" right after such a booking releases it
//                      (pipeline/blast-reply.ts)
//   confirm_extras     the booking confirmation carries how to get in and the
//                      questionnaire as the step that holds the spot
//                      (services/cuestionario-core.ts confirmExtras)
//   arrival_help       an arrival / access question on the day of the trial
//                      gets the fixed directions at once (pipeline/arrival-help.ts)
//   course_ask_any     a lead outside the course campaign who asks about a
//                      holiday course gets the live course's facts
//                      (services/course-ask.ts)
//
// Pure except loadBookingQualitySwitches (ONE query, primary-key rows).

import type { BookingQualitySwitches } from "../types.js";

export const LOCATION_CHECK_SWITCH = "location_check";
export const BLAST_TAP_CONFIRM_SWITCH = "blast_tap_confirm";
export const CONFIRM_EXTRAS_SWITCH = "confirm_extras";
export const ARRIVAL_HELP_SWITCH = "arrival_help";
export const COURSE_ASK_SWITCH = "course_ask_any";

const ALL_KEYS = [
  LOCATION_CHECK_SWITCH,
  BLAST_TAP_CONFIRM_SWITCH,
  CONFIRM_EXTRAS_SWITCH,
  ARRIVAL_HELP_SWITCH,
  COURSE_ASK_SWITCH,
] as const;

export const BOOKING_QUALITY_ALL_ON: BookingQualitySwitches = {
  locationCheck: true,
  blastTapConfirm: true,
  confirmExtras: true,
  arrivalHelp: true,
  courseAsk: true,
};

/** Pure. kv rows → switches (a key set to "0" is off; anything else / missing is on). */
export function bookingQualityFromRows(rows: readonly { key: string; value: string | null }[]): BookingQualitySwitches {
  const off = (k: string): boolean => rows.some((r) => r.key === k && (r.value ?? "").trim() === "0");
  return {
    locationCheck: !off(LOCATION_CHECK_SWITCH),
    blastTapConfirm: !off(BLAST_TAP_CONFIRM_SWITCH),
    confirmExtras: !off(CONFIRM_EXTRAS_SWITCH),
    arrivalHelp: !off(ARRIVAL_HELP_SWITCH),
    courseAsk: !off(COURSE_ASK_SWITCH),
  };
}

/** ONE query, five primary-key rows. A failed read means "on" (fail soft). */
export async function loadBookingQualitySwitches(db: D1Database): Promise<BookingQualitySwitches> {
  try {
    const { results } = await db
      .prepare(`SELECT key, value FROM kv WHERE key IN (?1, ?2, ?3, ?4, ?5)`)
      .bind(...ALL_KEYS)
      .all<{ key: string; value: string | null }>();
    return bookingQualityFromRows(results ?? []);
  } catch (err) {
    console.warn("[booking-quality] switch read failed", err);
    return BOOKING_QUALITY_ALL_ON;
  }
}
