// Evidence before accusation (2026-12-01). The no-show chain (post-trial.ts:
// no_show_hoy at class + 2 h, no_show_d2, no_show_d7, legacy no_show_d3) used
// to go out whenever Airtable's `Resultado` was still empty — and the front
// desk never marks about one trial in five. A lead who tapped «Ahí estaré»,
// came to the 9 am class and got "parece que hoy no pudiste llegar" at 11:01;
// a Baby Fight Club family the owner had met in person got it too.
//
// Pure module. The send path (post-trial.ts processPostTrial) feeds it what it
// already knows + ONE indexed read of the lead's messages since the start of
// the class day, and gets back send / stop / hold:
//   - Airtable says No asistió → send (unchanged).
//   - Asistió / Se inscribió / Reprogramó / Perdido / date moved or cleared /
//     record gone → stop (unchanged, noShowRecordGate).
//   - Resultado empty (or unreadable) AND the lead confirmed that day, or a
//     human on the team wrote after class start, or the lead wrote after class
//     start something that is not a cancellation → HOLD: nothing goes to the
//     lead, ONE #wa-leads task asks staff to mark attendance, and the Airtable
//     watcher (followups.ts processResult) revives the held chain when they
//     mark "No asistió" — a real no-show is delayed, never lost.
//   - Resultado empty, no evidence → send (unchanged).
// Also here: which program the BOOKED CLASS is for (bookedClassBand), so the
// adult/kids/baby wording never comes from a stale qualification.

import type { ProgramBand } from "../types.js";
import type { BookingRecord } from "../services/airtable.js";
import { classifyResult, isLostResult, normalizeResult } from "../services/airtable.js";
import { detectLeadCancel } from "../pipeline/lead-cancel.js";
import { classifyReminderReply } from "../pipeline/reminder-reply.js";
import { normalizeText } from "../pipeline/campaigns.js";
import { slotGroup } from "../services/age-band.js";
import { SLOTS, type Slot } from "../brain/slots.gen.js";
import { CLIENT } from "../client.gen.js";
import { cdmxDateStr, cdmxHintContext, cdmxParts, cdmxToEpoch } from "./time.js";

/** kv kill switch: "0" = off (no-show chain behaves exactly as before). Missing = ON. */
export const NO_SHOW_EVIDENCE_SWITCH = "no_show_evidence_gate";

/** kv marker of a held chain (one per phone + class date): the #wa-leads task
 *  throttle AND what tells the result watcher to revive the held rows. */
export function noShowHeldKey(phone: string, trialEpoch: number): string {
  return `no_show_held:${phone}:${cdmxDateStr(trialEpoch)}`;
}

// ---- Airtable state ----------------------------------------------------------

/** What the re-read Airtable record says about the class the chain was armed for. */
export type NoShowResultState =
  /** No record id on the row / no reader injected: nothing to compare. */
  | "unchecked"
  /** `Resultado` empty (or only values that are not an outcome). */
  | "empty"
  | "no_show"
  | "attended"
  | "enrolled"
  | "rescheduled"
  | "lost"
  | "moved"
  | "date_cleared"
  | "record_gone";

/** Pure. The record re-read at send time → its state for the class armed at `armedTrial`. */
export function noShowResultState(
  rec: BookingRecord | null | undefined,
  armedTrial: number | null,
): NoShowResultState {
  if (rec === undefined) return "unchecked";
  if (rec === null) return "record_gone";
  if (!rec.trialDateTimeIso) return "date_cleared";
  const t = Math.floor(Date.parse(rec.trialDateTimeIso) / 1000);
  if (armedTrial !== null && Number.isFinite(t) && Math.abs(t - armedTrial) > 60) return "moved";
  const action = classifyResult(rec.result);
  if (action === "attended" || action === "enrolled") return action;
  if (isLostResult(rec.result)) return "lost";
  if (normalizeResult(rec.result).includes("reprogram")) return "rescheduled";
  return action === "no_show" ? "no_show" : "empty";
}

// ---- evidence from the chat ----------------------------------------------------

export interface NoShowEvidence {
  /** «Ahí estaré» (button or the exact typed phrase) on the class day, before
   *  class start, not followed by a cancellation. */
  confirmed: boolean;
  /** A human on the team (dashboard composer or the WhatsApp app — echo)
   *  wrote to the lead after class start. */
  staffAfterClass: boolean;
  /** What the lead wrote after class start: nothing, a cancellation /
   *  reschedule, or anything else ("ya llegué", "gracias, me encantó"). */
  leadAfterClass: "none" | "cancel" | "other";
}

export const NO_EVIDENCE: NoShowEvidence = { confirmed: false, staffAfterClass: false, leadAfterClass: "none" };

/** Start (epoch s) of the CDMX day of `epoch` — the evidence read's lower bound. */
export function cdmxDayStart(epoch: number): number {
  const p = cdmxParts(epoch);
  return cdmxToEpoch(p.year, p.month, p.day, 0, 0, 0);
}

const NO_SHOW_ADMISSION =
  /\bno\s+(?:pude|pudimos|pudo|pudieron|alcance|alcanzamos|llegue|llegamos|llego|fui|fuimos)\b|\bse\s+me\s+(?:complico|hizo\s+tarde|paso)\b/;

/** Pure. A cancellation / reschedule in the lead's words (or the «Necesito reagendar» button). */
export function isCancellationText(body: string): boolean {
  if (detectLeadCancel(body) !== null) return true;
  if (/cancel|no\s+voy\s+a\s+poder|no\s+podr[eé]|\bya\s+no\b/i.test(body)) return true;
  // Owning up to the no-show after the fact ("no pude llegar", "no fuimos").
  if (NO_SHOW_ADMISSION.test(normalizeText(body))) return true;
  return classifyReminderReply({ body, kind: "button", reminders: [], now: 0 }) === "reschedule";
}

/** Pure. «Ahí estaré» / "I'll be there" — the reminder-reply path's confirm set. */
export function isConfirmText(body: string): boolean {
  return classifyReminderReply({ body, kind: "button", reminders: [], now: 0 }) === "confirm";
}

/**
 * Pure. Evidence from the lead's messages since the start of the class day
 * (any order; the bot's own sends are ignored).
 */
export function noShowEvidence(
  messages: readonly { direction: string; body: string; ts: number }[],
  trialEpoch: number,
): NoShowEvidence {
  const dayStart = cdmxDayStart(trialEpoch);
  const msgs = [...messages].filter((m) => m.ts >= dayStart).sort((a, b) => a.ts - b.ts);
  let confirmedAt: number | null = null;
  let cancelledAt: number | null = null;
  let staffAfterClass = false;
  let leadAfter: NoShowEvidence["leadAfterClass"] = "none";
  for (const m of msgs) {
    if (m.direction === "out_human" || m.direction === "out_human_echo") {
      if (m.ts >= trialEpoch) staffAfterClass = true;
      continue;
    }
    if (m.direction !== "in") continue;
    const body = m.body ?? "";
    const cancel = isCancellationText(body);
    if (cancel) cancelledAt = m.ts;
    else if (m.ts < trialEpoch && isConfirmText(body)) confirmedAt = m.ts;
    if (m.ts >= trialEpoch) {
      // Any cancellation after class start wins over a chatty "gracias".
      if (cancel) leadAfter = "cancel";
      else if (leadAfter === "none" && normalizeText(body) !== "") leadAfter = "other";
    }
  }
  const confirmed = confirmedAt !== null && (cancelledAt === null || cancelledAt < confirmedAt);
  return { confirmed, staffAfterClass, leadAfterClass: leadAfter };
}

// ---- the decision ----------------------------------------------------------------

export type NoShowStep = "hoy" | "d2" | "d7" | "d3";

export type HoldReason = "confirmed" | "staff_after_class" | "lead_after_class";

export type NoShowDecision =
  | { action: "send" }
  | { action: "stop"; why: string }
  | { action: "hold"; why: HoldReason };

const STOP_STATES: readonly NoShowResultState[] = [
  "attended",
  "enrolled",
  "rescheduled",
  "lost",
  "moved",
  "date_cleared",
  "record_gone",
];

/**
 * Pure. May a no-show touch go out now?
 *
 *  - `result`: noShowResultState of the record re-read just now.
 *  - `evidence`: noShowEvidence (NO_EVIDENCE when the trial epoch is unknown).
 *  - `leadWroteSinceArmed`: the long-standing stop "the lead wrote in since the
 *    row was armed (no_show_hoy: since class start)" — a real conversation the
 *    brain and humans own. With an empty Resultado and a non-cancelling message
 *    it becomes a HOLD (staff are asked to mark attendance) instead of a silent
 *    stop; with "No asistió" or a cancellation it stays a stop.
 *  - `gateOn`: kv `no_show_evidence_gate` (false ⇒ exactly the old behaviour).
 *
 * The step does not change the rule (d2 / d7 / legacy d3 re-check the same
 * evidence — a held chain is never continued behind staff's back); it is an
 * input so the table test covers every step.
 */
export function decideNoShowTouch(input: {
  step: NoShowStep;
  result: NoShowResultState;
  evidence: NoShowEvidence;
  leadWroteSinceArmed: boolean;
  gateOn: boolean;
}): NoShowDecision {
  const { result, evidence, gateOn } = input;
  if (STOP_STATES.includes(result)) return { action: "stop", why: result };
  const unmarked = result === "empty" || result === "unchecked";
  if (input.leadWroteSinceArmed) {
    if (gateOn && unmarked && evidence.leadAfterClass === "other") return { action: "hold", why: "lead_after_class" };
    return { action: "stop", why: "lead_wrote" };
  }
  if (!gateOn || !unmarked) return { action: "send" };
  if (evidence.confirmed) return { action: "hold", why: "confirmed" };
  if (evidence.staffAfterClass) return { action: "hold", why: "staff_after_class" };
  if (evidence.leadAfterClass === "other") return { action: "hold", why: "lead_after_class" };
  return { action: "send" };
}

// ---- copy for staff (Spanish, #wa-leads task + #bot-ops ops_log) ------------------

const REASON_ES: Record<HoldReason, string> = {
  confirmed: "confirmó que venía («Ahí estaré») y nadie marcó la asistencia",
  staff_after_class: "alguien del equipo le escribió después de la clase y nadie marcó la asistencia",
  lead_after_class: "escribió después de la clase y nadie marcó la asistencia",
};

const BAND_LABEL: Record<ProgramBand, string> = {
  adults: "adultos",
  kids: "Kids",
  teens: "Teens",
  mini: "Mini Muay Thai",
  baby: "Baby Fight Club",
};

function hhmm(epoch: number): string {
  const p = cdmxParts(epoch);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** "Clase de prueba Kids del 2026-11-27 a las 12:00". */
export function classLabel(trialEpoch: number, band: ProgramBand | null): string {
  const prog = band ? ` ${BAND_LABEL[band]}` : "";
  return `clase de prueba${prog} del ${cdmxDateStr(trialEpoch)} a las ${hhmm(trialEpoch)}`;
}

/** The ONE #wa-leads task per held chain (followups.ts prefixes "📝 "). */
export function heldTaskText(lead: string, trialEpoch: number, band: ProgramBand | null, why: HoldReason): string {
  return (
    `${lead} — ${classLabel(trialEpoch, band)}: ${REASON_ES[why]} — márcala en Airtable ` +
    `(Asistió / No asistió). El bot NO le mandó el «no pudiste llegar»; si marcas No asistió, sale el de reagendar.`
  );
}

/** The ops_log line for every held touch. */
export function heldOpsNote(kind: string, lead: string, why: HoldReason, taskPosted: boolean): string {
  return (
    `⏸️ ${kind} retenido para ${lead}: ${REASON_ES[why]} (Resultado vacío). ` +
    (taskPosted ? "Tarea en #wa-leads." : "La tarea ya estaba en #wa-leads.")
  );
}

// ---- which program the booked class is for ----------------------------------

function bandOfGroup(g: NonNullable<Slot["group"]>): ProgramBand {
  return g === "adult" ? "adults" : g;
}

function chainFamily(b: ProgramBand): "adults" | "kids" | "baby" {
  return b === "baby" ? "baby" : b === "adults" ? "adults" : "kids";
}

/** Airtable `Programa` cell → band, through the client's audienceValues map. */
export function bandFromProgramaCell(cell: unknown): ProgramBand | null {
  const raw = Array.isArray(cell) ? cell[0] : cell;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const want = normalizeText(raw);
  const values = (CLIENT.airtableLeads?.audienceValues ?? {}) as Record<string, string>;
  for (const [key, label] of Object.entries(values)) {
    if (normalizeText(label) !== want) continue;
    if (key === "adult") return "adults";
    if (key === "kid") return "kids";
    if (key === "baby" || key === "mini" || key === "teens") return key;
  }
  return null;
}

/**
 * Pure. The program band of the BOOKED class, for the wording of every
 * no-show / post-trial message. A stale qualification (an adult whose profile
 * still carries a child age from an earlier chat) used to pick the "su peque"
 * copy for an adult's class.
 *
 *  1. The slot grid at the class's weekday + time: the groups taught there.
 *     Exactly one family (adults / kids+teens / baby) ⇒ that band (the
 *     record's Programa or the contact's band breaks a kids-vs-teens tie).
 *  2. Mixed hour (Saturday: adults next to Kids or Baby Fight Club) or a time
 *     not on the grid ⇒ the record's `Programa`, then the child-name cell /
 *     questionnaire version, then the contact's band.
 */
export function bookedClassBand(
  input: {
    trialEpoch: number | null;
    record?: Pick<BookingRecord, "audience" | "childName" | "cuestionarioVersion"> | null;
  },
  contactBand: ProgramBand,
  schedule: readonly Slot[] = SLOTS,
): ProgramBand {
  const recBand = bandFromProgramaCell(input.record?.audience);
  let candidates: ProgramBand[] = [];
  if (input.trialEpoch !== null && Number.isFinite(input.trialEpoch)) {
    const wd = cdmxHintContext(input.trialEpoch).weekdayIdx;
    const time = hhmm(input.trialEpoch);
    candidates = [...new Set(schedule.filter((s) => s.weekday === wd && s.time === time).map((s) => bandOfGroup(slotGroup(s))))];
  }
  if (candidates.length > 0) {
    if (recBand && candidates.includes(recBand)) return recBand;
    const families = new Set(candidates.map(chainFamily));
    if (families.size === 1) return candidates.includes(contactBand) ? contactBand : candidates[0]!;
  }
  if (recBand) return recBand;
  // Which side of the adult / minor line: the record's child name or
  // questionnaire version first, the contact's band last.
  const child = input.record?.childName;
  const hasChild = (Array.isArray(child) ? child.join("") : typeof child === "string" ? child : "").trim() !== "";
  const version = typeof input.record?.cuestionarioVersion === "string" ? input.record.cuestionarioVersion : null;
  const hinted = hasChild || version === "kids" || version === "bfc" ? "minor" : version === "adultos" ? "adult" : null;
  const side = hinted ?? (contactBand === "adults" ? "adult" : "minor");
  const onSide = (b: ProgramBand): boolean => (b === "adults") === (side === "adult");
  if (candidates.length === 0) {
    if (!hinted || onSide(contactBand)) return contactBand;
    return side === "adult" ? "adults" : version === "bfc" ? "baby" : "kids";
  }
  // Mixed hour (Saturday): stay inside what the hour actually teaches.
  if (candidates.includes(contactBand) && onSide(contactBand)) return contactBand;
  if (version === "bfc" && candidates.includes("baby")) return "baby";
  return candidates.find(onSide) ?? contactBand;
}
