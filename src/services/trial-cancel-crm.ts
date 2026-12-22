// A class the lead called off IN ADVANCE leaves Airtable (2026-12-15).
//
// The cancel flow (pipeline/lead-cancel.ts, services/trial-cancel.ts) stops the
// reminders and the no-show chain, but never wrote Airtable: the trial date
// stayed on the row, the class stayed on the day's agenda, the front desk
// marked «No asistió», and a lead who had warned us was counted as a no-show
// (and the mark then blocked the reminders of their next booking —
// cron/reminder-coverage.ts).
//
// Now: a lead-side cancel / reschedule of a class that has not started arms a
// `cancel_crm` row. Thirty minutes later (never after the class starts) the
// cron clears `Fecha Clase Prueba` on that record — unless the lead rebooked
// in the meantime (book_trial already moved the date), the date was changed by
// someone, or the record says Asistió / Se inscribió. No message is sent.
//
// kv switch `reschedule_crm` — STARTS OFF (a CRM write waits for the owner's
// go): on only at "1". Checked when the row is armed AND when it runs.
// The trial-date column comes from the client config (leadsMap), never a
// hardcoded name. Pure rules here; services/trial-cancel.ts arms the row and
// cron/followups.ts runs it.

import { classifyResult, type BookingRecord } from "./airtable.js";

export const RESCHEDULE_CRM_SWITCH = "reschedule_crm";
/** How long the conversation gets to rebook before the date is cleared. */
export const CANCEL_CRM_DELAY_SEC = 30 * 60;
/** …but always before the class would start, so it never sits on the agenda as a no-show. */
export const CANCEL_CRM_BEFORE_CLASS_SEC = 10 * 60;

/** followups.airtable_record_id of the `cancel_crm` row for a record. */
export function cancelCrmKey(recordId: string): string {
  return `cx:${recordId}`;
}

/** Pure. The record id back out of a `cancel_crm` row key. */
export function cancelCrmRecord(key: string | null | undefined): string | null {
  const m = /^cx:(rec[A-Za-z0-9]+)$/.exec(key ?? "");
  return m ? (m[1] ?? null) : null;
}

/**
 * Pure. When the date of a class cancelled at `now` is cleared: 30 min later,
 * pulled forward to 10 min before class when that comes first, never earlier
 * than now. null ⇒ the class already started (not an advance cancellation —
 * staff decide what that one was).
 */
export function cancelCrmDueAt(trialEpoch: number, now: number): number | null {
  if (trialEpoch <= now) return null;
  return Math.max(now, Math.min(now + CANCEL_CRM_DELAY_SEC, trialEpoch - CANCEL_CRM_BEFORE_CLASS_SEC));
}

export type CancelCrmSkip =
  | "switch_off"
  | "rebooked"
  | "uncancelled"
  | "record_gone"
  | "already_cleared"
  | "date_changed"
  | "result_marked";
export type CancelCrmVerdict = { action: "clear" } | { action: "skip"; why: CancelCrmSkip };

/**
 * Pure. Clear the trial date now?
 *  - `record`: the Airtable row re-read just now (null = gone);
 *  - `cancelledTrial`: the class the lead called off;
 *  - `rebooked`: a live booking sequence exists for the phone (a new class);
 *  - `stillCancelled`: kv `trial_cancelled` still lists that class.
 */
export function cancelCrmVerdict(input: {
  switchOn: boolean;
  record: Pick<BookingRecord, "trialDateTimeIso" | "result"> | null;
  cancelledTrial: number;
  rebooked: boolean;
  stillCancelled: boolean;
}): CancelCrmVerdict {
  const skip = (why: CancelCrmSkip): CancelCrmVerdict => ({ action: "skip", why });
  if (!input.switchOn) return skip("switch_off");
  if (input.rebooked) return skip("rebooked");
  if (!input.stillCancelled) return skip("uncancelled");
  if (input.record === null) return skip("record_gone");
  if (!input.record.trialDateTimeIso) return skip("already_cleared");
  const t = Math.floor(Date.parse(input.record.trialDateTimeIso) / 1000);
  if (!Number.isFinite(t) || Math.abs(t - input.cancelledTrial) > 60) return skip("date_changed");
  const action = classifyResult(input.record.result);
  if (action === "attended" || action === "enrolled") return skip("result_marked");
  return { action: "clear" };
}

/** Pure. The Airtable patch that clears the trial date (`column` from the client config). */
export function clearTrialDateFields(column: string): Record<string, null> {
  return { [column]: null };
}

/** Pure. The line the staff cancel note gains when the bot will clear the date itself. */
export const CANCEL_CRM_NOTE_LINE =
  "*En Airtable:* si no reagenda en 30 min, borro yo la fecha de prueba para que no cuente como «No asistió» (si reagenda con la IA, se actualiza sola).";
