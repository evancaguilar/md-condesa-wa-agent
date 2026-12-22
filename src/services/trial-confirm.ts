// A lead confirmed the booked class (2026-12-15). Until now "confirmed" lived
// nowhere: the «Ahí estaré» button ended the turn in silence and a typed "sí"
// went through the brain; Airtable's `Reservación confirmada` /
// `Confirmado la noche anterior` checkboxes were never written. Confirmation
// is the strongest show predictor we have (Dec 1–14: 71 % of confirmed adults
// showed vs 3 % of unconfirmed), so it is now recorded in two places:
//
//  - kv `trial_confirmed:<phone>` — what the second ask (cron/second-ask.ts),
//    the staff list (cron/unconfirmed-list.ts) and the no-show evidence gate
//    read. Always written.
//  - Airtable, through the client config (`airtableLeads.confirmed` /
//    `confirmedNightBefore` — never a hardcoded column). kv switch
//    `confirmation_crm` — STARTS OFF (a CRM write waits for the owner's go):
//    on only at "1". Fail-soft: an Airtable error never blocks the turn.
//
// Airtable keeps ONE row per lead, so a tick must not outlive its class: when
// the class is cancelled or moved, the ticks this module wrote are cleared
// (clearTrialConfirmation).
//
// The pure half (marker + field maps + the lookup rule) is unit-tested; the
// I/O half is thin.

import type { Env } from "../types.js";
import { kvDelete, kvGet, kvSet } from "../db/queries.js";
import { decodeChainNote } from "../cron/post-trial.js";
import { formatSlotLabel } from "../cron/next-slot.js";
import { greetingName } from "../cron/display-name.js";
import { cdmxDateStr, cdmxParts } from "../cron/time.js";
import { weekdayIndex } from "../brain/tools.js";
import { CLIENT } from "../client.gen.js";
import { leadsMap, updateRecord } from "./airtable.js";
import { switchOn } from "./switches.js";
import {
  ASK_SLOT_SLACK_SEC,
  CONFIRM_WORDS_SWITCH,
  confirmAckText,
  latestAskAt,
  reminderAckText,
  reminderReplyVerdict,
  type ReminderReply,
} from "../pipeline/reminder-reply.js";

export const CONFIRMATION_CRM_SWITCH = "confirmation_crm";

/** kv key: the class this phone last confirmed. */
export function trialConfirmedKey(phone: string): string {
  return `trial_confirmed:${phone}`;
}

export interface ConfirmMarker {
  /** Epoch of the class that was confirmed. */
  trial: number;
  /** When the lead confirmed. */
  at: number;
  via: "button" | "words" | "staff";
  /** Airtable record the ticks were written to (null = nothing written). */
  rec: string | null;
}

/** Pure. Tolerant read of the kv value. */
export function parseConfirmMarker(value: string | null | undefined): ConfirmMarker | null {
  if (!value) return null;
  try {
    const o = JSON.parse(value) as Partial<ConfirmMarker>;
    if (typeof o.trial !== "number" || typeof o.at !== "number") return null;
    const via = o.via === "button" || o.via === "staff" ? o.via : "words";
    return { trial: o.trial, at: o.at, via, rec: typeof o.rec === "string" && o.rec ? o.rec : null };
  } catch {
    return null;
  }
}

/** Pure. Did the lead confirm the class at `trialEpoch` (same CDMX date)? */
export function isConfirmedTrial(value: string | null | undefined, trialEpoch: number | null): boolean {
  const m = parseConfirmMarker(value);
  return m !== null && trialEpoch !== null && cdmxDateStr(m.trial) === cdmxDateStr(trialEpoch);
}

/** The columns a confirmation touches, as the client config names them. */
export type ConfirmColumns = { confirmed?: string; confirmedNightBefore?: string };

/**
 * Pure. Airtable fields for a confirmation made at `at` for the class at
 * `trial`: `confirmed` always; `confirmedNightBefore` only when it came on a
 * CDMX day before the class day. Columns the client did not configure are left
 * out; no columns ⇒ {} (nothing to write).
 */
export function confirmFields(cols: ConfirmColumns, trial: number, at: number): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (cols.confirmed) out[cols.confirmed] = true;
  if (cols.confirmedNightBefore && cdmxDateStr(at) < cdmxDateStr(trial)) out[cols.confirmedNightBefore] = true;
  return out;
}

/** Pure. The same columns, unticked — for a class that was cancelled or moved. */
export function clearConfirmFields(cols: ConfirmColumns): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (cols.confirmed) out[cols.confirmed] = false;
  if (cols.confirmedNightBefore) out[cols.confirmedNightBefore] = false;
  return out;
}

export interface ArmedRow {
  kind: string;
  due_at: number;
  status: string;
  note: string | null;
  airtable_record_id: string | null;
}

/**
 * Pure. The class this phone is booked for, from its anti-no-show rows: the
 * soonest class that has not started. Reminder rows carry the record id in
 * `airtable_record_id` ("rec…" or "rec…#1" for a second person) and the class
 * in the note; the no-show row carries both in its note.
 */
export function armedTrial(rows: readonly ArmedRow[], now: number): { trial: number; rec: string | null } | null {
  let best: { trial: number; rec: string | null } | null = null;
  for (const r of rows) {
    const chain = decodeChainNote(r.note);
    if (chain.trial === null || chain.trial <= now) continue;
    const raw = r.kind === "no_show_hoy" ? chain.rec : r.airtable_record_id;
    const rec = raw && /^rec/.test(raw) ? (raw.split("#")[0] ?? null) : null;
    if (best === null || chain.trial < best.trial) best = { trial: chain.trial, rec };
    else if (chain.trial === best.trial && !best.rec && rec) best = { trial: chain.trial, rec };
  }
  return best;
}

/** Pure. "hoy a las 8:00 pm" / "mañana lunes a las 8:00 pm" (EN: "tomorrow Monday at 8:00 pm"). */
export function classWhen(trialEpoch: number, now: number, lang: string): string {
  const p = cdmxParts(trialEpoch);
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
  const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  return formatSlotLabel(
    { weekday: weekdayIndex(date) ?? 0, date, time: `${pad(p.hour)}:${pad(p.minute)}` },
    now,
    lang === "en" ? "en" : "es",
  );
}

// ---- I/O -------------------------------------------------------------------------

/** The phone's live anti-no-show rows (UNIQUE(phone, kind, record) autoindex — no scan). */
export async function armedRows(db: D1Database, phone: string): Promise<ArmedRow[]> {
  const { results } = await db
    .prepare(
      `SELECT kind, due_at, status, note, airtable_record_id FROM followups
       WHERE phone = ?1 AND kind IN ('day_before', 'same_day', 'reconfirm', 'no_show_hoy')
         AND status IN ('scheduled', 'sent')`,
    )
    .bind(phone)
    .all<ArmedRow>();
  return results ?? [];
}

function confirmColumns(): ConfirmColumns {
  const m = leadsMap();
  return { confirmed: m.confirmed, confirmedNightBefore: m.confirmedNightBefore };
}

export interface ConfirmDeps {
  updateRecord?: typeof updateRecord;
}

/**
 * Record that `phone` confirmed the class it is booked for. Writes the kv
 * marker, retires a pending second ask, and ticks Airtable (switch + columns
 * permitting). Returns the class, or null when no class is armed. Never throws.
 */
export async function recordTrialConfirmation(
  env: Env,
  phone: string,
  via: ConfirmMarker["via"],
  now: number,
  deps: ConfirmDeps = {},
  rows?: readonly ArmedRow[],
): Promise<{ trial: number; crm: boolean } | null> {
  try {
    const armed = armedTrial(rows ?? (await armedRows(env.DB, phone)), now);
    if (!armed) return null;
    // No second ask for someone who already said yes.
    await env.DB.prepare(
      `UPDATE followups SET status = 'cancelled' WHERE phone = ?1 AND kind = 'reconfirm' AND status = 'scheduled'`,
    )
      .bind(phone)
      .run();
    let crm = false;
    const fields = confirmFields(confirmColumns(), armed.trial, now);
    if (armed.rec && Object.keys(fields).length > 0 && (await switchOn(env.DB, CONFIRMATION_CRM_SWITCH))) {
      try {
        await (deps.updateRecord ?? updateRecord)(env, env.AIRTABLE_TRIALS_TABLE, armed.rec, fields);
        crm = true;
      } catch (err) {
        console.warn(`[trial-confirm] Airtable tick failed for ${phone}: ${String(err)}`);
      }
    }
    const marker: ConfirmMarker = { trial: armed.trial, at: now, via, rec: crm ? armed.rec : null };
    await kvSet(env.DB, trialConfirmedKey(phone), JSON.stringify(marker));
    return { trial: armed.trial, crm };
  } catch (err) {
    console.warn(`[trial-confirm] record failed for ${phone}: ${String(err)}`);
    return null;
  }
}

/**
 * The class this phone confirmed is no longer on (cancelled, or moved to
 * `keepTrial`): drop the marker and untick what recordTrialConfirmation wrote.
 * A marker for `keepTrial` itself is left alone. Never throws.
 */
export async function clearTrialConfirmation(
  env: Env,
  phone: string,
  opts: { keepTrial?: number; onlyTrials?: readonly number[] } = {},
  deps: ConfirmDeps = {},
): Promise<boolean> {
  try {
    const marker = parseConfirmMarker(await kvGet(env.DB, trialConfirmedKey(phone)));
    if (!marker) return false;
    if (opts.keepTrial !== undefined && Math.abs(marker.trial - opts.keepTrial) <= 60) return false;
    if (opts.onlyTrials && !opts.onlyTrials.some((t) => Math.abs(t - marker.trial) <= 60)) return false;
    const fields = clearConfirmFields(confirmColumns());
    if (marker.rec && Object.keys(fields).length > 0 && (await switchOn(env.DB, CONFIRMATION_CRM_SWITCH))) {
      try {
        await (deps.updateRecord ?? updateRecord)(env, env.AIRTABLE_TRIALS_TABLE, marker.rec, fields);
      } catch (err) {
        console.warn(`[trial-confirm] Airtable untick failed for ${phone}: ${String(err)}`);
      }
    }
    await kvDelete(env.DB, trialConfirmedKey(phone));
    return true;
  } catch (err) {
    console.warn(`[trial-confirm] clear failed for ${phone}: ${String(err)}`);
    return false;
  }
}

/** How many messages of ours (bot or staff) exist since `since`. idx_messages_phone_ts range, a handful of rows. */
async function outboundSince(db: D1Database, phone: string, since: number): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM messages WHERE phone = ?1 AND ts >= ?2 AND direction <> 'in'`)
    .bind(phone, since)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * The inbound pipeline's step 5b' in one call: classify a reply to a class
 * reminder (button, exact phrase, or a yes in words), record a confirmation,
 * and hand back what the pipeline does:
 *  - reply "confirm"   → no brain turn; send `ack` when it is not null;
 *  - reply "reschedule" → a brain turn with the <reschedule> hint;
 *  - reply null         → an ordinary turn (the confirmation, if any, is recorded).
 * A bare yes in words is "confirm" only with the switch `reminder_confirm_words`
 * on (it starts off); off, it is recorded and the brain answers as before.
 * Throws only on a D1 failure reading the rows (the caller already fails soft).
 */
export async function handleReminderReply(
  env: Env,
  input: { phone: string; body: string; kind?: string; lang: string; name: string | null; now: number },
  deps: ConfirmDeps = {},
): Promise<{ reply: ReminderReply | null; ack: string | null; confirmed: boolean }> {
  const rows = await armedRows(env.DB, input.phone);
  const reminders = rows.filter((r) => r.kind !== "no_show_hoy").map((r) => ({ kind: r.kind, due_at: r.due_at }));
  const base = { body: input.body, kind: input.kind, reminders, now: input.now };
  // Exact buttons / phrases first (no extra read) …
  let verdict = reminderReplyVerdict({ ...base, outboundSinceAsk: null, wordsOn: false });
  // … then a yes in words, which needs "the reminder is the last thing we said".
  // It is always RECORDED as a confirmation; whether it also ends the turn
  // with the fixed acknowledgement is the switch `reminder_confirm_words`
  // (starts off ⇒ the brain still answers, as before).
  const askAt = latestAskAt(reminders, input.now);
  if (!verdict.reply && askAt !== null && reminderReplyVerdict({ ...base, outboundSinceAsk: null }).confirmed) {
    const n = await outboundSince(env.DB, input.phone, askAt - ASK_SLOT_SLACK_SEC);
    const words = reminderReplyVerdict({ ...base, outboundSinceAsk: n });
    if (words.confirmed) {
      verdict = (await switchOn(env.DB, CONFIRM_WORDS_SWITCH)) ? words : { ...words, reply: null };
    }
  }
  if (!verdict.confirmed) return { reply: verdict.reply, ack: null, confirmed: false };

  const recorded = await recordTrialConfirmation(env, input.phone, verdict.via ?? "words", input.now, deps, rows);
  if (verdict.reply !== "confirm") return { reply: verdict.reply, ack: null, confirmed: true };

  const copy = CLIENT.copy as unknown as Record<string, string | undefined>;
  const en = input.lang === "en";
  const name = greetingName(input.name);
  let ack: string | null = null;
  if (verdict.via === "words") {
    const tplText = en ? copy.reminderConfirmAckEn : copy.reminderConfirmAckEs;
    const cuando = recorded ? classWhen(recorded.trial, input.now, input.lang) : null;
    if (tplText) ack = confirmAckText(tplText, name, cuando);
  }
  if (ack === null) {
    const tplText = en ? copy.reminderAckEn : copy.reminderAckEs;
    if (tplText) ack = reminderAckText(tplText, name);
  }
  return { reply: "confirm", ack, confirmed: true };
}
