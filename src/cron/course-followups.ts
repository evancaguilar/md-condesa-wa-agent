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

import type { Contact, Env } from "../types.js";
import {
  cancelFollowupsByKinds,
  getCampaign,
  sentFollowupKinds,
} from "../db/queries-admin.js";
import {
  getContact,
  kvDecrement,
  kvGet,
  kvIncrementIfBelow,
  kvSet,
  recentMessages,
  scheduleOrReviveFollowup,
} from "../db/queries.js";
import {
  COURSE_FOLLOWUPS_KEY,
  COURSE_KINDS,
  COURSE_TEMPLATES_KEY,
  COURSE_TEMPLATES_PER_DAY,
  courseClosedWindowVerdict,
  courseFollowupPlan,
  courseSendDecision,
  courseTemplateChoice,
  courseTemplateDayKey,
  courseTemplatesSentKey,
  courseTemplateTiming,
  courseTrack,
  nextCdmx9am,
  parseSentTemplates,
  type CourseKind,
  type CourseTrack,
} from "../services/course.js";
import { fetchTemplateCatalog, findTemplate, type TemplateCatalog } from "../services/blast-templates.js";
import { isTemplateMissingError } from "../services/template-params.js";
import { chatStop } from "../pipeline/handoff.js";
import { getHandoffMarker } from "../services/handoff-hold.js";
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
import { parseQualification } from "./nudge-copy.js";
import { shiftOutOfQuiet } from "./quiet.js";
import { DAY } from "./time.js";

const HOUR = 3600;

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

/** kv `course_templates` (missing = on, "0" = off). A failed read counts as on. */
export async function courseTemplatesOn(env: Env): Promise<boolean> {
  try {
    return ((await kvGet(env.DB, COURSE_TEMPLATES_KEY)) ?? "").trim() !== "0";
  } catch {
    return true;
  }
}

/** The lead's course track (kv switch + campaign name + the chat), or null. */
export async function courseTrackFor(
  env: Env,
  contact: Contact,
  convo: readonly ConvoMessage[],
  now: number,
): Promise<CourseTrack | null> {
  const enabled = await courseFollowupsOn(env);
  if (!enabled) return null;
  const campaignName = await campaignNameOf(env, contact);
  return courseTrack({ contact, campaignName, recent: convo, now, enabled });
}

/** Stable per-course token: UNIQUE(phone, kind, token) makes each step at-most-once per course. */
export function courseToken(track: CourseTrack): string {
  return `course:${track.course.key}`;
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
): Promise<void> {
  await cancelFollowupsByKinds(env.DB, phone, COURSE_KINDS);
  let sent: string[];
  try {
    sent = await sentFollowupKinds(env.DB, phone, COURSE_KINDS, 0);
  } catch (err) {
    console.warn(`[course] sent-history read failed for ${phone}: ${String(err)}`);
    return;
  }
  const deferred = !!facts.softDeferral || (facts.deferUntil !== null && facts.deferUntil > now);
  const rows = courseFollowupPlan({
    course: track.course,
    lastInbound: contact.last_inbound_at ?? now,
    now,
    deferred,
    sent,
    phone,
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
    await armCourseFollowups(env, phone, contact, track, facts, now);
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
  // a booking live / attended / booked before.
  const early = gateState(await deps.loadState(env, contact, now));
  if (early) {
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
  const deferred = !!facts.softDeferral || (facts.deferUntil !== null && facts.deferUntil > now);
  const track = contact ? await courseTrackFor(env, contact, convo, now) : null;
  const q = parseQualification(contact);
  const name = greetingName(q.name) || greetingName(contact?.name);
  const v = courseSendDecision({
    kind,
    track,
    name,
    recent: convo,
    now,
    deferred,
    lastCourseSendTs: await lastCourseSendTs(env, phone),
    lastInbound: contact?.last_inbound_at ?? null,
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
  const choice = courseTemplateChoice({ kind, course, now, sentTemplates });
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
