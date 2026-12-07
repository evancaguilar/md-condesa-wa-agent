// Paid-course follow-ups — the I/O half (pure rules: src/services/course.ts).
//
// armCourseFollowups: called by armNudges (after a bot reply) INSTEAD of the
//   free-trial drip when the lead is on a course track, and by the cron when a
//   queued drip row of such a lead is stopped (`course_lead`) — so a lead who
//   was already in the generic sequence moves to the course's follow-ups.
// processCourseFollowup: send time for course_next_day / course_early_price.
//   Every chat stop the drip has (opt-out, not a lead, human override, decline,
//   booking, buy intent → a person, hand-off / "alguien te escribe", our own
//   "te contactamos después", Aprobar draft) applies; then the course rules.
//   Free-form ONLY: a closed WhatsApp window cancels the row, there is no
//   template fallback — these go only to parents who wrote to us recently.
// Quiet hours, the open-question / staff-reply guards and the per-lead send
// ceiling are applied by cron/followups.ts processOne, as for every chasing kind.

import type { Contact, Env } from "../types.js";
import {
  cancelFollowupsByKinds,
  getCampaign,
  sentFollowupKinds,
} from "../db/queries-admin.js";
import { getContact, kvGet, recentMessages, scheduleOrReviveFollowup } from "../db/queries.js";
import {
  COURSE_FOLLOWUPS_KEY,
  COURSE_KINDS,
  courseFollowupPlan,
  courseSendDecision,
  courseTrack,
  type CourseKind,
  type CourseTrack,
} from "../services/course.js";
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

/** When the OTHER course step was sent to this phone (due_at of the sent row ≈ send time). */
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

/** Send time for a due course follow-up. */
export async function processCourseFollowup(
  env: Env,
  phone: string,
  kind: CourseKind,
  deps: {
    sendText: (env: Env, phone: string, body: string, opts?: { metaExtra?: Record<string, unknown> }) => Promise<string>;
    isWindowClosed: (err: unknown) => boolean;
    /** nudges.loadFollowupState (contact-state probes). */
    loadState: (env: Env, contact: Contact | null, now: number) => Promise<FollowupState>;
    /** A draft for this phone waits in Aprobar. */
    pendingApproval: (env: Env, phone: string) => Promise<boolean>;
    onBuyIntent?: (env: Env, phone: string) => Promise<void>;
    onStop?: (reason: FollowupStopReason | string) => void;
  },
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
  const outbound = convo.filter((m) => m.direction !== "in").map((m) => ({ body: m.body ?? "", ts: m.ts }));
  if (duplicateStop(v.text, outbound, now)) {
    deps.onStop?.("duplicate");
    return "cancelled";
  }
  try {
    await deps.sendText(env, phone, v.text, { metaExtra: { courseFollowup: track?.course.key ?? null } });
  } catch (err) {
    // Out of the window: no template, by design (spam flag) — the row closes.
    if (deps.isWindowClosed(err)) {
      deps.onStop?.("course_window_closed");
      return "cancelled";
    }
    throw err;
  }
  return "sent";
}
