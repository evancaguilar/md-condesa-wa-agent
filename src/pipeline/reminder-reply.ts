// Replies to the trial-reminder templates' quick-reply buttons ("Ahí estaré" /
// "Necesito reagendar", docs/templates.md). Pure module — unit-tested.
//
// 2026-10 (…2139): "Ahí estaré" went through the brain and was answered 6.5 h
// later with "te esperamos hoy a las 9 am" — after the class. Owner decision:
// "Ahí estaré" → no brain turn (silence, or a fixed one-liner when
// CLIENT.copy.reminderAckEs is set); "Necesito reagendar" → a brain turn with a
// <reschedule> hint. Nothing is written to Airtable here.

import { normalizeText } from "./campaigns.js";

export type ReminderReply = "confirm" | "reschedule";

/** A typed (non-button) reply only counts this soon after a reminder went out. */
export const REMINDER_REPLY_WINDOW_SEC = 12 * 3600;

const CONFIRM = new Set(["ahi estare", "alli estare", "ahi estaremos", "i ll be there", "ill be there", "we ll be there"]);
const RESCHEDULE = new Set(["necesito reagendar", "i need to reschedule", "need to reschedule", "quiero reagendar"]);

/**
 * Pure. "confirm" / "reschedule" for a reminder reply, else null.
 *  - `kind === "button"` (template quick reply): the button text alone decides.
 *  - typed text: exact phrase (normalized, emoji/punctuation stripped) AND a
 *    day_before / same_day reminder sent within the last 12 h.
 */
export function classifyReminderReply(opts: {
  body: string;
  kind?: string;
  reminders: readonly { kind: string; due_at: number }[];
  now: number;
}): ReminderReply | null {
  const n = normalizeText(opts.body);
  const which: ReminderReply | null = CONFIRM.has(n) ? "confirm" : RESCHEDULE.has(n) ? "reschedule" : null;
  if (!which) return null;
  if (opts.kind === "button") return which;
  const recent = opts.reminders.some(
    (r) =>
      (r.kind === "day_before" || r.kind === "same_day") &&
      r.due_at <= opts.now &&
      opts.now - r.due_at <= REMINDER_REPLY_WINDOW_SEC,
  );
  return recent ? which : null;
}

/** A typed "ahí estaré"-style confirmation (the gate answers it with silence). */
export function isReminderConfirmText(body: string): boolean {
  return CONFIRM.has(normalizeText(body));
}

/** "{name}" filled with the first word of the contact name (or dropped). */
export function reminderAckText(template: string, name: string | null): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  const clean = /\p{L}/u.test(first) ? first : "";
  return template.replace(/\s*\{name\}/g, clean ? ` ${clean}` : "").trim();
}

// ---- typed affirmatives (features.trialQr only) ----
//
// The night-before reminder has no buttons, so people answer "sí". Unlike the
// CONFIRM phrases above (answered with silence), these only count when the QR
// reply actually goes out; in every other case they reach the brain exactly as
// they do today (pipeline/inbound.ts gate 5b').

const AFFIRMATIVE = new Set([
  "si", "sii", "siii", "claro", "claro que si", "si claro", "confirmo", "confirmado", "confirmada",
  "confirmamos", "si confirmo", "ahi nos vemos", "nos vemos", "nos vemos manana", "si ahi estare",
  "si ahi estaremos", "si vamos", "si voy", "ok", "yes", "confirmed", "see you there", "see you tomorrow",
]);

/** A reminder counts as "the latest outbound" when that outbound went out this
 *  soon after the reminder's due_at (cron cadence is 5 min). */
export const REMINDER_SEND_SLACK_SEC = 30 * 60;

/** Pure. The whole normalised message is one of the short affirmatives. */
export function isTypedAffirmative(body: string): boolean {
  return AFFIRMATIVE.has(normalizeText(body));
}

/**
 * Pure. A typed short affirmative ("sí", "ok", "nos vemos") is a reminder
 * confirmation ONLY when all hold: the feature is on; it is typed (not a
 * button); a day_before / same_day reminder went out to this phone within the
 * last 12 h; and that reminder is the MOST RECENT outbound message — the
 * newest outbound row was sent at the reminder's due time (within
 * REMINDER_SEND_SLACK_SEC). So an "ok" answering any later bot/staff message
 * is never taken for a confirmation.
 */
export function typedAffirmativeConfirms(opts: {
  enabled: boolean;
  body: string;
  kind?: string;
  reminders: readonly { kind: string; due_at: number; status?: string }[];
  /** ts of the newest outbound (out_bot / out_human) message, or null. */
  lastOutboundTs: number | null;
  now: number;
}): boolean {
  if (!opts.enabled || opts.kind === "button") return false;
  if (!isTypedAffirmative(opts.body)) return false;
  const last = opts.lastOutboundTs;
  if (last === null || last > opts.now) return false;
  return opts.reminders.some(
    (r) =>
      (r.kind === "day_before" || r.kind === "same_day") &&
      (r.status === undefined || r.status === "sent") &&
      r.due_at <= opts.now &&
      opts.now - r.due_at <= REMINDER_REPLY_WINDOW_SEC &&
      last >= r.due_at &&
      last - r.due_at <= REMINDER_SEND_SLACK_SEC,
  );
}
