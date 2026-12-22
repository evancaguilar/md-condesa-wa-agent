// Reminder coverage (2026-12-15) — the holes that left booked trials without
// a "mañana / hoy es tu clase". Pure rules; cron/followups.ts and
// cron/post-trial.ts do the I/O.
//
// Three confirmed holes (two weeks of sends, Dec 1–14):
//  1. STALE «No asistió». Airtable keeps ONE row per lead, so a lead who missed
//     a class and booked again still carries "No asistió" from the old class.
//     The send guard read that as "result marked" and cancelled both reminders
//     for the new class; two hours after it, the no-show touch saw "No asistió"
//     and sent "no pudiste llegar" with no evidence check. A no-show mark on a
//     class that has not started yet can only be about an earlier class: it no
//     longer blocks a reminder, and the no-show touch treats it as unmarked.
//  2. ENGLISH. The `_en` reminder templates were never approved by Meta: every
//     reminder to an English-speaking lead failed three times and was dropped.
//     Now: free-form English while the 24 h window is open, else the Spanish
//     template.
//  3. TWO-PERSON BOOKINGS arm rows for `rec…` and `rec…#1`; both day-before
//     rows went out in the same second. One per phone per class date, like the
//     same-day reminder already was.
//
// kv switch `reminder_coverage` (missing = ON, "0" = exactly the old behaviour).

import { classifyResult } from "../services/airtable.js";
import { cdmxDateStr } from "./time.js";

export const REMINDER_COVERAGE_SWITCH = "reminder_coverage";

/**
 * Pure. Does `Resultado Clase Prueba` stop a reminder for a class that has not
 * started? Asistió / Se inscribió always do (a second date on that row is not
 * a new trial until staff clear the result). «No asistió» does only with the
 * switch off — before the class it is left over from an earlier one.
 */
export function resultBlocksReminder(result: string | null | undefined, coverageOn: boolean): boolean {
  const action = classifyResult(result);
  if (action === "attended" || action === "enrolled") return true;
  return action === "no_show" && !coverageOn;
}

/** Pure. A «No asistió» read BEFORE the class starts is left over from an earlier class. */
export function isStaleNoShow(result: string | null | undefined, trialEpoch: number | null, now: number): boolean {
  return trialEpoch !== null && trialEpoch > now && classifyResult(result) === "no_show";
}

/** kv claim: one "mañana es tu clase" per phone per CDMX class date, whatever the rows. */
export function dayBeforeSentKey(phone: string, trialEpoch: number): string {
  return `day_before_sent:${phone}:${cdmxDateStr(trialEpoch)}`;
}

/** kv mark: the «No asistió» on this lead's row predates the class on <date>. */
export function staleNoShowKey(phone: string): string {
  return `stale_no_show:${phone}`;
}

/** Pure. The mark's value for a class. */
export function staleNoShowValue(trialEpoch: number): string {
  return cdmxDateStr(trialEpoch);
}

/** Pure. Does the stored mark cover the class at `trialEpoch`? */
export function staleNoShowCovers(value: string | null | undefined, trialEpoch: number | null): boolean {
  return !!value && trialEpoch !== null && value === cdmxDateStr(trialEpoch);
}

/**
 * Pure. What to try, in order, for a WhatsApp class reminder:
 *  - "freeform": the free-form text (needs the 24 h window);
 *  - "template": the reminder template in the lead's language;
 *  - "template_es": the Spanish template, for an English lead whose `_en`
 *    template Meta does not have.
 * `preferFreeform` (questionnaire copy) keeps its place at the front.
 */
export type ReminderAttempt = "freeform" | "template" | "template_es";
export function reminderAttempts(opts: { lang: string; preferFreeform: boolean; coverageOn: boolean }): ReminderAttempt[] {
  const out: ReminderAttempt[] = [];
  if (opts.preferFreeform) out.push("freeform");
  out.push("template");
  if (opts.lang === "en" && opts.coverageOn) {
    if (!opts.preferFreeform) out.push("freeform");
    out.push("template_es");
  }
  return out;
}
