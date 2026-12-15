// The second ask (2026-12-15): ONE short "¿sigues en pie?" per booked trial
// when the class reminder got no answer.
//
// Why: Dec 1–14, adults who confirmed a reminder showed 71 % of the time,
// adults who did not, 3 %. Most never answer the reminder at all — and nobody
// asked twice. This module decides when the one follow-up goes out and, at
// send time, whether it still should. Pure: no D1, clock passed in.
// cron/followups.ts gathers the state and sends.
//
// One decision at send time, like the follow-up gate (cron/followup-gate.ts):
//   send — the lead was reminded, said nothing since, and the class is ahead;
//   stop — close the row, reason from SECOND_ASK_STOP_REASONS (counted on the
//          tick's aggregated ops_log line).
// There is no "wait": the ask has one slot. If it cannot go out then (quiet
// hours, a human in the chat, a draft in Aprobar) it does not go out at all —
// the staff list (cron/unconfirmed-list.ts) is the net under it.
//
// Outside the 24 h window the ask needs the `trial_reconfirm` template
// (docs/templates.md §21). Until Meta approves it the row closes quietly with
// `template_not_approved`.
//
// kv switch `reminder_second_ask` — STARTS OFF (a new message to leads waits
// for the owner's go): on only at "1". Off ⇒ no row is armed and a row already
// armed closes without sending.

import { cdmxParts, cdmxToEpoch, DAY } from "./time.js";
import { isQuietHour } from "./quiet.js";

export const SECOND_ASK_SWITCH = "reminder_second_ask";
/** Base name of the closed-window template (`_es` / `_en` per language). */
export const SECOND_ASK_TEMPLATE = "trial_reconfirm";

/** A class that starts before this CDMX hour is a "morning class": asked the evening before. */
export const MORNING_CLASS_BEFORE_HOUR = 12;
/** Evening-before ask for a morning class: 19:30 CDMX, 90 min after the 18:00 reminder. */
export const EVENING_ASK_MIN = 19 * 60 + 30;
/** Same-day ask: this long after the "hoy es tu clase" reminder. */
export const SAME_DAY_ASK_GAP_SEC = 90 * 60;
/** Never ask closer to the class than this — too late to act on. */
export const MIN_LEAD_SEC = 45 * 60;

/**
 * Pure. When the second ask goes out for a class at `trialEpoch`, or null when
 * it has no slot (already past at booking, or too close to the class).
 *  - morning class (before 12:00) → 19:30 the evening before, so there is
 *    still an evening to answer and for staff to call;
 *  - any other class → 90 min after the same-day reminder (`sameDayAt`).
 */
export function secondAskAt(trialEpoch: number, sameDayAt: number, now: number): number | null {
  const p = cdmxParts(trialEpoch);
  const at =
    p.hour < MORNING_CLASS_BEFORE_HOUR
      ? cdmxToEpoch(p.year, p.month, p.day, 0, EVENING_ASK_MIN, 0) - DAY
      : sameDayAt + SAME_DAY_ASK_GAP_SEC;
  if (at <= now) return null;
  if (trialEpoch - at < MIN_LEAD_SEC) return null;
  return at;
}

export const SECOND_ASK_STOP_REASONS = [
  "switch_off",
  // the lead already answered, one way or the other
  "confirmed",
  "cancelled",
  "lead_wrote",
  "declined",
  // who they are now
  "not_lead",
  // the booking changed under the row
  "booking_changed",
  "result_marked",
  // someone else is on it
  "staff_wrote",
  "human_override",
  "draft_pending",
  // timing
  "no_reminder_sent",
  "too_late",
  "quiet_hours",
  // nothing we are allowed to send
  "no_copy",
  "template_not_approved",
] as const;
export type SecondAskStopReason = (typeof SECOND_ASK_STOP_REASONS)[number];

/** Spanish labels for the aggregated ops_log line. */
export const SECOND_ASK_STOP_LABEL: Readonly<Record<SecondAskStopReason, string>> = {
  switch_off: "segunda pregunta apagada",
  confirmed: "ya confirmó",
  cancelled: "canceló o reagendó",
  lead_wrote: "ya escribió después del recordatorio",
  declined: "dijo que no",
  not_lead: "ya no es lead",
  booking_changed: "la reserva cambió",
  result_marked: "resultado ya marcado",
  staff_wrote: "el equipo ya le escribió",
  human_override: "control humano",
  draft_pending: "hay un borrador en Aprobar",
  no_reminder_sent: "no salió recordatorio",
  too_late: "falta menos de 45 min para la clase",
  quiet_hours: "horario de silencio",
  no_copy: "sin texto configurado",
  template_not_approved: "plantilla trial_reconfirm sin aprobar",
};

export interface SecondAskState {
  now: number;
  /** kv `reminder_second_ask` === "1". */
  switchOn: boolean;
  /** Class the row was armed for. */
  trialEpoch: number;
  contactStatus: string | null;
  humanOverrideUntil: number | null;
  /** kv `trial_confirmed:<phone>` covers this class. */
  confirmed: boolean;
  /** kv `trial_cancelled:<phone>` lists this class. */
  cancelled: boolean;
  declined: boolean;
  /** shouldSendReminder's verdict for the row (record re-read, chat cancel, class started). */
  reminderWhy: string | null;
  /** When the reminder for THIS class went out (newest sent day_before / same_day row); null = none did. */
  reminderAt: number | null;
  /** The lead's recent messages / ours, newest window only. */
  messages: readonly { direction: string; ts: number }[];
  /** A draft for this lead waits in Aprobar. */
  draftPending: boolean;
}

export type SecondAskVerdict = { action: "send" } | { action: "stop"; why: SecondAskStopReason };

/** shouldSendReminder reasons → the second ask's own. */
function fromReminderWhy(why: string): SecondAskStopReason {
  if (why === "cancelled_in_chat") return "cancelled";
  if (why === "result_marked") return "result_marked";
  if (why === "class_started") return "too_late";
  if (why.startsWith("status_")) return "not_lead";
  return "booking_changed"; // record_gone, date_cleared, date_unreadable, moved
}

/** Pure. May the second ask go out now? */
export function secondAskGate(s: SecondAskState): SecondAskVerdict {
  const stop = (why: SecondAskStopReason): SecondAskVerdict => ({ action: "stop", why });
  if (!s.switchOn) return stop("switch_off");
  if (s.contactStatus !== null && s.contactStatus !== "lead") return stop("not_lead");
  if (s.confirmed) return stop("confirmed");
  if (s.cancelled) return stop("cancelled");
  if (s.declined) return stop("declined");
  if (s.reminderWhy) return stop(fromReminderWhy(s.reminderWhy));
  if (s.trialEpoch - s.now < MIN_LEAD_SEC) return stop("too_late");
  if (s.reminderAt === null) return stop("no_reminder_sent");
  const since = s.messages.filter((m) => m.ts > s.reminderAt!);
  if (since.some((m) => m.direction === "in")) return stop("lead_wrote");
  if (since.some((m) => m.direction === "out_human_echo")) return stop("staff_wrote");
  if ((s.humanOverrideUntil ?? 0) > s.now) return stop("human_override");
  if (s.draftPending) return stop("draft_pending");
  if (isQuietHour(s.now)) return stop("quiet_hours");
  return { action: "send" };
}

/**
 * Pure. What to send, given what exists:
 *  - "freeform" first when the copy is configured (the caller falls through to
 *    the template on a closed 24 h window);
 *  - then the template in the lead's language, then Spanish — each only when
 *    Meta's catalog shows it APPROVED.
 * Empty ⇒ nothing may be sent (`no_copy` when there is no template either way,
 * else `template_not_approved`).
 */
export type SecondAskAttempt = { how: "freeform" } | { how: "template"; lang: "es" | "en" };
export function secondAskAttempts(opts: {
  lang: string;
  hasCopy: boolean;
  /** Catalog status of `trial_reconfirm_<lang>`; null = unknown / missing. */
  templateStatus: (lang: "es" | "en") => string | null;
}): SecondAskAttempt[] {
  const out: SecondAskAttempt[] = [];
  if (opts.hasCopy) out.push({ how: "freeform" });
  const langs: ("es" | "en")[] = opts.lang === "en" ? ["en", "es"] : ["es"];
  for (const l of langs) {
    if (opts.templateStatus(l) === "APPROVED") out.push({ how: "template", lang: l });
  }
  return out;
}

/** Pure. "{name}" and "{cuando}" filled; null when the copy is not configured. */
export function secondAskText(template: string | undefined, name: string, cuando: string): string | null {
  if (!template?.trim()) return null;
  const first = name.trim().split(/\s+/)[0] ?? "";
  return template
    .replace(/\s*\{name\}/g, first ? ` ${first}` : "")
    .replace(/\{cuando\}/g, cuando)
    .trim();
}
