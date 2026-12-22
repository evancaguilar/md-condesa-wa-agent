// Replies to the trial-reminder templates' quick-reply buttons ("Ahí estaré" /
// "Necesito reagendar", docs/templates.md). Pure module — unit-tested.
//
// 2026-10 (…2139): "Ahí estaré" went through the brain and was answered 6.5 h
// later with "te esperamos hoy a las 9 am" — after the class. Owner decision:
// "Ahí estaré" → no brain turn (silence, or a fixed one-liner when
// CLIENT.copy.reminderAckEs is set); "Necesito reagendar" → a brain turn with a
// <reschedule> hint.
//
// 2026-12-15: the day-before template has no buttons, so its answers arrive as
// words ("Sipi", "Sí confirmo", "claro, ahí nos vemos"). They went through the
// brain and Aprobar; one waited 20 h and left edited to "mañana martes" for a
// Monday class. reminderReplyVerdict() reads those too: a bare confirmation
// while the reminder is still the last thing we said is a "confirm" (no brain
// turn, a fixed acknowledgement that names the class from the booking, written
// in code at send time — behind the switch `reminder_confirm_words`, which
// starts off); a confirmation that also asks something keeps its brain turn
// but still counts as confirmed. Either way the confirmation is recorded by
// services/trial-confirm.ts (kv, and Airtable behind `confirmation_crm`).

import { normalizeText } from "./campaigns.js";

export type ReminderReply = "confirm" | "reschedule";

/** A typed (non-button) reply only counts this soon after a reminder went out. */
export const REMINDER_REPLY_WINDOW_SEC = 12 * 3600;

/** The follow-up kinds that ask "¿nos vemos?": the two reminders and the
 *  second ask (cron/second-ask.ts). */
const REMINDER_ASK_KINDS: ReadonlySet<string> = new Set(["day_before", "same_day", "reconfirm"]);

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
      REMINDER_ASK_KINDS.has(r.kind) &&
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

// ---- confirmations in words (2026-12-15) ---------------------------------------

/** kv switch — missing = ON, "0" = off: a bare yes in words ends the turn with the fixed
 *  acknowledgement instead of a brain turn. Off ⇒ the yes is still recorded as a confirmation
 *  (services/trial-confirm.ts) and the brain answers as before. */
export const CONFIRM_WORDS_SWITCH = "reminder_confirm_words";

/** Slack when matching our messages to a reminder's slot (the cron sends at or after `due_at`). */
export const ASK_SLOT_SLACK_SEC = 60;

/** Words that say yes on their own. */
const YES_WORDS =
  "si+|sip|sipi|simon|claro|clarisimo|va|vale|ok|oki|okay|okey|okei|sale|listo|lista|listos|perfecto|excelente|" +
  "confirmo|confirmamos|confirmado|confirmada|confirmados|yes|yep|yeah|sure|confirmed|confirm";
/** Phrases that say yes on their own. */
const YES_PHRASES = [
  "claro que si",
  "por supuesto",
  "de acuerdo",
  "ahi estare",
  "ahi estaremos",
  "alli estare",
  "ahi estamos",
  "ahi nos vemos",
  "alla nos vemos",
  "nos vemos",
  "nos vemos ahi",
  "ahi llego",
  "ahi llegamos",
  "si voy",
  "si vamos",
  "si asisto",
  "si asistire",
  "si asistiremos",
  "si confirmo",
  "si llego",
  "si llegamos",
  "cuenta conmigo",
  "i ll be there",
  "ill be there",
  "we ll be there",
  "see you",
  "see you there",
  "see you tomorrow",
];
/** Courtesy / time words that add nothing to a confirmation. */
const FILLER =
  "gracias|muchas|mil|hola|buenas|buen|dia|tardes|noches|manana|hoy|ahi|alla|entonces|pues|asi|es|y|que|" +
  "thanks|thank|you|tomorrow|today|then|great";

const YES_RE = new RegExp(`\\b(?:${YES_PHRASES.join("|")}|${YES_WORDS})\\b`, "g");
const FILLER_RE = new RegExp(`\\b(?:${FILLER})\\b`, "g");
/** Anything that takes the yes back or makes it conditional. */
const NOT_A_YES =
  /\bno\b|\bpero\b|\bcreo\b|\bdepende\b|\bintent\w*|\ba ver\b|\bquiza\w*|\btal vez\b|\bespero\b|\bojala\b|\bsi (?:puedo|alcanzo|me da tiempo|salgo)\b|\bcancel\w*|\breagend\w*|\bcambi\w*|\bmaybe\b|\bnot\b|\bcan t\b|\bcant\b/;

/**
 * Pure. Does this message confirm in words?
 *  - "bare": nothing but a yes ("Sipi", "Sí confirmo, gracias", "claro, ahí nos vemos 🙌");
 *  - "plus": a yes at the start and something else after it — a question or a
 *    detail the brain must answer ("Sí! Ahí nos vemos, era a las 5, verdad?");
 *  - null: no yes, or a yes that is taken back ("sí pero…", "creo que sí", "no sé si llego").
 * Deliberately narrow: at most 12 words, and the yes must open the message.
 */
export function confirmsInWords(body: string): "bare" | "plus" | null {
  const n = normalizeText(body);
  if (!n) return null;
  const words = n.split(" ");
  if (words.length > 12) return null;
  if (NOT_A_YES.test(n)) return null;
  YES_RE.lastIndex = 0;
  const first = YES_RE.exec(n);
  YES_RE.lastIndex = 0;
  // The yes opens the message (after an optional greeting / filler).
  if (!first) return null;
  const before = n.slice(0, first.index).replace(FILLER_RE, "").trim();
  if (before) return null;
  const rest = n.replace(YES_RE, " ").replace(FILLER_RE, " ").replace(/\s+/g, " ").trim();
  if (rest === "" && !body.includes("?") && !body.includes("¿")) return "bare";
  return "plus";
}

export interface ReminderReplyVerdict {
  /** What the pipeline does with the turn: "confirm" ⇒ no brain turn;
   *  "reschedule" ⇒ a brain turn with the <reschedule> hint; null ⇒ an ordinary turn. */
  reply: ReminderReply | null;
  /** The lead said they are coming (record it), whatever `reply` is. */
  confirmed: boolean;
  via: "button" | "words" | null;
}

/**
 * Pure. The slot of the newest reminder / second ask that is due and at most
 * 12 h old — the "¿nos vemos?" a typed yes can be answering. null = none.
 */
export function latestAskAt(reminders: readonly { kind: string; due_at: number }[], now: number): number | null {
  return reminders
    .filter((r) => REMINDER_ASK_KINDS.has(r.kind) && r.due_at <= now && now - r.due_at <= REMINDER_REPLY_WINDOW_SEC)
    .reduce<number | null>((max, r) => (max === null || r.due_at > max ? r.due_at : max), null);
}

/**
 * Pure. classifyReminderReply plus confirmations in words. A typed yes counts
 * only when (a) a reminder / second ask went out in the last 12 h and (b) it
 * is still the last thing we said to the lead: exactly ONE message of ours
 * (bot or staff) since that reminder's slot — the reminder itself. Zero means
 * it never went out; two or more means the "sí" may answer a later question
 * of ours, which is an ordinary turn. `wordsOn` false ⇒ exactly
 * classifyReminderReply (the kill switch).
 */
export function reminderReplyVerdict(opts: {
  body: string;
  kind?: string;
  reminders: readonly { kind: string; due_at: number }[];
  now: number;
  /** How many messages of ours exist since latestAskAt − ASK_SLOT_SLACK_SEC; null = not counted yet (assumes one). */
  outboundSinceAsk: number | null;
  wordsOn?: boolean;
}): ReminderReplyVerdict {
  const exact = classifyReminderReply(opts);
  if (exact) {
    return { reply: exact, confirmed: exact === "confirm", via: exact === "confirm" ? (opts.kind === "button" ? "button" : "words") : null };
  }
  const none: ReminderReplyVerdict = { reply: null, confirmed: false, via: null };
  if (opts.wordsOn === false || opts.kind === "button") return none;
  if (latestAskAt(opts.reminders, opts.now) === null) return none;
  if (opts.outboundSinceAsk !== null && opts.outboundSinceAsk !== 1) return none;
  const words = confirmsInWords(opts.body);
  if (!words) return none;
  return { reply: words === "bare" ? "confirm" : null, confirmed: true, via: "words" };
}

/**
 * Pure. The fixed acknowledgement of a confirmation: `template` with {name}
 * (first name or dropped) and {cuando} — the class as the booking has it
 * ("hoy a las 8:00 pm", "mañana lunes a las 8:00 pm"), computed by the caller
 * at send time. null when the template needs {cuando} and the class is unknown.
 */
export function confirmAckText(template: string, name: string | null, cuando: string | null): string | null {
  if (template.includes("{cuando}") && !cuando) return null;
  return reminderAckText(template.replace(/\{cuando\}/g, cuando ?? ""), name);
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
