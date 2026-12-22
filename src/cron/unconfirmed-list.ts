// Unconfirmed trials for the front desk (2026-12-15).
//
// A reminder nobody answers is the strongest no-show signal we have, and a
// call or a voice note from a person moves it more than a third bot message.
// This sweep posts, in #wa-leads (where staff tasks go), the booked trials
// that are close and still unconfirmed: class time, programme, first name,
// chat link, and the last thing the lead said. About three a day.
//
// Source of truth is AIRTABLE (one read of the trials between now and the end
// of tomorrow, same formula as the Agenda tab), not the bot's reminder rows —
// so a booking typed by staff or made on the website with no bot chat is
// listed too. D1 only adds what the chat knows: confirmed / cancelled markers,
// the last inbound message.
//
// When a trial is listed (each once, kv claim per phone + class date):
//  - a MORNING class (before 12:00) → 20:15 the evening before, after the
//    18:00 reminder and the 19:30 second ask, so someone can still call;
//  - any other class → 45 min after the second-ask slot (2 h 15 after the
//    same-day reminder), never later than 1 h before class.
// A trial booked after its slot passed is listed on the next sweep. A lead who
// wrote in the last 2 h is in a live conversation: not listed yet.
//
// The same read backs a safety net for reminder coverage: an Airtable trial
// this system has NEVER armed, still unarmed 30 min after the net first saw it
// (the booking sync missed it), gets its sequence — switch `reminder_coverage`.
//
// kv switch `unconfirmed_list` — STARTS OFF (the front desk should hear what the
// list is for before it appears): on only at "1". Runs every 15 min
// inside 09:00–21:00 CDMX, behind a kv claim: one Airtable call per run, D1
// reads only for trials that are due and not yet listed.
//
// Pure rules on top, I/O at the bottom.

import type { Env } from "../types.js";
import type { AirtableRecord } from "../services/airtable.js";
import { leadsMap, listLeadsByFormula, resultFieldName } from "../services/airtable.js";
import {
  agendaFormula,
  cdmxMidnight,
  rowFromRecord,
  timeLabel12h,
  type AgendaRow,
} from "../services/agenda-core.js";
import { agendaFields, contactsForAgenda } from "../services/agenda.js";
import { dashboardChatUrl } from "../services/dashboard-link.js";
import { switchOn } from "../services/switches.js";
import { isConfirmedTrial, trialConfirmedKey } from "../services/trial-confirm.js";
import { isCancelledTrial, trialCancelledKey } from "../pipeline/lead-cancel.js";
import { kvClaimIfAbsentOrOlder, kvDelete, kvGet, kvSetIfAbsent, phoneForRecordId } from "../db/queries.js";
import { hasScheduledFollowupOfKind } from "../db/queries-admin.js";
import { greetingName } from "./display-name.js";
import { BOOKING_KINDS } from "./nudges.js";
import { REMINDER_COVERAGE_SWITCH } from "./reminder-coverage.js";
import { EVENING_ASK_MIN, MORNING_CLASS_BEFORE_HOUR, SAME_DAY_ASK_GAP_SEC } from "./second-ask.js";
import { cdmxDateStr, cdmxParts, cdmxToEpoch, DAY } from "./time.js";

export const UNCONFIRMED_LIST_SWITCH = "unconfirmed_list";
export const UNCONFIRMED_SWEEP_KEY = "unconfirmed_list:last_run";
export const UNCONFIRMED_SWEEP_EVERY = 15 * 60;
/** The sweep posts between these CDMX minutes of the day (09:00–21:00). */
export const LIST_FROM_MIN = 9 * 60;
export const LIST_UNTIL_MIN = 21 * 60;
/** Morning classes are listed this long after the evening second ask (19:30 → 20:15). */
export const LIST_AFTER_ASK_SEC = 45 * 60;
/** A same-day listing is never later than this before class. */
export const LIST_MIN_LEAD_SEC = 60 * 60;
/** Too late to call: classes starting sooner than this are not listed. */
export const LIST_CUTOFF_SEC = 20 * 60;
/** A lead who wrote this recently is in a conversation — not listed yet. */
export const ACTIVE_CHAT_SEC = 2 * 3600;
/** Longest quote of the lead's last message. */
export const LAST_SAID_MAX = 90;

/**
 * Pure. When the trial at `trialEpoch` enters the list. `sameDayAt` is the
 * "hoy es tu clase" slot (cron/followups.sameDayReminderAt).
 */
export function listAt(trialEpoch: number, sameDayAt: number): number {
  const p = cdmxParts(trialEpoch);
  if (p.hour < MORNING_CLASS_BEFORE_HOUR) {
    return cdmxToEpoch(p.year, p.month, p.day, 0, EVENING_ASK_MIN, 0) - DAY + LIST_AFTER_ASK_SEC;
  }
  return Math.min(sameDayAt + SAME_DAY_ASK_GAP_SEC + LIST_AFTER_ASK_SEC, trialEpoch - LIST_MIN_LEAD_SEC);
}

/** Pure. Is `now` inside the sweep's posting hours (09:00–21:00 CDMX)? */
export function inListHours(now: number): boolean {
  const p = cdmxParts(now);
  const min = p.hour * 60 + p.minute;
  return min >= LIST_FROM_MIN && min < LIST_UNTIL_MIN;
}

export type ListSkip =
  | "no_date"
  | "not_due"
  | "too_late"
  | "result_marked"
  | "lost"
  | "confirmed"
  | "cancelled"
  | "student"
  | "active_chat";

export interface ListCandidate {
  row: AgendaRow;
  /** A confirmation checkbox is ticked on the Airtable row (bot or staff). */
  crmConfirmed: boolean;
}

/** What the chat knows about a candidate (all optional — a lead with no bot chat has none). */
export interface ListChatState {
  confirmed: boolean;
  cancelled: boolean;
  contactStatus: string | null;
  lastInboundAt: number | null;
}

/** Pure. Step 1 — from the Airtable row alone (no D1): is this trial due for the list? */
export function listDue(c: ListCandidate, sameDayAt: number | null, now: number): { due: true } | { due: false; why: ListSkip } {
  const t = c.row.trialEpoch;
  if (t === null || sameDayAt === null) return { due: false, why: "no_date" };
  if (t - now < LIST_CUTOFF_SEC) return { due: false, why: "too_late" };
  if (c.row.resultClass === "attended" || c.row.resultClass === "enrolled" || c.row.enrolled) {
    return { due: false, why: "result_marked" };
  }
  if (c.row.lost) return { due: false, why: "lost" };
  if (c.crmConfirmed) return { due: false, why: "confirmed" };
  if (now < listAt(t, sameDayAt)) return { due: false, why: "not_due" };
  return { due: true };
}

/** Pure. Step 2 — with the chat state: list it, or why not. */
export function listVerdict(chat: ListChatState, now: number): { list: true } | { list: false; why: ListSkip; final: boolean } {
  if (chat.confirmed) return { list: false, why: "confirmed", final: true };
  if (chat.cancelled) return { list: false, why: "cancelled", final: true };
  if (chat.contactStatus === "student") return { list: false, why: "student", final: true };
  // Not final: re-evaluated next sweep, once the conversation goes quiet.
  if (chat.lastInboundAt !== null && now - chat.lastInboundAt < ACTIVE_CHAT_SEC) {
    return { list: false, why: "active_chat", final: false };
  }
  return { list: true };
}

/** How long the booking sync gets to arm a new Airtable trial before the net does (two sync cycles). */
export const COVERAGE_GRACE_SEC = 30 * 60;

/** kv mark: when the net first saw an Airtable trial the booking sync had not armed. */
export function coverageSeenKey(recordId: string, trialEpoch: number): string {
  return `coverage_seen:${recordId}:${cdmxDateStr(trialEpoch)}`;
}

/** Pure. Arm now? Only when the record was first seen unarmed at least COVERAGE_GRACE_SEC ago. */
export function coverageDue(firstSeenAt: number | null, now: number): boolean {
  return firstSeenAt !== null && now - firstSeenAt >= COVERAGE_GRACE_SEC;
}

/** kv claim: a trial is listed once per phone (or record, without a phone) + class date. */
export function listedKey(row: Pick<AgendaRow, "phone" | "recordId">, trialEpoch: number): string {
  return `unconfirmed_listed:${row.phone ?? row.recordId}:${cdmxDateStr(trialEpoch)}`;
}

export interface ListEntry {
  trialEpoch: number;
  /** "Adultos · BJJ" */
  programme: string;
  /** First name of the person on WhatsApp ("" when unusable). */
  firstName: string;
  /** The child who trains, when the booking names one. */
  child: string | null;
  chatUrl: string | null;
  /** Shown when there is no chat link: the phone as Airtable has it. */
  phoneRaw: string | null;
  lastSaid: { body: string; ts: number } | null;
  optedOut: boolean;
}

/** Pure. "hoy" / "mañana" + "7:00 am". */
export function whenLabel(trialEpoch: number, now: number): string {
  const day = cdmxDateStr(trialEpoch) === cdmxDateStr(now) ? "Hoy" : cdmxDateStr(trialEpoch) === cdmxDateStr(now + DAY) ? "Mañana" : cdmxDateStr(trialEpoch);
  return `${day} ${timeLabel12h(trialEpoch)}`;
}

/** Pure. "hace 3 h" / "hace 25 min" / "ayer" / "hace 4 días". */
export function agoLabel(ts: number, now: number): string {
  const d = Math.max(0, now - ts);
  if (d < 3600) return `hace ${Math.max(1, Math.round(d / 60))} min`;
  if (d < DAY) return `hace ${Math.round(d / 3600)} h`;
  const days = Math.round(d / DAY);
  return days === 1 ? "ayer" : `hace ${days} días`;
}

function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Pure. One line of the list. */
export function entryLine(e: ListEntry, now: number): string {
  const who = e.firstName || "Sin nombre";
  const kid = e.child ? ` (entrena: ${e.child})` : "";
  const link = e.chatUrl ? `<${e.chatUrl}|abrir chat>` : e.phoneRaw ? `tel. ${e.phoneRaw} (sin chat con el bot)` : "sin teléfono";
  const said = e.lastSaid
    ? `última: «${clip(e.lastSaid.body, LAST_SAID_MAX)}» (${agoLabel(e.lastSaid.ts, now)})`
    : "nunca ha escrito al bot";
  const out = e.optedOut ? " · ⚠️ pidió no recibir mensajes: solo llamada" : "";
  return `• *${whenLabel(e.trialEpoch, now)}* · ${e.programme || "programa sin definir"} — *${who}*${kid} · ${link} · ${said}${out}`;
}

/** Pure. The #wa-leads task note, soonest class first. null when there is nothing to list. */
export function listNote(entries: readonly ListEntry[], now: number): string | null {
  if (entries.length === 0) return null;
  const sorted = [...entries].sort((a, b) => a.trialEpoch - b.trialEpoch);
  const n = sorted.length;
  return (
    `📋 *${n === 1 ? "1 clase de prueba sin confirmar" : `${n} clases de prueba sin confirmar`}* — llámenle o mándenle nota de voz:\n` +
    sorted.map((e) => entryLine(e, now)).join("\n") +
    `\nCuando confirme, marquen «${leadsMap().confirmed ?? "confirmada"}» en Airtable. Si cancela o cambia de día, muevan la fecha.`
  );
}

/** Pure. "Adultos · BJJ, Muay Thai". */
export function programmeLabel(row: Pick<AgendaRow, "programa" | "actividad">): string {
  return [row.programa, row.actividad.join(", ")].filter((s): s is string => !!s && s.trim() !== "").join(" · ");
}

function cellTicked(v: unknown): boolean {
  return v === true || v === 1 || (typeof v === "string" && /^(1|true|checked)$/i.test(v.trim()));
}

/** Pure. Airtable records → candidates (the confirmation columns come from the client config). */
export function toCandidates(
  records: readonly AirtableRecord[],
  map: ReturnType<typeof leadsMap>,
  resultField: string,
): ListCandidate[] {
  return records.map((r) => ({
    row: rowFromRecord(r, map, resultField),
    crmConfirmed:
      (!!map.confirmed && cellTicked(r.fields[map.confirmed])) ||
      (!!map.confirmedNightBefore && cellTicked(r.fields[map.confirmedNightBefore])),
  }));
}

// ---- I/O -------------------------------------------------------------------------

export interface UnconfirmedListDeps {
  postTaskNote: (text: string) => Promise<void>;
  /** "hoy es tu clase" slot for a trial (cron/followups.sameDayReminderAt). */
  sameDayAt: (trialEpoch: number) => number;
  /** Arm the anti-no-show sequence of a trial the booking sync never saw. */
  arm: (phone: string, recordId: string, trialIso: string) => Promise<void>;
  listTrials?: (env: Env, fromEpoch: number, toEpoch: number) => Promise<AirtableRecord[]>;
}

export interface UnconfirmedListResult {
  trials: number;
  listed: number;
  armed: number;
}

async function listTrialsDefault(env: Env, fromEpoch: number, toEpoch: number): Promise<AirtableRecord[]> {
  const m = leadsMap();
  const fields = [...agendaFields(env)];
  if (m.confirmed) fields.push(m.confirmed);
  if (m.confirmedNightBefore) fields.push(m.confirmedNightBefore);
  return listLeadsByFormula(env, agendaFormula(m.trialDateTime, { fromEpoch, toEpoch }), [...new Set(fields)], {
    maxRecords: 200,
  });
}

/** The lead's newest inbound message (idx_messages_phone_ts, newest first). */
async function lastInbound(db: D1Database, phone: string): Promise<{ body: string; ts: number } | null> {
  const row = await db
    .prepare(`SELECT body, ts FROM messages WHERE phone = ?1 AND direction = 'in' ORDER BY ts DESC LIMIT 1`)
    .bind(phone)
    .first<{ body: string | null; ts: number }>();
  return row ? { body: row.body ?? "", ts: row.ts } : null;
}

/**
 * One sweep. null when gated off (outside 09:00–21:00, both switches off, or
 * it ran less than 15 min ago). Never throws past the Airtable read — the
 * dispatcher's safe() wrapper logs that one.
 */
export async function runUnconfirmedList(env: Env, deps: UnconfirmedListDeps, now: number): Promise<UnconfirmedListResult | null> {
  if (!inListHours(now)) return null;
  if (!(await kvClaimIfAbsentOrOlder(env.DB, UNCONFIRMED_SWEEP_KEY, now, UNCONFIRMED_SWEEP_EVERY))) return null;
  const listOn = await switchOn(env.DB, UNCONFIRMED_LIST_SWITCH);
  const coverageOn = await switchOn(env.DB, REMINDER_COVERAGE_SWITCH);
  if (!listOn && !coverageOn) return null;

  const records = await (deps.listTrials ?? listTrialsDefault)(env, now, cdmxMidnight(now, 2));
  const candidates = toCandidates(records, leadsMap(), resultFieldName(env)).filter(
    (c) => c.row.trialEpoch !== null && c.row.trialEpoch > now,
  );
  const res: UnconfirmedListResult = { trials: candidates.length, listed: 0, armed: 0 };

  // ---- coverage net: a trial the booking sync never armed ----
  if (coverageOn) {
    for (const c of candidates) {
      const { row } = c;
      if (!row.phone || !row.trialIso || row.resultClass === "attended" || row.resultClass === "enrolled" || row.lost) continue;
      try {
        if ((await phoneForRecordId(env.DB, row.recordId)) !== null) continue; // known record
        if (await hasScheduledFollowupOfKind(env.DB, row.phone, BOOKING_KINDS)) continue; // another booking is live
        if (isCancelledTrial(await kvGet(env.DB, trialCancelledKey(row.phone)), row.trialEpoch)) continue;
        // The booking sync runs every 15 min and owns new bookings (it sends
        // the confirmation and the questionnaire). The net only steps in for
        // a record that has gone unseen for COVERAGE_GRACE_SEC.
        const seenKey = coverageSeenKey(row.recordId, row.trialEpoch!);
        const firstSeen = Number(await kvGet(env.DB, seenKey));
        if (!coverageDue(Number.isFinite(firstSeen) && firstSeen > 0 ? firstSeen : null, now)) {
          await kvSetIfAbsent(env.DB, seenKey, String(now));
          continue;
        }
        await deps.arm(row.phone, row.recordId, row.trialIso);
        res.armed++;
      } catch (err) {
        console.warn(`[unconfirmed-list] coverage arm failed for ${row.recordId}: ${String(err)}`);
      }
    }
  }

  // ---- the list ----
  if (listOn) {
    const due = candidates.filter((c) => listDue(c, c.row.trialEpoch === null ? null : deps.sameDayAt(c.row.trialEpoch), now).due);
    const contacts = await contactsForAgenda(env.DB, due.map((c) => c.row.phone).filter((p): p is string => !!p));
    const entries: ListEntry[] = [];
    const claimed: string[] = [];
    for (const { row } of due) {
      const trial = row.trialEpoch!;
      try {
        const key = listedKey(row, trial);
        if ((await kvGet(env.DB, key)) !== null) continue; // already listed
        const contact = row.phone ? (contacts.get(row.phone) ?? null) : null;
        const chat: ListChatState = {
          confirmed: row.phone ? isConfirmedTrial(await kvGet(env.DB, trialConfirmedKey(row.phone)), trial) : false,
          cancelled: row.phone ? isCancelledTrial(await kvGet(env.DB, trialCancelledKey(row.phone)), trial) : false,
          contactStatus: contact?.status ?? null,
          lastInboundAt: contact?.lastInboundAt ?? null,
        };
        const verdict = listVerdict(chat, now);
        if (!verdict.list) {
          // A final "no" is claimed too, so the trial is not re-read every sweep.
          if (verdict.final) await kvSetIfAbsent(env.DB, key, `skip:${verdict.why}`);
          continue;
        }
        if (!(await kvSetIfAbsent(env.DB, key, String(now)))) continue;
        claimed.push(key);
        entries.push({
          trialEpoch: trial,
          programme: programmeLabel(row),
          firstName: greetingName(row.leadName ?? contact?.name ?? null),
          child: row.childName ? greetingName(row.childName) || null : null,
          chatUrl: row.phone && contact ? dashboardChatUrl(env, row.phone) : null,
          phoneRaw: row.phoneRaw,
          lastSaid: row.phone && contact ? await lastInbound(env.DB, row.phone) : null,
          optedOut: contact?.status === "opted_out",
        });
      } catch (err) {
        console.warn(`[unconfirmed-list] ${row.recordId} failed: ${String(err)}`);
      }
    }
    const note = listNote(entries, now);
    if (note) {
      try {
        await deps.postTaskNote(note);
        res.listed = entries.length;
      } catch (err) {
        // Slack failed: release the claims so the next sweep lists them again.
        for (const k of claimed) await kvDelete(env.DB, k).catch(() => {});
        throw err;
      }
    }
  }
  if (res.listed || res.armed) console.log(`[unconfirmed-list] ${JSON.stringify(res)}`);
  return res;
}
