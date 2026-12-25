// Anti-no-show + re-engagement engine: pure scheduling (scheduleTrialSequence)
// plus the tick processor (runDueFollowups) and Airtable syncs.
//
// FollowupKind lacks a dedicated "attendance_check" member, so the T+3h Slack
// attendance prompt rides on kind='custom' with note='attendance_check'. See
// docs/notes-d.md — E may promote it to a first-class kind later.
//
// What happens AFTER the class lives in ./post-trial.ts (the attended-and-
// didn't-sign-up chain and the second no-show touch); processResult below is
// what arms both.

import type { Contact, Env, Followup, FollowupWrite, NoteOpts } from "../types.js";
import {
  scheduleFollowup,
  rescheduleFollowup,
  cancelFollowupForRecord,
  cancelFollowupsOfOtherRecords,
  markFollowup,
  claimFollowupForSend,
  releaseFollowupClaim,
  releaseStaleSendClaims,
  dueFollowups,
  kvGet,
  phoneForRecordId,
  kvSet,
  kvDelete,
  getContact,
  upsertContact,
  setContactStatus,
  cancelFollowups,
  lastBotMessage,
  lastStaffMessageTs,
  kvSetIfAbsent,
  kvClaimIfAbsentOrOlder,
  recentMessages,
  cancelReminderRowsForRecord,
  scheduleOrReviveFollowup,
} from "../db/queries.js";
import { noShowHeldKey } from "./no-show-evidence.js";
import { enrolledReactionFresh, guideLinkFor, loadOnlineEnrol, onlineMarkerFresh } from "../services/online-enrol.js";
import {
  REMINDER_COVERAGE_SWITCH,
  dayBeforeSentKey,
  isStaleNoShow,
  reminderAttempts,
  resultBlocksReminder,
  staleNoShowKey,
  staleNoShowValue,
} from "./reminder-coverage.js";
import { switchOn } from "../services/switches.js";
import {
  SECOND_ASK_SWITCH,
  SECOND_ASK_TEMPLATE,
  secondAskAt,
  secondAskAttempts,
  secondAskGate,
  secondAskText,
  type SecondAskStopReason,
} from "./second-ask.js";
import {
  armedRows,
  classWhen,
  clearTrialConfirmation,
  isConfirmedTrial,
  trialConfirmedKey,
} from "../services/trial-confirm.js";
import {
  RESCHEDULE_CRM_SWITCH,
  cancelCrmRecord,
  cancelCrmVerdict,
  clearTrialDateFields,
} from "../services/trial-cancel-crm.js";
import { fetchTemplateCatalog, findTemplate, type TemplateCatalog } from "../services/blast-templates.js";
import {
  bookingRecordedKey,
  bookingRecordedValue,
  parseBookingRecordedMarker,
} from "../services/booking-core.js";
import {
  cancelFollowupsByKinds,
  getCampaign,
  hasScheduledFollowupOfKind,
} from "../db/queries-admin.js";
import {
  attributionFor,
  withAttribution,
  type LinkAttribution,
} from "../services/booking-link.js";
import {
  sendText,
  sendTemplate,
  sendMedia,
  uploadMedia,
  WindowClosedError,
  OptedOutError,
} from "../services/send.js";
import { channelOf, displayContact } from "../services/channel.js";
import { afterBookingConfirmed, sendFirstClassConfirmation, syncCuestionario } from "../services/cuestionario.js";
import { DIRECTIONS_FOLLOWUP_KIND, directionsFallbackAt, sendDirectionsVideo } from "../services/directions-video.js";
import { cellText, dayBeforeMotivoText } from "../services/cuestionario-core.js";
import { isCuestionarioVersion, type CuestionarioVersion } from "../services/cuestionario-token.js";
import type { CronSlackDeps, ResultSlackDeps } from "./deps.js";
import { taskNote } from "./deps.js";
import { isDeclineCancelKind } from "../pipeline/decline.js";
import {
  CEILING_ENFORCED_KINDS,
  SEND_CEILING,
  ceilingNote,
  ceilingVerdict,
  sentChasingAts,
} from "./send-ceiling.js";
import { clearDecline, getDeclineMarker, isDeclined } from "../services/decline-stop.js";
import { courseSoftDecline, isCourseKind } from "../services/course.js";
import {
  clampToWindow,
  cdmxToEpoch,
  cdmxParts,
  cdmxDateStr,
  cdmxIso,
  DAY,
} from "./time.js";
import { isQuietHour, next8am, shiftOutOfQuiet } from "./quiet.js";
import { aiFollowupNote, aiFollowupNoteMeta, isAiFollowupKind, newAiFollowupTick, type AiFollowupTick } from "./ai-followup.js";
import { greetingName } from "./display-name.js";
import {
  airtableFetch,
  baseUrl,
  updateRecord,
  listRecentBookings,
  listStudents,
  normalizeMxPhone,
  normalizeResult,
  classifyResult,
  isLostResult,
  getBookingRecord,
  leadsMap,
  type BookingRecord,
  type ListStudentsResult,
  type TrialResult,
} from "../services/airtable.js";
import { SILENT, policySkipNote, type LeadEngagement } from "./nudge-policy.js";
import { gateStopKey, gateStopNoteText, type FollowupStopReason } from "./followup-gate.js";
import { armCourseForPhone, processCourseFollowup, processCoursePaidConfirm, type CourseTemplateTick } from "./course-followups.js";
import { engagementByPhone } from "../db/nudge-engagement.js";
import {
  processNudge,
  processExtendedNudge,
  lookupEngagement,
  loadFollowupState,
  hasPendingApproval,
  gateNudge,
  endsWithQuestion,
  openQuestionGuardSeconds,
  OPEN_QUESTION_GUARD_SECONDS,
  ALL_EXTENDED_KINDS,
  ALL_NUDGE_KINDS,
  BOOKING_KINDS,
  slotCta,
  type NudgeKind,
  type ExtendedKind,
} from "./nudges.js";
import {
  ATTENDED_CHAIN_KINDS,
  attendedCardText,
  chainKey,
  trialAttendedKey,
  computeNoShowSequence,
  computePostTrialCardAt,
  computePostTrialSequence,
  decodeCardNote,
  decodeChainNote,
  encodeCardNote,
  encodeChainNote,
  NO_SHOW_CHAIN_KINDS,
  noShowStepsForResult,
  POST_TRIAL_CARD_KIND,
  processPostTrial,
  POST_TRIAL_ALL_KINDS,
  POST_TRIAL_MAX_AGE,
  type FollowUpKindHere,
} from "./post-trial.js";
import { captureCapiEvent, captureResultCapiEvents } from "../services/meta-capi.js";
import { parseStaffLaterNote, sendStaffText, staffSendClaimKey } from "../services/staff-send.js";
import { auditStaffSend } from "../services/slot-audit.js";
import {
  claimBookingConfirmation,
  releaseBookingConfirmation,
  slotFromIso,
} from "../services/confirm-once.js";
import { CLIENT } from "../client.gen.js";
import { detectLeadCancel, isCancelledTrial, trialCancelledKey } from "../pipeline/lead-cancel.js";
import { trialDayCheck } from "../services/trial-day-check.js";
import { applyNoClassCancellation } from "../services/trial-cancel.js";
import { renderCopy } from "../client-config.js";
import {
  nameParam,
  tpl,
  bodyParams,
  templateFirstName,
} from "../services/template-params.js";
import { checkinUrl, qrPng, trialCheckinUrl } from "../services/qr-png.js";
import { sendTextWithTrialQr, trialQrEnabled } from "../services/trial-qr.js";
import { studentQrSameCaption, trialQrSentKey } from "../services/trial-qr-core.js";
import { sendOriginQuestion } from "../services/origin-question.js";
import { processComeback, sendPromisedFallback } from "./comeback.js";
import {
  ALUMNOS_TABLE,
  LEAD_ALUMNOS_FIELD,
  STUDENT_KIT_DELAY,
  STUDENT_KIT_KIND,
  alumnoFromFields,
  linkedIds,
  runStudentKit,
  type KitIo,
} from "./student-kit.js";

const ATTENDANCE_NOTE = "attendance_check";
/** How long after the trial a late-marked Airtable result still sends its message. */
export const RESULT_NO_SHOW_MAX_AGE = 7 * 86400;
export const RESULT_ENROLLED_MAX_AGE = 14 * 86400;
/** Claim window of processResult's enrolment lock (cron vs push hook race). */
export const RESULT_LOCK_SEC = 120;

/**
 * What processResult did. Only the enrolled values are meaningful to callers
 * (the push hook reports them); the cron ignores the return value.
 *  - "sent": welcome sent (free-form, template, or the IG/FB Slack hand-off)
 *  - "skipped": enrolled but silent (Baja, or the trial is outside the window)
 *  - "already": this record+value was handled before (kv marker)
 *  - "busy": another caller holds the enrolment claim right now
 *  - "none": no actionable value; "other": a non-enrolment branch ran
 */
export type ResultOutcome = "sent" | "skipped" | "already" | "busy" | "none" | "other";
const MAX_SEND_ATTEMPTS = 3;

// ---- scheduling ----

export interface SequenceStep {
  kind: Followup["kind"];
  dueAt: number; // epoch seconds, already clamped to 09:00–21:00 CDMX
  note?: string;
}

export interface SequenceOpts {
  /** When the booking was made/detected (epoch s). trial_confirm fires here,
   *  not at class time, and any reminder whose slot is already behind this
   *  moment is dropped. Defaults to now. */
  nowEpoch?: number;
  /** false for chat bookings — the bot already confirmed inline. */
  includeConfirm?: boolean;
}

/** The date-anchored reminder kinds a trial sequence can carry. */
export const TRIAL_REMINDER_KINDS = ["day_before", "same_day"] as const;

/**
 * Pure computation of the followup sequence for a trial at `trialEpoch`
 * (epoch seconds). Sends are clamped to the 09:00–21:00 CDMX window. Exposed
 * for unit testing; scheduleTrialSequence persists the result.
 *
 * A reminder whose slot is already in the past at booking time is NOT
 * scheduled: the cron fires anything past-due on its next tick, so a same-day
 * booking (booked 13:00 for 18:00 today) used to get "te recordamos tu clase
 * MAÑANA" four minutes after confirming today's class (2026-09-28). The
 * confirmation that just went out already covers that lead; the same_day
 * reminder still fires when its slot (class − 4h) is still ahead. Nothing is
 * ever scheduled at or after class start either.
 */
export function computeTrialSequence(
  trialEpoch: number,
  opts: SequenceOpts = {},
): SequenceStep[] {
  const now = opts.nowEpoch ?? nowSec();
  const p = cdmxParts(trialEpoch);
  // day-before at 18:00 CDMX
  const dayBefore = cdmxToEpoch(p.year, p.month, p.day, 18, 0, 0) - DAY;
  const steps: SequenceStep[] = [];
  if (opts.includeConfirm !== false) {
    steps.push({
      kind: "trial_confirm",
      dueAt: clampToWindow(now),
    });
  }
  // No Slack "¿Llegó?" card since 2026-09-18 (Evan): attendance lives ONLY in
  // Airtable (front desk sets Resultado Clase Prueba); the result watcher reacts.
  const reminders: SequenceStep[] = [
    { kind: "day_before", dueAt: clampToWindow(dayBefore) },
    { kind: "same_day", dueAt: sameDayReminderAt(trialEpoch) },
  ];
  for (const r of reminders) {
    if (r.dueAt < now) continue; // slot already behind us → the confirmation covers it
    steps.push(r);
  }
  return steps.filter((s) => s.dueAt < trialEpoch);
}

/** Earliest same-day reminder for an early class (CDMX minute of day, 06:00). */
export const EARLY_SAME_DAY_FLOOR_MIN = 6 * 60;

/**
 * Pure. When the "hoy es tu clase" reminder goes out. Default: class − 4 h,
 * clamped into 09:00–21:00. Classes so early that the clamp lands at or after
 * class start (7, 8, 9 am) used to get NO same-day reminder at all
 * (2026-10-03, Evan): they now get it 1 h before class, never before 06:00 —
 * 9 am → 08:00, 8 am → 07:00, 7 am → 06:00. A trial reminder the lead asked
 * for by booking, so the 08:00 quiet-hours end does not apply to it.
 */
export function sameDayReminderAt(trialEpoch: number): number {
  const standard = clampToWindow(trialEpoch - 4 * 3600);
  if (standard < trialEpoch) return standard;
  const p = cdmxParts(trialEpoch);
  const floor = cdmxToEpoch(p.year, p.month, p.day, 0, 0, 0) + EARLY_SAME_DAY_FLOOR_MIN * 60;
  return Math.max(trialEpoch - 3600, floor);
}

/**
 * Arms the `directions_video` row: the entrance clip for a lead who has not
 * confirmed by then (a no-op at send time when the «Ahí estaré» tap already
 * delivered it). INSERT OR IGNORE — one row per phone + record.
 */
export async function armDirectionsRow(
  env: Env,
  phone: string,
  recordId: string,
  trialEpoch: number | null,
  now: number = nowSec(),
): Promise<void> {
  if (!CLIENT.directionsVideo || trialEpoch === null) return;
  const dueAt = directionsFallbackAt(trialEpoch, now, now);
  if (dueAt === null) return;
  await scheduleFollowup(env.DB, {
    phone,
    kind: DIRECTIONS_FOLLOWUP_KIND,
    dueAt,
    airtableRecordId: recordId,
    note: reminderNote(trialEpoch),
  });
}

/**
 * Idempotently schedules the full anti-no-show sequence for a booking, and
 * makes it the phone's ONLY one: a rebook re-arms the reminders at the new
 * slot (rescheduleFollowup), retires any reminder step the new slot no longer
 * has, and cancels reminders left over from a different booking record.
 */
export async function scheduleTrialSequence(
  env: Env,
  phone: string,
  recordId: string,
  trialDateTimeIso: string,
  opts: SequenceOpts = {},
): Promise<void> {
  const trialEpoch = Math.floor(Date.parse(trialDateTimeIso) / 1000);
  if (!Number.isFinite(trialEpoch)) return;
  const steps = computeTrialSequence(trialEpoch, opts);
  await cancelFollowupsOfOtherRecords(env.DB, phone, [...TRIAL_REMINDER_KINDS, DIRECTIONS_FOLLOWUP_KIND], recordId);
  for (const kind of TRIAL_REMINDER_KINDS) {
    if (!steps.some((s) => s.kind === kind)) {
      await cancelFollowupForRecord(env.DB, phone, kind, recordId);
    }
  }
  for (const step of steps) {
    const input = {
      phone,
      kind: step.kind,
      dueAt: step.dueAt,
      airtableRecordId: recordId,
      // Reminders remember the class they were armed for, so the send-time
      // guard can tell a moved booking from this one (shouldSendReminder).
      note: step.note ?? (step.kind === "trial_confirm" ? null : reminderNote(trialEpoch)),
    };
    if (step.kind === "trial_confirm") await scheduleFollowup(env.DB, input);
    else await rescheduleFollowup(env.DB, input);
  }
  // Booked today with the day-of reminder slot already behind: no reminder
  // will arm the entrance clip (armDirectionsRow), so it is armed here, a few
  // minutes out (services/directions-video.ts). Inserted once per record.
  const bookedAt = opts.nowEpoch ?? nowSec();
  if (
    CLIENT.directionsVideo &&
    !steps.some((s) => s.kind === "same_day") &&
    cdmxDateStr(trialEpoch) === cdmxDateStr(bookedAt)
  ) {
    await armDirectionsRow(env, phone, recordId, trialEpoch, bookedAt);
  }
  // A confirmation of a DIFFERENT class must not stay ticked on the (single)
  // Airtable row once the booking moves (services/trial-confirm.ts).
  await clearTrialConfirmation(env, phone, { keepTrial: trialEpoch });
  // The second ask (cron/second-ask.ts), one per phone + record: armed only
  // while its switch is on, retired when the new slot has no room for it.
  await armSecondAsk(env, phone, recordId, trialEpoch, opts.nowEpoch ?? nowSec());
  // The first no-show touch rides with the booking (class start + 2 h). It
  // only goes out if Airtable still says nothing / "No asistió" at that time.
  // Keyed per phone + trial date, so a family's second row never arms twice.
  const now = opts.nowEpoch ?? nowSec();
  const hoy = computeNoShowSequence(trialEpoch, now).find((s) => s.kind === "no_show_hoy");
  if (hoy && trialEpoch > now) {
    const key = chainKey("ns", trialEpoch);
    await cancelFollowupsOfOtherRecords(env.DB, phone, ["no_show_hoy"], key);
    await rescheduleFollowup(env.DB, {
      phone,
      kind: "no_show_hoy",
      dueAt: hoy.dueAt,
      airtableRecordId: key,
      note: encodeChainNote({ rec: recordId, trial: trialEpoch }),
    });
  }
}

/**
 * Arm (or retire) the `reconfirm` row of a booking. Keyed by the bare record
 * id, so a two-person booking (`rec…` + `rec…#1`) asks once. Never throws.
 */
async function armSecondAsk(env: Env, phone: string, recordId: string, trialEpoch: number, now: number): Promise<void> {
  try {
    // Off ⇒ nothing is armed and nothing is touched (a row armed while it was
    // on closes itself at send time: secondAskGate "switch_off").
    if (!(await switchOn(env.DB, SECOND_ASK_SWITCH))) return;
    const bare = recordId.split("#")[0] ?? recordId;
    await cancelFollowupsOfOtherRecords(env.DB, phone, ["reconfirm"], bare);
    const dueAt = secondAskAt(trialEpoch, sameDayReminderAt(trialEpoch), now);
    if (dueAt === null) {
      await cancelFollowupForRecord(env.DB, phone, "reconfirm", bare);
      return;
    }
    await rescheduleFollowup(env.DB, {
      phone,
      kind: "reconfirm",
      dueAt,
      airtableRecordId: bare,
      note: reminderNote(trialEpoch),
    });
  } catch (err) {
    console.warn(`[followups] second-ask arm failed for ${phone}: ${String(err)}`);
  }
}

// ---- trial-reminder send guard (pure) ----

/** Note on a day_before / same_day row: the trial epoch it was armed for. */
export function reminderNote(trialEpoch: number): string {
  return `trial:${trialEpoch}`;
}

/**
 * The lead called it off in chat ("no voy a poder", "ya no", "cancelo…", and
 * everything pipeline/lead-cancel.detectLeadCancel reads — "lo dejamos para
 * otro día", "me surgió algo"…). Only a message AFTER the row was armed
 * counts. Pure. The inbound pipeline already cancels the rows the moment the
 * lead writes (step 1c); this is the send-time backstop.
 */
export const CHAT_CANCEL_RE = /cancel|no\s+voy\s+a\s+poder|no\s+podr[eé]|\bya\s+no\b/i;
export function leadCancelledInChat(
  lastInbound: { body: string; ts: number } | null,
  armedAt: number,
): boolean {
  if (!lastInbound || lastInbound.ts <= armedAt) return false;
  return CHAT_CANCEL_RE.test(lastInbound.body) || detectLeadCancel(lastInbound.body) !== null;
}

export interface ReminderGuardExtra {
  /** contacts.status ("lead" | "student" | "opted_out" | …). */
  contactStatus?: string | null;
  /** The lead's newest inbound message. */
  lastInbound?: { body: string; ts: number } | null;
  /** The lead's recent inbound messages (any order): a cancellation followed
   *  by "gracias" still counts (audit 2026-10-14). */
  recentInbound?: readonly { body: string; ts: number }[];
  /** kv `reminder_coverage`. false ⇒ the old rule (any "…asistió" blocks). */
  coverageOn?: boolean;
}

/**
 * Pure. May this day_before / same_day reminder go out now?
 *
 * `record` is the Airtable row re-read just now: `undefined` = not checked
 * (no record id, or Airtable unreachable — the local checks still run), `null`
 * = the record is gone. Skips when: the class already started; the date was
 * cleared or moved away from the one the row was armed for; `Resultado` says
 * Asistió / No asistió / Se inscribió (…luciano: a family that had ENROLLED
 * got "hoy es tu clase"); the contact is a student / opted out; the lead
 * cancelled in chat after the row was armed; or the reminder no longer
 * matches the class day (a same_day row for a class that is not today, a
 * day_before row for a class that is not tomorrow).
 */
export function shouldSendReminder(
  row: Pick<Followup, "kind" | "note" | "created_at">,
  record: BookingRecord | null | undefined,
  now: number,
  extra: ReminderGuardExtra = {},
): { send: true; trialEpoch: number | null } | { send: false; why: string } {
  if (extra.contactStatus === "student" || extra.contactStatus === "opted_out") {
    return { send: false, why: `status_${extra.contactStatus}` };
  }
  if (
    leadCancelledInChat(extra.lastInbound ?? null, row.created_at) ||
    (extra.recentInbound ?? []).some((m) => leadCancelledInChat(m, row.created_at))
  ) {
    return { send: false, why: "cancelled_in_chat" };
  }
  const armed = decodeChainNote(row.note).trial;
  let trial = armed;
  if (record !== undefined) {
    if (record === null) return { send: false, why: "record_gone" };
    if (!record.trialDateTimeIso) return { send: false, why: "date_cleared" };
    const t = Math.floor(Date.parse(record.trialDateTimeIso) / 1000);
    if (!Number.isFinite(t)) return { send: false, why: "date_unreadable" };
    if (armed !== null && Math.abs(t - armed) > 60) return { send: false, why: "moved" };
    // «No asistió» before the class is left over from an earlier class on the
    // same Airtable row (cron/reminder-coverage.ts): only the old rule blocks on it.
    const r = normalizeResult(record.result);
    const blocked =
      extra.coverageOn === false
        ? r.includes("asistio") || r.includes("se inscribio")
        : resultBlocksReminder(record.result, true);
    if (blocked) return { send: false, why: "result_marked" };
    trial = t;
  }
  if (trial === null) return { send: true, trialEpoch: null }; // legacy row, nothing to compare
  if (trial <= now) return { send: false, why: "class_started" };
  const day = cdmxDateStr(trial);
  if ((row.kind === "same_day" || row.kind === DIRECTIONS_FOLLOWUP_KIND) && day !== cdmxDateStr(now)) {
    return { send: false, why: "not_class_day" };
  }
  if (row.kind === "day_before" && day !== cdmxDateStr(now + DAY)) {
    return { send: false, why: "not_day_before" };
  }
  return { send: true, trialEpoch: trial };
}

/**
 * Pure. Adult vs parent wording for the questionnaire-aware day-before
 * reminder: `Cuestionario versión` when it's set, else kids when the record
 * names a child. kid = that child's greeting-safe name (null → generic copy).
 */
export function reminderAudience(
  record: Pick<BookingRecord, "cuestionarioVersion" | "childName"> | null,
): { version: CuestionarioVersion; kid: string | null } {
  const kid = greetingName(cellText(record?.childName)) || null;
  const v = record?.cuestionarioVersion;
  const version: CuestionarioVersion = isCuestionarioVersion(v) ? v : kid ? "kids" : "adultos";
  return { version, kid };
}

/** kv claim: one "hoy es tu clase" per phone per CDMX date, whatever the rows. */
export function sameDaySentKey(phone: string, trialEpoch: number): string {
  return `same_day_sent:${phone}:${cdmxDateStr(trialEpoch)}`;
}

/** An Airtable record id worth re-reading (chat keys may carry "#n"). */
function airtableRecId(id: string | null): string | null {
  const bare = (id ?? "").split("#")[0] ?? "";
  return /^rec[A-Za-z0-9]{3,}$/.test(bare) ? bare : null;
}

// ---- attempt tracking (in the note field: "...|attempts:N") ----

// End-anchored: staff_later notes carry free staff text that may itself
// contain "attempts:N" — only the suffix bumpAttempts appends may ever match.
function readAttempts(note: string | null): number {
  const m = /\|?attempts:(\d+)$/.exec(note ?? "");
  return m ? Number(m[1]) : 0;
}

async function bumpAttempts(
  env: Env,
  f: Followup,
): Promise<number> {
  const n = readAttempts(f.note) + 1;
  const base = (f.note ?? "").replace(/\s*\|?attempts:\d+$/, "");
  const note = base ? `${base}|attempts:${n}` : `attempts:${n}`;
  await env.DB.prepare(`UPDATE followups SET note = ?2 WHERE id = ?1`)
    .bind(f.id, note)
    .run();
  return n;
}

// ---- tick processing ----

/**
 * Process everything due now. Each followup is dispatched by kind; every send
 * failure re-arms the row as 'scheduled' for one retry next tick, and gives up
 * (status 'cancelled') after MAX_SEND_ATTEMPTS.
 */
/** What the tick processor needs; getRecord defaults to the live Airtable read. */
export interface FollowupDeps {
  slack: CronSlackDeps;
  getRecord?: (env: Env, recordId: string) => Promise<BookingRecord | null>;
  /** The WABA template catalog (default: one Graph read per tick). */
  templateCatalog?: (env: Env) => Promise<TemplateCatalog>;
  /** Airtable PATCH (default: services/airtable.updateRecord). */
  updateRecord?: typeof updateRecord;
  /** AI-written day-1 follow-up (cron/ai-followup.ts, features.aiFollowups):
   *  one brain call for `phone` with `instruction` as the <seguimiento> block.
   *  Absent ⇒ the fixed copy (wired in index.ts). */
  aiFollowup?: (env: Env, phone: string, instruction: string) => Promise<FollowupWrite>;
}

/** Per-tick state shared by the rows of one runDueFollowups pass. */
interface TickCtx {
  /** Engagement of every phone with a due extended nudge (ONE batched read). */
  engagement: (phone: string) => Promise<LeadEngagement>;
  /** Policy skips this tick, "<class> <kind>" → n (one aggregated ops note). */
  policySkips: Map<string, number>;
  /** Follow-up gate stops this tick, "<reason> <kind>" → n (same ops note). */
  gateStops?: Map<string, number>;
  /** Send-ceiling hits this tick, "<día|semana> <kind>" → n (one aggregated ops note). */
  ceilingHits?: Map<string, number>;
  /** AI follow-ups this tick: the per-tick budget + outcome counts (one aggregated ops note). */
  ai?: AiFollowupTick;
  /** Course templates this tick: the per-tick cap + one catalog read (cron/course-followups.ts). */
  courseTemplates?: CourseTemplateTick;
}

/** Course follow-up stops ride the gate's per-tick counter (gateStopNoteText
 *  labels the course_* reasons). */
function countCourseStop(tick: TickCtx, reason: string, kind: string): void {
  tick.gateStops ??= new Map();
  const key = `${reason} ${kind}`;
  tick.gateStops.set(key, (tick.gateStops.get(key) ?? 0) + 1);
}

/** Count one follow-up gate stop for the tick's aggregated ops note. */
function countGateStop(tick: TickCtx, reason: FollowupStopReason, kind: string): void {
  tick.gateStops ??= new Map();
  const key = gateStopKey(reason, kind);
  tick.gateStops.set(key, (tick.gateStops.get(key) ?? 0) + 1);
}

/**
 * Engagement for the extended rows of a tick: one batched, index-driven read
 * (src/db/nudge-engagement.ts) for all their phones, done lazily on the first
 * extended row that reaches the policy check. A failed read ⇒ every phone of
 * the tick is SILENT (the conservative class).
 */
function tickEngagement(env: Env, due: readonly Followup[]): TickCtx["engagement"] {
  // AI follow-ups on: the day-1 rows' phones join the batch (the 1 h open-
  // question guard and the AI decision both read it — one statement per tick).
  const ai = CLIENT.features.aiFollowups === true;
  const phones = [
    ...new Set(
      due
        .filter((f) => (ALL_EXTENDED_KINDS as readonly string[]).includes(f.kind) || (ai && isAiFollowupKind(f.kind)))
        .map((f) => f.phone),
    ),
  ];
  let batch: Promise<Map<string, LeadEngagement>> | null = null;
  return async (phone) => {
    if (!phones.includes(phone)) return lookupEngagement(env, phone);
    batch ??= engagementByPhone(env.DB, phones).catch((err) => {
      console.warn(`[followups] engagement batch failed (${phones.length} phones): ${String(err)} — all silent`);
      return new Map<string, LeadEngagement>();
    });
    return (await batch).get(phone) ?? SILENT;
  };
}

export async function runDueFollowups(
  env: Env,
  deps: FollowupDeps,
): Promise<void> {
  // A tick that died mid-send leaves rows in 'sending'; after 30 min they are
  // retried (attempts counter still bounds them).
  await releaseStaleSendClaims(env.DB, nowSec(), 30 * 60);
  const due = await dueFollowups(env.DB);
  const tick: TickCtx = {
    engagement: tickEngagement(env, due),
    policySkips: new Map(),
    gateStops: new Map(),
    ceilingHits: new Map(),
    ai: newAiFollowupTick(),
    courseTemplates: { sent: 0 },
  };
  for (const f of due) {
    // Claim BEFORE any send: an overlapping tick that read the same row loses
    // the UPDATE race and skips it.
    if (!(await claimFollowupForSend(env.DB, f.id))) continue;
    try {
      await processOne(env, deps, f, tick);
    } catch (err) {
      await handleSendFailure(env, f, err);
    } finally {
      // Branches that marked the row sent/cancelled are untouched; a pushed-back
      // row (still 'sending') goes back to 'scheduled' with its new due_at.
      await releaseFollowupClaim(env.DB, f.id);
    }
  }
  // At most ONE ops_log line per tick for the engagement-policy skips and the
  // follow-up gate's stops (cron/followup-gate.ts).
  const gateStops = tick.gateStops ?? new Map<string, number>();
  const note = [policySkipNote(tick.policySkips), gateStopNoteText(gateStops)].filter(Boolean).join("\n") || null;
  if (note) {
    try {
      await deps.slack.postNote(note, {
        kind: "followup",
        // A stop is the gate working, not a failure (the leading 🛑 would be read as "error").
        level: "info",
        meta: { ...Object.fromEntries(tick.policySkips), ...(gateStops.size ? { gate: Object.fromEntries(gateStops) } : {}) },
      });
    } catch (err) {
      console.warn(`[followups] policy-skip note failed: ${String(err)}`);
    }
  }
  // …and ONE for the send-ceiling hits.
  const cNote = ceilingNote(tick.ceilingHits ?? new Map());
  if (cNote) {
    try {
      await deps.slack.postNote(cNote, { kind: "followup", meta: Object.fromEntries(tick.ceilingHits ?? new Map()) });
    } catch (err) {
      console.warn(`[followups] ceiling note failed: ${String(err)}`);
    }
  }
  // …and ONE for the AI-written day-1 follow-ups (written / fallback / deferred).
  const aNote = tick.ai ? aiFollowupNote(tick.ai) : null;
  if (aNote && tick.ai) {
    try {
      await deps.slack.postNote(aNote, { kind: "followup", meta: aiFollowupNoteMeta(tick.ai) });
    } catch (err) {
      console.warn(`[followups] ai-followup note failed: ${String(err)}`);
    }
  }
}

/**
 * Hard per-lead ceiling on unsolicited sends (src/cron/send-ceiling.ts): true
 * when the row was closed or pushed back here. One indexed probe per due
 * chasing row; a failed probe lets the row through (the kind-local caps and
 * the one-extended-step-per-day claim still hold).
 */
async function enforceCeiling(env: Env, f: Followup, contact: Contact | null, tick?: TickCtx): Promise<boolean> {
  if (!CEILING_ENFORCED_KINDS.includes(f.kind)) return false;
  const now = nowSec();
  let sent: number[];
  try {
    sent = await sentChasingAts(env.DB, f.phone, now - 7 * 86400);
  } catch (err) {
    console.warn(`[followups] ceiling probe failed for ${f.phone}: ${String(err)}`);
    return false;
  }
  const v = ceilingVerdict(f.kind, sent, contact?.last_inbound_at ?? null, now, SEND_CEILING);
  if (v.ok) return false;
  if (v.action === "defer") await rescheduleRow(env, f, v.retryAt);
  else await markFollowup(env.DB, f.id, "cancelled");
  if (tick) {
    const key = `${v.scope === "day" ? "día" : "semana"} ${f.kind}`;
    tick.ceilingHits ??= new Map();
    tick.ceilingHits.set(key, (tick.ceilingHits.get(key) ?? 0) + 1);
  }
  return true;
}

async function processOne(
  env: Env,
  deps: FollowupDeps,
  f: Followup,
  tick?: TickCtx,
): Promise<void> {
  const contact = await getContact(env.DB, f.phone);
  if (contact?.status === "opted_out") {
    await markFollowup(env.DB, f.id, "skipped_optout");
    return;
  }
  // Declined (src/pipeline/decline.ts): every chasing kind closes quietly at
  // send time — the race-proof twin of the cancel in applyDecline. A booked
  // class's reminders, staff sends and the student kit are not chasing kinds.
  // A course step is the exception when the "decline" was the brain reading a
  // soft deferral ("lo consulto con mi esposo"): the course gate delays it
  // instead (services/course.ts courseSoftDecline, 2026-12-15).
  if (isDeclineCancelKind(f.kind)) {
    const marker = await getDeclineMarker(env.DB, f.phone);
    if (marker && !(isCourseKind(f.kind) && courseSoftDecline(marker))) {
      await markFollowup(env.DB, f.id, "cancelled");
      return;
    }
  }
  // The booked class does not run that day (a closed / tbd / special holiday
  // configured after the booking — incident 2026-11-16): never "mañana es tu
  // clase" / "hoy no pudieron llegar". trial_confirm is checked in its case
  // (its trial date lives on the Airtable record, not the row).
  if (NO_CLASS_GUARD_KINDS.includes(f.kind) && (await noClassGuard(env, deps, f, decodeChainNote(f.note).trial))) return;
  // At most perDay / per7Days unsolicited messages since the lead last wrote.
  if (await enforceCeiling(env, f, contact, tick)) return;
  const lang = contact?.lang ?? "es";
  // Same guard as the nudges: a WhatsApp push name that isn't clearly a first
  // name (email, handle, fancy font) must never be greeted by name.
  const name = greetingName(contact?.name);
  const recordId = f.airtable_record_id ?? "";

  switch (f.kind) {
    case "trial_confirm": {
      // ONE confirmation per phone + slot (services/confirm-once.ts). A
      // syncBookings pass that read a brain-made record before the chat
      // marker existed armed this row; the chat confirmation (+ video) already
      // went out (…9313, 2026-10-17: 20:45:59 chat, 20:50:50 trial_confirm).
      const { slot, trialEpoch } = await trialConfirmSlot(env, deps, recordId);
      if (await noClassGuard(env, deps, f, trialEpoch)) return;
      if (!(await claimBookingConfirmation(env.DB, f.phone, slot, nowSec()))) {
        console.log(`[followups] trial_confirm #${f.id} ${f.phone}: ${slot} already confirmed — skipped`);
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      try {
        await sendTrialConfirm(env, f.phone, name, lang, recordId, deps.slack);
      } catch (err) {
        await releaseBookingConfirmation(env.DB, f.phone, slot);
        throw err; // handleSendFailure → retry next tick, which re-claims
      }
      await markFollowup(env.DB, f.id, "sent");
      return;
    }

    case "day_before":
    case "same_day": {
      const coverageOn = await switchOn(env.DB, REMINDER_COVERAGE_SWITCH);
      const { verdict, record } = await reminderVerdict(env, deps, f, contact?.status ?? null, coverageOn);
      if (!verdict.send) {
        console.log(`[followups] ${f.kind} #${f.id} ${f.phone} skipped: ${verdict.why}`);
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      // The row still says «No asistió» from an EARLIER class: remember that it
      // predates this one, so the no-show touch does not take it as the answer.
      if (coverageOn) await markStaleNoShow(env, f.phone, record?.result, verdict.trialEpoch);
      // A reminder for a given CDMX class date goes out ONCE per phone — two
      // rows (a rebook, a sibling's "#1" row) can never both send. same_day
      // since 2026-10; day_before since 2026-12-15 (two-person bookings got
      // "mañana es tu clase" twice in the same second).
      let claim: string | null = null;
      if (f.kind === "same_day") {
        claim = sameDaySentKey(f.phone, verdict.trialEpoch ?? nowSec());
      } else if (coverageOn && verdict.trialEpoch !== null) {
        claim = dayBeforeSentKey(f.phone, verdict.trialEpoch);
      }
      if (claim && !(await kvSetIfAbsent(env.DB, claim, String(nowSec())))) {
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      // Day-before + a questionnaire answer → the personal free-form copy
      // ("Ya le pasé al coach que buscas …"); otherwise the existing copy.
      const motivoText =
        f.kind === "day_before"
          ? dayBeforeMotivoText({
              lang: lang === "en" ? "en" : "es",
              name,
              trialEpoch: verdict.trialEpoch ?? null,
              motivoPrincipal: record?.motivoPrincipal,
              meta6Meses: record?.meta6Meses,
              ...reminderAudience(record ?? null),
            })
          : null;
      try {
        const outcome = await sendReminder(env, deps, f.phone, {
          template: f.kind === "same_day" ? "trial_reminder_same_day" : "trial_reminder_day_before",
          lang,
          name,
          freeform: motivoText ?? messengerReminderText(f.kind, name, lang),
          preferFreeform: motivoText !== null,
          coverageOn,
        });
        await markFollowup(env.DB, f.id, outcome);
      } catch (err) {
        if (claim) await kvDelete(env.DB, claim);
        throw err;
      }
      // Day-of reminder out → arm the entrance clip for a lead who does not
      // confirm (best-effort; the reminder is already sent).
      if (f.kind === "same_day") {
        await armDirectionsRow(env, f.phone, recordId, verdict.trialEpoch ?? null).catch((err) =>
          console.error(`[followups] directions row arm failed for ${f.phone}: ${String(err)}`),
        );
      }
      return;
    }

    case "directions_video": {
      // The entrance clip for a lead who did not confirm on today's reminder.
      // Same send-time guard as the reminders (moved / cancelled / attended /
      // class started); the once-per-lead claim lives in sendDirectionsVideo.
      const { verdict } = await reminderVerdict(env, deps, f, contact?.status ?? null);
      if (!verdict.send) {
        console.log(`[followups] ${f.kind} #${f.id} ${f.phone} skipped: ${verdict.why}`);
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      const r = await sendDirectionsVideo(env, f.phone, "fallback");
      if (r !== "sent" && r !== "sent_template") console.log(`[followups] ${f.kind} #${f.id} ${f.phone}: ${r}`);
      await markFollowup(env.DB, f.id, r === "sent" || r === "sent_template" ? "sent" : "cancelled");
      return;
    }

    case "reconfirm":
      await sendSecondAsk(env, deps, f, contact, tick);
      return;

    case "cancel_crm":
      await runCancelCrm(env, deps, f);
      return;

    case "attendance_check":
      // Retired 2026-09-18: rows scheduled before the change are closed quietly.
      await markFollowup(env.DB, f.id, "cancelled");
      return;

    case "blast":
      // Never reached: dueFollowups excludes kind='blast'; the blast drain
      // (src/cron/blasts.ts) paces and caps those rows itself. Leave the row
      // alone so the drain picks it up.
      return;

    case "origin_ask":
      // "¿Cómo nos encontraste?" (services/origin-question.ts): marks or defers the row itself.
      await sendOriginQuestion(env, f);
      return;

    case "custom": {
      // A follow-up we promised (set_followup). In the window: its own text.
      // Window closed: until 2026-12-24 nothing went out and the row was still
      // marked `sent` (4 of 4 in five weeks). Now the comeback template goes
      // (cron/comeback.ts), and when that cannot go either a person is told.
      // Legacy rows may still carry the attendance note.
      if (f.note?.startsWith(ATTENDANCE_NOTE)) {
        await markFollowup(env.DB, f.id, "sent"); // legacy attendance prompt, retired
        return;
      }
      try {
        await sendText(env, f.phone, customText(f.note, lang));
        await markFollowup(env.DB, f.id, "sent");
        return;
      } catch (err) {
        if (!(err instanceof WindowClosedError)) throw err;
      }
      // The fallback is unsolicited by the time it goes: never in quiet hours.
      if (isQuietHour(nowSec())) {
        await rescheduleRow(env, f, next8am(nowSec()));
        return;
      }
      const res = await sendPromisedFallback(
        env,
        contact,
        nowSec(),
        { sendText, sendTemplate, isWindowClosed: (e) => e instanceof WindowClosedError },
        f.id,
      );
      if (res.outcome === "sent") {
        await markFollowup(env.DB, f.id, "sent");
        return;
      }
      await markFollowup(env.DB, f.id, "cancelled");
      if (res.outcome === "template_missing" && channelOf(f.phone) === "wa") await noteTemplateFailure(env, deps, f.phone, res);
      // A promise nobody kept is worth one line to a person, unless the lead is
      // simply no longer someone to chase (student, booked, opted out, declined).
      const quiet = new Set(["not_lead", "booking_live", "opted_out", "declined", "no_contact", "course_paid", "human_override", "handoff", "covered"]);
      if (!(res.outcome === "cancelled" && quiet.has(res.reason))) {
        await deps.slack.postNote(
          `⏰ Seguimiento prometido a ${displayContact(f.phone)} sin enviar: la ventana de 24 h está cerrada y la plantilla no salió (${res.outcome === "cancelled" ? res.reason : "plantilla sin aprobar o con error"}). Nota: «${(f.note ?? "").slice(0, 200) || "sin nota"}». Si sigue vigente, escríbele a mano.`,
          { kind: "followup", meta: { phone: f.phone, reason: res.outcome === "cancelled" ? res.reason : res.outcome } },
        );
      }
      return;
    }

    case "comeback": {
      // The date the lead gave us arrived (cron/comeback.ts).
      if (isQuietHour(nowSec())) {
        await rescheduleRow(env, f, next8am(nowSec()));
        return;
      }
      const res = await processComeback(env, f, contact, nowSec(), {
        sendText,
        sendTemplate,
        isWindowClosed: (e) => e instanceof WindowClosedError,
      });
      if (res.outcome === "deferred") {
        await rescheduleRow(env, f, res.retryAt);
      } else if (res.outcome === "template_missing") {
        await noteTemplateFailure(env, deps, f.phone, res);
        // Not approved at Meta yet: try again tomorrow (the gate closes the row
        // 10 days after its date). Any other failure is ours: close it.
        if (res.missing) await rescheduleRow(env, f, shiftOutOfQuiet(nowSec() + 86400));
        else await markFollowup(env.DB, f.id, "cancelled");
      } else {
        await markFollowup(env.DB, f.id, res.outcome);
        if (res.outcome === "cancelled" && tick) countCourseStop(tick, res.reason, f.kind);
      }
      return;
    }

    case "no_show_1":
      // Retired 2026-10-11: its template said "ayer" whatever the day was. The
      // no-show chain v2 (no_show_hoy / _d2 / _d7, post-trial.ts) replaces it.
      void recordId;
      await markFollowup(env.DB, f.id, "cancelled");
      return;

    case "nudge_1h":
    case "nudge_6h":
    case "nudge_8h": {
      let courseLead = false;
      // Quiet-hour re-check: if cron drift fired this inside 21:30–08:00, push to
      // the next 08:00 rather than sending an unsolicited message.
      if (isQuietHour(nowSec())) {
        await rescheduleRow(env, f, next8am(nowSec()));
        return;
      }
      // Never stomp the bot's own open question (B3): defer, don't cancel.
      if (await deferForOpenQuestion(env, f, { deps, ...(tick ? { tick } : {}) })) return;
      // Lead-nudge drip. processNudge re-verifies eligibility at send time,
      // sends the free-form nudge, and bumps the rolling cap. Nudges are always
      // in-window by construction; a closed window → cancel (no template).
      const status = await processNudge(env, f.phone, f.kind as NudgeKind, {
        sendText,
        isWindowClosed: (err) => err instanceof WindowClosedError,
        campaignName: async (e, id) => (await getCampaign(e.DB, id))?.name ?? null,
        ...(deps.aiFollowup ? { writeFollowup: deps.aiFollowup } : {}),
        ...(tick ? { engagement: tick.engagement } : {}),
        ...(tick?.ai ? { aiTick: tick.ai } : {}),
        onStop: (r: FollowupStopReason) => {
          if (tick) countGateStop(tick, r, f.kind);
          if (r === "course_lead") courseLead = true;
        },
        onBuyIntent: async (_e, phone) => {
          await taskNote(deps.slack, 
            `<!here> 💳 ${phone} dijo que quiere pagar/inscribirse (o que ya pagó). Se canceló el seguimiento automático — atiéndelo un humano.`,
          );
        },
      });
      // Deferred (a draft waits in Aprobar, or a day-1 send < 2h ago): the row
      // stays scheduled at the new time. The extended chain is armed with the
      // day-1 plan (armNudges), no longer off nudge_8h's send.
      if (typeof status === "object") {
        await rescheduleRow(env, f, status.retryAt);
      } else {
        await markFollowup(env.DB, f.id, status);
      }
      // A paid-course parent (services/course.ts) whose free-trial row was just
      // stopped: move them to the course's own follow-ups.
      if (courseLead) await armCourseForPhone(env, f.phone);
      return;
    }

    case "nudge_d2":
    case "nudge_d3":
    case "nudge_d4":
    case "nudge_d5":
    case "nudge_d7": {
      let courseLead = false;
      // Extended drip. Quiet re-check first, then free-form-first / template-
      // fallback. A missing/unapproved template → skip + one throttled Slack note.
      if (isQuietHour(nowSec())) {
        await rescheduleRow(env, f, next8am(nowSec()));
        return;
      }
      if (await deferForOpenQuestion(env, f)) return;
      const res = await processExtendedNudge(env, f.phone, f.kind as ExtendedKind, {
        sendText,
        sendTemplate,
        templateName: tpl,
        isWindowClosed: (err) => err instanceof WindowClosedError,
        campaignName: async (e, id) => (await getCampaign(e.DB, id))?.name ?? null,
        ...(tick ? { engagement: tick.engagement } : {}),
        onStop: (r: FollowupStopReason) => {
          if (tick) countGateStop(tick, r, f.kind);
          if (r === "course_lead") courseLead = true;
        },
      });
      if (courseLead) {
        await markFollowup(env.DB, f.id, "cancelled");
        await armCourseForPhone(env, f.phone);
        return;
      }
      if (res.outcome === "policy_skip") {
        // nudgePolicy: this step is not in the lead's class any more. Closed
        // quietly (later allowed steps keep their rows); counted for the one
        // aggregated ops note at the end of the tick.
        await markFollowup(env.DB, f.id, "cancelled");
        if (tick) {
          const key = `${res.engagement} ${f.kind}`;
          tick.policySkips.set(key, (tick.policySkips.get(key) ?? 0) + 1);
        }
        return;
      }
      if (res.outcome === "template_missing") {
        // On IG/FB "template_missing" really means the 7-day Meta window closed
        // (the facade's sendTemplate throws — no templates on those channels).
        if (channelOf(f.phone) !== "wa") {
          await noteMessengerWindowClosed(env, deps, f.phone, f.kind);
        } else {
          await noteTemplateFailure(env, deps, f.phone, res);
        }
        await markFollowup(env.DB, f.id, "cancelled");
      } else if (res.outcome === "deferred") {
        // Pending Aprobar draft (+60 min) or another extended step already went
        // today (next 08:00): wait, never cancel.
        await rescheduleRow(env, f, res.retryAt);
      } else {
        await markFollowup(env.DB, f.id, res.outcome);
      }
      return;
    }

    case "course_same_day":
    case "course_next_day":
    case "course_early_price":
    case "course_last_call": {
      // Paid-course follow-ups (services/course.ts, ./course-followups.ts):
      // free-form first, an APPROVED course template when the window is closed
      // (never same_day), every drip stop applies, quiet hours and the open-
      // question / staff-reply guards as for the drip.
      if (isQuietHour(nowSec())) {
        await rescheduleRow(env, f, next8am(nowSec()));
        return;
      }
      if (await deferForOpenQuestion(env, f)) return;
      const res = await processCourseFollowup(env, f.phone, f.kind, {
        sendText,
        isWindowClosed: (err) => err instanceof WindowClosedError,
        sendTemplate,
        ...(tick ? { templateTick: (tick.courseTemplates ??= { sent: 0 }) } : {}),
        loadState: loadFollowupState,
        pendingApproval: hasPendingApproval,
        onBuyIntent: async (_e, phone) => {
          await taskNote(
            deps.slack,
            `<!here> 💳 ${phone} (Curso de Invierno) dijo que quiere inscribirse o pagar. Se canceló el seguimiento automático — atiéndelo un humano.`,
          );
        },
        ...(tick ? { onStop: (r: string) => countCourseStop(tick, r, f.kind) } : {}),
      });
      if (typeof res === "object") await rescheduleRow(env, f, res.retryAt);
      else await markFollowup(env.DB, f.id, res);
      return;
    }

    case "course_paid_confirm": {
      // The parent's WhatsApp confirmation after the course page's paid signal
      // (cron/course-followups.ts). Opt-out is the early return above; it is
      // not a decline / hand-off / ceiling kind. Quiet hours ⇒ 08:00 (in the
      // decision); free-form in an open window, else the APPROVED template.
      const res = await processCoursePaidConfirm(env, f.phone, f.note, {
        sendText,
        sendTemplate,
        isWindowClosed: (err) => err instanceof WindowClosedError,
        // One Graph read per row that needs the template (a handful per course, never a batch).
        postNote: (t, o) => deps.slack.postNote(t, o),
      });
      if (typeof res === "object") await rescheduleRow(env, f, res.retryAt);
      else await markFollowup(env.DB, f.id, res);
      return;
    }

    case "post_trial_d0":
    case "post_trial_d2":
    case "post_trial_d3":
    case "post_trial_d5":
    case "post_trial_d6":
    case "no_show_hoy":
    case "no_show_d2":
    case "no_show_d7":
    case "no_show_d3": {
      // Same quiet-hour re-check the nudges do: cron drift must never turn a
      // 09:30 row into a 23:00 message.
      if (isQuietHour(nowSec())) {
        await rescheduleRow(env, f, next8am(nowSec()));
        return;
      }
      const res = await processPostTrial(
        env,
        { phone: f.phone, kind: f.kind as FollowUpKindHere, created_at: f.created_at, note: f.note },
        {
          sendText,
          sendTemplate,
          templateName: tpl,
          isWindowClosed: (err) => err instanceof WindowClosedError,
          campaignName: async (e, id) => (await getCampaign(e.DB, id))?.name ?? null,
          getRecord: deps.getRecord ?? getBookingRecord,
          schedule: (e, input) => scheduleFollowup(e.DB, { ...input, kind: input.kind as Followup["kind"] }),
        },
        nowSec(),
      );
      if (res.outcome === "template_missing") {
        // On IG/FB the template path can't exist at all — that outcome really
        // means Meta's 7-day window closed (same reading as the extended drip).
        if (channelOf(f.phone) !== "wa") {
          await noteMessengerWindowClosed(env, deps, f.phone, f.kind);
        } else {
          await noteTemplateFailure(env, deps, f.phone, res);
        }
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      await markFollowup(env.DB, f.id, res.outcome);
      if ((res.outcome === "sent" || res.outcome === "cancelled") && res.task) {
        // End of the no-show chain: a human marks Perdido (the bot never does).
        await taskNote(deps.slack, `📝 ${res.task}`);
      }
      if (res.outcome === "cancelled" && res.note) {
        // Skipped because a human holds the conversation — never silently.
        await deps.slack.postNote(res.note, { kind: "post_trial", meta: { phone: f.phone, followupKind: f.kind, ...(res.noteMeta ?? {}) } });
      }
      if (res.outcome === "cancelled" && res.stopChain) {
        // They enrolled / wrote in / booked again: drop the rest of the chain
        // rather than letting each remaining row re-discover it.
        await cancelFollowupsByKinds(env.DB, f.phone, POST_TRIAL_ALL_KINDS);
      }
      return;
    }

    case "staff_later": {
      // Staff-composed reply queued from the dashboard composer. Opt-out was
      // already handled by the early return at the top of processOne.
      const later = parseStaffLaterNote(f.note);
      if (!later) {
        console.error(`[followups] staff_later #${f.id}: unparseable note`);
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      // The lead wrote first → the queued reply is stale. The row keeps its
      // text so the panel can hand it back to staff.
      if ((contact?.last_inbound_at ?? 0) > f.created_at) {
        await markFollowup(env.DB, f.id, "cancelled");
        await deps.slack.postNote(
          `🕐 Envío programado de ${byLabel(later.by)} a ${f.phone} cancelado: el lead escribió primero — el texto quedó guardado en el panel.`,
          { kind: "panel" },
        );
        return;
      }
      if (isQuietHour(nowSec())) {
        await rescheduleRow(env, f, next8am(nowSec()));
        return;
      }
      // clientToken derives from the row id. On a DEFINITE Graph failure the
      // claim is released below so the retry actually resends — kvSetIfAbsent
      // can never re-claim a burned key on its own. Residual double-send risk
      // only on an ambiguous network timeout where the message DID land; that
      // beats the alternative (failure laundered into a silent fake 'sent').
      const token = `later:${f.id}`;
      let res;
      try {
        res = await sendStaffText(env, f.phone, later.text, later.by, token, {
          sendText: (e, p, b, opts) => sendText(e, p, b, opts),
          isWindowClosed: (err) => err instanceof WindowClosedError,
          postNote: (_e, text) => deps.slack.postNote(text, { kind: "panel" }),
          // Booking-capture card + non-blocking schedule check (services/slot-audit).
          auditSend: (e, p, t, by) => auditStaffSend(e, p, t, "staff_later", by),
        });
      } catch (err) {
        await kvDelete(env.DB, staffSendClaimKey(f.phone, token));
        throw err; // handleSendFailure bumps attempts; next tick resends
      }
      if (res.ok) {
        await markFollowup(env.DB, f.id, "sent");
        return;
      }
      // 'duplicate' = the claim survived a prior attempt, which (post claim-
      // release) means a send that landed — a concurrent tick, or a crash
      // between claim and release. Mark sent but never silently.
      if (res.reason === "duplicate") {
        await deps.slack.postNote(
          `🕐 Envío programado #${f.id} a ${f.phone}: reclamo duplicado — marcado como enviado; verifica el chat en el panel.`,
          { kind: "panel" },
        );
        await markFollowup(env.DB, f.id, "sent");
        return;
      }
      await markFollowup(env.DB, f.id, "cancelled");
      if (res.reason === "window_closed") {
        // Loud: a human decides whether to re-engage (never an auto template)
        // ⇒ #wa-leads (task channel).
        await taskNote(
          deps.slack,
          `⏰ Mensaje programado de ${byLabel(later.by)} para ${f.phone} NO enviado: ventana de 24h cerrada.`,
        );
      } else if (res.reason !== "opted_out") {
        // opted_out is already audited by the kv marker + the opt-out gate.
        console.error(`[followups] staff_later #${f.id} not sent: ${res.reason}`);
      }
      return;
    }

    case "reengage_7d":
      // Skip re-engagement if the contact wrote back after this row was created
      // (they're no longer cold). The row is created when the no-show is
      // detected, so last_inbound_at > created_at means an inbound since then.
      if ((contact?.last_inbound_at ?? 0) > f.created_at) {
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      {
        const outcome = await sendReminder(env, deps, f.phone, {
          template: "reengage_lead",
          lang,
          name,
          freeform: messengerReminderText("reengage", name, lang),
        });
        await markFollowup(env.DB, f.id, outcome);
      }
      return;

    case "post_trial_card": {
      // A student by now (paid before the card fired) needs no closing card;
      // the chain itself retires at send time, this just keeps Slack quiet.
      if (contact?.status === "student") {
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      await postAttendedCard(
        deps,
        f.phone,
        decodeCardNote(f.note) ?? greetingName(contact?.name),
      );
      await markFollowup(env.DB, f.id, "sent");
      return;
    }

    case "student_kit": {
      // QR + responsiva after "Se inscribió" (src/cron/student-kit.ts).
      const copy = studentKitCopy(lang);
      if (!copy) {
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      if (channelOf(f.phone) !== "wa") {
        // IG/FB: no templates, no media-id sends — a human hands it over
        // ⇒ #wa-leads (task channel).
        await taskNote(
          deps.slack,
          `🎟️ ${displayContact(f.phone)} se inscribió y escribe por IG/FB: mándale su QR de acceso y el link de la responsiva a mano (Airtable → Alumnos).`,
        );
        await markFollowup(env.DB, f.id, "cancelled");
        return;
      }
      // features.trialQr: the kit may re-send the Lead's trial QR (plan §6).
      const sameQr = trialQrEnabled() ? studentQrSameCaption(lang, CLIENT.copy) : null;
      await runStudentKit(
        studentKitIo(env, deps, f),
        {
          leadRecordId: recordId,
          lang,
          who: displayContact(f.phone),
          copy,
          ...(sameQr ? { trialQr: { caption: sameQr } } : {}),
        },
        f.note,
      );
      return;
    }

    default:
      await markFollowup(env.DB, f.id, "cancelled");
  }
}

/** What runStudentKitNow did with the lead's student_kit row. */
export type KitNowOutcome =
  | "sent" // kit delivered (row 'sent')
  | "scheduled" // row still pending (Alumno not linked yet, or a retry) — the cron finishes it
  | "failed" // gave up; the kit already posted its own Slack note
  | "cancelled" // nothing owed / already sent to this Alumno / IG-FB hand-off / Baja
  | "none" // no scheduled student_kit row for this lead
  | "cron"; // the row is already due (or claimed): the cron owns it this time

/** How far a push-hook claim pushes a kit row's due_at (crash ⇒ cron retries then). */
export const KIT_CLAIM_LEASE_SEC = 10 * 60;
/** A row due within this margin is left to the cron (it may be selecting it). */
const KIT_CLAIM_MARGIN_SEC = 10;

/**
 * Run the lead's scheduled `student_kit` row NOW, through the exact path a cron
 * tick uses (processOne → runStudentKit, same failure handling), for the
 * "Se inscribió" push hook. Never runs a row the cron could also run:
 *
 *  - runDueFollowups only SELECTs rows with `status='scheduled' AND due_at <=
 *    now`; there is no other claim. A row already due (or due within a few
 *    seconds) may be in a tick's batch right now, so it is left to the cron.
 *  - Otherwise the row is CLAIMED with a compare-and-set on due_at (pushed out
 *    by KIT_CLAIM_LEASE_SEC): exactly one caller wins, and no tick selects it
 *    while it runs. The kit then writes its own final state (mark / reschedule
 *    with a real due_at). If the worker dies mid-run, the lease simply expires
 *    and the next tick runs it — the row is never stranded.
 */
export async function runStudentKitNow(
  env: Env,
  deps: FollowupDeps,
  phone: string,
  recordId: string,
): Promise<KitNowOutcome> {
  const row = await env.DB.prepare(
    `SELECT * FROM followups
     WHERE phone = ?1 AND kind = ?2 AND airtable_record_id = ?3 AND status = 'scheduled'
     LIMIT 1`,
  )
    .bind(phone, STUDENT_KIT_KIND, recordId)
    .first<Followup>();
  if (!row) return "none";
  const now = nowSec();
  if (row.due_at <= now + KIT_CLAIM_MARGIN_SEC) return "cron";
  const leased = now + KIT_CLAIM_LEASE_SEC;
  const claim = await env.DB.prepare(
    `UPDATE followups SET due_at = ?2
     WHERE id = ?1 AND status = 'scheduled' AND due_at = ?3`,
  )
    .bind(row.id, leased, row.due_at)
    .run();
  if ((claim.meta.changes ?? 0) === 0) return "cron";
  const f: Followup = { ...row, due_at: leased };
  try {
    await processOne(env, deps, f);
  } catch (err) {
    // Same as a cron tick: count the attempt, row stays scheduled (its leased
    // due_at = retried by the cron in ≤ KIT_CLAIM_LEASE_SEC).
    await handleSendFailure(env, f, err);
  }
  const after = await env.DB.prepare(`SELECT status FROM followups WHERE id = ?1`)
    .bind(row.id)
    .first<{ status: Followup["status"] }>();
  switch (after?.status) {
    case "sent":
      return "sent";
    case "failed":
      return "failed";
    case "scheduled":
      return "scheduled";
    default:
      return "cancelled";
  }
}

/** The kit's copy for `lang`, or null when this client has none (kit off). */
function studentKitCopy(lang: string): { qr: string; responsiva: string } | null {
  const c = CLIENT.copy;
  const qr = lang === "en" ? c.studentQrEn : c.studentQrEs;
  const responsiva = lang === "en" ? c.studentResponsivaEn : c.studentResponsivaEs;
  return qr && responsiva ? { qr, responsiva } : null;
}

/** Real Airtable / Graph / D1 wiring for one student_kit row. */
function studentKitIo(env: Env, deps: { slack: CronSlackDeps }, f: Followup): KitIo {
  const getRecord = async (table: string, id: string): Promise<Record<string, unknown> | null> => {
    const res = await airtableFetch(env, `${baseUrl(env, table)}/${encodeURIComponent(id)}`, {
      method: "GET",
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`airtable GET ${table}/${id} failed: HTTP ${res.status}`);
    const data = (await res.json()) as { fields?: Record<string, unknown> };
    return data.fields ?? {};
  };
  return {
    now: nowSec,
    async leadAlumnoIds(leadId) {
      if (!leadId) return [];
      const fields = await getRecord(env.AIRTABLE_TRIALS_TABLE, leadId);
      // Every linked Alumno (the kit uses the first, as before; the trial-QR
      // branch only fires when there is exactly one).
      return linkedIds(fields?.[LEAD_ALUMNOS_FIELD]);
    },
    async alumno(id) {
      const fields = await getRecord(ALUMNOS_TABLE, id);
      return fields ? alumnoFromFields(id, fields) : null;
    },
    kvGet: (k) => kvGet(env.DB, k),
    kvSet: (k, v) => kvSet(env.DB, k, v),
    async qrMediaId(alumnoId) {
      // PNG, not Airtable's qr.gif: WhatsApp images are JPEG/PNG only.
      const png = await qrPng(checkinUrl(alumnoId));
      return uploadMedia(env, new Blob([png], { type: "image/png" }), "qr-mdcondesa.png");
    },
    async trialQrSent(leadId) {
      return !!leadId && (await kvGet(env.DB, trialQrSentKey(leadId))) !== null;
    },
    async trialQrMediaId(leadId) {
      // The SAME code the lead got with the booking confirmation.
      const png = await qrPng(trialCheckinUrl(leadId));
      return uploadMedia(env, new Blob([png], { type: "image/png" }), "qr-mdcondesa.png");
    },
    async sendImage(mediaId, caption) {
      await sendMedia(env, f.phone, "image", mediaId, { caption });
    },
    async sendText(body) {
      await sendText(env, f.phone, body);
    },
    async sendTemplate(name, lang, components) {
      await sendTemplate(env, f.phone, name, lang, components);
    },
    isWindowClosed: (err) => err instanceof WindowClosedError,
    isOptedOut: (err) => err instanceof OptedOutError,
    async contactOptedOut() {
      return (await getContact(env.DB, f.phone))?.status === "opted_out";
    },
    async markQrShared(alumnoId) {
      await updateRecord(env, ALUMNOS_TABLE, alumnoId, { "QR Compartido": true });
    },
    async saveProgress(note) {
      await env.DB.prepare(`UPDATE followups SET note = ?2 WHERE id = ?1`).bind(f.id, note).run();
      // handleSendFailure → bumpAttempts rebuilds the note from THIS object;
      // keep it current or a later throw would write the stale note back.
      f.note = note;
    },
    async reschedule(dueAt, note) {
      // Same status guard as rescheduleRow: a cancel that raced us wins.
      // 'sending' = this tick's own claim (runDueFollowups), so it is ours to push back.
      await env.DB.prepare(
        `UPDATE followups SET due_at = ?2, note = ?3, status = 'scheduled'
         WHERE id = ?1 AND status IN ('scheduled', 'sending')`,
      )
        .bind(f.id, dueAt, note)
        .run();
      f.note = note;
    },
    mark: (status) => markFollowup(env.DB, f.id, status),
    postNote: (t) => deps.slack.postNote(t, { kind: "student_kit" }),
    // Manual QR/responsiva hand-overs → #wa-leads.
    postTaskNote: (t) => taskNote(deps.slack, t),
  };
}

/**
 * Arm the student kit for an enrolment. INSERT OR IGNORE keeps it one row per
 * lead record; the re-arm covers a processResult that threw after arming (the
 * welcome send failed) and re-runs next sync — its own cancelFollowups would
 * otherwise have cancelled the row for good. A row the kit already finished
 * ('sent' / 'failed') is left alone, and a re-armed one whose Alumno already
 * got the kit stops at the kv guard. The note (qr/resp progress) is KEPT: a
 * revived row must never resend a part that already landed.
 */
async function armStudentKit(env: Env, phone: string, recordId: string): Promise<void> {
  const dueAt = nowSec() + STUDENT_KIT_DELAY;
  await scheduleFollowup(env.DB, {
    phone,
    kind: STUDENT_KIT_KIND,
    dueAt,
    airtableRecordId: recordId,
    note: null,
  });
  await env.DB.prepare(
    `UPDATE followups SET status = 'scheduled', due_at = ?4
     WHERE phone = ?1 AND kind = ?2 AND airtable_record_id = ?3 AND status = 'cancelled'`,
  )
    .bind(phone, STUDENT_KIT_KIND, recordId, dueAt)
    .run();
}

/** The "asistió y no se inscribió" card, with the 🙋 button when the dep is wired. */
async function postAttendedCard(
  deps: { slack: ResultSlackDeps },
  phone: string,
  who: string,
): Promise<void> {
  if (deps.slack.postPostTrialCard) {
    await deps.slack.postPostTrialCard({ phone, name: who });
  } else {
    // Fallback for fakes/stubs without the card port: same team card, as text.
    await taskNote(deps.slack, attendedCardText(who, displayContact(phone)));
  }
}

/** The CDMX slot ("YYYY-MM-DDTHH:mm") of a trial_confirm's record; null when unreadable. */
async function trialConfirmSlot(
  env: Env,
  deps: FollowupDeps,
  recordId: string,
): Promise<{ slot: string | null; trialEpoch: number | null }> {
  const recId = airtableRecId(recordId);
  if (!recId) return { slot: null, trialEpoch: null };
  try {
    const rec = await (deps.getRecord ?? getBookingRecord)(env, recId);
    const ms = Date.parse(rec?.trialDateTimeIso ?? "");
    return { slot: slotFromIso(rec?.trialDateTimeIso), trialEpoch: Number.isFinite(ms) ? Math.floor(ms / 1000) : null };
  } catch (err) {
    console.warn(`[followups] trial_confirm slot read failed for ${recId}: ${String(err)}`);
    return { slot: null, trialEpoch: null };
  }
}

/** Rows whose note carries the trial epoch and that must never go out for a
 *  class that does not run: the reminders + the whole no-show chain. */
export const NO_CLASS_GUARD_KINDS: readonly string[] = [
  "day_before",
  "same_day",
  "directions_video",
  "reconfirm",
  "no_show_hoy",
  "no_show_d2",
  "no_show_d7",
  "no_show_d3",
];

/**
 * Send-time guard (services/trial-day-check.ts): true when the row was closed
 * here because its trial falls on a configured closed / tbd / special day it
 * is not part of. Closes the row, cancels the trial's other armed rows,
 * releases the confirm claim, writes the trial_cancelled marker and posts ONE
 * #wa-leads task note per phone + trial (applyNoClassCancellation). Nothing is
 * sent to the lead. A failure past the row close is logged, never thrown.
 */
async function noClassGuard(env: Env, deps: FollowupDeps, f: Followup, trialEpoch: number | null): Promise<boolean> {
  if (trialEpoch === null) return false;
  const verdict = trialDayCheck(trialEpoch, CLIENT.closedDates ?? []);
  if (verdict.runs) return false;
  console.log(`[followups] ${f.kind} #${f.id} ${f.phone} skipped: no class (${verdict.why}, ${verdict.date})`);
  await markFollowup(env.DB, f.id, "cancelled");
  try {
    await applyNoClassCancellation(
      env,
      f.phone,
      trialEpoch,
      verdict,
      { postTaskNote: (t) => taskNote(deps.slack, t) },
      nowSec(),
      1,
    );
  } catch (err) {
    console.warn(`[followups] no-class handling failed for ${f.phone}: ${String(err)}`);
  }
  return true;
}

/**
 * trial_confirm (web-form booker): THE confirmation — one text with the
 * lead's signed /tu-primera-clase/?t= link (owner copy 2026-10-16), closed
 * window → the primera_clase* template — then the booking video
 * (afterBookingConfirmed, which stamps the link on the record; no invite).
 * Fallback when that can't go (feature off, no record, template not approved
 * yet): the old warm text / trial_confirm template, then video + the separate
 * questionnaire invite, exactly as before.
 */
async function sendTrialConfirm(
  env: Env,
  phone: string,
  name: string,
  lang: string,
  recordId: string,
  slack: Pick<CronSlackDeps, "postNote">,
): Promise<void> {
  const postNote = (t: string, o?: NoteOpts): Promise<void> => slack.postNote(t, { kind: "cuestionario", ...o });
  const first = await sendFirstClassConfirmation(env, {}, { recordId, phone });
  if (first.ok) {
    await afterBookingConfirmed(env, phone, {
      recordId,
      postNote,
      linkSent: { recordId: first.recordId, version: first.version },
    });
    return;
  }
  if (first.reason !== "disabled") console.warn(`[followups] trial_confirm ${phone}: old copy (${first.reason}${first.detail ? ` ${first.detail}` : ""})`);
  // Booking video + (when enabled) the questionnaire invite, after the
  // confirmation landed — services/cuestionario.afterBookingConfirmed.
  const after = (): Promise<void> => afterBookingConfirmed(env, phone, { recordId, postNote });
  const text = confirmText(name, lang);
  try {
    // features.trialQr: the same text as the caption of the lead's QR image
    // (flag off ⇒ exactly sendText(env, phone, text)).
    await sendTextWithTrialQr(env, phone, text, { recordId });
  } catch (err) {
    if (err instanceof WindowClosedError) {
      // IG/FB: no template escape — the 7d window is closed, nothing to send.
      if (channelOf(phone) !== "wa") throw err;
      await sendTemplate(env, phone, tpl("trial_confirm", lang), lang, [
        nameParam(name, lang),
      ]);
      await after(); // after the template confirmation
      return;
    }
    throw err;
  }
  await after(); // after the free-form confirmation
}

/**
 * Template-first reminder that stays correct on IG/FB, where templates don't
 * exist: WA sends the template (unchanged behavior, throws bubble to the
 * caller's retry machinery); IG/FB send equivalent free-form copy — the send
 * facade auto-applies the HUMAN_AGENT tag between 24h and 7d — and a closed
 * 7-day window becomes 'cancelled' plus one throttled Slack note.
 */
async function sendReminder(
  env: Env,
  deps: { slack: Pick<CronSlackDeps, "postNote"> },
  phone: string,
  opts: {
    template: string;
    lang: string;
    name: string;
    freeform: string;
    /** WA: try `freeform` first while the 24h window is open; a closed window
     *  falls back to the template exactly as before (questionnaire copy). */
    preferFreeform?: boolean;
    /** kv `reminder_coverage`: an English lead whose `_en` template fails gets
     *  the free-form text (window open), else the Spanish template. */
    coverageOn?: boolean;
  },
): Promise<"sent" | "cancelled"> {
  if (channelOf(phone) === "wa") {
    const attempts = reminderAttempts({
      lang: opts.lang,
      preferFreeform: opts.preferFreeform === true,
      coverageOn: opts.coverageOn === true,
    });
    let lastErr: unknown = null;
    for (const [i, attempt] of attempts.entries()) {
      const last = i === attempts.length - 1;
      try {
        if (attempt === "freeform") await sendText(env, phone, opts.freeform);
        else {
          const lang = attempt === "template_es" ? "es" : opts.lang;
          await sendTemplate(env, phone, tpl(opts.template, lang), lang, [nameParam(opts.name, lang)]);
        }
        return "sent";
      } catch (err) {
        lastErr = err;
        // A closed window always moves on to the next attempt. A failed
        // template moves on only when a fallback follows it (the English
        // ladder); otherwise it bubbles to the caller's retry machinery.
        if (last) throw err;
        if (attempt === "freeform" && !(err instanceof WindowClosedError)) throw err;
        if (attempt !== "freeform") {
          console.warn(`[followups] ${tpl(opts.template, opts.lang)} failed for ${phone}, falling back: ${String(err)}`);
        }
      }
    }
    throw lastErr ?? new Error("reminder: nothing to send");
  }
  try {
    await sendText(env, phone, opts.freeform);
    return "sent";
  } catch (err) {
    if (err instanceof WindowClosedError) {
      await noteMessengerWindowClosed(env, deps, phone, opts.template);
      return "cancelled";
    }
    throw err;
  }
}

/**
 * The second ask (cron/second-ask.ts): gather the state, ask the gate, send.
 * Marks the row itself — 'sent', or 'cancelled' with the stop counted on the
 * tick's aggregated ops line. Send errors bubble to the retry machinery.
 */
async function sendSecondAsk(
  env: Env,
  deps: FollowupDeps,
  f: Followup,
  contact: Contact | null,
  tick?: TickCtx,
): Promise<void> {
  const now = nowSec();
  const stop = async (why: SecondAskStopReason): Promise<void> => {
    console.log(`[followups] reconfirm #${f.id} ${f.phone} stopped: ${why}`);
    if (tick) countCourseStop(tick, why, f.kind);
    await markFollowup(env.DB, f.id, "cancelled");
  };
  const armed = decodeChainNote(f.note).trial;
  if (armed === null) return stop("booking_changed");
  const on = await switchOn(env.DB, SECOND_ASK_SWITCH);
  if (!on) return stop("switch_off");
  const { verdict } = await reminderVerdict(env, deps, f, contact?.status ?? null, true);
  const rows = await armedRows(env.DB, f.phone);
  const reminderAt = rows
    .filter(
      (r) =>
        (r.kind === "day_before" || r.kind === "same_day") &&
        r.status === "sent" &&
        Math.abs((decodeChainNote(r.note).trial ?? 0) - armed) <= 60,
    )
    .reduce<number | null>((max, r) => (max === null || r.due_at > max ? r.due_at : max), null);
  const messages = reminderAt === null ? [] : await recentMessages(env.DB, f.phone, 20, reminderAt);
  const gate = secondAskGate({
    now,
    switchOn: on,
    trialEpoch: armed,
    contactStatus: contact?.status ?? null,
    humanOverrideUntil: contact?.human_override_until ?? null,
    confirmed: isConfirmedTrial(await kvGet(env.DB, trialConfirmedKey(f.phone)), armed),
    cancelled: isCancelledTrial(await kvGet(env.DB, trialCancelledKey(f.phone)), armed),
    declined: await isDeclined(env.DB, f.phone),
    reminderWhy: verdict.send ? null : verdict.why,
    reminderAt,
    messages: messages.map((m) => ({ direction: m.direction, ts: m.ts })),
    draftPending: await hasPendingApproval(env, f.phone),
  });
  if (gate.action === "stop") return stop(gate.why);

  const lang = contact?.lang === "en" ? "en" : "es";
  const name = greetingName(contact?.name);
  const cuando = classWhen(armed, now, lang);
  const copy = CLIENT.copy as unknown as Record<string, string | undefined>;
  const text = secondAskText(lang === "en" ? copy.secondAskEn : copy.secondAskEs, name, cuando);

  // Messenger / Instagram have no templates: free-form or nothing.
  if (channelOf(f.phone) !== "wa") {
    if (!text) return stop("no_copy");
    try {
      await sendText(env, f.phone, text);
      await markFollowup(env.DB, f.id, "sent");
    } catch (err) {
      if (!(err instanceof WindowClosedError)) throw err;
      await stop("template_not_approved");
    }
    return;
  }
  // WhatsApp: free-form while the 24 h window is open; closed ⇒ the template,
  // only once Meta's catalog shows it APPROVED (one catalog read per tick,
  // and only when the window turned out to be closed).
  if (text) {
    try {
      await sendText(env, f.phone, text);
      await markFollowup(env.DB, f.id, "sent");
      return;
    } catch (err) {
      if (!(err instanceof WindowClosedError)) throw err;
    }
  }
  let catalog: TemplateCatalog;
  try {
    const read = deps.templateCatalog ?? ((e: Env) => fetchTemplateCatalog(e));
    const holder = tick ? (tick.courseTemplates ??= { sent: 0 }) : null;
    catalog = await (holder ? (holder.catalog ??= read(env)) : read(env));
  } catch (err) {
    catalog = { ok: false, wabaId: null, templates: [], error: String(err) };
  }
  const attempts = secondAskAttempts({
    lang,
    hasCopy: false,
    templateStatus: (l) =>
      catalog.ok ? (findTemplate(catalog.templates, tpl(SECOND_ASK_TEMPLATE, l), l)?.status ?? null) : null,
  });
  const first = attempts[0];
  if (!first || first.how !== "template") return stop(text ? "template_not_approved" : "no_copy");
  const tLang = first.lang;
  await sendTemplate(env, f.phone, tpl(SECOND_ASK_TEMPLATE, tLang), tLang, [
    bodyParams([templateFirstName(name, tLang), classWhen(armed, now, tLang)], tLang),
  ]);
  await markFollowup(env.DB, f.id, "sent");
}

/**
 * `cancel_crm` (services/trial-cancel-crm.ts): the lead called a class off in
 * advance and did not rebook — clear its Airtable trial date so it is not on
 * the agenda to be marked «No asistió». Sends nothing. An Airtable error
 * bubbles to the retry machinery (3 attempts).
 */
async function runCancelCrm(env: Env, deps: FollowupDeps, f: Followup): Promise<void> {
  const rec = cancelCrmRecord(f.airtable_record_id);
  const trial = decodeChainNote(f.note).trial;
  if (!rec || trial === null) {
    await markFollowup(env.DB, f.id, "cancelled");
    return;
  }
  const on = await switchOn(env.DB, RESCHEDULE_CRM_SWITCH);
  const rebooked = on ? await hasScheduledFollowupOfKind(env.DB, f.phone, BOOKING_KINDS) : false;
  const stillCancelled = on ? isCancelledTrial(await kvGet(env.DB, trialCancelledKey(f.phone)), trial) : false;
  const record = on && !rebooked && stillCancelled ? await (deps.getRecord ?? getBookingRecord)(env, rec) : null;
  const verdict = cancelCrmVerdict({ switchOn: on, record, cancelledTrial: trial, rebooked, stillCancelled });
  if (verdict.action === "skip") {
    console.log(`[followups] cancel_crm #${f.id} ${f.phone} skipped: ${verdict.why}`);
    await markFollowup(env.DB, f.id, "cancelled");
    return;
  }
  await (deps.updateRecord ?? updateRecord)(env, env.AIRTABLE_TRIALS_TABLE, rec, clearTrialDateFields(leadsMap().trialDateTime));
  await markFollowup(env.DB, f.id, "sent");
  try {
    await deps.slack.postNote(
      `🗓️ ${displayContact(f.phone)} canceló con anticipación y no reagendó: borré su fecha de prueba en Airtable para que no cuente como «No asistió».`,
      { kind: "followup", level: "info", meta: { phone: f.phone } },
    );
  } catch (err) {
    console.warn(`[followups] cancel_crm note failed: ${String(err)}`);
  }
}

export type ManualReminderResult =
  | { ok: true; kind: "same_day" | "day_before"; how: "sent" | "cancelled"; trialEpoch: number | null }
  | { ok: false; reason: "no_phone" | "not_found" | "opted_out" | "student" | "result_marked" | "already_sent" | "date_cleared" };

/**
 * "Enviar confirmación" from the Agenda tab (docs/dashboard-plan.md §11): the
 * SAME day-of / night-before reminder the cron sends, fired by reception on
 * demand. Reuses the copy, template fallback and the one-per-day claim of
 * processOne's day_before / same_day branch — nothing is reimplemented:
 * - re-reads the Leads row (date cleared / Asistió / Se inscribió ⇒ refuse);
 * - same_day claims kv `same_day_sent:<phone>:<date>` so the cron's own row
 *   skips later; an existing claim refuses unless `force` (a resend).
 * Send errors propagate (the route maps them to a 502).
 */
export async function sendTrialReminderNow(
  env: Env,
  deps: { slack: Pick<CronSlackDeps, "postNote">; getRecord?: FollowupDeps["getRecord"] },
  input: { phone: string; recordId: string; kind: "same_day" | "day_before"; force?: boolean },
): Promise<ManualReminderResult> {
  const phone = input.phone;
  if (!phone) return { ok: false, reason: "no_phone" };
  const contact = await getContact(env.DB, phone);
  if (contact?.status === "opted_out") return { ok: false, reason: "opted_out" };
  if (contact?.status === "student") return { ok: false, reason: "student" };
  const recId = airtableRecId(input.recordId);
  let record: BookingRecord | null = null;
  if (recId) record = await (deps.getRecord ?? getBookingRecord)(env, recId);
  if (!record) return { ok: false, reason: "not_found" };
  if (!record.trialDateTimeIso) return { ok: false, reason: "date_cleared" };
  const t = Math.floor(Date.parse(record.trialDateTimeIso) / 1000);
  const trialEpoch = Number.isFinite(t) ? t : null;
  const coverageOn = await switchOn(env.DB, REMINDER_COVERAGE_SWITCH);
  // «No asistió» left over from an earlier class does not refuse a reminder
  // for a class that is still ahead (cron/reminder-coverage.ts).
  const stale = coverageOn && isStaleNoShow(record.result, trialEpoch, nowSec());
  const r = normalizeResult(record.result);
  if (!stale && (r.includes("asistio") || r.includes("se inscribio"))) return { ok: false, reason: "result_marked" };
  if (stale) await markStaleNoShow(env, phone, record.result, trialEpoch);
  const lang = contact?.lang ?? "es";
  const name = greetingName(contact?.name);
  let claim: string | null = null;
  if (input.kind === "same_day") {
    claim = sameDaySentKey(phone, trialEpoch ?? nowSec());
    const won = await kvSetIfAbsent(env.DB, claim, String(nowSec()));
    if (!won && !input.force) return { ok: false, reason: "already_sent" };
    if (!won) claim = null; // forced resend: the existing claim stays
  }
  const motivoText =
    input.kind === "day_before"
      ? dayBeforeMotivoText({
          lang: lang === "en" ? "en" : "es",
          name,
          trialEpoch,
          motivoPrincipal: record.motivoPrincipal,
          meta6Meses: record.meta6Meses,
          ...reminderAudience(record),
        })
      : null;
  try {
    const how = await sendReminder(env, deps, phone, {
      template: input.kind === "same_day" ? "trial_reminder_same_day" : "trial_reminder_day_before",
      lang,
      name,
      freeform: motivoText ?? messengerReminderText(input.kind, name, lang),
      preferFreeform: motivoText !== null,
      coverageOn,
    });
    if (input.kind === "same_day" && how === "sent") {
      await armDirectionsRow(env, phone, input.recordId, trialEpoch).catch((err) =>
        console.error(`[followups] directions row arm failed for ${phone}: ${String(err)}`),
      );
    }
    return { ok: true, kind: input.kind, how, trialEpoch };
  } catch (err) {
    if (claim) await kvDelete(env.DB, claim);
    throw err;
  }
}

/**
 * utm attribution for the booking links this contact receives: their first-
 * touch ad (contacts.ad_ref) + the D1 campaign name. Fail-soft: no ad → plain
 * link, a campaign lookup error never blocks a send.
 */
async function linkAttribution(
  env: Env,
  contact: { ad_ref: string | null; campaign_id: number | null } | null,
): Promise<LinkAttribution> {
  return (await linkContext(env, contact)).attr;
}

/**
 * linkAttribution plus the campaign name it looked up — the result watcher needs
 * BOTH (the name also classifies the lead's program, so a kids lead is never
 * offered an adult slot when we propose a rebook).
 */
async function linkContext(
  env: Env,
  contact: { ad_ref: string | null; campaign_id: number | null } | null,
): Promise<{ attr: LinkAttribution; campaignName: string | null }> {
  let campaignName: string | null = null;
  if (contact?.campaign_id != null) {
    try {
      campaignName = (await getCampaign(env.DB, contact.campaign_id))?.name ?? null;
    } catch {
      campaignName = null;
    }
  }
  return { attr: attributionFor(contact, campaignName), campaignName };
}

/**
 * Pure. Free-form stand-in copy for the WA reminder templates, used on IG/FB.
 * No prices/schedule — just warm nudges (source-of-truth rule).
 */
export function messengerReminderText(
  kind: "day_before" | "same_day" | "no_show" | "reengage",
  name: string,
  lang: string,
  attr: LinkAttribution | null = null,
): string {
  const who = name ? ` ${name.split(/\s+/)[0] ?? ""}` : "";
  if (kind === "no_show") {
    const link = withAttribution(CLIENT.links.booking, attr);
    return renderCopy(
      lang === "en" ? CLIENT.copy.noShowEn : CLIENT.copy.noShowEs,
      {
        who,
        link,
        // Legacy path (kind no_show_1 on IG/FB): no contact in scope, so there
        // is no program-correct slot to propose — the CTA degrades to the plain
        // booking link, exactly what slotCta emits with no slot. The live
        // no-show message (processResult) does propose a real slot.
        cta: slotCta("adults", lang === "en" ? "en" : "es", null, link, 0),
      },
    );
  }
  const gym = CLIENT.shortName;
  if (lang === "en") {
    switch (kind) {
      case "day_before":
        return `Hi${who}! Quick reminder — your trial class at ${gym} is tomorrow 🥋 See you there!`;
      case "same_day":
        return `Hi${who}! Today's the day — your trial class at ${gym} 🥋 See you soon!`;
      default:
        return `Hi${who}! Still thinking about trying a class at ${gym}? Write us and we'll set it up 🥋`;
    }
  }
  switch (kind) {
    case "day_before":
      return `¡Hola${who}! Recordatorio rápido — mañana es tu clase de prueba en ${gym} 🥋 ¡Te esperamos!`;
    case "same_day":
      return `¡Hola${who}! Hoy es tu clase de prueba en ${gym} 🥋 ¡Nos vemos!`;
    default:
      return `¡Hola${who}! ¿Sigues con ganas de probar una clase en ${gym}? Escríbenos y la agendamos 🥋`;
  }
}

/**
 * At most ONE Slack note per CDMX day about IG/FB sends dropped because the
 * 7-day Meta window closed (kv `msgr_window_note:<YYYY-MM-DD>`).
 */
async function noteMessengerWindowClosed(
  env: Env,
  deps: { slack: Pick<CronSlackDeps, "postNote"> },
  phone: string,
  what: string,
): Promise<void> {
  const dayKey = `msgr_window_note:${cdmxDateStr(nowSec())}`;
  if (await kvGet(env.DB, dayKey)) return;
  await kvSet(env.DB, dayKey, "1");
  await deps.slack.postNote(
    `Seguimiento (${what}) a ${displayContact(phone)} omitido: en IG/FB no hay plantillas y la ventana de 7 días de Meta ya cerró. Solo el lead puede reabrir la conversación.`,
    { kind: "followup" },
  );
}

/**
 * Post at most ONE Slack note per CDMX day about a follow-up template send that
 * failed — the extended drip (d2–d5) and the post-trial chain share the mark
 * (kv `tmpl_missing_note:<YYYY-MM-DD>`). The send was skipped.
 *
 * Two very different messages, because they need two different people.
 * `missing` (Graph 132001) means the template is not approved yet, which is
 * Evan's to fix in WhatsApp Manager. Anything else is OUR bug — a wrong
 * parameter count, a bad name — and Graph's own words go in verbatim, so nobody
 * spends an afternoon hunting for a template that was approved all along.
 */
async function noteTemplateFailure(
  env: Env,
  deps: { slack: Pick<CronSlackDeps, "postNote"> },
  phone: string,
  res: { template: string; missing: boolean; error: string },
): Promise<void> {
  const dayKey = `tmpl_missing_note:${cdmxDateStr(nowSec())}`;
  if (await kvGet(env.DB, dayKey)) return;
  await kvSet(env.DB, dayKey, "1");
  await deps.slack.postNote(
    res.missing
      ? `Plantilla de seguimiento no disponible (${res.template}); se omitió un envío a ${displayContact(phone)}. Falta enviarla/aprobarla en Meta (ver docs/templates.md).`
      : `⚠️ Falló el envío de la plantilla ${res.template} a ${displayContact(phone)} — NO es que falte aprobarla. Error de Meta: ${res.error}`,
    // Follow-up sends are being skipped (≤1 note/day) ⇒ critical: ops_log +
    // one #evan-alerts line.
    { kind: "template", level: "critical", meta: { template: res.template, phone } },
  );
}

async function tryText(env: Env, phone: string, body: string): Promise<void> {
  try {
    await sendText(env, phone, body);
  } catch (err) {
    if (err instanceof WindowClosedError) return; // no template for generic custom
    throw err;
  }
}

async function handleSendFailure(
  env: Env,
  f: Followup,
  err: unknown,
): Promise<void> {
  const attempts = await bumpAttempts(env, f);
  if (attempts >= MAX_SEND_ATTEMPTS) {
    await markFollowup(env.DB, f.id, "cancelled");
    console.error(
      `[followups] giving up on #${f.id} (${f.kind}) after ${attempts} attempts: ${String(err)}`,
    );
  } else {
    // runDueFollowups' finally re-arms the claim to 'scheduled' → retried next tick
    console.warn(
      `[followups] send failed #${f.id} (${f.kind}) attempt ${attempts}: ${String(err)}`,
    );
  }
}

/**
 * True when this nudge row was pushed back because the bot's last message to the
 * lead is a question less than 2h old, or a STAFF message went out less than
 * 60 min ago (never talk over a human) — the row stays 'scheduled' and comes
 * back the moment the guard lifts (quiet-shifted), so nothing is cancelled here.
 * A failed staff lookup fails soft to the bot-question guard alone.
 */
async function deferForOpenQuestion(
  env: Env,
  f: Followup,
  ai?: { deps: FollowupDeps; tick?: TickCtx },
): Promise<boolean> {
  let staffTs: number | null = null;
  try {
    staffTs = await lastStaffMessageTs(env.DB, f.phone);
  } catch (err) {
    console.warn(`[followups] staff-reply lookup failed for ${f.phone}: ${String(err)}`);
  }
  const lastBot = await lastBotMessage(env.DB, f.phone);
  // AI follow-up for an engaged lead: nudge_1h continues the bot's question,
  // so it goes at 1 h (openQuestionGuardSeconds). Engagement is only looked up
  // when it can change the answer (an open bot question, the flag + writer on).
  let questionGuard = OPEN_QUESTION_GUARD_SECONDS;
  const aiOn = CLIENT.features.aiFollowups === true && !!ai?.deps.aiFollowup;
  if (aiOn && f.kind === "nudge_1h" && lastBot && endsWithQuestion(lastBot.body)) {
    let engaged = false;
    try {
      engaged = (await (ai?.tick ? ai.tick.engagement(f.phone) : lookupEngagement(env, f.phone))).engaged;
    } catch {
      engaged = false;
    }
    questionGuard = openQuestionGuardSeconds(f.kind, aiOn, engaged);
  }
  const gate = gateNudge(lastBot, staffTs, nowSec(), questionGuard);
  if (gate.send) return false;
  await rescheduleRow(env, f, shiftOutOfQuiet(gate.retryAt));
  return true;
}

async function rescheduleRow(
  env: Env,
  f: Followup,
  dueAt: number,
): Promise<void> {
  // status guard: a cancel (staff tap or lead-inbound) that lands between the
  // due-row load and this write must win — never resurrect a cancelled row.
  await env.DB.prepare(
    `UPDATE followups SET due_at = ?2, status = 'scheduled'
     WHERE id = ?1 AND status IN ('scheduled', 'sending')`,
  )
    .bind(f.id, dueAt)
    .run();
}

/**
 * Gather what shouldSendReminder needs for a due reminder row: the Airtable
 * record (re-read by id; an unreachable Airtable degrades to the local checks
 * rather than silencing every reminder) and the lead's newest inbound.
 */
async function reminderVerdict(
  env: Env,
  deps: FollowupDeps,
  f: Followup,
  contactStatus: string | null,
  coverageOn = true,
): Promise<{ verdict: ReturnType<typeof shouldSendReminder>; record: BookingRecord | null | undefined }> {
  let record: BookingRecord | null | undefined = undefined;
  const recId = airtableRecId(f.airtable_record_id);
  if (recId) {
    try {
      record = await (deps.getRecord ?? getBookingRecord)(env, recId);
    } catch (err) {
      console.warn(`[followups] reminder #${f.id}: Airtable re-read failed, local checks only: ${String(err)}`);
      record = undefined;
    }
  }
  let lastInbound: { body: string; ts: number } | null = null;
  let recentInbound: { body: string; ts: number }[] = [];
  try {
    const recent = await recentMessages(env.DB, f.phone, 10);
    recentInbound = recent.filter((m) => m.direction === "in").map((m) => ({ body: m.body ?? "", ts: m.ts }));
    const last = recentInbound[recentInbound.length - 1];
    if (last) lastInbound = last;
  } catch {
    lastInbound = null;
    recentInbound = [];
  }
  return {
    verdict: shouldSendReminder(f, record, nowSec(), { contactStatus, lastInbound, recentInbound, coverageOn }),
    record,
  };
}

/**
 * kv mark for the no-show touch: the «No asistió» on this lead's Airtable row
 * was already there BEFORE the class at `trialEpoch` started, so it says
 * nothing about that class (cron/reminder-coverage.ts). Never throws.
 */
async function markStaleNoShow(
  env: Env,
  phone: string,
  result: string | null | undefined,
  trialEpoch: number | null,
): Promise<void> {
  if (trialEpoch === null || !isStaleNoShow(result, trialEpoch, nowSec())) return;
  try {
    await kvSet(env.DB, staleNoShowKey(phone), staleNoShowValue(trialEpoch));
  } catch (err) {
    console.warn(`[followups] stale no-show mark failed for ${phone}: ${String(err)}`);
  }
}

// ---- Airtable syncs ----

/**
 * Booking sync (runs every ~15 min via the dispatcher gate). Reads records
 * modified since the kv cursor. For each record with a phone:
 *  - future Trial DateTime → upsert contact, schedule the trial sequence
 *    (idempotent via the UNIQUE constraint), and CANCEL the lead-nudge drip so a
 *    link-booker never gets the drip (F2). WhatsApp-sourced records were already
 *    scheduled by bookTrial — re-processing is a no-op.
 *  - a `Resultado clase prueba` value → run the F4 result watcher (no-show /
 *    enrolled), acting once per record+value.
 */
export async function syncBookings(
  env: Env,
  airtable: {
    listRecentBookings: (env: Env, sinceIso: string) => Promise<BookingRecord[]>;
  } = { listRecentBookings },
  deps: { slack: ResultSlackDeps } = {
    slack: {
      async postNote(text: string): Promise<void> {
        console.log(`[syncBookings] ${text}`);
      },
      async postPostTrialCard(a: { phone: string; name: string }): Promise<void> {
        console.log(`[syncBookings] post-trial card ${a.name} ${a.phone}`);
      },
    },
  },
): Promise<number> {
  const cursor =
    (await kvGet(env.DB, "airtable_sync_cursor")) ??
    new Date((nowSec() - 2 * 3600) * 1000).toISOString();
  const records = await airtable.listRecentBookings(env, cursor);
  let scheduled = 0;
  for (const rec of records) {
    if (!rec.phone) continue;
    const phone = normalizeMxPhone(rec.phone);

    // Reminders follow the record: a cleared date retires this record's
    // reminders AND its no-show touch; a past date retires the reminders (the
    // no-show touch is exactly what a past class still needs); a date on a
    // record that already says Asistió / Se inscribió is NOT a new booking —
    // staff moving the date after "Asistió" (Joss, 10-03 → 10-05) re-armed
    // day-before + same-day for a class she had already taken.
    const syncAction = syncDateAction(rec, nowSec());
    if (syncAction === "cancel_all") {
      await cancelReminderRowsForRecord(env.DB, phone, rec.id, true);
    } else if (syncAction === "cancel_reminders") {
      await cancelReminderRowsForRecord(env.DB, phone, rec.id, false);
    }

    // Future booking → schedule the sequence and kill the drip.
    if (rec.trialDateTimeIso && syncAction === "arm") {
      const trialEpoch = Math.floor(Date.parse(rec.trialDateTimeIso) / 1000);
      if (Number.isFinite(trialEpoch) && trialEpoch > nowSec() && (await trialCancelledForSync(env, phone, trialEpoch)) && (await phoneForRecordId(env.DB, rec.id)) !== null) {
        // This exact class was called off (lead in chat, staff «Cancelar clase»,
        // or the holiday check) and this record still holds the old date: never
        // re-arm it from a re-sync. A NEW date is a different epoch and arms; a
        // record this system never saw (a fresh web-form booking) is new intent.
        console.log(`[syncBookings] ${phone} ${rec.id}: trial ${trialEpoch} was cancelled — not re-armed`);
      } else if (Number.isFinite(trialEpoch) && trialEpoch > nowSec()) {
        await upsertContact(env.DB, { phone, name: rec.name ?? null });
        // trial_confirm is ONLY for bookings this system has never seen (a
        // web-form booker). A record whose sequence already exists, or a phone
        // with a recent booking_recorded marker (chat/manual booking — the
        // confirmation was already sent inline), must not get a second
        // confirmation + video ~15 min later, which is exactly what every
        // in-chat booking got on 2026-08-25/26.
        const knownRecord = (await phoneForRecordId(env.DB, rec.id)) !== null;
        const marker = parseBookingRecordedMarker(
          await kvGet(env.DB, bookingRecordedKey(phone)),
        );
        const recentlyConfirmedInline =
          marker !== null && nowSec() - marker.ts < 72 * 3600;
        const includeConfirm = !knownRecord && !recentlyConfirmedInline;
        // A NEW booking (a record this system never saw: web form / staff
        // typed it in Airtable) is renewed intent: lift a decline stop. A
        // re-sync of a known record must not (it would undo a later "ya no
        // me interesa").
        if (!knownRecord) await clearDecline(env.DB, phone);
        await scheduleTrialSequence(env, phone, rec.id, rec.trialDateTimeIso, {
          includeConfirm,
        });
        // A rebook on a row that still says «No asistió» from the old class.
        await markStaleNoShow(env, phone, rec.result, trialEpoch);
        // Pre-trial questionnaire (docs/cuestionario.md). Ordering rule: the
        // invite always follows the confirmation. So:
        //  - a record that just got a trial_confirm row (web-form / staff-typed
        //    booking) is left to that row — sendTrialConfirm →
        //    afterBookingConfirmed sends it right AFTER the confirmation, ≤ 5
        //    min from now;
        //  - a chat booking (recent booking_recorded marker) is left to the
        //    chat hook, which fires when the confirmation actually lands (under
        //    TRAINING_WHEELS that can be an approval an hour later);
        //  - everything else (a known record re-armed after the 72 h marker —
        //    staff moved the date, or it was booked while the feature was off)
        //    is sent here, once. syncCuestionario never throws.
        if (!includeConfirm && !recentlyConfirmedInline) {
          await syncCuestionario(env, (t, o) => deps.slack.postNote(t, { kind: "cuestionario", ...o }), rec, phone);
        }
        // The same "real Airtable booking" marker chat bookings write, so the
        // brain knows this lead is booked (no duplicate book_trial) and its
        // "¡nos vemos mañana!" ack is not flagged as unbacked (2026-09-30: a
        // website-form booking for Wed 5 pm got the ⚠️ warning card).
        // Written AFTER includeConfirm was decided from the old marker.
        try {
          const tp = cdmxParts(trialEpoch);
          await kvSet(
            env.DB,
            bookingRecordedKey(phone),
            bookingRecordedValue(
              nowSec(),
              `${tp.year}-${String(tp.month).padStart(2, "0")}-${String(tp.day).padStart(2, "0")}`,
              `${String(tp.hour).padStart(2, "0")}:${String(tp.minute).padStart(2, "0")}`,
            ),
          );
        } catch (err) {
          console.error("[syncBookings] booking marker failed", phone, err);
        }
        await cancelFollowupsByKinds(env.DB, phone, ALL_NUDGE_KINDS);
        // ---- Meta CAPI hook (docs/meta-capi.md) — BEGIN ----
        // "Booked" for web-form bookers (chat/human bookings fire inside
        // finalizeBooking). Enqueue only; idempotent per phone.
        await captureCapiEvent(env, { kind: "booked", phone, recordId: rec.id });
        // ---- Meta CAPI hook — END ----
        scheduled++;
      }
    }

    // Result watcher (independent of the trial datetime).
    if (rec.result) {
      await processResult(
        env,
        deps,
        rec.id,
        phone,
        rec.result,
        rec.name ?? null,
        rec.trialDateTimeIso,
        // Purchase value: the lead's real revenue (Ingresos Lead) when known,
        // else the enrolment amount staff typed (Pago Inicial).
        rec.leadIncome ?? rec.initialPayment ?? null,
      );
    }
  }
  await kvSet(env.DB, "airtable_sync_cursor", new Date(nowSec() * 1000).toISOString());
  return scheduled;
}

/** The trial_cancelled marker lists this class (fail-soft: unreadable ⇒ arm). */
async function trialCancelledForSync(env: Env, phone: string, trialEpoch: number): Promise<boolean> {
  try {
    return isCancelledTrial(await kvGet(env.DB, trialCancelledKey(phone)), trialEpoch);
  } catch (err) {
    console.warn(`[syncBookings] cancel marker read failed for ${phone}: ${String(err)}`);
    return false;
  }
}

/** What syncBookings does with a record's trial date. Pure. */
export type SyncDateAction = "arm" | "cancel_all" | "cancel_reminders" | "none";
export function syncDateAction(
  rec: Pick<BookingRecord, "trialDateTimeIso" | "result">,
  now: number,
): SyncDateAction {
  if (!rec.trialDateTimeIso) return "cancel_all";
  const t = Math.floor(Date.parse(rec.trialDateTimeIso) / 1000);
  if (!Number.isFinite(t)) return "none";
  const action = classifyResult(rec.result);
  if (t > now) {
    // Attended / enrolled on THIS record: the future date is not a rebook
    // until staff clear the result (or book on a new row).
    return action === "attended" || action === "enrolled" ? "cancel_all" : "arm";
  }
  return "cancel_reminders";
}

/**
 * F4 result watcher for one record. Acts ONCE per record+normalized-value via
 * kv `resultado:<recordId>`:
 *  - "no asistio"  → cancel ALL pending followups, send a warm reschedule that
 *    proposes ONE real upcoming slot (free-form if window open, else the
 *    no_show_followup template; failure → Slack), and arm the second touch
 *    (no_show_d3, +3 days).
 *  - "asistio" (and not enrolled) → cancel the pre-trial + nudge rows, arm the
 *    post-trial chain (d0 / d2 / d5), leave the contact a LEAD, and tell the
 *    channel who to call today. Nothing is sent from here.
 *  - "se inscribio" → set status=student, cancel ALL pending followups (which is
 *    what retires a post-trial chain armed earlier for the same record), send a
 *    warm welcome (free-form if window open, else student_welcome template
 *    fallback; failure → Slack).
 *
 * Two options of the multi-select are orthogonal to the outcome and gate all of
 * the above:
 *  - "Perdido" (staff gave up) → cancel every marketing chain, send nothing,
 *    leave class reminders alone. Enrolment outranks it.
 *  - "Reprogramó" / a record moved to a new date → a live anti-no-show sequence
 *    exists, so the no-show branch stays quiet and neither branch cancels it.
 *
 * The marker is per record+VALUE (including the "+lost" suffix), so the ordinary
 * "Asistió" → later "Se inscribió" progression runs both branches, in that
 * order, and "Asistió" → "Asistió, Perdido" retires the chain it just armed.
 *
 * Reactions are age-gated. Old records get their modified-time bumped whenever
 * the contact writes in again (lead-sync touches the row), which re-surfaces
 * months-old results here — those still get status/cancel/marker treatment,
 * silently, so no ghost welcomes.
 */
export async function processResult(
  env: Env,
  deps: { slack: ResultSlackDeps },
  recordId: string,
  phone: string,
  rawResult: string,
  name: string | null,
  trialDateTimeIso: string | null,
  /** `Pago Inicial` from the Airtable row — only used as the CAPI Purchase value. */
  initialPayment: number | null = null,
): Promise<ResultOutcome> {
  // ---- Meta CAPI hook (docs/meta-capi.md) — BEGIN ----
  // Attended / Purchase for Meta's ad optimization. Deliberately SELF-CONTAINED
  // and above every branch below: it reads the raw Airtable value itself
  // (capiEventsForResult), carries its own at-most-once claim, only enqueues (no
  // network), and never throws — so it neither depends on nor disturbs the
  // classifyResult buckets and their messaging. Do not fold it into a branch.
  await captureResultCapiEvents(env, {
    phone,
    recordId,
    rawResult,
    trialDateTimeIso,
    initialPayment,
  }).catch((err) => {
    console.warn(`[capi] result hook failed for ${recordId}: ${String(err)}`);
    return [];
  });
  // ---- Meta CAPI hook — END ----

  const action = classifyResult(rawResult);
  // "Perdido" rides alongside the outcome in the multi-select, so it is read
  // separately — and it MUST be part of the kv marker. The marker is per
  // record+value; without the suffix, "Asistió" → "Asistió, Perdido" would look
  // like the same value and the cancellation below would never run.
  const lost = isLostResult(rawResult);
  if (!action && !lost) return "none";

  const kvKey = `resultado:${recordId}`;
  const already = await kvGet(env.DB, kvKey);
  const marker = `${action ?? "none"}${lost ? "+lost" : ""}`;
  if (already === marker) return "already"; // acted on this record+value already

  // Two callers can race on the same enrolment: the cron's syncBookings and
  // the "Se inscribió" push hook (src/routes/airtable-hooks.ts), seconds
  // apart. The kv marker above is read-then-write, so without this atomic
  // claim both could send the welcome. The loser returns WITHOUT writing the
  // marker; the winner writes it (or releases the claim if it throws, below).
  const lockKey = `resultado_lock:${recordId}`;
  if (
    action === "enrolled" &&
    !(await kvClaimIfAbsentOrOlder(env.DB, lockKey, nowSec(), RESULT_LOCK_SEC))
  ) {
    return "busy";
  }
  try {
    return await reactToResult(env, deps, {
      recordId, phone, name, trialDateTimeIso, action, lost, kvKey, marker,
    });
  } catch (err) {
    if (action === "enrolled") await kvDelete(env.DB, lockKey).catch(() => {});
    throw err;
  }
}

/** The side effects of processResult, once the marker/lock checks passed. */
async function reactToResult(
  env: Env,
  deps: { slack: ResultSlackDeps },
  a: {
    recordId: string;
    phone: string;
    name: string | null;
    trialDateTimeIso: string | null;
    action: TrialResult | null;
    lost: boolean;
    kvKey: string;
    marker: string;
  },
): Promise<ResultOutcome> {
  const { recordId, phone, name, trialDateTimeIso, action, lost, kvKey, marker } = a;

  const trialEpoch = trialDateTimeIso
    ? Math.floor(Date.parse(trialDateTimeIso) / 1000)
    : NaN;
  // Reaction window (2026-09-18): the front desk often marks results late —
  // "No asistió" the next morning, "Se inscribió" days later when they pay. A
  // no-show reschedule is still relevant for 48h; an enrolment welcome for 14
  // days. Older trials stay silent (ghost-welcome guard above).
  const ageSec = Number.isFinite(trialEpoch) ? nowSec() - trialEpoch : NaN;
  const maxAge =
    action === "no_show"
      ? RESULT_NO_SHOW_MAX_AGE
      : action === "attended"
        ? POST_TRIAL_MAX_AGE
        : RESULT_ENROLLED_MAX_AGE;
  // Online sign-ups (2026-12-21, services/online-enrol.ts): the website marks
  // "Se inscribió" itself after an approved payment and, just before, stores
  // kv `online_enrol:<recordId>`. A marker ≤ 48 h old makes an enrolment fresh
  // even with no trial date or one older than 14 days. Enrolled branch only;
  // a kv read failure falls back to the age window (loadOnlineEnrol never throws).
  const inWindow = Number.isFinite(ageSec) && ageSec >= -DAY && ageSec <= maxAge;
  let sendReaction = inWindow;
  // Paid on the website in the last 48 h: this person already saw the
  // celebration there, so the guide link tells the page not to replay it.
  let paidOnline = false;
  if (action === "enrolled") {
    const online = await loadOnlineEnrol(env.DB, recordId);
    paidOnline = online.switchOn && onlineMarkerFresh(online.marker, nowSec());
    if (!inWindow) {
      sendReaction = enrolledReactionFresh({
        ageSec,
        maxAgeSec: maxAge,
        dayBeforeSec: DAY,
        marker: online.marker,
        now: nowSec(),
        switchOn: online.switchOn,
      });
    }
  }

  await upsertContact(env.DB, { phone, name });
  const contact = await getContact(env.DB, phone);
  const lang = contact?.lang ?? "es";
  const who = name ? ` ${name.split(/\s+/)[0] ?? ""}` : "";
  // Baja beats everything Airtable says: bookkeeping still runs (cancel + kv
  // marker, so this record is never re-processed) but nothing goes out, and the
  // enrolled branch does NOT overwrite status — opted_out wins.
  const optedOut = contact?.status === "opted_out";

  // Staff gave up on this lead ("Perdido"). Every automated chase stops, in
  // silence — including a post-trial chain armed minutes earlier by a plain
  // "Asistió". Class reminders (BOOKING_KINDS) are deliberately left alone: a
  // "Perdido" next to a live booking must not cancel the reminders for a class
  // the lead may still walk into. Enrolment outranks it — they paid.
  if (lost && action !== "enrolled") {
    await cancelFollowupsByKinds(env.DB, phone, [
      ...ALL_NUDGE_KINDS,
      ...POST_TRIAL_ALL_KINDS,
    ]);
    await kvSet(env.DB, kvKey, marker);
    return "other";
  }
  // Unreachable (a null action is either returned above or carries `lost`), but
  // it is what narrows `action` for the branches below.
  if (!action) return "other";

  // "Reprogramó" next to "No asistió", or a record simply moved to a new date:
  // a live anti-no-show sequence means they ALREADY rebooked. syncBookings arms
  // that sequence earlier in this very loop, so chasing them about the class
  // they missed — and worse, cancelling the rows for the one they did book —
  // would be exactly backwards.
  const rebooked = await hasScheduledFollowupOfKind(env.DB, phone, BOOKING_KINDS);

  if (action === "attended") {
    // They CAME and did not sign up — the single biggest unworked segment.
    // Clear what the booking armed (reminders for a class that already happened,
    // plus any lead drip), then arm the post-trial chain. Status stays `lead`:
    // they are still a prospect, and marking them a student would silence
    // everything else the system does for them.
    // First: remember that this phone came to that class, whichever row says
    // so (post-trial.ts trialAttendedKey) — no no-show touch after this.
    if (Number.isFinite(trialEpoch)) await kvSet(env.DB, trialAttendedKey(phone, trialEpoch), recordId);
    await cancelFollowupsByKinds(
      env.DB,
      phone,
      rebooked
        ? [...ALL_NUDGE_KINDS, ...NO_SHOW_CHAIN_KINDS]
        : [...BOOKING_KINDS, ...ALL_NUDGE_KINDS, ...NO_SHOW_CHAIN_KINDS],
    );
    if (optedOut || rebooked) {
      // Rebooked: the new anti-no-show sequence owns them, and the post-trial
      // chain would only cancel itself at send time anyway.
      await kvSet(env.DB, kvKey, marker);
      return "other";
    }
    // ONE chain per phone: a second Airtable row for the same family (two
    // kids, a staff copy row — …9448 got two chains) finds the first one
    // armed and adds nothing.
    const chainLive = await hasScheduledFollowupOfKind(env.DB, phone, ATTENDED_CHAIN_KINDS);
    const steps = chainLive ? [] : computePostTrialSequence(trialEpoch, nowSec());
    for (const step of steps) {
      await scheduleFollowup(env.DB, {
        phone,
        kind: step.kind,
        dueAt: step.dueAt,
        airtableRecordId: chainKey("pt", trialEpoch), // per phone + trial date
        note: encodeChainNote({ rec: recordId, trial: trialEpoch }),
      });
    }
    if (sendReaction && !chainLive) {
      // The person who taught the class is the one who can close them, and only
      // a human knows that — so the card carries ONE button ("🙋 Yo le escribo")
      // that kills today's automated message. Staff follow up from their own
      // phones, which the bot cannot see, so that click is the only signal we
      // will ever get. Falls back to a plain note when no card dep is injected.
      // Held until class start + 3 h (night classes: 20:59 / 09:00 next day —
      // postTrialCardTime, Evan 2026-10-03) so a lead on a back-to-back second
      // class is off the mat. A result marked after that moment posts right away.
      const who = displayName(name, contact?.name);
      const cardAt = computePostTrialCardAt(trialEpoch, nowSec());
      if (cardAt !== null) {
        await scheduleFollowup(env.DB, {
          phone,
          kind: POST_TRIAL_CARD_KIND,
          dueAt: cardAt,
          airtableRecordId: chainKey("pt", trialEpoch),
          note: encodeCardNote(who),
        });
      } else {
        await postAttendedCard(deps, phone, who);
      }
    }
    await kvSet(env.DB, kvKey, marker);
    return "other";
  }

  if (action === "no_show") {
    if (rebooked) {
      // They missed one class and already have the next one on the calendar.
      // Leave that sequence standing and say nothing about the one they missed.
      await kvSet(env.DB, kvKey, marker);
      return "other";
    }
    // ANOTHER row of this phone says they CAME to that class (a kiosk scan or
    // "Asistió" on a duplicate / sibling row): attendance wins. The attended
    // chain stays, no no-show row is armed, and this value is not re-processed.
    // The SAME row going from "Asistió" to "No asistió" is staff correcting a
    // wrong tap: the marker goes and the no-show branch runs as always.
    const attendedBy = Number.isFinite(trialEpoch) ? await kvGet(env.DB, trialAttendedKey(phone, trialEpoch)) : null;
    if (attendedBy !== null && attendedBy !== recordId) {
      console.log(`[result] ${phone} ${recordId}: "No asistió" ignored — ${attendedBy} marks that class attended`);
      await kvSet(env.DB, kvKey, marker);
      return "other";
    }
    if (attendedBy !== null) await kvDelete(env.DB, trialAttendedKey(phone, trialEpoch));
    // Drip + pre-class rows go; the no-show chain itself stays (the first
    // touch may already be armed from the booking).
    await cancelFollowupsByKinds(env.DB, phone, [
      ...BOOKING_KINDS,
      ...ALL_NUDGE_KINDS,
      ...ATTENDED_CHAIN_KINDS,
    ]);
    if (optedOut || !sendReaction) {
      await kvSet(env.DB, kvKey, marker);
      return "other";
    }
    // Arm the chain (no_show_hoy at class + 2 h, d2, d7 at 11:00), keyed per
    // phone + trial date: rows the booking already armed are left as they
    // are (INSERT OR IGNORE). Nothing is sent from here — every touch goes
    // out from its row, after re-reading the record (post-trial.ts).
    //
    // A chain HELD for lack of a mark (cron/no-show-evidence.ts: the lead had
    // confirmed / staff or the lead wrote after class, Resultado empty) left
    // its rows 'cancelled', which INSERT OR IGNORE would never touch — the real
    // no-show would get nothing. Held ⇒ revive the rows, and when the front
    // desk marked so late that both reschedule touches (hoy, d2) are behind
    // us, put the d2 touch ("te seguimos guardando tu día de prueba") on the
    // next tick so the no-show is delayed, never lost.
    const held = (await kvGet(env.DB, noShowHeldKey(phone, trialEpoch))) !== null;
    const now = nowSec();
    const steps = noShowStepsForResult(trialEpoch, now, held);
    for (const step of steps) {
      const input = {
        phone,
        kind: step.kind,
        dueAt: step.dueAt,
        airtableRecordId: chainKey("ns", trialEpoch),
        note: encodeChainNote({ rec: recordId, trial: trialEpoch }),
      };
      if (held) await scheduleOrReviveFollowup(env.DB, input);
      else await scheduleFollowup(env.DB, input);
    }
  } else {
    // enrolled
    if (!optedOut) await setContactStatus(env.DB, phone, "student");
    await cancelFollowups(env.DB, phone); // all kinds; student stops marketing
    if (optedOut || !sendReaction) {
      await kvSet(env.DB, kvKey, marker);
      return "skipped";
    }
    // Student kit (QR + responsiva, src/cron/student-kit.ts), ~90 s after the
    // welcome. Armed AFTER the cancelFollowups above (which would kill it) and
    // BEFORE the welcome send, so the kit goes out whatever the welcome's fate —
    // a non-window send error throws out of this function (owner, 2026-10-13).
    if (studentKitCopy(lang)) await armStudentKit(env, phone, recordId);
    const body = renderCopy(
      lang === "en" ? CLIENT.copy.welcomeEn : CLIENT.copy.welcomeEs,
      {
        who,
        link: guideLinkFor(
          withAttribution(CLIENT.links.welcome ?? CLIENT.links.schedule, await linkAttribution(env, contact)) ?? "",
          paidOnline,
        ),
        group: CLIENT.links.group ?? "",
      },
    );
    try {
      await sendText(env, phone, body);
    } catch (err) {
      if (err instanceof WindowClosedError) {
        if (channelOf(phone) !== "wa") {
          await noteMessengerWindowClosed(env, deps, phone, "student_welcome");
        } else {
          // Utility template with the same copy (group link + new-member page
          // baked in); {{1}} = name. Until Meta approves student_welcome the
          // send fails, so we fall back to the generic human_followup (what this
          // branch always sent) and leave one Slack note saying which went out.
          try {
            // student_welcome has NO body variables (docs/templates.md §10).
            await sendTemplate(env, phone, tpl("student_welcome", lang), lang, []);
          } catch (tErr) {
            try {
              await sendTemplate(env, phone, tpl("human_followup", lang), lang, [
                nameParam(name, lang),
              ]);
              await deps.slack.postNote(
                `Bienvenida a ${phone}: la plantilla student_welcome falló (${String(tErr)}); mandé human_followup en su lugar. ¿Ya está aprobada en Meta?`,
                { kind: "template" },
              );
            } catch (t2Err) {
              // Nothing went out ⇒ the team welcomes them by hand (#wa-leads).
              await taskNote(
                deps.slack,
                `No pude enviar bienvenida a ${phone} (student_welcome y human_followup fallaron): ${String(t2Err)}`,
              );
            }
          }
        }
      } else {
        throw err;
      }
    }
  }

  await kvSet(env.DB, kvKey, marker);
  return action === "enrolled" ? "sent" : "other";
}

/** What one student sync did (also the ops_log line). */
export interface StudentSyncResult {
  /** Alumnos rows Airtable returned (already filtered to active + phone). */
  scanned: number;
  /** Distinct WhatsApp phones of current students after the local re-check. */
  active: number;
  /** Contacts flipped lead → student this run. */
  marked: number;
  /** Set when the sync could not run (missing table / field / config). */
  problem: string | null;
}

/** D1 binds per IN (…) chunk (D1 caps a statement at 100 parameters). */
const STUDENT_SYNC_CHUNK = 90;

/**
 * Daily student sync (10:00 CDMX). Flips existing contacts from `lead` to
 * `student` when their phone belongs to a CURRENTLY ACTIVE Alumno (active flag
 * = 1, see listStudents), so the lead line stays silent for paying members.
 *
 * It never sends anything: it only writes contacts.status. It never touches an
 * `opted_out` contact (a baja outranks everything), never creates a contact,
 * and never demotes a `student` (enrolments marked by "Se inscribió" may not be
 * active in Alumnos yet). Lapsed ex-students (flag 0) are never selected, so
 * they keep the normal lead flows. A missing table / column posts ONE warn
 * note and changes nothing.
 */
export async function syncStudents(
  env: Env,
  deps: { postNote?: (text: string, opts?: NoteOpts) => Promise<void> } = {},
  airtable: { listStudents: (env: Env) => Promise<ListStudentsResult> } = { listStudents },
): Promise<StudentSyncResult> {
  const res = await airtable.listStudents(env);
  if (!res.ok) {
    const problem = `${res.reason}: ${res.detail}`;
    await deps.postNote?.(
      `⚠️ Sync de alumnos NO corrió (${res.reason}): ${res.detail}. Ningún contacto cambió de estado; revisa la tabla Alumnos / client.mjs airtableMetrics.students.`,
      { kind: "students", level: "warn" },
    );
    return { scanned: 0, active: 0, marked: 0, problem };
  }
  const phones = new Set<string>();
  for (const s of res.students) {
    if (!s.phone) continue;
    const phone = normalizeMxPhone(s.phone);
    // contacts.phone is the webhook wa_id (521… for MX mobiles); IG/FB ids and
    // non-numeric junk can never match one.
    if (channelOf(phone) !== "wa" || !/^\d{8,15}$/.test(phone)) continue;
    phones.add(phone);
  }
  const list = [...phones];
  let marked = 0;
  const now = nowSec();
  for (let i = 0; i < list.length; i += STUDENT_SYNC_CHUNK) {
    const chunk = list.slice(i, i + STUDENT_SYNC_CHUNK);
    const ph = chunk.map((_, j) => `?${j + 2}`).join(", ");
    // Guarded on status = 'lead': opted_out and student rows are untouched.
    const r = await env.DB.prepare(
      `UPDATE contacts SET status = 'student', updated_at = ?1
       WHERE status = 'lead' AND phone IN (${ph})`,
    )
      .bind(now, ...chunk)
      .run();
    marked += r.meta.changes ?? 0;
  }
  if (marked > 0 || res.scanned > 0) {
    await deps.postNote?.(
      `🎓 Sync de alumnos: ${list.length} alumnos activos con teléfono, ${marked} contacto(s) pasaron de lead a alumno. Sin mensajes enviados.`,
      { kind: "students", level: "info" },
    );
  }
  return { scanned: res.scanned, active: list.length, marked, problem: null };
}

// ---- template + copy helpers ----

function confirmText(name: string, lang: string): string {
  const who = name ? ` ${name}` : "";
  return renderCopy(lang === "en" ? CLIENT.copy.confirmEn : CLIENT.copy.confirmEs, {
    who,
    address: CLIENT.address,
  });
}

function customText(note: string | null, lang: string): string {
  const n = (note ?? "").trim();
  if (n) return n;
  return lang === "en" ? CLIENT.copy.checkinEn : CLIENT.copy.checkinEs;
}

/**
 * Who to name in a Slack note: the Airtable record's name, the contact's stored
 * name, else a neutral stand-in. NOT greetingName — a human reading the channel
 * is better served by a junk push name than by no name at all.
 */
function displayName(airtableName: string | null, contactName?: string | null): string {
  return (airtableName ?? "").trim() || (contactName ?? "").trim() || "El lead";
}

/** Slack attribution for a staff_later row whose note predates the `by` field. */
function byLabel(by: string): string {
  return by || "el equipo";
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

// re-export for the dispatcher/tests
export { cdmxIso };
