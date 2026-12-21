// Paid-course follow-ups — the I/O half (pure rules: src/services/course.ts).
//
// armCourseFollowups: called by armNudges (after a bot reply) INSTEAD of the
//   free-trial drip when the lead is on a course track, and by the cron when a
//   queued drip row of such a lead is stopped (`course_lead`) — so a lead who
//   was already in the generic sequence moves to the course's follow-ups.
// processCourseFollowup: send time for every course kind (same_day, next_day,
//   early_price, last_call). Every chat stop the drip has (opt-out, not a lead,
//   human override, decline, booking, buy intent → a person, hand-off /
//   "alguien te escribe", our own "te contactamos después", Aprobar draft)
//   applies; then the course rules. Free-form first. A closed WhatsApp window
//   (2026-12-08) falls back to the course's Meta template (services/course.ts
//   courseTemplateChoice) ONLY when the catalog shows it APPROVED — otherwise
//   the row closes softly (`course_template_pending`). same_day never uses a
//   template. Templates: 09:00–20:30 CDMX, ≤ 6 per tick, ≤ 150 per CDMX day
//   (kv counter), ≤ 2 per lead and never the same one twice (kv list);
//   kv switch `course_templates` (missing = on, "0" = off).
// Quiet hours, the open-question / staff-reply guards and the per-lead send
// ceiling are applied by cron/followups.ts processOne, as for every chasing kind.
// recordCoursePaid (2026-12-08): the course page's paid signal (POST
//   /api/course/paid, routes/course-paid.ts) — kv marker per phone, the
//   phone's course steps + drip nudges cancelled, one #wa-leads line; the
//   marker then stops every chaser (stop `course_paid`) and changes <curso>.
//   It also queues ONE `course_paid_confirm` row per payment id (2026-12-15):
//   processCoursePaidConfirm sends the parent's WhatsApp confirmation from the
//   cron (free-form in an open window, else the APPROVED UTILITY template).

import type { Contact, Env } from "../types.js";
import {
  cancelFollowupsByKinds,
  getCampaign,
  resolveContactPhone,
  sentFollowupKinds,
} from "../db/queries-admin.js";
import {
  getContact,
  kvAdd,
  kvDecrement,
  kvDelete,
  kvGet,
  kvIncrementIfBelow,
  kvSet,
  kvSetIfAbsent,
  recentMessages,
  scheduleFollowup,
  scheduleOrReviveFollowup,
} from "../db/queries.js";
import {
  COURSE_FOLLOWUPS_KEY,
  COURSE_FREE_DAY_KEY,
  COURSE_KINDS,
  COURSE_TRIAL_FIRST_KEY,
  COURSE_PRESALE_KEY,
  coursePresalePhase,
  coursePresaleSoldKey,
  isTestCoursePayment,
  parsePresaleSold,
  activeCourseFor,
  COURSE_PAID_SIGNAL_KEY,
  COURSE_TEMPLATES_KEY,
  COURSE_TEMPLATES_PER_DAY,
  courseClosedWindowVerdict,
  courseFollowupPlan,
  courseSoftDecline,
  courseSoftDeferral,
  courseSendDecision,
  courseTemplateChoice,
  courseTemplateDayKey,
  courseTemplatesSentKey,
  courseTemplateTiming,
  courseTrack,
  courseTrialFirstMode,
  nextCdmx9am,
  parseSentTemplates,
  coursePaidKeysFor,
  coursePaidKvKey,
  coursePaidNote,
  coursePaymentKvKey,
  mergeCoursePaidMarker,
  parseCoursePaidMarker,
  COURSE_PAID_CONFIRM_KEY,
  COURSE_PAID_CONFIRM_KIND,
  coursePaidConfirmDecision,
  coursePaidConfirmPlan,
  coursePaidConfirmSentKey,
  coursePaidConfirmText,
  coursePaidConfirmToken,
  coursePaidTemplateParam,
  parseCoursePaidConfirmNote,
  type CoursePaidConfirmNote,
  type CourseKind,
  type CoursePaidInput,
  type CoursePaidMarker,
  type CourseTrack,
} from "../services/course.js";
import type { CourseConfig } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import { normalizeMxPhone } from "../services/airtable.js";
import { fetchTemplateCatalog, findTemplate, type TemplateCatalog } from "../services/blast-templates.js";
import { isTemplateMissingError } from "../services/template-params.js";
import { chatStop } from "../pipeline/handoff.js";
import { getHandoffMarker } from "../services/handoff-hold.js";
import { getDeclineMarker } from "../services/decline-stop.js";
import { bookingRecordedKey, parseBookingRecordedMarker } from "../services/booking-core.js";
import type { DeclineMarker } from "../pipeline/decline.js";
import { conversationFacts, type ConvoFacts, type ConvoMessage } from "./nudge-context.js";
import {
  botDeferredContact,
  duplicateStop,
  gateState,
  withChatStop,
  withLeadDeferral,
  type FollowupState,
  type FollowupStopReason,
} from "./followup-gate.js";
import { hasBuyIntent } from "./nudge-signals.js";
import { greetingName } from "./display-name.js";
import { ALL_NUDGE_KINDS, parseQualification } from "./nudge-copy.js";
import { shiftOutOfQuiet } from "./quiet.js";
import { cdmxIso, DAY } from "./time.js";

const HOUR = 3600;

/** gateState stops that mean "a trial is booked / was taken". */
const BOOKING_STOP_REASONS: ReadonlySet<string> = new Set(["booking_live", "attended_trial", "booked_before"]);

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/** kv `course_followups` (missing = on, "0" = off). A failed read counts as on. */
export async function courseFollowupsOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_FOLLOWUPS_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

async function campaignNameOf(env: Env, contact: Contact): Promise<string | null> {
  if (contact.campaign_id === null || contact.campaign_id === undefined) return null;
  try {
    return (await getCampaign(env.DB, contact.campaign_id))?.name ?? null;
  } catch {
    return null;
  }
}

/** kv `course_free_day` (missing = on, "0" = off). A failed read counts as on. */
export async function courseFreeDayOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_FREE_DAY_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

/** kv `course_presale` (missing = on, "0" = off). A failed read counts as on. */
export async function coursePresaleOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_PRESALE_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

/** Children paid on the course page since the presale started (kv counter); 0 on a failed read. */
export async function coursePresaleSold(env: Env, courseKey: string): Promise<number> {
  try {
    return parsePresaleSold(await kvGet(env.DB, coursePresaleSoldKey(courseKey)));
  } catch {
    return 0;
  }
}

/** kv `course_trial_first` (missing = on, "0" = off). A failed read counts as on. */
export async function courseTrialFirstOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_TRIAL_FIRST_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

/** kv `course_templates` (missing = on, "0" = off). A failed read counts as on. */
export async function courseTemplatesOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_TEMPLATES_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

/**
 * The paid-signal markers of a phone for the courses still running ([] when
 * the `course_paid_signal` switch is "0" or there is none). ONE primary-key IN
 * read (the switch row + one marker per live course). A failed read is [] —
 * logged; the caller then behaves as before the paid signal existed.
 */
export async function loadCoursePaid(env: Env, phone: string, now: number): Promise<CoursePaidMarker[]> {
  const keys = coursePaidKeysFor(phone, now);
  if (!keys.length) return [];
  try {
    const all = [COURSE_PAID_SIGNAL_KEY, ...keys];
    const marks = all.map((_, i) => `?${i + 1}`).join(",");
    const { results } = await env.DB.prepare(`SELECT key, value FROM kv WHERE key IN (${marks})`)
      .bind(...all)
      .all<{ key: string; value: string | null }>();
    const rows = results ?? [];
    if (rows.some((r) => r.key === COURSE_PAID_SIGNAL_KEY && (r.value ?? "").trim() === "0")) return [];
    return rows
      .filter((r) => r.key !== COURSE_PAID_SIGNAL_KEY)
      .map((r) => parseCoursePaidMarker(r.value))
      .filter((m): m is CoursePaidMarker => m !== null);
  } catch (err) {
    console.warn(`[course] paid-marker read failed for ${phone}: ${String(err)}`);
    return [];
  }
}

/** kv `course_paid_signal` (missing = on, "0" = off). A failed read counts as on. */
export async function coursePaidSignalOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_PAID_SIGNAL_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

/** The lead's course track (kv switches + paid markers + campaign name + the chat), or null. */
export async function courseTrackFor(
  env: Env,
  contact: Contact,
  convo: readonly ConvoMessage[],
  now: number,
  /** A free day is already booked / taken (FollowupState probes). */
  opts: { freeDayUsed?: boolean } = {},
): Promise<CourseTrack | null> {
  const paid = await loadCoursePaid(env, contact.phone, now);
  const enabled = await courseFollowupsOn(env);
  if (!enabled && !paid.length) return null;
  const campaignName = await campaignNameOf(env, contact);
  // The free-day switch is read only for a campaign whose course has a free day.
  const freeDayOn = !!activeCourseFor(campaignName, now)?.freeDay && (await courseFreeDayOn(env));
  // Trial first only has effect with the free day on: read only then.
  const trialFirstOn = freeDayOn && (await courseTrialFirstOn(env));
  // The presale switch is read only for a campaign whose course has a presale.
  const presaleCourse = activeCourseFor(campaignName, now);
  const presaleOn = !!presaleCourse?.presale && (await coursePresaleOn(env));
  const presaleSold = presaleOn ? await coursePresaleSold(env, presaleCourse!.key) : 0;
  return courseTrack({
    contact,
    campaignName,
    recent: convo,
    now,
    enabled,
    paid,
    freeDayOn,
    trialFirstOn,
    presaleOn,
    ...(presaleSold ? { presaleSold } : {}),
    ...(opts.freeDayUsed ? { freeDayUsed: true } : {}),
  });
}

/**
 * A booked / attended lead of a course campaign whose free day is live
 * (config + switch): the course's dated steps keep going for them. One
 * campaign read + one kv read; false on any failure (the old stop stands).
 */
export async function freeDayKeepsCourseSteps(env: Env, contact: Contact, now: number): Promise<boolean> {
  try {
    if (!(await courseFollowupsOn(env))) return false;
    const course = activeCourseFor(await campaignNameOf(env, contact), now);
    return !!course?.freeDay && (await courseFreeDayOn(env));
  } catch {
    return false;
  }
}

/** Stable per-course token: UNIQUE(phone, kind, token) makes each step at-most-once per course. */
export function courseToken(track: CourseTrack): string {
  return `course:${track.course.key}`;
}

/** A course lead's deferral as the course steps read it (2026-12-15). */
export interface CourseDeferral {
  /** Deferred to a later date ("en enero", "la próxima semana") that has not come yet: the old stop. */
  dated: boolean;
  /** The latest SOFT deferral (no date): it delays the steps (services/course.ts COURSE_DEFERRAL_HOLD_SECONDS). */
  softTs: number | null;
}

/**
 * Pure. Dated wins (unchanged behaviour). Otherwise the latest soft deferral
 * among: the drip's facts (last burst, standing "yo confirmo", the schedule
 * soft stop), the course-only phrasings of the last burst ("mañana los
 * contacto", "lo consulto con mi esposo") and a brain decline that was really
 * a soft deferral (services/course.ts courseSoftDecline).
 */
export function courseDeferralOf(
  facts: ConvoFacts,
  convo: readonly ConvoMessage[] | undefined,
  now: number,
  softDecline: DeclineMarker | null | undefined,
): CourseDeferral {
  if (facts.deferUntil !== null && facts.deferUntil > now) return { dated: true, softTs: null };
  const ts = [facts.softDeferral?.ts, convo ? courseSoftDeferral(convo)?.ts : undefined, softDecline && courseSoftDecline(softDecline) ? softDecline.ts : undefined]
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  return { dated: false, softTs: ts.length ? Math.max(...ts) : null };
}

/**
 * Pure. The free class is booked and its time is still ahead: the scheduled
 * booking reminders (FollowupState.bookingLive), or the chat booking marker
 * (kv `booking_recorded:<phone>`) whose recorded slot has not started.
 */
export function freeClassAhead(bookingLive: boolean, markerRaw: string | null, now: number): boolean {
  if (bookingLive) return true;
  const m = parseBookingRecordedMarker(markerRaw);
  if (!m?.trialDate || !m.trialTime) return false;
  const at = Math.floor(Date.parse(cdmxIso(m.trialDate, m.trialTime)) / 1000);
  return Number.isFinite(at) && at > now;
}

/**
 * (Re)arm the course follow-ups for a lead on the course track: clears the
 * pending ones, then schedules what courseFollowupPlan says (never a step
 * already sent — a sent row is never revived). A failed history read arms
 * nothing (a repeat is worse than one missed follow-up).
 */
export async function armCourseFollowups(
  env: Env,
  phone: string,
  contact: Contact,
  track: CourseTrack,
  facts: ConvoFacts,
  now: number,
  /** booked: a free day is booked, only the dated steps are armed (courseFollowupPlan `booked`).
   *  convo: the chat (course-only soft-deferral phrasings). softDecline: the lead's declined
   *  marker when it is really a soft deferral (courseSoftDecline). */
  opts: { booked?: boolean; convo?: readonly ConvoMessage[]; softDecline?: DeclineMarker | null } = {},
): Promise<void> {
  await cancelFollowupsByKinds(env.DB, phone, COURSE_KINDS);
  let sent: string[];
  try {
    sent = await sentFollowupKinds(env.DB, phone, COURSE_KINDS, 0);
  } catch (err) {
    console.warn(`[course] sent-history read failed for ${phone}: ${String(err)}`);
    return;
  }
  const deferral = courseDeferralOf(facts, opts.convo, now, opts.softDecline);
  const rows = courseFollowupPlan({
    course: track.course,
    lastInbound: contact.last_inbound_at ?? now,
    now,
    deferred: deferral.dated,
    softDeferralTs: deferral.softTs,
    sent,
    phone,
    paid: !!track.paid,
    ...(opts.booked ? { booked: true } : {}),
  });
  for (const r of rows) {
    await scheduleOrReviveFollowup(env.DB, {
      phone,
      kind: r.kind,
      dueAt: r.dueAt,
      airtableRecordId: courseToken(track),
      note: null,
    });
  }
}

/** The chat as the drip reads it (last 7 days). */
async function loadConvo(env: Env, phone: string, now: number): Promise<ConvoMessage[]> {
  return (await recentMessages(env.DB, phone, 30, now - 7 * DAY)).map((m) => ({
    direction: m.direction,
    body: m.body,
    ts: m.ts,
  }));
}

/**
 * The cron stopped a queued free-trial drip row because the lead is on a course
 * track: arm the course follow-ups instead (no-op when the lead left the track
 * or the switch is off). Failures are logged, never thrown — the stop stands.
 */
export async function armCourseForPhone(env: Env, phone: string): Promise<void> {
  try {
    const contact = await getContact(env.DB, phone);
    if (!contact || contact.status !== "lead") return;
    const now = nowSec();
    const convo = await loadConvo(env, phone, now);
    const track = await courseTrackFor(env, contact, convo, now);
    if (!track) return;
    const chat = chatStop({ marker: await getHandoffMarker(env.DB, phone), recent: convo, now });
    if (chat?.level === "hard") return;
    const facts = withLeadDeferral(withChatStop(conversationFacts(convo, now), chat), convo);
    await armCourseFollowups(env, phone, contact, track, facts, now, { convo });
  } catch (err) {
    console.warn(`[course] re-arm after course_lead stop failed for ${phone}: ${String(err)}`);
  }
}

/** When the last OTHER course step was sent to this phone (due_at of the sent row ≈ send time). */
async function lastCourseSendTs(env: Env, phone: string): Promise<number | null> {
  const marks = COURSE_KINDS.map((_, i) => `?${i + 2}`).join(", ");
  const row = await env.DB.prepare(
    `SELECT MAX(due_at) AS ts FROM followups WHERE phone = ?1 AND status = 'sent' AND kind IN (${marks})`,
  )
    .bind(phone, ...COURSE_KINDS)
    .first<{ ts: number | null }>();
  return row?.ts ?? null;
}

export type CourseOutcome = "sent" | "cancelled" | "skipped_optout" | { outcome: "deferred"; retryAt: number };

/** Per-tick state of the course template sends (cron/followups.ts TickCtx). */
export interface CourseTemplateTick {
  /** Course templates sent in this tick so far. */
  sent: number;
  /** The WABA catalog, read at most once per tick. */
  catalog?: Promise<TemplateCatalog>;
}

export interface CourseDeps {
  sendText: (env: Env, phone: string, body: string, opts?: { metaExtra?: Record<string, unknown> }) => Promise<string>;
  isWindowClosed: (err: unknown) => boolean;
  /** wa.sendTemplate (records the outbound as `[template:<name>]`, meta type "template"). Absent ⇒ no fallback. */
  sendTemplate?: (env: Env, phone: string, name: string, lang: string, components?: unknown[]) => Promise<string>;
  /** The WABA template catalog (default: one Graph read per call; the cron memoizes it per tick). */
  templateCatalog?: (env: Env) => Promise<TemplateCatalog>;
  /** Shared per-tick counter (absent ⇒ a fresh one: the per-tick cap then only spans this row). */
  templateTick?: CourseTemplateTick;
  /** nudges.loadFollowupState (contact-state probes). */
  loadState: (env: Env, contact: Contact | null, now: number) => Promise<FollowupState>;
  /** A draft for this phone waits in Aprobar. */
  pendingApproval: (env: Env, phone: string) => Promise<boolean>;
  onBuyIntent?: (env: Env, phone: string) => Promise<void>;
  onStop?: (reason: FollowupStopReason | string) => void;
}

/** Send time for a due course follow-up. */
export async function processCourseFollowup(
  env: Env,
  phone: string,
  kind: CourseKind,
  deps: CourseDeps,
): Promise<CourseOutcome> {
  const contact = await getContact(env.DB, phone);
  const now = nowSec();
  // Contact state: opted out, not a lead, human override, declined, visitor,
  // a booking live / attended / booked before. With the course's free day live
  // (config + switch `course_free_day`) a booking does not stop the course:
  // while the class is ahead every course step closes (courseSendDecision
  // `free_day_booked`, 2026-12-15: the dated ones too); after it, the dated
  // steps still go.
  const state = await deps.loadState(env, contact, now);
  // A brain decline on a message that is really a soft deferral ("lo consulto
  // con mi esposo"): for the course steps it delays, it does not stop
  // (services/course.ts courseSoftDecline). Every other decline still stops.
  const declineMarker = state.declined ? await getDeclineMarker(env.DB, phone) : null;
  const softDecline = courseSoftDecline(declineMarker) ? declineMarker : null;
  const early = gateState(softDecline ? { ...state, declined: false } : state);
  const bookingStop = early !== null && BOOKING_STOP_REASONS.has(early.reason);
  if (early && !(bookingStop && contact && (await freeDayKeepsCourseSteps(env, contact, now)))) {
    deps.onStop?.(early.reason);
    return early.reason === "opted_out" ? "skipped_optout" : "cancelled";
  }
  if (await deps.pendingApproval(env, phone)) {
    return { outcome: "deferred", retryAt: shiftOutOfQuiet(now + HOUR) };
  }
  const convo = await loadConvo(env, phone, now);
  const inbound = convo.filter((m) => m.direction === "in").map((m) => m.body ?? "");
  // Wants to enrol / pay: a person closes it (the guide's "toma los datos de inscripción").
  if (hasBuyIntent(inbound)) {
    deps.onStop?.("buy_intent");
    await deps.onBuyIntent?.(env, phone);
    return "cancelled";
  }
  const chat = chatStop({ marker: await getHandoffMarker(env.DB, phone), recent: convo, now });
  if (chat?.level === "hard") {
    deps.onStop?.(chat.reason);
    return "cancelled";
  }
  if (botDeferredContact(convo)) {
    deps.onStop?.("bot_deferred");
    return "cancelled";
  }
  const facts = withLeadDeferral(withChatStop(conversationFacts(convo, now), chat), convo);
  const deferral = courseDeferralOf(facts, convo, now, softDecline);
  const freeDayUsed = state.bookingLive || state.attended || state.bookedBefore;
  // The free class still ahead (2026-12-15): no course step until it happened.
  // One kv PK read (the reminder rows above miss a chat booking whose day_before already went).
  let markerRaw: string | null = null;
  if (!state.bookingLive) {
    try {
      markerRaw = await kvGet(env.DB, bookingRecordedKey(phone));
    } catch {
      markerRaw = null;
    }
  }
  const classAhead = freeClassAhead(state.bookingLive, markerRaw, now);
  const track = contact ? await courseTrackFor(env, contact, convo, now, { freeDayUsed }) : null;
  const q = parseQualification(contact);
  const name = greetingName(q.name) || greetingName(contact?.name);
  const v = courseSendDecision({
    kind,
    track,
    name,
    recent: convo,
    now,
    deferred: deferral.dated,
    softDeferralTs: deferral.softTs,
    lastCourseSendTs: await lastCourseSendTs(env, phone),
    lastInbound: contact?.last_inbound_at ?? null,
    bookingLive: classAhead,
  });
  if (v.act === "wait") return { outcome: "deferred", retryAt: shiftOutOfQuiet(v.retryAt) };
  if (v.act === "stop") {
    deps.onStop?.(`course_${v.reason}`);
    return "cancelled";
  }
  // Known closed (no inbound in 24 h): straight to the template path.
  const last = contact?.last_inbound_at ?? null;
  const knownClosed = last === null || now - last >= DAY;
  if (!knownClosed) {
    const outbound = convo.filter((m) => m.direction !== "in").map((m) => ({ body: m.body ?? "", ts: m.ts }));
    if (duplicateStop(v.text, outbound, now)) {
      deps.onStop?.("duplicate");
      return "cancelled";
    }
    try {
      await deps.sendText(env, phone, v.text, { metaExtra: { courseFollowup: track?.course.key ?? null } });
      return "sent";
    } catch (err) {
      if (!deps.isWindowClosed(err)) throw err;
    }
  }
  return courseTemplateFallback(env, phone, kind, track!, now, deps);
}

/**
 * The window is closed: the course template for this row, if the rules allow
 * one and Meta approved it; else the row closes softly. Paced per tick and
 * per CDMX day, only 09:00–20:30.
 */
async function courseTemplateFallback(
  env: Env,
  phone: string,
  kind: CourseKind,
  track: CourseTrack,
  now: number,
  deps: CourseDeps,
): Promise<CourseOutcome> {
  const stop = (reason: string): CourseOutcome => {
    deps.onStop?.(`course_${reason}`);
    return "cancelled";
  };
  const course = track.course;
  const templatesOn = deps.sendTemplate ? await courseTemplatesOn(env) : false;
  const sentKey = courseTemplatesSentKey(course, phone);
  let sentTemplates: string[] = [];
  if (templatesOn) {
    try {
      sentTemplates = parseSentTemplates(await kvGet(env.DB, sentKey));
    } catch (err) {
      console.warn(`[course] template history read failed for ${phone}: ${String(err)}`);
      return stop("template_unavailable");
    }
  }
  const choice = courseTemplateChoice({ kind, course, now, sentTemplates, trialFirst: courseTrialFirstMode(track) });
  if (!templatesOn || "none" in choice) {
    const v = courseClosedWindowVerdict({ choice, templatesOn, status: null, catalogOk: false });
    return stop(v.act === "stop" ? v.reason : "window_closed");
  }
  const tick = deps.templateTick ?? { sent: 0 };
  const timing = courseTemplateTiming(now, tick.sent);
  if (!timing.ok) return { outcome: "deferred", retryAt: timing.retryAt };
  const read = deps.templateCatalog ?? ((e: Env) => fetchTemplateCatalog(e));
  tick.catalog ??= read(env);
  let catalog: TemplateCatalog;
  try {
    catalog = await tick.catalog;
  } catch (err) {
    catalog = { ok: false, wabaId: null, templates: [], error: String(err) };
  }
  const status = catalog.ok ? (findTemplate(catalog.templates, choice.name, "es")?.status ?? null) : null;
  const verdict = courseClosedWindowVerdict({ choice, templatesOn, status, catalogOk: catalog.ok });
  if (verdict.act === "stop") return stop(verdict.reason);
  // Per CDMX day: an atomic counter; over the cap ⇒ 09:00 tomorrow.
  const dayKey = courseTemplateDayKey(now);
  if (!(await kvIncrementIfBelow(env.DB, dayKey, COURSE_TEMPLATES_PER_DAY))) {
    return { outcome: "deferred", retryAt: nextCdmx9am(now) };
  }
  tick.sent += 1;
  try {
    // Static buttons (quick replies + a fixed URL) and no body variables: no components.
    await deps.sendTemplate!(env, phone, verdict.name, "es", []);
  } catch (err) {
    tick.sent -= 1;
    await kvDecrement(env.DB, dayKey).catch(() => undefined);
    const msg = err instanceof Error ? err.message : String(err);
    // Meta does not know it (132001): not approved after all — close softly.
    if (isTemplateMissingError(msg)) return stop("template_pending");
    throw err;
  }
  try {
    await kvSet(env.DB, sentKey, JSON.stringify([...sentTemplates, verdict.key]));
  } catch (err) {
    console.warn(`[course] template history write failed for ${phone}: ${String(err)}`);
  }
  return "sent";
}

// ---- the site's paid signal (POST /api/course/paid, routes/course-paid.ts) -----------

export interface CoursePaidDeps {
  /** #wa-leads (Slack task channel), silent. */
  postTaskNote(text: string): Promise<void>;
  /** ops_log record (never throws). */
  postNote(text: string, opts?: { kind?: string; level?: "info" | "warn"; meta?: Record<string, unknown> }): Promise<void>;
  /** Raise this lead's interest in the course to «pago» (services/lead-interest-db.ts). Optional, never throws. */
  markPaid?(phone: string, course: { key: string; name: string }): Promise<void>;
}

export type CoursePaidResult =
  | { duplicate: true }
  | {
      duplicate: false;
      /** false = switch `course_paid_signal` off: marker stored, nothing cancelled, no note. */
      applied: boolean;
      /** A contacts row exists for the phone. */
      contact: boolean;
      /** Scheduled follow-up rows cancelled (course + free-trial drip). */
      cancelled: number;
    };

function courseByKey(key: string): CourseConfig | null {
  return (CLIENT.courses ?? []).find((c) => c.key === key) ?? null;
}

/** The scheduled chasers a paid family must never get: every course step and every drip nudge. */
export const COURSE_PAID_CANCEL_KINDS: readonly string[] = [...COURSE_KINDS, ...ALL_NUDGE_KINDS];

/**
 * A validated paid signal. Idempotent on the payment id (atomic kv claim
 * `course_payment:<id>`; a repeat answers duplicate and does nothing). Then:
 * the durable marker (kv `course_paid:<key>:<phone>`), the scheduled course
 * steps and drip nudges of the phone cancelled, ONE #wa-leads note. The phone
 * is matched to an existing chat (exact shapes, then last 10 digits); an
 * unknown phone still gets the marker (under its normalized 521 shape) and the
 * note; no contact or conversation is created. Nothing is sent to the parent
 * HERE: a `course_paid_confirm` row is queued (switch `course_paid_confirm`,
 * never for a "PRUEBA" payment) and the cron sends it (processCoursePaidConfirm);
 * a failure to queue is logged and never fails the route.
 * contacts.status is NOT changed (the course lives in its own Airtable
 * table; "student" would start the regular-student flows).
 * Throws only when the marker could not be stored — the claim is released
 * first, so the site's retry runs the whole thing again.
 */
export async function recordCoursePaid(
  env: Env,
  input: CoursePaidInput,
  deps: CoursePaidDeps,
  now: number,
): Promise<CoursePaidResult> {
  const course = courseByKey(input.courseKey);
  if (!course) throw new Error(`unknown course ${input.courseKey}`);
  const normalized = normalizeMxPhone(input.phoneDigits);
  const found = await resolveContactPhone(env.DB, normalized).catch(() => null);
  const contact = !!found && found.ok;
  const phone = found && found.ok ? found.phone : normalized;

  const claimKey = coursePaymentKvKey(input.paymentId);
  if (!(await kvSetIfAbsent(env.DB, claimKey, JSON.stringify({ phone, courseKey: input.courseKey, at: now })))) {
    return { duplicate: true };
  }
  const markerKey = coursePaidKvKey(input.courseKey, phone);
  try {
    const prev = parseCoursePaidMarker(await kvGet(env.DB, markerKey));
    await kvSet(env.DB, markerKey, JSON.stringify(mergeCoursePaidMarker(prev, input, now)));
  } catch (err) {
    await kvDelete(env.DB, claimKey).catch(() => undefined);
    throw err;
  }
  // Presale live: the places the bot names count down by the children of this
  // payment (never a "PRUEBA" one). Best-effort: a failed count never fails the route.
  if (coursePresalePhase(course, now) === "live" && !isTestCoursePayment(input.option)) {
    await kvAdd(env.DB, coursePresaleSoldKey(course.key), input.children ?? 1).catch((err) =>
      console.warn(`[course] paid: presale count failed: ${String(err)}`),
    );
  }
  // Interest level «pago» (its own kv switch `lead_interest`): a fact about the
  // lead, stored whatever the follow-up switch below says.
  if (contact && deps.markPaid) await deps.markPaid(phone, course).catch(() => undefined);

  // The parent's WhatsApp confirmation (its own switch, independent of
  // `course_paid_signal`): queued, never sent from the route.
  await queueCoursePaidConfirm(env, phone, course, input, deps, now);

  if (!(await coursePaidSignalOn(env))) {
    return { duplicate: false, applied: false, contact, cancelled: 0 };
  }

  let cancelled = 0;
  if (contact) {
    try {
      const marks = COURSE_PAID_CANCEL_KINDS.map((_, i) => `?${i + 2}`).join(", ");
      const r = await env.DB.prepare(
        `UPDATE followups SET status = 'cancelled' WHERE phone = ?1 AND status = 'scheduled' AND kind IN (${marks})`,
      )
        .bind(phone, ...COURSE_PAID_CANCEL_KINDS)
        .run();
      cancelled = Number(r.meta?.changes ?? 0);
    } catch (err) {
      // The marker is stored: the send-time gate (stop `course_paid`) still stops every row.
      console.warn(`[course] paid: cancel failed for …${phone.slice(-4)}: ${String(err)}`);
    }
  }

  const text = coursePaidNote({
    course,
    phone,
    ...(input.option !== undefined ? { option: input.option } : {}),
    ...(input.amount !== undefined ? { amount: input.amount } : {}),
    ...(input.children !== undefined ? { children: input.children } : {}),
    contactFound: contact,
    cancelled,
  });
  await deps.postNote(text, {
    kind: "course_paid",
    level: "info",
    meta: { course: course.key, phoneTail: phone.slice(-4), contact, cancelled },
  });
  try {
    await deps.postTaskNote(text);
  } catch (err) {
    console.warn(`[course] paid: Slack note failed: ${String(err)}`);
  }
  return { duplicate: false, applied: true, contact, cancelled };
}

// ---- the parent's confirmation (2026-12-15) -------------------------------------------

/** kv `course_paid_confirm` (missing = on, "0" = off). A failed read counts as on. */
export async function coursePaidConfirmOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_PAID_CONFIRM_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

/**
 * Queue the confirmation row of one payment (due now, or 08:00 CDMX in quiet
 * hours). INSERT OR IGNORE on (phone, kind, `pay:<id>`): one row per payment.
 * Never throws — a failure is one ops_log note (the payment itself is stored).
 */
async function queueCoursePaidConfirm(
  env: Env,
  phone: string,
  course: CourseConfig,
  input: CoursePaidInput,
  deps: CoursePaidDeps,
  now: number,
): Promise<void> {
  try {
    const plan = coursePaidConfirmPlan({
      course,
      ...(input.option !== undefined ? { option: input.option } : {}),
      switchOn: await coursePaidConfirmOn(env),
      now,
    });
    if (plan.act === "skip") return;
    const note: CoursePaidConfirmNote = {
      paymentId: input.paymentId,
      courseKey: course.key,
      ...(input.option !== undefined ? { option: input.option } : {}),
      ...(input.children !== undefined ? { children: input.children } : {}),
    };
    await scheduleFollowup(env.DB, {
      phone,
      kind: COURSE_PAID_CONFIRM_KIND,
      dueAt: plan.dueAt,
      airtableRecordId: coursePaidConfirmToken(input.paymentId),
      note: JSON.stringify(note),
    });
  } catch (err) {
    console.warn(`[course] paid: confirmation not queued for …${phone.slice(-4)}: ${String(err)}`);
    await deps
      .postNote(`⚠️ ${course.name}: no se pudo programar la confirmación por WhatsApp para …${phone.slice(-4)} (pago registrado). Escríbele a mano.`, {
        kind: "course_paid",
        level: "warn",
        meta: { course: course.key, phoneTail: phone.slice(-4), error: String(err).slice(0, 200) },
      })
      .catch(() => undefined);
  }
}

export interface CoursePaidConfirmDeps {
  /** wa.sendText (records an `out_bot` row; throws WindowClosedError / OptedOutError). */
  sendText: (env: Env, phone: string, body: string, opts?: { metaExtra?: Record<string, unknown> }) => Promise<string>;
  /** wa.sendTemplate (records `[template:<name>]` + the body params). */
  sendTemplate: (env: Env, phone: string, name: string, lang: string, components?: unknown[]) => Promise<string>;
  isWindowClosed: (err: unknown) => boolean;
  /** The WABA template catalog (default: one Graph read). */
  templateCatalog?: (env: Env) => Promise<TemplateCatalog>;
  /** ops_log record (never throws). */
  postNote: (text: string, opts?: { kind?: string; level?: "info" | "warn"; meta?: Record<string, unknown> }) => Promise<void>;
  /** CourseConfig lookup (tests). Default: CLIENT.courses. */
  course?: (key: string) => CourseConfig | null;
}

export type CoursePaidConfirmOutcome = "sent" | "cancelled" | "skipped_optout" | { outcome: "deferred"; retryAt: number };

/**
 * Send time of a `course_paid_confirm` row (cron/followups.ts processOne). The
 * pure decision is services/course.ts coursePaidConfirmDecision. The kv claim
 * `course_paid_confirm_sent:<paymentId>` is taken BEFORE the send and released
 * on a definite failure, so a retry after a partial failure never sends twice.
 * A template Meta has not approved (or an unreadable catalog) closes the row
 * softly with one ops_log note — never a throw.
 */
export async function processCoursePaidConfirm(
  env: Env,
  phone: string,
  rawNote: string | null,
  deps: CoursePaidConfirmDeps,
  now: number = nowSec(),
): Promise<CoursePaidConfirmOutcome> {
  const note = parseCoursePaidConfirmNote(rawNote);
  const course = note ? (deps.course ?? courseByKey)(note.courseKey) : null;
  const cfg = course?.paidConfirm ?? null;
  const contact = await getContact(env.DB, phone);
  const sentKey = note ? coursePaidConfirmSentKey(note.paymentId) : "";
  let alreadySent = false;
  if (note) {
    try {
      alreadySent = (await kvGet(env.DB, sentKey)) !== null;
    } catch {
      // Unreadable: the atomic claim below still refuses a second send.
      alreadySent = false;
    }
  }
  const v = coursePaidConfirmDecision({
    hasConfig: !!cfg || !note,
    note,
    switchOn: await coursePaidConfirmOn(env),
    optedOut: contact?.status === "opted_out",
    alreadySent,
    contactExists: !!contact,
    lastInbound: contact?.last_inbound_at ?? null,
    now,
  });
  if (v.act === "wait") return { outcome: "deferred", retryAt: v.retryAt };
  if (v.act === "stop") return v.reason === "opted_out" ? "skipped_optout" : "cancelled";
  // v.act is text | template: note, course and cfg are known here.
  const n = note!;
  const c = course!;
  const conf = cfg!;
  const tail = phone.slice(-4);
  if (!(await kvSetIfAbsent(env.DB, sentKey, String(now)))) return "cancelled";
  const release = () => kvDelete(env.DB, sentKey).catch(() => undefined);
  const meta = { coursePaidConfirm: c.key, paymentId: n.paymentId };
  // A send that threw. Meta refused it for sure ("WA send failed …", from
  // wa.post) ⇒ nothing reached the parent: release the claim and throw (the
  // cron retries). Anything else (a network error, the outbound row write after
  // Meta accepted) may have landed ⇒ keep the claim, close the row, one note.
  const failed = async (err: unknown): Promise<CoursePaidConfirmOutcome> => {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && err.name === "OptedOutError") {
      await release();
      return "skipped_optout";
    }
    if (/^WA send failed/.test(msg)) {
      await release();
      throw err;
    }
    await deps
      .postNote(`⚠️ ${c.name}: la confirmación de pago a …${tail} pudo no salir (${msg.slice(0, 160)}). Revisa el chat; no se reintenta para no duplicarla.`, {
        kind: "course_paid",
        level: "warn",
        meta: { course: c.key, phoneTail: tail },
      })
      .catch(() => undefined);
    return "cancelled";
  };

  if (v.act === "text") {
    try {
      await deps.sendText(env, phone, coursePaidConfirmText(conf.text, n), { metaExtra: meta });
      return "sent";
    } catch (err) {
      if (!deps.isWindowClosed(err)) return failed(err);
      // Closed after all (the margin missed it): the template path below.
    }
  }

  let catalog: TemplateCatalog;
  try {
    catalog = await (deps.templateCatalog ?? ((e: Env) => fetchTemplateCatalog(e)))(env);
  } catch (err) {
    catalog = { ok: false, wabaId: null, templates: [], error: String(err) };
  }
  const status = catalog.ok ? (findTemplate(catalog.templates, conf.template, "es")?.status ?? null) : null;
  const softStop = async (why: string): Promise<CoursePaidConfirmOutcome> => {
    await release();
    await deps
      .postNote(
        `⚠️ ${c.name}: la confirmación de pago a …${tail} NO salió (${why}). Escríbele a mano por WhatsApp.`,
        { kind: "course_paid", level: "warn", meta: { course: c.key, phoneTail: tail, template: conf.template, reason: why } },
      )
      .catch(() => undefined);
    return "cancelled";
  };
  if (!catalog.ok) return softStop(`ventana cerrada y no se pudo leer el catálogo de plantillas: ${catalog.error ?? "?"}`);
  if (status !== "APPROVED") return softStop(`ventana cerrada y la plantilla ${conf.template} no está aprobada por Meta (${status ?? "no existe"})`);
  const components = [{ type: "body", parameters: [{ type: "text", text: coursePaidTemplateParam(c, n) }] }];
  try {
    await deps.sendTemplate(env, phone, conf.template, "es", components);
    return "sent";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isTemplateMissingError(msg)) return softStop(`Meta no reconoce la plantilla ${conf.template}`);
    return failed(err);
  }
}
