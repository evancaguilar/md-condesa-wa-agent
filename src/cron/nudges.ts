// Lead-nudge drip. Day-1 (nudge_1h + nudge_8h, in the 24h window → free-form)
// plus the extended multi-day sequence (nudge_d2…d5, + nudge_d7 behind
// features.nudgeDay7) from sequences-v2. Both are armed together by armNudges
// on every bot reply; the extended chain resumes where the last one stopped.
// Which extended steps a lead gets depends on its engagement class (client.mjs
// `nudgePolicy`, ./nudge-policy.ts): chosen at arm time, re-checked at send time.
// Scheduling honors CDMX quiet hours (21:00–08:00): nudge 1 defers out of quiet,
// the closing nudge uses the window-aware placement rule, and the extended chain
// is quiet-shifted (see ./quiet.ts). The old +6h middle step is no longer
// scheduled (B3) but its kind survives for pending rows. gateOnOpenQuestion
// additionally holds any nudge back while the bot's own question is still fresh.
// Copy + program classification live in ./nudge-copy.ts. WHETHER a due row may
// go out, and for which program, is ./followup-gate.ts (followupGate) — the one
// place every stop lives since 2026-12-01; processNudge / processExtendedNudge
// load its inputs and act on its verdict.
//
// Pure math (computeNudgeTimes, computeDayOnePlan, computeExtendedChain,
// underNudgeCap) is unit-tested with fake clocks. armNudges/cancelNudges/
// maybeArmExtended touch the DB.

import type { Contact, Env, ProgramBand, Qualification } from "../types.js";
import {
  cancelFollowups,
  getContact,
  getPendingApprovals,
  kvClaimIfAbsentOrOlder,
  scheduleOrReviveFollowup,
  kvGet,
  kvSet,
  kvSetIfAbsent,
  kvDelete,
  recentMessages,
} from "../db/queries.js";
import { bookingRecordedKey, parseBookingRecordedMarker } from "../services/booking-core.js";
import { bandFromQualification, slotMatchesBand } from "../services/age-band.js";
import { SLOTS, type Slot } from "../brain/slots.gen.js";
import { nextBandSlot, type NextSlot } from "./next-slot.js";
import { ageConflictsWithProgram } from "./nudge-signals.js";
import {
  cancelFollowupsByKinds,
  hasScheduledFollowupOfKind,
  sentFollowupKinds,
} from "../db/queries-admin.js";
import { CLIENT } from "../client.gen.js";
import { greetingName } from "./display-name.js";
import {
  isTemplateMissingError,
  templateFirstName,
} from "../services/template-params.js";
import { DAY, cdmxDateStr, cdmxIso } from "./time.js";
import { shiftOutOfQuiet, placeNudge3, next8am } from "./quiet.js";
import {
  NUDGE_KINDS,
  SCHEDULED_NUDGE_KINDS,
  EXTENDED_NUDGE_KINDS,
  ALL_EXTENDED_KINDS,
  DAY7_KIND,
  ALL_NUDGE_KINDS,
  nudgeCopy,
  classifyProgram,
  extendedCopy,
  extendedTemplateName,
  isGenericExtendedStep,
  extendedTemplateV2Name,
  noShowCopy,
  parseQualification,
  programLink,
  slotCta,
  type NudgeKind,
  type ExtendedKind,
  type Program,
} from "./nudge-copy.js";
import { isKidsCampaign, leadDiscipline, weekdaySet, type CtaMode } from "./nudge-copy.js";
import { conversationFacts, EMPTY_FACTS, type ConvoFacts, type ConvoMessage, type MinuteRange } from "./nudge-context.js";
import { DEFERRAL_HOLD_SECONDS } from "../pipeline/decline.js";
import {
  NUDGE_POLICY,
  SILENT,
  engagementClass,
  nudgeChainFor,
  policyIsUniform,
  remainingAfterSent,
  stepOffsets,
  type LeadEngagement,
  type NudgePolicy,
} from "./nudge-policy.js";
import { engagementByPhone } from "../db/nudge-engagement.js";
import { getDeclineMarker, isDeclined } from "../services/decline-stop.js";
import { chatStop, type ChatStop } from "../pipeline/handoff.js";
import { getHandoffMarker } from "../services/handoff-hold.js";
import { COURSE_KINDS, courseSoftDecline } from "../services/course.js";
import {
  armCourseFollowups,
  courseFollowupsOn,
  courseFreeDayOn,
  courseTrackFor,
  freeDayKeepsCourseSteps,
  loadCoursePaid,
} from "./course-followups.js";
import type { FollowupWrite } from "../types.js";
import { cdmxHintContext } from "./time.js";
import {
  AI_FOLLOWUP_DEFER_SECONDS,
  aiTickHasRoom,
  buildFollowupInstruction,
  composeAiFollowup,
  isAiFollowupKind,
  recordAiFallback,
  validateAiFollowup,
  type AiFollowupBrief,
  type AiFollowupKind,
  type AiFollowupOutcome,
  type AiFollowupTick,
} from "./ai-followup.js";
import { parseAllTimes } from "../services/booking-claims.js";
import {
  CLEAR_STATE,
  MAX_DEFER_WAIT_SECONDS,
  PENDING_APPROVAL_DEFER_SECONDS,
  bandForConversation,
  contactForVerdict,
  deferralVerdict,
  duplicateStop,
  followupGate,
  gateState,
  withChatStop,
  withLeadDeferral,
  type DeferralVerdict,
  type FollowupState,
  type FollowupStopReason,
  type FollowupVerdict,
} from "./followup-gate.js";

// Moved to followup-gate.ts (2026-12-01); re-exported so callers + tests keep one surface.
export {
  MAX_DEFER_WAIT_SECONDS,
  PENDING_APPROVAL_DEFER_SECONDS,
  bandForConversation,
  deferralVerdict,
  withChatStop,
};
export type { DeferralVerdict };

// Re-exported so followups.ts + tests keep a single import surface.
export {
  NUDGE_KINDS,
  SCHEDULED_NUDGE_KINDS,
  EXTENDED_NUDGE_KINDS,
  ALL_EXTENDED_KINDS,
  DAY7_KIND,
  ALL_NUDGE_KINDS,
  nudgeCopy,
  classifyProgram,
  extendedCopy,
  extendedTemplateName,
  isGenericExtendedStep,
  noShowCopy,
  programLink,
  slotCta,
  parseQualification,
};
export type { NudgeKind, ExtendedKind, Program };

// Kinds that mean "this lead already has a class booked" → suppress the drip.
export const BOOKING_KINDS = ["trial_confirm", "day_before", "same_day"] as const;

// Rolling cap: at most 3 day-1 nudges per contact per 7 days. NOT applied to the
// extended chain (each step goes once per 30 days — see EXTENDED_RESUME_WINDOW_SECONDS).
export const NUDGE_CAP = 3;
export const NUDGE_CAP_WINDOW_SECONDS = 7 * 86400;

// An extended step SENT within this window is not re-sent when the chain is
// re-armed: the lead's reply cancels the pending steps and the next arm resumes
// from the first step not yet sent (replaced the 30-day seq_done kv guard,
// which kept the chain from ever re-arming after a reply — 2026-11).
export const EXTENDED_RESUME_WINDOW_SECONDS = 30 * DAY;

const HOUR = 3600;

// Day-1 nudges keep at least this far apart (and two ticks racing the same row
// can never both send): kv `nudge_d1_gap:<phone>` holds the last day-1 send.
export const DAY1_MIN_GAP_SECONDS = 2 * HOUR;

// A draft waiting in Aprobar holds every nudge back PENDING_APPROVAL_DEFER_SECONDS
// (re-checked) — followup-gate.ts, re-exported below.


// ---- program band → copy inputs (pure) ----
//
// nudge-copy.ts only knows three copy programs (adults | kids | baby) and picks
// one from the campaign name, which is how a 4-year-old from the Baby Fight
// Club ad got baby copy + BFC hours, and a baby lead with no qualification got
// the adults pitch (…0442, 2026-10). The AGE band (src/services/age-band.ts) is
// the truth when we have it; these helpers translate a band into the inputs
// nudge-copy expects, without touching that module:
//   baby          → baby copy, Baby Fight Club slots only
//   mini (3–5)    → kids copy ("tu peque" — the baby copy names Baby Fight
//                   Club), Mini Muay Thai slots only, never Kids
//   kids / teens  → kids copy, slots of exactly that group
//   adults        → adults copy, adult slots only

/** The lead's band: stored age/program first, campaign-name guess second. Pure. */
export function bandForContact(
  contact: Contact | null,
  campaignName: string | null = null,
): ProgramBand {
  return bandFromQualification(parseQualification(contact)) ?? classifyProgram(contact, campaignName);
}

/** The copy program a band reads in. Pure. */
export function bandProgram(band: ProgramBand): Program {
  if (band === "baby") return "baby";
  if (band === "adults") return "adults";
  return "kids";
}

/** True for every band whose messages go to a parent (plural copy). */
export function isMinorBand(band: ProgramBand): boolean {
  return band !== "adults";
}

/**
 * The slice of the grid a band may be offered. Mini Muay Thai rows are
 * parent-participation (pp) rows, which next-slot only proposes to an explicit
 * baby pick — stripping the flag here lets them be proposed to exactly the
 * band they belong to, and nobody else ever sees them through this list. Pure.
 */
export function bandSchedule(
  band: ProgramBand,
  schedule: readonly Slot[] = SLOTS,
  ageMonths?: number | null,
): Slot[] {
  const ageKnown = typeof ageMonths === "number" && Number.isFinite(ageMonths);
  return schedule
    .filter((s) => s.trial !== false && slotMatchesBand(s, band, ageMonths))
    .map((s) => {
      // Already filtered by the child's age (Nivel 0 Friday vs Wed / Sat):
      // drop the window so next-slot does not re-hide Nivel 0 as "age unknown".
      if (ageKnown && s.months) {
        const { months: _m, ...rest } = s;
        s = rest;
      }
      if (band !== "mini" || !s.pp) return s;
      const { pp: _pp, ...rest } = s;
      // …and say the program's own name ("Mini Muay Thai"), not "Muay Thai".
      return { ...rest, name: s.name ?? "Mini Muay Thai" };
    });
}

export interface BandCopyInputs {
  contact: Contact | null;
  campaignName: string | null;
  program: Program;
  schedule: Slot[];
}

/**
 * What to hand nudge-copy so it speaks to `band`: a contact whose qualification
 * classifies into the band's copy program, a campaign name that cannot drag it
 * back to another one (a /baby/ campaign for a 6-year-old is dropped — the only
 * cost is the utm tag on that one link), and the band's slice of the grid. Pure.
 */
export function copyInputsForBand(
  contact: Contact | null,
  campaignName: string | null,
  band: ProgramBand,
  schedule: readonly Slot[] = SLOTS,
): BandCopyInputs {
  const q = parseQualification(contact);
  const disc = (q.discipline ?? "").toLowerCase();
  const q2: Qualification = { ...q };
  if (band === "baby") {
    q2.discipline = "baby";
    q2.audience = "kid";
  } else {
    if (band === "mini" || disc.includes("baby")) delete q2.discipline;
    q2.audience = band === "adults" ? "adult" : "kid";
  }
  let campaign = campaignName;
  if (campaign != null && band !== "baby" && /baby/i.test(campaign)) campaign = null;
  if (campaign != null && band === "adults" && isKidsCampaign(campaign)) campaign = null;
  return {
    contact: contact ? { ...contact, qualification: JSON.stringify(q2) } : null,
    campaignName: campaign,
    program: bandProgram(band),
    schedule: bandSchedule(band, schedule, q.child_age_months),
  };
}

/** Conversation constraints on the slot a nudge may propose (nudge-context.ts). */
export interface SlotConstraints {
  facts?: ConvoFacts;
  /** "YYYY-MM-DD HH:mm" already proposed by an earlier nudge (never repeated). */
  proposedKeys?: ReadonlySet<string>;
  /** Default time-of-day when the lead stated none (a morning campaign). */
  defaultTimeRanges?: readonly MinuteRange[] | null;
}

/** ONE concrete, band-correct upcoming slot (soonest-first), or null. Pure. */
export function bandSlot(
  contact: Contact | null,
  campaignName: string | null,
  band: ProgramBand,
  nowEpoch: number,
  schedule: readonly Slot[] = SLOTS,
  constraints: SlotConstraints = {},
): NextSlot | null {
  // The copy program is the LEGACY bucket (mini/teens → kids) and the band
  // schedule keeps each slot's `group`, so the slot must be picked by the real
  // band — through copyInputsForBand a Mini lead asked nextBandSlot for a
  // "kids" row and got nothing (post-merge regression, 2026-10-11).
  const q = parseQualification(contact);
  const discipline =
    band === "baby" ? "baby" : band === "mini" ? "muay" : leadDiscipline(q, campaignName);
  const f = constraints.facts ?? EMPTY_FACTS;
  const excludeWeekdays = weekdaySet(q.declined_days);
  for (const d of f.declinedWeekdays) excludeWeekdays.add(d);
  const preferred = f.preferredWeekdays ?? (q.preferred_days?.length ? [...weekdaySet(q.preferred_days)] : null);
  const onlyWeekdays = preferred ? new Set(preferred.filter((d) => !excludeWeekdays.has(d))) : null;
  const timeRanges = f.timeRanges ?? constraints.defaultTimeRanges ?? null;
  const slot = nextBandSlot(band, discipline, nowEpoch, {
    schedule: bandSchedule(band, schedule, q.child_age_months),
    ...(excludeWeekdays.size ? { excludeWeekdays } : {}),
    ...(onlyWeekdays && onlyWeekdays.size ? { onlyWeekdays } : {}),
    ...(f.excludeDates.length ? { excludeDates: new Set(f.excludeDates) } : {}),
    ...(f.deferUntil !== null ? { notBefore: f.deferUntil } : {}),
    ...(timeRanges ? { timeRanges } : {}),
    ...(constraints.proposedKeys?.size ? { excludeKeys: constraints.proposedKeys } : {}),
    // An adult who CHOSE a discipline is never offered another one instead.
    ...(band === "adults" && f.discipline ? { strictDiscipline: true } : {}),
  });
  return slot;
}

// ---- conversation-aware plan (2026-11-11 quality review) ----

/** Morning-promo campaigns: nothing after noon unless the lead says otherwise. */
const MORNING_CAMPAIGN_RE = /matutin|ma[ñn]anas?\b|morning|temprano/i;
export function campaignTimeRanges(campaignName: string | null | undefined): MinuteRange[] | null {
  return campaignName && MORNING_CAMPAIGN_RE.test(campaignName) ? [[0, 12 * 60]] : null;
}

export interface NudgeCopyPlan extends BandCopyInputs {
  band: ProgramBand;
  facts: ConvoFacts;
  slot: NextSlot | null;
  cta: CtaMode;
}

/**
 * Everything a nudge needs to speak to THIS conversation: band, the lead's
 * chosen discipline (beats the campaign default and the ad stamp), and ONE
 * slot that respects declined/preferred days, dates ruled out, a defer date,
 * a time-of-day window, and slots an earlier nudge already proposed — or a
 * different close: ask the age (minor, age unknown), keep our own offer (the
 * bot just proposed a time), or the link (nothing fits). `band` / `facts`:
 * the follow-up gate's answer (followup-gate.ts) — absent ⇒ computed here as
 * before. Pure.
 */
export function planNudgeCopy(
  contact: Contact | null,
  campaignName: string | null,
  msgs: readonly ConvoMessage[],
  now: number,
  opts: {
    proposedKeys?: ReadonlySet<string>;
    schedule?: readonly Slot[];
    noSlot?: boolean;
    band?: ProgramBand;
    facts?: ConvoFacts;
  } = {},
): NudgeCopyPlan {
  const schedule = opts.schedule ?? SLOTS;
  const facts = opts.facts ?? conversationFacts(msgs, now);
  const band = opts.band ?? bandForConversation(contact, campaignName, facts);
  const c = copyInputsForBand(contact, campaignName, band, schedule);
  let cContact = c.contact;
  if (cContact && facts.discipline && band !== "baby" && band !== "mini") {
    const q2 = parseQualification(cContact);
    q2.discipline = facts.discipline;
    cContact = { ...cContact, qualification: JSON.stringify(q2) };
  }
  const ageKnown = typeof parseQualification(contact).child_age_months === "number";
  let cta: CtaMode = "slot";
  if (opts.noSlot) cta = "link";
  else if ((band === "baby" || band === "kids") && !ageKnown) cta = "ask_age";
  else if (facts.botOfferedSlot) cta = "keep_offer";
  let slot: NextSlot | null = null;
  if (cta === "slot") {
    slot = bandSlot(cContact, c.campaignName, band, now, schedule, {
      facts,
      ...(opts.proposedKeys ? { proposedKeys: opts.proposedKeys } : {}),
      defaultTimeRanges: campaignTimeRanges(campaignName),
    });
    if (!slot) cta = "link";
  }
  return { ...c, contact: cContact, band, facts, slot, cta };
}

/**
 * Pure. Arm-time twin of deferralVerdict: null ⇒ arm normally. Otherwise no
 * day-1 rows; `goodbyeAt` is when the single goodbye goes (soft deferral), or
 * null with `anchor` set ⇒ re-anchor the normal chain (dated deferral), or
 * both null ⇒ arm nothing (deferred > 21 days).
 */
export function armHold(
  facts: ConvoFacts,
  now: number,
): { goodbyeAt: number | null; anchor: number | null } | null {
  if (facts.softDeferral) {
    return { goodbyeAt: Math.max(now, facts.softDeferral.ts + DEFERRAL_HOLD_SECONDS), anchor: null };
  }
  if (facts.deferUntil !== null && facts.deferUntil > now) {
    if (facts.deferUntil - now > MAX_DEFER_WAIT_SECONDS) return { goodbyeAt: null, anchor: null };
    // First extended step lands one gap (24h) after the anchor = the defer date, 10:00.
    return { goodbyeAt: null, anchor: facts.deferUntil + 10 * HOUR - DAY };
  }
  return null;
}

/** Pure. Is `kind` the last step of the lead's chain (the goodbye)? */
export function isFinalStep(kind: ExtendedKind, chain: readonly ExtendedKind[]): boolean {
  return chain.length > 0 && chain[chain.length - 1] === kind;
}

// ---- proposed-slot memory (kv, one PK read per send) ----

/** kv `nudge_slots:<phone>`: the slots our nudges proposed, for 48h. */
export function proposedSlotsKey(phone: string): string {
  return `nudge_slots:${phone}`;
}
export const PROPOSED_SLOT_MEMORY_SECONDS = 48 * HOUR;

/** Pure. The keys still remembered at `now`. */
export function parseProposedSlots(raw: string | null, now: number): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  try {
    const list = JSON.parse(raw) as { k?: unknown; ts?: unknown }[];
    for (const e of Array.isArray(list) ? list : []) {
      if (typeof e.k === "string" && typeof e.ts === "number" && now - e.ts < PROPOSED_SLOT_MEMORY_SECONDS) out.add(e.k);
    }
  } catch {
    // corrupt → nothing remembered
  }
  return out;
}

/** Pure. The kv value after proposing `slot` at `now`. */
export function recordProposedSlot(raw: string | null, slot: NextSlot, now: number): string {
  let list: { k: string; ts: number }[] = [];
  try {
    const parsed = raw ? (JSON.parse(raw) as { k: string; ts: number }[]) : [];
    if (Array.isArray(parsed)) list = parsed.filter((e) => typeof e?.k === "string" && typeof e?.ts === "number");
  } catch {
    list = [];
  }
  list = list.filter((e) => now - e.ts < PROPOSED_SLOT_MEMORY_SECONDS);
  list.push({ k: `${slot.date} ${slot.time}`, ts: now });
  return JSON.stringify(list.slice(-6));
}

// ---- booking marker / one-nudge-a-day guards (pure) ----

/**
 * True while a `booking_recorded:<phone>` marker points at a class that has not
 * started yet — the lead is booked, so no drip may be armed or sent (…6197 got
 * a nudge one hour before the class it had booked). A legacy marker without a
 * slot counts for 72h after it was written. Pure.
 */
export function bookingMarkerLive(raw: string | null, now: number): boolean {
  const m = parseBookingRecordedMarker(raw);
  if (!m) return false;
  if (m.trialDate && m.trialTime) {
    const at = Math.floor(Date.parse(cdmxIso(m.trialDate, m.trialTime)) / 1000);
    if (Number.isFinite(at)) return at > now;
  }
  return now - m.ts < 72 * HOUR;
}

/**
 * Every followup kind that only exists because this phone BOOKED a trial at
 * some point: the anti-no-show reminders, the no-show chain, the attended
 * chain and its card (src/cron/post-trial.ts POST_TRIAL_ALL_KINDS — listed
 * literally here because post-trial imports this module). A row of any of
 * these, in ANY status, means "todavía no has agendado" is false.
 */
export const PAST_BOOKING_KINDS = [
  "trial_confirm",
  "day_before",
  "same_day",
  "attendance_check",
  "no_show_1",
  "no_show_d3",
  "no_show_hoy",
  "no_show_d2",
  "no_show_d7",
  "post_trial_d0",
  "post_trial_d2",
  "post_trial_d3",
  "post_trial_d5",
  "post_trial_d6",
  "post_trial_card",
] as const;

/**
 * How far back a booking still silences the "todavía no has agendado" drips.
 * Past it, a lead who booked (or no-showed) long ago and comes back through a
 * new ad is a fresh lead again and gets the normal nudges.
 */
export const BOOKING_HISTORY_WINDOW_SECONDS = 60 * 86400;

/**
 * Pure. Booking history from the local signals: a `booking_recorded` marker
 * younger than BOOKING_HISTORY_WINDOW_SECONDS (a past class counts too —
 * leads whose trial date had passed, or who had attended, kept getting
 * "todavía no has agendado", audit 2026-10), or a recent booking-kind
 * followup row (`hasBookingRow`, already windowed by the query).
 */
export function hasBookingHistory(
  markerRaw: string | null,
  hasBookingRow: boolean,
  now: number = Math.floor(Date.now() / 1000),
): boolean {
  if (hasBookingRow) return true;
  const m = parseBookingRecordedMarker(markerRaw);
  return m !== null && now - m.ts < BOOKING_HISTORY_WINDOW_SECONDS;
}

/**
 * The attended chain (post-trial.ts ATTENDED_CHAIN_KINDS + its card): a row of
 * any of these, in any status and of ANY age, means the lead came to the free
 * class — "todavía no has agendado tu día gratuito" is never true again, so the
 * 60-day "fresh lead again" window does not apply (2026-12-01).
 */
export const ATTENDED_KINDS = [
  "post_trial_d0",
  "post_trial_d2",
  "post_trial_d3",
  "post_trial_d5",
  "post_trial_d6",
  "post_trial_card",
] as const;

/** SQL of the booking-history probe (exported for the index-plan test). */
export function bookingHistorySql(nKinds: number): string {
  const ph = Array.from({ length: nKinds }, (_, i) => `?${i + 2}`).join(", ");
  return `SELECT kind, MAX(due_at) AS last FROM followups WHERE phone = ?1 AND kind IN (${ph}) GROUP BY kind`;
}

/** Pure. Booking history from the per-kind latest due_at (bookingHistorySql rows). */
export function bookingHistoryFrom(
  rows: readonly { kind: string; last: number }[],
  markerRaw: string | null,
  now: number,
): { bookedBefore: boolean; attended: boolean } {
  const attendedSet = new Set<string>(ATTENDED_KINDS);
  const attended = rows.some((r) => attendedSet.has(r.kind));
  const recentRow = rows.some((r) => Number(r.last) >= now - BOOKING_HISTORY_WINDOW_SECONDS);
  return { attended, bookedBefore: hasBookingHistory(markerRaw, recentRow, now) };
}

/**
 * DB side of the booking history: one kv read + ONE indexed followups
 * statement (phone + kind IN, UNIQUE(phone, kind, …) autoindex — the phone's
 * own booking-kind rows only, a handful). Replaced hasAnyFollowupOfKind (same
 * index, LIMIT 1) so "attended" can be told apart. The followups probe fails
 * SOFT — a lookup error falls back to the marker alone, never blocks the drip.
 */
export async function bookingHistory(env: Env, phone: string): Promise<{ bookedBefore: boolean; attended: boolean }> {
  const now = Math.floor(Date.now() / 1000);
  let rows: { kind: string; last: number }[] = [];
  try {
    const r = await env.DB.prepare(bookingHistorySql(PAST_BOOKING_KINDS.length))
      .bind(phone, ...PAST_BOOKING_KINDS)
      .all<{ kind: string; last: number }>();
    rows = r.results ?? [];
  } catch (err) {
    console.warn(`[nudges] booking-history lookup failed for ${phone}: ${String(err)}`);
  }
  return bookingHistoryFrom(rows, await kvGet(env.DB, bookingRecordedKey(phone)), now);
}

/** Booked (or attended) at any point that still counts. */
export async function bookedBefore(env: Env, phone: string): Promise<boolean> {
  const h = await bookingHistory(env, phone);
  return h.bookedBefore || h.attended;
}

/**
 * The contact-level half of the follow-up gate's inputs (followup-gate.ts
 * FollowupState): kv `declined:<phone>` (PK), one indexed scheduled-booking
 * probe, the booking history above. Every probe fails soft as before.
 */
export async function loadFollowupState(env: Env, contact: Contact | null, now: number): Promise<FollowupState> {
  if (!contact || contact.status !== "lead" || (contact.human_override_until ?? 0) > now) {
    // Decided by the contact row alone: no probes spent.
    return { ...CLEAR_STATE, contact, now };
  }
  const phone = contact.phone;
  const declined = await isDeclined(env.DB, phone);
  const bookingLive = await hasScheduledFollowupOfKind(env.DB, phone, BOOKING_KINDS);
  const h = bookingLive || declined ? { bookedBefore: false, attended: false } : await bookingHistory(env, phone);
  // The site's paid signal (services/course.ts): one kv read, [] on failure / switch off.
  const coursePaid = (await loadCoursePaid(env, phone, now)).length > 0;
  return { contact, now, declined, bookingLive, attended: h.attended, bookedBefore: h.bookedBefore, ...(coursePaid ? { coursePaid } : {}) };
}

/**
 * kv claim: at most ONE extended nudge (d2…d7) per phone per CDMX day. Day-1
 * kinds do not take it — they are ≥2h apart by construction and capped, and
 * taking it made nudge_8h lose to nudge_1h every normal day, so the chain that
 * hung off nudge_8h never armed (2026-10-28: 35% of non-booked leads got 0
 * follow-ups). A lost claim defers the row to the next 08:00, never cancels it.
 */
export function nudgeDayClaimKey(phone: string, now: number): string {
  return `nudge_day:${phone}:${cdmxDateStr(now)}`;
}

/** kv timestamp claim spacing day-1 sends by DAY1_MIN_GAP_SECONDS. */
export function day1GapKey(phone: string): string {
  return `nudge_d1_gap:${phone}`;
}

/** A due nudge that must wait: the row is rescheduled to `retryAt`, not cancelled. */
export interface NudgeDeferred {
  outcome: "deferred";
  retryAt: number;
}

/** When a nudge held back by a pending Aprobar draft comes back. Pure. */
export function pendingApprovalRetryAt(now: number): number {
  return shiftOutOfQuiet(now + PENDING_APPROVAL_DEFER_SECONDS);
}

/** True while the phone has a draft waiting in Aprobar (indexed on phone). */
export async function hasPendingApproval(env: Env, phone: string): Promise<boolean> {
  return (await getPendingApprovals(env.DB, phone)).length > 0;
}

// ---- day-1 scheduling (pure) ----

export interface NudgeTime {
  kind: NudgeKind;
  dueAt: number; // epoch seconds
}

/**
 * The natural nudge send times relative to the lead's last inbound epoch: +1h
 * and +8h (before any quiet-hour shifting). The +6h middle step was dropped in
 * B3 — see SCHEDULED_NUDGE_KINDS. Pure.
 */
export function computeNudgeTimes(lastInboundEpoch: number): NudgeTime[] {
  return [
    { kind: "nudge_1h", dueAt: lastInboundEpoch + 1 * HOUR },
    { kind: "nudge_8h", dueAt: lastInboundEpoch + 8 * HOUR },
  ];
}

// ---- open-question guard (pure) ----

/** A bot question younger than this blocks a nudge from stomping it. */
export const OPEN_QUESTION_GUARD_SECONDS = 2 * HOUR;

/** The last thing the BOT said to this lead (body + epoch seconds). */
export interface LastBotMessage {
  body: string;
  ts: number;
}

/** Send now, or come back at `retryAt` (the row is rescheduled, never cancelled). */
export type NudgeGate = { send: true } | { send: false; retryAt: number };

/** Trailing whitespace, variation selectors, ZWJ and emoji — ignored by the "?" test. */
const TRAILING_DECOR = /[\s\u200d\ufe0f\p{Extended_Pictographic}]+$/u;

/**
 * True when the body reads as a QUESTION to the lead: its last meaningful
 * character is "?" once trailing emoji/whitespace are stripped ("¿Te late? 🙂").
 */
export function endsWithQuestion(body: string): boolean {
  return body.replace(TRAILING_DECOR, "").endsWith("?");
}

/**
 * Never stomp our own open question. The first day-1 nudge used to fire ~60 min
 * after the BOT's own unanswered question, which reads as nagging; when the last
 * outbound is a bot question less than 2h old the nudge is deferred (rescheduled
 * to the moment the guard lifts), not cancelled. Pure over (last, now).
 */
export function gateOnOpenQuestion(
  last: LastBotMessage | null,
  now: number,
  guardSeconds: number = OPEN_QUESTION_GUARD_SECONDS,
): NudgeGate {
  if (!last || !endsWithQuestion(last.body)) return { send: true };
  const until = last.ts + guardSeconds;
  return now >= until ? { send: true } : { send: false, retryAt: until };
}

/**
 * AI-written nudge_1h (features.aiFollowups, engaged lead): the follow-up
 * CONTINUES the bot's open question, so it may go 1 h after it — the owner
 * asked for a 1 h follow-up (2026-11-11). Everything else keeps 2 h.
 */
export const AI_OPEN_QUESTION_GUARD_SECONDS = 1 * HOUR;

/** Pure. The open-question guard for a due nudge row. */
export function openQuestionGuardSeconds(kind: string, aiFollowups: boolean, engaged: boolean): number {
  return kind === "nudge_1h" && aiFollowups && engaged ? AI_OPEN_QUESTION_GUARD_SECONDS : OPEN_QUESTION_GUARD_SECONDS;
}

/** A staff message younger than this holds every automatic nudge back. */
export const STAFF_REPLY_GUARD_SECONDS = 1 * HOUR;

/**
 * Never talk over a human. A staff reply (dashboard `out_human` or WhatsApp-app
 * echo `out_human_echo`) less than 60 min old defers the nudge to the moment
 * the guard lifts — the human override does not always cover it (it can be
 * lifted while staff is still in the chat; audit 2026-10). Pure.
 */
export function gateOnStaffReply(lastStaffTs: number | null, now: number): NudgeGate {
  if (lastStaffTs === null) return { send: true };
  const until = lastStaffTs + STAFF_REPLY_GUARD_SECONDS;
  return now >= until ? { send: true } : { send: false, retryAt: until };
}

/** Both guards together: the LATER retry wins. Pure. */
export function gateNudge(
  lastBot: LastBotMessage | null,
  lastStaffTs: number | null,
  now: number,
  questionGuardSeconds: number = OPEN_QUESTION_GUARD_SECONDS,
): NudgeGate {
  const a = gateOnOpenQuestion(lastBot, now, questionGuardSeconds);
  const b = gateOnStaffReply(lastStaffTs, now);
  if (a.send && b.send) return { send: true };
  const retryAt = Math.max(a.send ? 0 : a.retryAt, b.send ? 0 : b.retryAt);
  return { send: false, retryAt };
}

export interface DayOnePlan {
  /** Nudges to insert (kind + quiet-adjusted dueAt), in order, all future. */
  scheduled: NudgeTime[];
  /** True when nudge 3 was dropped (R2) → the extended day-2 message covers it. */
  nudge3Dropped: boolean;
  /**
   * Anchor for the extended chain: the quiet-shifted natural +8h time, whether
   * or not nudge_8h is placed (the chain is armed with the day-1 plan, never off
   * nudge_8h's send — that hook rarely fired, 2026-10-28).
   */
  extendedAnchor: number;
}

/**
 * Quiet-aware day-1 schedule (R1 + R2, cadence trimmed in B3). Given the lead's
 * last-inbound `base` and the current `now`:
 *  - nudge 1 (+1h) defers out of quiet to the next 08:00 and drops if pushed
 *    past the 24h window;
 *  - the old middle step (+6h) is no longer scheduled at all;
 *  - the closing nudge (+8h) uses placeNudge3 (keep / pull-to-21:30 /
 *    defer-08:00 / drop), still ≥2h after nudge 1.
 * Times already in the past (≤ now) are omitted. Pure over (base, now).
 */
export function computeDayOnePlan(base: number, now: number): DayOnePlan {
  const windowEnd = base + 24 * HOUR;
  const scheduled: NudgeTime[] = [];
  let prev = -Infinity;

  const place = (kind: NudgeKind, natural: number): void => {
    let s = shiftOutOfQuiet(natural);
    // Enforce ≥2h after the previous placed nudge (re-shift if the bump lands
    // back in quiet hours).
    if (Number.isFinite(prev) && s < prev + 2 * HOUR) {
      s = shiftOutOfQuiet(prev + 2 * HOUR);
    }
    if (s >= windowEnd) return; // beyond the window → drop
    prev = s;
    if (s > now) scheduled.push({ kind, dueAt: s });
  };

  place("nudge_1h", base + 1 * HOUR);

  // ≥2h guard reference for the closing nudge: the placed nudge 1, else its
  // shifted natural time (covers the case where it was pushed past now).
  const nudge2Time =
    scheduled.find((p) => p.kind === "nudge_1h")?.dueAt ??
    shiftOutOfQuiet(base + 1 * HOUR);

  const natural3 = base + 8 * HOUR;
  const extendedAnchor = shiftOutOfQuiet(natural3);
  const p3 = placeNudge3(natural3, nudge2Time, windowEnd, now);
  if ("dueAt" in p3) {
    scheduled.push({ kind: "nudge_8h", dueAt: p3.dueAt });
    return { scheduled, nudge3Dropped: false, extendedAnchor };
  }
  // Dropped → the day-2 message takes over.
  return { scheduled, nudge3Dropped: true, extendedAnchor };
}

/**
 * Day-1 row token: `d1:<base>`, base = the last_inbound_at the plan hangs off.
 * Two arms off the SAME inbound still dedupe under UNIQUE(phone, kind, record);
 * a new inbound gets fresh rows. With the old '' token the first cancelled or
 * sent row blocked every later insert of that kind for the phone, so a lead who
 * replied before +1h never got a day-1 nudge again (2026-10-28). Pure.
 */
export function dayOneToken(base: number): string {
  return `d1:${base}`;
}

// ---- extended scheduling (pure) ----

export interface ExtendedTime {
  kind: ExtendedKind;
  dueAt: number;
}

/** The extended steps in send order: d2–d5, plus d7 when `day7` is on. Pure. */
export function extendedChainKinds(day7: boolean): ExtendedKind[] {
  return day7 ? [...ALL_EXTENDED_KINDS] : [...EXTENDED_NUDGE_KINDS];
}

/** Gap before a step, measured from the previous one: d7 waits 48h, the rest 24h. Pure. */
export function extendedGap(kind: ExtendedKind): number {
  return kind === DAY7_KIND ? 48 * HOUR : 24 * HOUR;
}

/**
 * The extended chain relative to its anchor. `kinds` is the subset still to
 * send (in chain order; the engagement policy may leave gaps): the first step
 * lands one gap after the anchor (d7 48h, the rest 24h), every later step on
 * its own day number relative to the first (nudge-policy stepOffsets) — so a
 * fresh chain is absolute from the anchor (dN = anchor + (N−1) days, exactly
 * the old +24h-each times for the full chain) and a skipped day stays empty.
 * Each time is quiet-shifted to the next 08:00, and kept strictly after the
 * previous step. Pure.
 */
export function computeExtendedChain(
  anchorSend: number,
  kinds: readonly ExtendedKind[] = EXTENDED_NUDGE_KINDS,
): ExtendedTime[] {
  const ordered = [...kinds].sort(
    (a, b) => ALL_EXTENDED_KINDS.indexOf(a) - ALL_EXTENDED_KINDS.indexOf(b),
  );
  const offsets = stepOffsets(ordered);
  const out: ExtendedTime[] = [];
  let prev = -Infinity;
  ordered.forEach((kind, i) => {
    let t = shiftOutOfQuiet(anchorSend + offsets[i]!);
    if (t <= prev) t = shiftOutOfQuiet(prev + 24 * HOUR);
    prev = t;
    out.push({ kind, dueAt: t });
  });
  return out;
}

/**
 * The chain steps not yet sent (resume semantics), in order — only steps AFTER
 * the latest one already sent, so the goodbye stays last (nudge-policy
 * remainingAfterSent). Pure.
 */
export function remainingExtendedKinds(
  chain: readonly ExtendedKind[],
  sent: readonly string[],
): ExtendedKind[] {
  return remainingAfterSent(chain, sent);
}

// ---- rolling cap (pure) ----

interface NudgeCountKv {
  sends: number[]; // epoch seconds of recent nudge sends
}

function parseNudgeKv(json: string | null): number[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as Partial<NudgeCountKv>;
    if (Array.isArray(parsed.sends)) {
      return parsed.sends.filter((n): n is number => typeof n === "number");
    }
  } catch {
    // corrupt kv → treat as empty
  }
  return [];
}

function sendsInWindow(sends: number[], now: number): number[] {
  const cutoff = now - NUDGE_CAP_WINDOW_SECONDS;
  return sends.filter((t) => t > cutoff);
}

/** True if the contact is still under the day-1 nudge cap. Pure. */
export function underNudgeCap(kvJson: string | null, now: number): boolean {
  return sendsInWindow(parseNudgeKv(kvJson), now).length < NUDGE_CAP;
}

/** Record a nudge send in the rolling-cap kv; returns the JSON to persist. */
export function recordNudgeSend(kvJson: string | null, now: number): string {
  const sends = sendsInWindow(parseNudgeKv(kvJson), now);
  sends.push(now);
  return JSON.stringify({ sends } satisfies NudgeCountKv);
}

function nudgeCountKey(phone: string): string {
  return `nudge_count:${phone}`;
}

// ---- arming / cancelling (DB) ----

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Whether the drip may be armed for this contact now: status lead, no active
 * override, never booked (no active/future booking AND no past one — see
 * bookedBefore), not declined (kv `declined:<phone>`). The rolling cap is checked separately: it gates the day-1
 * kinds only, never the extended chain.
 */
async function canArm(env: Env, contact: Contact): Promise<boolean> {
  if (!CLIENT.features.nudges) return false;
  if (contact.status !== "lead") return false;
  const now = nowSec();
  if (contact.human_override_until && contact.human_override_until > now) {
    return false;
  }
  const hasBooking = await hasScheduledFollowupOfKind(
    env.DB,
    contact.phone,
    BOOKING_KINDS,
  );
  if (hasBooking) return false;
  if (await bookedBefore(env, contact.phone)) return false;
  // The lead declined / objected (src/pipeline/decline.ts): we answer, we
  // never chase. Only a booking, expressed interest or a staff reset lifts it.
  if (await isDeclined(env.DB, contact.phone)) return false;
  return true;
}

/**
 * The drip may not arm because the lead has a trial booked (or had one), or a
 * declined stop. For a course-campaign lead:
 *  - booked, with the free day live (config + kv `course_free_day`): the
 *    course's DATED steps (early price, last call) are armed anyway; the
 *    chat-timed ones are not (courseFollowupPlan `booked`);
 *  - declined by the brain on a message that is really a soft deferral ("lo
 *    consulto con mi esposo"; services/course.ts courseSoftDecline,
 *    2026-12-15): the course steps are armed as for a soft deferral (delayed,
 *    not dropped). Any other decline arms nothing.
 * Same contact-state rules as canArm otherwise. Any failure arms nothing (logged).
 */
async function armCourseForBlockedLead(env: Env, phone: string, contact: Contact): Promise<void> {
  try {
    if (!CLIENT.features.nudges || contact.status !== "lead") return;
    const now = nowSec();
    if (contact.human_override_until && contact.human_override_until > now) return;
    const marker = await getDeclineMarker(env.DB, contact.phone);
    const softDecline = courseSoftDecline(marker) ? marker : null;
    if (marker && !softDecline) return;
    const booked =
      (await hasScheduledFollowupOfKind(env.DB, contact.phone, BOOKING_KINDS)) || (await bookedBefore(env, contact.phone));
    if (!booked && !softDecline) return;
    if (booked && !(await freeDayKeepsCourseSteps(env, contact, now))) return;
    const recent = await recentMessages(env.DB, phone, 30, now - 7 * DAY);
    const convo: ConvoMessage[] = recent.map((m) => ({ direction: m.direction, body: m.body, ts: m.ts }));
    const stop = chatStop({ marker: await getHandoffMarker(env.DB, phone), recent: convo, now });
    if (stop?.level === "hard") return;
    const track = await courseTrackFor(env, contact, convo, now, booked ? { freeDayUsed: true } : {});
    if (!track || (booked && !track.freeDayOn)) return;
    const facts = withLeadDeferral(withChatStop(conversationFacts(convo, now), stop), convo);
    await armCourseFollowups(env, phone, contact, track, facts, now, { ...(booked ? { booked: true } : {}), convo, softDecline });
  } catch (err) {
    console.warn(`[nudges] course arm for a booked / soft-declined lead failed for ${phone}: ${String(err)}`);
  }
}

/**
 * Arm (or re-arm) the lead-nudge drip after a bot reply was SENT to a lead.
 * Clears every pending nudge row (day-1 + extended), then inserts the
 * quiet-aware day-1 schedule (computeDayOnePlan, under the rolling cap) AND the
 * extended chain anchored on the plan's quiet-shifted +8h time — resumed from
 * the first step not yet sent (maybeArmExtended). No-op when conditions aren't met.
 */
export async function armNudges(env: Env, phone: string): Promise<void> {
  const contact = await getContact(env.DB, phone);
  if (!contact) return;

  // Always clear pending nudges first (re-arm / suppression). The extended
  // rows go too: the re-arm below reschedules the remaining steps off the new
  // anchor, so a second arm never leaves two chains running. The paid-course
  // follow-ups too: the lead may have left (or joined) the course track.
  await cancelFollowupsByKinds(env.DB, phone, [...ALL_NUDGE_KINDS, ...COURSE_KINDS]);

  if (!(await canArm(env, contact))) {
    // A course lead whose free day is booked (or taken), or whose "decline"
    // was a soft deferral: the drip stays off, the course steps keep going
    // (services/course.ts).
    await armCourseForBlockedLead(env, phone, contact);
    return;
  }

  const now = nowSec();
  const base = contact.last_inbound_at ?? now;
  const plan = computeDayOnePlan(base, now);

  // The lead deferred (nudge-context.ts): no day-1 nudges at all. A soft
  // deferral ("más adelante", "les aviso", "estoy de viaje") leaves only the
  // chain's goodbye, ≥ 7 days out; a dated one ("la próxima semana", "regreso
  // el 20") re-anchors the chain on that date, or arms nothing past 21 days.
  // One indexed read (idx_messages_phone_ts); a failure arms as before.
  let facts: ConvoFacts = EMPTY_FACTS;
  let convo: ConvoMessage[] = [];
  try {
    const recent = await recentMessages(env.DB, phone, 30, now - 7 * DAY);
    convo = recent.map((m) => ({ direction: m.direction, body: m.body, ts: m.ts }));
    facts = conversationFacts(convo, now);
  } catch (err) {
    console.warn(`[nudges] conversation read failed for ${phone}: ${String(err)}`);
  }
  // The chat moved past "you haven't booked" (pipeline/handoff.ts): handed to a
  // human, a person was promised to contact the lead, or the lead asked for
  // private classes since our last offer ⇒ arm NOTHING (the reply that carried
  // the promise is already stored, so this very arm sees it). "The schedule
  // does not fit" ⇒ only the goodbye, like a soft deferral.
  const stop = chatStop({ marker: await getHandoffMarker(env.DB, phone), recent: convo, now });
  if (stop?.level === "hard") return;
  // A parent from a paid-course campaign (Curso de Invierno) gets the course's
  // own follow-ups, never the free-trial drip (services/course.ts). A failed
  // lookup falls through to the drip, whose send-time gate re-checks the track.
  try {
    const course = await courseTrackFor(env, contact, convo, now);
    if (course) {
      await armCourseFollowups(env, phone, contact, course, withLeadDeferral(withChatStop(facts, stop), convo), now, { convo });
      return;
    }
  } catch (err) {
    console.warn(`[nudges] course track lookup failed for ${phone}: ${String(err)}`);
  }
  facts = withChatStop(facts, stop);
  // "Yo confirmo" / "luego te aviso" earlier in the thread, not taken back
  // (followup-gate.ts withLeadDeferral): arm the same goodbye-only chain the
  // send-time gate will allow.
  facts = withLeadDeferral(facts, convo);
  const hold = armHold(facts, now);
  if (hold) {
    if (hold.goodbyeAt !== null) {
      await maybeArmExtended(env, phone, hold.goodbyeAt, undefined, undefined, { goodbyeOnly: true });
    } else if (hold.anchor !== null) {
      await maybeArmExtended(env, phone, Math.max(hold.anchor, now));
    }
    return;
  }

  if (underNudgeCap(await kvGet(env.DB, nudgeCountKey(phone)), now)) {
    const token = dayOneToken(base);
    for (const t of plan.scheduled) {
      await scheduleOrReviveFollowup(env.DB, {
        phone,
        kind: t.kind,
        dueAt: t.dueAt,
        airtableRecordId: token,
        note: null,
      });
    }
  }
  // A stale base (an old draft approved late) must not land the chain in the past.
  await maybeArmExtended(env, phone, Math.max(plan.extendedAnchor, now));
}

/**
 * The lead's engagement for the drip policy (one indexed statement). Fails
 * SOFT to SILENT, the conservative class (fewer paid templates).
 */
export async function lookupEngagement(env: Env, phone: string): Promise<LeadEngagement> {
  try {
    return (await engagementByPhone(env.DB, [phone])).get(phone) ?? SILENT;
  } catch (err) {
    console.warn(`[nudges] engagement lookup failed for ${phone}: ${String(err)} — treated as silent`);
    return SILENT;
  }
}

/**
 * Schedule the extended chain anchored at `anchorSend`: the steps the lead's
 * engagement class gets under `policy` (client.mjs `nudgePolicy`, see
 * ./nudge-policy.ts; d7 only with `features.nudgeDay7`), RESUMING: a step
 * already sent in the last 30 days is not scheduled again, nor anything before
 * it; the remaining ones follow the anchor (first +24h, d7-first +48h, later
 * steps on their own day number, quiet-shifted). Rows carry the token
 * `seq:<anchor>` so the followups UNIQUE index never blocks a re-arm. A failed
 * history lookup arms nothing — re-sending d2 to someone who already got it is
 * worse than one missed arm. A failed engagement lookup arms the silent list.
 */
export async function maybeArmExtended(
  env: Env,
  phone: string,
  anchorSend: number,
  day7: boolean = CLIENT.features.nudgeDay7 === true,
  policy: NudgePolicy = NUDGE_POLICY,
  /** goodbyeOnly: schedule ONLY the chain's last remaining step, AT `anchorSend`
   *  (soft deferral — armHold). */
  mode: { goodbyeOnly?: boolean } = {},
): Promise<void> {
  if (!CLIENT.features.nudges) return;
  const now = nowSec();
  const engagement = policyIsUniform(policy) ? SILENT : await lookupEngagement(env, phone);
  const chain = nudgeChainFor(policy, engagement, now, day7);
  if (chain.length === 0) return;
  let sent: string[];
  try {
    // Every extended kind, not only this class's list: a d3 sent under the old
    // daily chain still counts for "nothing before the latest sent step".
    sent = await sentFollowupKinds(env.DB, phone, extendedChainKinds(true), now - EXTENDED_RESUME_WINDOW_SECONDS);
  } catch (err) {
    console.warn(`[nudges] extended resume lookup failed for ${phone}: ${String(err)}`);
    return;
  }
  const token = `seq:${anchorSend}`;
  const remaining = remainingExtendedKinds(chain, sent);
  if (mode.goodbyeOnly) {
    const last = remaining[remaining.length - 1];
    if (!last) return;
    await scheduleOrReviveFollowup(env.DB, {
      phone,
      kind: last,
      dueAt: shiftOutOfQuiet(anchorSend),
      airtableRecordId: `defer:${anchorSend}`,
      note: null,
    });
    return;
  }
  for (const t of computeExtendedChain(anchorSend, remaining)) {
    await scheduleOrReviveFollowup(env.DB, {
      phone,
      kind: t.kind,
      dueAt: t.dueAt,
      airtableRecordId: token,
      note: null,
    });
  }
}

/** Cancel all pending nudge rows (day-1 + extended) for a phone. */
export async function cancelNudges(
  env: Env,
  phone: string,
  status: string = "cancelled",
): Promise<void> {
  await cancelFollowupsByKinds(env.DB, phone, [...ALL_NUDGE_KINDS, ...COURSE_KINDS], status);
}

/**
 * Pure. The AI follow-up brief from the SAME plan the fixed copy uses
 * (planNudgeCopy: band, discipline, declined/preferred days, time of day,
 * ruled-out dates, slots already proposed, the next valid slot), plus what we
 * sent since the lead's last message (the open thread; on nudge_8h it holds
 * the nudge_1h text the new one must not repeat).
 */
export function aiFollowupBrief(
  kind: AiFollowupKind,
  contact: Contact,
  plan: NudgeCopyPlan,
  recent: readonly { direction: string; body: string | null; ts: number }[],
  proposedKeys: ReadonlySet<string>,
  now: number,
): AiFollowupBrief {
  let lastIn = -1;
  recent.forEach((m, i) => {
    if (m.direction === "in") lastIn = i;
  });
  const sentSince = recent
    .slice(lastIn + 1)
    .filter((m) => m.direction !== "in" && (m.body ?? "").trim())
    .map((m) => m.body ?? "");
  const lastInTs = contact.last_inbound_at ?? (lastIn >= 0 ? recent[lastIn]!.ts : now);
  const q = parseQualification(contact);
  const declined = weekdaySet(q.declined_days);
  for (const d of plan.facts.declinedWeekdays) declined.add(d);
  const preferred = plan.facts.preferredWeekdays ?? (q.preferred_days?.length ? [...weekdaySet(q.preferred_days)] : null);
  return {
    kind,
    lang: contact.lang === "en" ? "en" : "es",
    hoursSilent: Math.max(1, Math.round((now - lastInTs) / HOUR)),
    sentSinceLastInbound: sentSince,
    band: plan.band,
    discipline: plan.band === "baby" || plan.band === "mini" ? null : (plan.facts.discipline ?? (parseQualification(plan.contact).discipline || null)),
    declinedWeekdays: [...declined],
    preferredWeekdays: preferred ? preferred.filter((d) => !declined.has(d)) : null,
    timeRanges: plan.facts.timeRanges ?? campaignTimeRanges(plan.campaignName),
    excludeDates: [...plan.facts.excludeDates],
    proposedSlots: [...proposedKeys],
    cta: plan.cta,
    nextSlot: plan.slot,
    now,
  };
}

/** Everything a day-1 nudge decides from (read-only; see draftDayOne). */
export interface DayOneDraft {
  contact: Contact;
  campaignName: string | null;
  /** The lead's last 7 days of messages, oldest first. */
  recent: { direction: string; body: string | null; ts: number }[];
  inbound: string[];
  /** Our outbound bodies + ts (duplicate check, quoted prices). */
  outbound: { body: string; ts: number }[];
  /** planNudgeCopy before the age-conflict downgrade (deferral facts). */
  pre: NudgeCopyPlan;
  /** The plan the copy uses (age conflict ⇒ no slot, link close). */
  plan: NudgeCopyPlan;
  /** The fixed copy. */
  fixedBody: string;
  /** kv nudge_slots raw value + what it still remembers. */
  slotsRaw: string | null;
  proposedKeys: Set<string>;
  /** The chat moved past "you haven't booked" (pipeline/handoff.ts), or null. */
  chat: ChatStop | null;
  /** The follow-up gate's answer (followup-gate.ts). The plan follows its band when it is a go. */
  verdict: FollowupVerdict;
}

/**
 * READ-ONLY: the plan and the fixed copy for a day-1 nudge — campaign name,
 * the last 7 days of messages, the proposed-slot memory (one kv read), then
 * planNudgeCopy (band, discipline, days, time of day, slots already proposed,
 * next valid slot) and nudgeCopy. Shared by processNudge and the no-send AI
 * follow-up preview (src/services/ai-followup-preview.ts).
 */
export async function draftDayOne(
  env: Env,
  phone: string,
  kind: NudgeKind,
  contact: Contact,
  now: number,
  campaignNameOf?: (env: Env, campaignId: number) => Promise<string | null>,
  /** The contact-level gate inputs (processNudge); absent ⇒ every probe clear
   *  (the no-send preview runs its own pre-checks). */
  gateInputs?: { state: FollowupState; pendingApproval: boolean; underCap: boolean | null },
): Promise<DayOneDraft> {
  const campaignName =
    contact.campaign_id !== null && campaignNameOf ? await campaignNameOf(env, contact.campaign_id) : null;
  const recent = (await recentMessages(env.DB, phone, 30, now - 7 * DAY)).map((m) => ({
    direction: m.direction,
    body: m.body,
    ts: m.ts,
  }));
  const inbound = recent.filter((m) => m.direction === "in").map((m) => m.body ?? "");
  const slotsRaw = await kvGet(env.DB, proposedSlotsKey(phone));
  const proposedKeys = parseProposedSlots(slotsRaw, now);
  // THE follow-up gate (followup-gate.ts): contact state, Aprobar, cap, buy
  // intent, hand-off (one kv read), our own deferral, who the follow-up is for,
  // the lead's deferral.
  const handoffMarker = await getHandoffMarker(env.DB, phone);
  const verdict = followupGate({
    ...(gateInputs?.state ?? { ...CLEAR_STATE, contact, now }),
    pendingApproval: gateInputs?.pendingApproval ?? false,
    underCap: gateInputs?.underCap ?? null,
    step: { day1: true, isFinal: false },
    campaignName,
    recent,
    handoffMarker,
    courseFollowups: await courseFollowupsOn(env),
    courseFreeDay: await courseFreeDayOn(env),
  });
  // Copy by the band the gate settled (what the lead SAID beats the stored
  // qualification and the campaign), with the conversation's discipline, days,
  // time of day; the campaign name is only the last fallback.
  const go = verdict.verdict === "go" ? verdict : null;
  const planContact = go ? contactForVerdict(contact, go) : contact;
  const planned = planNudgeCopy(planContact, campaignName, recent, now, {
    proposedKeys,
    ...(go ? { band: go.band, facts: go.facts } : {}),
  });
  const chat = go ? go.chat : chatStop({ marker: handoffMarker, recent, now });
  const pre = go ? planned : { ...planned, facts: withLeadDeferral(withChatStop(planned.facts, chat), recent) };
  const plan = ageConflictsWithProgram(pre.program, inbound) ? { ...pre, slot: null, cta: "link" as const } : pre;
  const fixedBody = nudgeCopy(plan.contact, kind, plan.campaignName, now, plan.schedule, { slot: plan.slot, cta: plan.cta });
  const outbound = recent.filter((m) => m.direction !== "in").map((m) => ({ body: m.body ?? "", ts: m.ts }));
  return { contact, campaignName, recent, inbound, outbound, pre, plan, fixedBody, slotsRaw, proposedKeys, chat, verdict };
}

/** What a day-1 draft's gate says, after the copy is written (adds the duplicate check). */
export type DayOneStop = FollowupStopReason | "pending_approval" | "deferral";

/**
 * Pure. The gate's verdict for a day-1 draft, then the duplicate-text check on
 * the copy it produced. null ⇒ it may go out. Since the gate (2026-12-01) the
 * reasons are the gate's closed list (the preview prints them as `stop:<reason>`;
 * the old labels "handoff" / "deferral" are now handoff | contact_promised |
 * asked_private and lead_deferred | schedule_declined | deferral).
 */
export function dayOneStop(d: DayOneDraft, now: number): DayOneStop | null {
  if (d.verdict.verdict !== "go") return d.verdict.reason;
  return duplicateStop(d.fixedBody, d.outbound, now)?.reason ?? null;
}

/**
 * The AI follow-up for a draft: brief → <seguimiento> instruction → ONE writer
 * call (bounded) → validateAiFollowup. No side effects of its own (the writer
 * may accrue usage). Shared by processNudge and the preview.
 */
export async function composeDayOneAi(
  env: Env,
  phone: string,
  kind: AiFollowupKind,
  d: DayOneDraft,
  now: number,
  write: (env: Env, phone: string, instruction: string) => Promise<FollowupWrite>,
  timeoutMs?: number,
): Promise<{ brief: AiFollowupBrief; instruction: string; outcome: AiFollowupOutcome }> {
  const brief = aiFollowupBrief(kind, d.contact, d.plan, d.recent, d.proposedKeys, now);
  const instruction = buildFollowupInstruction(brief);
  const outcome = await composeAiFollowup({
    write: () => write(env, phone, instruction),
    check: (text) =>
      validateAiFollowup(text, {
        nowCdmx: cdmxHintContext(now).iso,
        now,
        contact: d.plan.contact ?? d.contact,
        campaignName: d.plan.campaignName,
        lang: brief.lang,
        recentOutbound: d.outbound,
      }),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  return { brief, instruction, outcome };
}

/** Pure. Does `text` name the slot's clock time (booking-claims parseAllTimes)? */
export function textMentionsSlot(text: string, slot: Pick<NextSlot, "time">): boolean {
  return parseAllTimes(text).includes(slot.time);
}

/**
 * Send-time processing for a due DAY-1 nudge. Re-verifies eligibility (lead / not
 * opted / not overridden / no booking / under cap), sends the free-form nudge,
 * and records the send in the rolling cap. A closed window → cancel (no template
 * for day-1 nudges; they are in-window by construction). A pending Aprobar
 * draft or a day-1 send < 2h ago → `deferred` (the caller reschedules the row).
 */
export async function processNudge(
  env: Env,
  phone: string,
  kind: NudgeKind,
  deps: {
    sendText: (
      env: Env,
      phone: string,
      body: string,
      opts?: { metaExtra?: Record<string, unknown> },
    ) => Promise<string>;
    isWindowClosed: (err: unknown) => boolean;
    /** Optional so existing callers/tests keep working; without it a
     *  campaign-only lead falls back to the adults copy (the old behavior). */
    campaignName?: (env: Env, campaignId: number) => Promise<string | null>;
    /** Called when the nudge is dropped because the lead wants to pay/enrol. */
    onBuyIntent?: (env: Env, phone: string) => Promise<void>;
    /**
     * AI-written follow-up (features.aiFollowups, ./ai-followup.ts): ONE brain
     * call with `instruction` as the turn's <seguimiento> block. Absent (or
     * the flag off) ⇒ the fixed copy, exactly as before.
     */
    writeFollowup?: (env: Env, phone: string, instruction: string) => Promise<FollowupWrite>;
    /** Engagement (nudgePolicy class) for the AI decision; absent ⇒ one indexed lookup. */
    engagement?: (phone: string) => Promise<LeadEngagement>;
    /** The cron tick's AI budget + counters; absent ⇒ no per-tick cap. */
    aiTick?: AiFollowupTick;
    /** Brain deadline override (tests). */
    aiTimeoutMs?: number;
    /** The follow-up gate closed the row: its reason (the cron counts them for
     *  the one aggregated ops_log line per tick). */
    onStop?: (reason: FollowupStopReason) => void;
  },
): Promise<"sent" | "cancelled" | "skipped_optout" | NudgeDeferred> {
  const contact = await getContact(env.DB, phone);
  const now = nowSec();
  // THE follow-up gate (followup-gate.ts). Contact state first — opted out,
  // not a lead, human override, declined, a booking live / attended / booked
  // before — without reading the conversation.
  const state = await loadFollowupState(env, contact, now);
  const early = gateState(state);
  if (early) {
    deps.onStop?.(early.reason);
    return early.reason === "opted_out" ? "skipped_optout" : "cancelled";
  }
  // A draft for this lead waiting in Aprobar (the gate defers), the day-1 cap.
  const pendingApproval = await hasPendingApproval(env, phone);
  const kvKey = nudgeCountKey(phone);
  const kv = await kvGet(env.DB, kvKey);

  // Plan + fixed copy + the gate's verdict (read-only; shared with the AI follow-up preview).
  const d = await draftDayOne(env, phone, kind, contact!, now, deps.campaignName, {
    state,
    pendingApproval,
    underCap: underNudgeCap(kv, now),
  });
  if (d.verdict.verdict === "wait") return { outcome: "deferred", retryAt: d.verdict.retryAt };
  const stop = dayOneStop(d, now);
  if (stop === "buy_intent") {
    // Wants to pay / enrol: a class push is the wrong message. Hand to a human.
    await deps.onBuyIntent?.(env, phone);
  }
  if (stop) {
    if (stop !== "pending_approval" && stop !== "deferral") deps.onStop?.(stop);
    return "cancelled";
  }
  const { plan: c, fixedBody: body, slotsRaw } = d;
  const slotsKey = proposedSlotsKey(phone);

  // AI-written follow-up (features.aiFollowups): only for a lead who wrote
  // something real (the nudgePolicy "engaged" class). Decided AFTER every stop
  // above, so no brain call is spent on a nudge that would not go out. Over the
  // tick's budget the row waits a few minutes — it is not downgraded.
  const ai = CLIENT.features.aiFollowups === true && !!deps.writeFollowup && isAiFollowupKind(kind);
  let aiPlanned = false;
  if (ai) {
    let engagement: LeadEngagement;
    try {
      engagement = deps.engagement ? await deps.engagement(phone) : await lookupEngagement(env, phone);
    } catch {
      engagement = SILENT;
    }
    if (engagement.engaged) {
      if (deps.aiTick && !aiTickHasRoom(deps.aiTick)) {
        deps.aiTick.deferred++;
        return { outcome: "deferred", retryAt: shiftOutOfQuiet(now + AI_FOLLOWUP_DEFER_SECONDS) };
      }
      aiPlanned = true;
    }
  }

  // Claim BEFORE sending, but NOT the one-per-day extended claim (that made
  // nudge_8h lose to nudge_1h every day). A 2h timestamp claim instead: two
  // ticks (or two rows) racing in the same minute can never both send
  // (…3373, …5417), and the loser is deferred to the end of the gap.
  const gapKey = day1GapKey(phone);
  if (!(await kvClaimIfAbsentOrOlder(env.DB, gapKey, now, DAY1_MIN_GAP_SECONDS))) {
    const held = Number(await kvGet(env.DB, gapKey));
    const from = Number.isFinite(held) && held > 0 ? held : now;
    return { outcome: "deferred", retryAt: shiftOutOfQuiet(Math.max(from + DAY1_MIN_GAP_SECONDS, now + 60)) };
  }
  let sendBody = body;
  let metaExtra: Record<string, unknown> | undefined;
  if (aiPlanned && deps.writeFollowup) {
    if (deps.aiTick) deps.aiTick.started++;
    const write = deps.writeFollowup;
    const { outcome: res } = await composeDayOneAi(env, phone, kind as AiFollowupKind, d, now, write, deps.aiTimeoutMs);
    if (res.ok) {
      sendBody = res.text;
      metaExtra = { aiFollowup: true };
      if (deps.aiTick) deps.aiTick.written++;
    } else {
      metaExtra = { aiFollowupFallback: res.reason };
      if (deps.aiTick) recordAiFallback(deps.aiTick, res.reason);
      console.log(`[nudges] ${kind} ${phone}: AI follow-up fell back to the fixed copy (${res.reason})`);
    }
  }
  try {
    await deps.sendText(env, phone, sendBody, ...(metaExtra ? [{ metaExtra }] : []));
  } catch (err) {
    await kvDelete(env.DB, gapKey); // nothing went out — free the gap again
    if (deps.isWindowClosed(err)) return "cancelled";
    throw err;
  }
  await kvSet(env.DB, kvKey, recordNudgeSend(kv, now));
  // Remember the slot so the next nudge proposes a different one (nudge_8h
  // repeated nudge_1h's slot in ~105 conversations). The fixed copy always
  // names it; an AI text only counts when it actually names the slot's time.
  if (c.slot && (sendBody === body || textMentionsSlot(sendBody, c.slot))) {
    await kvSet(env.DB, slotsKey, recordProposedSlot(slotsRaw, c.slot, now));
  }
  return "sent";
}

/**
 * Send-time processing for a due EXTENDED nudge (d2–d5, d7). Re-verifies
 * eligibility (NO cap check — the extended chain is not capped). Tries free-form
 * first (CTWA 72h windows make this common); on a closed window falls back to
 * the per-program template. When the template is missing/unapproved the caller
 * is told to skip so it can post the throttled Slack note. A pending Aprobar
 * draft (+60 min) or a lost one-per-day claim (next 08:00) → `deferred`.
 */
export async function processExtendedNudge(
  env: Env,
  phone: string,
  kind: ExtendedKind,
  deps: {
    sendText: (env: Env, phone: string, body: string) => Promise<string>;
    sendTemplate: (
      env: Env,
      phone: string,
      name: string,
      lang: string,
      components?: unknown[],
    ) => Promise<string>;
    templateName: (base: string, lang: string) => string;
    isWindowClosed: (err: unknown) => boolean;
    campaignName: (env: Env, campaignId: number) => Promise<string | null>;
    /** Engagement for the policy re-check: the cron passes its per-tick batch;
     *  absent ⇒ one indexed lookup (lookupEngagement). */
    engagement?: (phone: string) => Promise<LeadEngagement>;
    /** Drip policy; absent ⇒ the shipped client.mjs `nudgePolicy`. */
    policy?: NudgePolicy;
    /** The follow-up gate closed the row: its reason (aggregated per tick). */
    onStop?: (reason: FollowupStopReason) => void;
  },
): Promise<
  | { outcome: "sent" }
  | { outcome: "cancelled" }
  | { outcome: "skipped_optout" }
  /** The lead's CURRENT engagement class no longer includes this step
   *  (nudge-policy). The caller closes the row quietly and counts it. */
  | { outcome: "policy_skip"; engagement: "engaged" | "silent" }
  | NudgeDeferred
  /** The template send failed. `missing` ⇒ it is not approved yet (132001),
   *  which is Evan's to fix; anything else is OURS, so `error` carries the
   *  Graph text verbatim into the Slack note instead of being laundered. */
  | { outcome: "template_missing"; template: string; missing: boolean; error: string }
> {
  const contactRow = await getContact(env.DB, phone);
  const now = nowSec();
  // THE follow-up gate (followup-gate.ts), contact-state half first.
  const state = await loadFollowupState(env, contactRow, now);
  const early = gateState(state);
  if (early) {
    deps.onStop?.(early.reason);
    return { outcome: early.reason === "opted_out" ? "skipped_optout" : "cancelled" };
  }
  const contact = contactRow!;
  // A d7 row armed while the flag was on, after it was switched off: drop it.
  const day7 = CLIENT.features.nudgeDay7 === true;
  if (kind === DAY7_KIND && !day7) return { outcome: "cancelled" };
  // Engagement re-check (nudge-policy): rows armed under the old daily chain,
  // or before the lead's class changed, close here. Later allowed steps keep
  // their own rows, so skipping never strands the chain. Fails soft to silent.
  const policy = deps.policy ?? NUDGE_POLICY;
  let engagement: LeadEngagement = SILENT;
  let chainNow = nudgeChainFor(policy, SILENT, now, day7);
  if (!policyIsUniform(policy)) {
    try {
      engagement = deps.engagement ? await deps.engagement(phone) : await lookupEngagement(env, phone);
    } catch {
      engagement = SILENT;
    }
    chainNow = nudgeChainFor(policy, engagement, now, day7);
  }
  // Checked for a uniform policy too: a step dropped from both lists (d4,
  // 2026-12-21) must also close the rows armed before the change.
  if (!chainNow.includes(kind)) return { outcome: "policy_skip", engagement: engagementClass(engagement) };
  const pendingApproval = await hasPendingApproval(env, phone);
  const campaignName =
    contact.campaign_id !== null
      ? await deps.campaignName(env, contact.campaign_id)
      : null;
  const recent = await recentMessages(env.DB, phone, 30, now - 7 * DAY);
  const convo = recent.map((m) => ({ direction: m.direction, body: m.body, ts: m.ts }));
  // The rest of the gate: Aprobar (wait), buy intent, hand-off (marker: one kv
  // read; also race-proof twin of applyHandoff's cancel), our own deferral,
  // who the step is for, and the lead's deferral — after "les aviso" / "yo
  // confirmo" / "los horarios no me quedan" only the goodbye is left, ≥ 7 days
  // later; after "la próxima semana" the step waits for that date.
  const isFinal = isFinalStep(kind, chainNow);
  const verdict = followupGate({
    ...state,
    pendingApproval,
    underCap: null,
    step: { day1: false, isFinal },
    campaignName,
    recent: convo,
    handoffMarker: await getHandoffMarker(env.DB, phone),
    courseFollowups: await courseFollowupsOn(env),
    courseFreeDay: await courseFreeDayOn(env),
  });
  if (verdict.verdict === "wait") return { outcome: "deferred", retryAt: verdict.retryAt };
  if (verdict.verdict === "stop") {
    deps.onStop?.(verdict.reason);
    return { outcome: "cancelled" };
  }
  const slotsKey = proposedSlotsKey(phone);
  const slotsRaw = await kvGet(env.DB, slotsKey);
  const c = planNudgeCopy(contactForVerdict(contact, verdict), campaignName, convo, now, {
    proposedKeys: parseProposedSlots(slotsRaw, now),
    band: verdict.band,
    facts: verdict.facts,
  });
  const program = c.program;
  const body = extendedCopy(c.contact, kind, program, now, c.schedule, c.campaignName, day7, { slot: c.slot, cta: c.cta });
  const outbound = recent.filter((m) => m.direction !== "in").map((m) => ({ body: m.body ?? "", ts: m.ts }));
  const dup = duplicateStop(body, outbound, now);
  if (dup) {
    deps.onStop?.(dup.reason);
    return { outcome: "cancelled" };
  }

  // One extended nudge per CDMX day. Losing the claim used to cancel the row
  // for good; now it just waits for tomorrow's 08:00.
  const claim = nudgeDayClaimKey(phone, now);
  if (!(await kvSetIfAbsent(env.DB, claim, String(now)))) {
    return { outcome: "deferred", retryAt: next8am(now) };
  }
  try {
    await deps.sendText(env, phone, body); // free-form (window open)
    if (c.slot) await kvSet(env.DB, slotsKey, recordProposedSlot(slotsRaw, c.slot, now));
    return { outcome: "sent" };
  } catch (err) {
    if (!deps.isWindowClosed(err)) {
      await kvDelete(env.DB, claim);
      throw err;
    }
  }

  // Window closed → per-program template fallback.
  const lang = contact.lang === "en" ? "en" : "es";
  const base = extendedTemplateName(kind, program, day7);
  const template = deps.templateName(base, lang);
  // The 12 nudge_d2..d5 templates declare {{1}} = first name. Sending ZERO
  // parameters to them (the bug until 2026-09-21) fails at Graph with 132000,
  // and the bare `catch` then reported it as "not approved yet". The generic
  // steps (d7, and d5 → nudge_d5v2_* with the flag on) declare NO placeholder,
  // and a parameter there fails with the same 132000 — so they send none.
  const componentsFor = (l: "es" | "en") =>
    isGenericExtendedStep(kind, day7)
      ? []
      : [
          {
            type: "body",
            parameters: [
              {
                type: "text",
                text: templateFirstName(
                  greetingName(parseQualification(contact).name) || greetingName(contact.name),
                  l,
                ),
              },
            ],
          },
        ];
  // The rewritten day-2 / day-7 (question + tap answers) go first; until Meta
  // approves them the send fails as "missing" and the approved v1 goes out.
  // Same parameters as v1. Any other failure is ours and surfaces below.
  const v2 = extendedTemplateV2Name(kind, program);
  if (v2) {
    try {
      await deps.sendTemplate(env, phone, deps.templateName(v2, lang), lang, componentsFor(lang));
      return { outcome: "sent" };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (!isTemplateMissingError(error)) {
        await kvDelete(env.DB, claim);
        return { outcome: "template_missing", template: deps.templateName(v2, lang), missing: false, error };
      }
    }
  }
  try {
    await deps.sendTemplate(env, phone, template, lang, componentsFor(lang));
    return { outcome: "sent" };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const missing = isTemplateMissingError(error);
    // The English twin is not approved at Meta (132001; every `nudge_*_en` in
    // the week of 2026-11-10): send the approved Spanish one instead of going
    // silent on the lead. Only for "missing" — any other failure is our bug and
    // is reported as-is. A failed fallback reports the ENGLISH failure.
    if (lang === "en" && missing) {
      try {
        await deps.sendTemplate(env, phone, deps.templateName(base, "es"), "es", componentsFor("es"));
        return { outcome: "sent" };
      } catch {
        /* fall through */
      }
    }
    await kvDelete(env.DB, claim);
    return { outcome: "template_missing", template, missing, error };
  }
}

// Re-exported for the pipeline opt-out path convenience.
export { cancelFollowups };
