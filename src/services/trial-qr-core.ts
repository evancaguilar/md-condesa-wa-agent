// Trial-class QR check-in — the pure decisions (docs/trial-checkin-qr-plan.md
// §4/§6). The IO half is services/trial-qr.ts. Everything here is unit-tested
// with fixed clocks (test/trial-qr.test.ts).

import type { ClientCopy } from "../client-config.js";
import type { Language } from "../types.js";
import { reminderAckText } from "../pipeline/reminder-reply.js";

/** WhatsApp image captions max out at 1,024 characters. */
export const TRIAL_QR_CAPTION_MAX = 1024;

/** A Leads record id with any `#n` sequence suffix stripped; null when it isn't one.
 *  Same rule as services/cuestionario.ts bareRecordId. */
export function bareLeadRecordId(id: string | null | undefined): string | null {
  const bare = id ? id.split("#")[0] ?? "" : "";
  return /^rec[A-Za-z0-9]{3,}$/.test(bare) ? bare : null;
}

/**
 * Pure. The caption for `text` sent as the QR image: text + blank line + the
 * QR line when that fits in 1,024 characters, else the text alone. null when
 * the text alone does not fit (then it must go as plain text, never cut).
 * Lengths are JS string lengths (UTF-16 units) — an emoji counts 2, so this
 * errs on the safe side of Meta's character limit.
 */
export function trialQrCaption(text: string, line: string | null | undefined): string | null {
  if (text.length > TRIAL_QR_CAPTION_MAX) return null;
  const l = (line ?? "").trim();
  if (!l) return text;
  const withLine = `${text}\n\n${l}`;
  return withLine.length <= TRIAL_QR_CAPTION_MAX ? withLine : text;
}

export type TrialQrPlan =
  | { send: "plain"; why: "flag_off" | "channel" | "too_long" | "no_record" }
  | { send: "qr"; recordId: string; caption: string };

/**
 * Pure. Plain text or QR image, in the fixed fallback order: flag → channel →
 * length → record id. The record id is the explicit one, else the one inside
 * the text's signed first-class link (resolved by the caller).
 */
export function planTrialQrSend(a: {
  enabled: boolean;
  channel: string;
  text: string;
  recordId: string | null | undefined;
  tokenRecordId?: string | null;
  line: string | null | undefined;
}): TrialQrPlan {
  if (!a.enabled) return { send: "plain", why: "flag_off" };
  if (a.channel !== "wa") return { send: "plain", why: "channel" };
  const caption = trialQrCaption(a.text, a.line);
  if (caption === null) return { send: "plain", why: "too_long" };
  const recordId = bareLeadRecordId(a.recordId) ?? bareLeadRecordId(a.tokenRecordId);
  if (!recordId) return { send: "plain", why: "no_record" };
  return { send: "qr", recordId, caption };
}

/** kv marker: this Leads record's trial QR reached the lead (student kit reads it). */
export function trialQrSentKey(recordId: string): string {
  return `trial_qr_sent:${recordId}`;
}

/**
 * kv claim: the QR rides on ONE booking confirmation per Leads record, ever
 * (Evan 2026-12-21: at most twice in all — once at booking, once on the
 * confirm reply). A rebook or a second confirmation path goes as plain text.
 */
export function trialQrBookKey(recordId: string): string {
  return `trial_qr_book:${recordId}`;
}

/** kv claim: the QR rides on ONE attendance-confirm reply per Leads record, ever (same rule). */
export function trialQrReconfirmKey(recordId: string): string {
  return `trial_qr_reconfirm:${recordId}`;
}

type QrCopy = Pick<
  ClientCopy,
  "trialQrLineEs" | "trialQrLineEn" | "trialQrReconfirmEs" | "trialQrReconfirmEn" | "studentQrSameEs" | "studentQrSameEn"
>;

export function trialQrLine(lang: Language | string | null | undefined, copy: QrCopy): string | null {
  return (lang === "en" ? copy.trialQrLineEn : copy.trialQrLineEs) ?? null;
}

/** "{name}" handled like reminderAckText (first name, or dropped cleanly). null = no copy. */
export function trialQrReconfirmCaption(
  lang: Language | string | null | undefined,
  name: string | null,
  copy: QrCopy,
): string | null {
  const t = lang === "en" ? copy.trialQrReconfirmEn : copy.trialQrReconfirmEs;
  return t ? reminderAckText(t, name) : null;
}

/** Pure. The confirm caption for a lead who never got the booking QR (booked
 *  before the QR existed, or a closed-window confirmation): no "otra vez". */
export function firstTimeQrCaption(caption: string | null): string | null {
  return caption === null ? null : caption.replace(/ otra vez(?=[:.!])/, "").replace(/ again(?=[:.!])/, "");
}

export function studentQrSameCaption(lang: Language | string | null | undefined, copy: QrCopy): string | null {
  return (lang === "en" ? copy.studentQrSameEn : copy.studentQrSameEs) ?? null;
}

export interface ReminderRowLite {
  kind: string;
  due_at: number;
  status?: string;
  airtable_record_id?: string | null;
}

/**
 * Pure. The Leads record of the class being confirmed: the most recent
 * day_before / same_day row already due (sent), bare id. null when none is
 * due or it carries no record id (then the QR is skipped — no Airtable call).
 */
export function reminderRecordId(reminders: readonly ReminderRowLite[], now: number): string | null {
  let best: ReminderRowLite | null = null;
  for (const r of reminders) {
    if (r.kind !== "day_before" && r.kind !== "same_day") continue;
    if (r.due_at > now) continue;
    if (!best || r.due_at > best.due_at) best = r;
  }
  return best ? bareLeadRecordId(best.airtable_record_id ?? null) : null;
}
