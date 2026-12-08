// Paid seasonal courses (Curso de Invierno …) — 2026-12-07.
//
// Why: the winter course campaign («Guerreros de Invierno», kids 3+) went live
// and its leads fell into the free-trial drip. The drip picks its audience from
// the child's age, then the campaign NAME (cron/nudge-copy classifyProgram), and
// "Guerreros de Invierno" names no kids word, so a parent who had not yet said
// the child's age was filed as an ADULT: nudges offered an adult trial hour and
// the adults booking page. With the age known the copy still pushed a free
// trial class, which is not what the course sells.
//
// What this module decides (pure; config from client.mjs `courses`):
//   - which campaign is a course campaign, and whether the course is still on;
//   - whether a lead is on the COURSE TRACK: from a course campaign, and the
//     parent has not asked for a trial or an adult class, and the child is not
//     under the course's minimum age (that child goes to Baby Fight Club);
//   - the course's own follow-ups (2026-12-08: four kinds): 2 h after the
//     lead's last message (page link, free-form only), the day after, the eve
//     of the early-price deadline and 3 days before the start — each at most
//     once, ≥ 18 h apart; the last three fall back to a Meta template when the
//     24 h window is closed (at most 2 templates per lead, never the same one
//     twice; courseTemplateChoice);
//   - their copy, from the owner's text in client.mjs;
//   - which replies of a course lead the class-grid claims check skips (the
//     course's own hours are not on the grid; skipClaimsForCourse).
// The free-trial drip stops on the course track (cron/followup-gate.ts stop
// `course_lead`); the I/O lives in cron/course-followups.ts.
// kv kill switches `course_followups` and `course_templates` (missing = on, "0" = off).

import type { CourseConfig, CourseGroup, CourseTemplateKey } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import type { Contact } from "../types.js";
import { cdmxDateStr, cdmxParts, cdmxToEpoch, DAY } from "../cron/time.js";
import { childAgeMonthsFromText } from "./age-band.js";
import { adultSelfSignal, botAskedAge, programSignalFromText } from "./program-signal.js";

const HOUR = 3600;

/** kv kill switch (services/switches.ts). */
export const COURSE_FOLLOWUPS_KEY = "course_followups";
/** kv kill switch for the closed-window template fallback (missing = on, "0" = off). */
export const COURSE_TEMPLATES_KEY = "course_templates";

/** The course follow-up kinds, in send order. */
export const COURSE_KINDS = ["course_same_day", "course_next_day", "course_early_price", "course_last_call"] as const;
export type CourseKind = (typeof COURSE_KINDS)[number];

export function isCourseKind(kind: string): kind is CourseKind {
  return (COURSE_KINDS as readonly string[]).includes(kind);
}

/** The same-day follow-up (page link) goes this long after the lead's last message. */
export const COURSE_SAME_DAY_AFTER_SECONDS = 2 * HOUR;
/** …and only when that moment is inside this CDMX window (minutes; else not armed). */
export const COURSE_SAME_DAY_FROM_MIN = 8 * 60;
export const COURSE_SAME_DAY_UNTIL_MIN = 21 * 60;
/** The day-after follow-up goes this long after the lead's last message (inside the 24 h window). */
export const COURSE_NEXT_DAY_AFTER_SECONDS = 22 * HOUR;
/** Two course follow-ups are never closer than this (same_day at +2 h and next_day at +22 h both go). */
export const COURSE_MIN_GAP_SECONDS = 18 * HOUR;
/** The dated follow-ups (early price, last call) go at this CDMX hour, plus a per-phone offset. */
export const COURSE_EARLY_REMINDER_HOUR = 11;
/** The per-phone offset spreads a dated batch over this many minutes (11:00–15:59). */
export const COURSE_SPREAD_MINUTES = 5 * 60;
/** The last call goes this many days before `startsOn`. */
export const COURSE_LAST_CALL_DAYS_BEFORE = 3;
/** A lead who wrote this recently is in a live chat: the reminder waits. */
export const COURSE_LIVE_CHAT_SECONDS = 2 * HOUR;

/** Per-lead caps: every kind at most once (UNIQUE token) and at most this many as templates. */
export const COURSE_MAX_FOLLOWUPS_PER_LEAD = COURSE_KINDS.length;
export const COURSE_MAX_TEMPLATES_PER_LEAD = 2;
/** Template pacing (Meta flagged this number for spam in 2026-11). */
export const COURSE_TEMPLATES_PER_TICK = 6;
export const COURSE_TEMPLATES_PER_DAY = 150;
/** Template sends only inside this CDMX window (minutes). */
export const COURSE_TEMPLATE_FROM_MIN = 9 * 60;
export const COURSE_TEMPLATE_UNTIL_MIN = 20 * 60 + 30;
/** A row over the per-tick cap comes back this much later. */
export const COURSE_TICK_DEFER_SECONDS = 5 * 60;

/** Minimal message shape (same as cron/nudge-context ConvoMessage). */
export interface CourseMessage {
  direction: string;
  body: string | null;
  ts: number;
}

// ---- which course ---------------------------------------------------------------

function shippedCourses(): readonly CourseConfig[] {
  return CLIENT.courses ?? [];
}

/** Pure. The course a campaign NAME belongs to (any date), or null. */
export function courseForCampaign(
  campaignName: string | null | undefined,
  courses: readonly CourseConfig[] = shippedCourses(),
): CourseConfig | null {
  const name = (campaignName ?? "").trim();
  if (!name) return null;
  for (const c of courses) {
    try {
      if (new RegExp(c.campaignMatch, "i").test(name)) return c;
    } catch {
      /* a bad regex in config matches nothing */
    }
  }
  return null;
}

/** "YYYY-MM-DD" → 23:59:59 CDMX of that day (epoch seconds). */
export function endOfCdmxDay(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return cdmxToEpoch(y, m, d, 23, 59, 59);
}

/** Pure. The course still runs (today is on or before its last day). */
export function courseLive(course: CourseConfig, now: number): boolean {
  return now <= endOfCdmxDay(course.endsOn);
}

/** Pure. The live course of this campaign, or null. */
export function activeCourseFor(
  campaignName: string | null | undefined,
  now: number,
  courses: readonly CourseConfig[] = shippedCourses(),
): CourseConfig | null {
  const c = courseForCampaign(campaignName, courses);
  return c && courseLive(c, now) ? c : null;
}

// ---- who is on the course track --------------------------------------------------

/** Why a course lead left the course track. */
export type CourseExit = "asked_trial" | "asked_adult" | "under_age";

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The parent asks for the free trial (normalized text). "Probar primero" is not
 *  it: the guide answers that with a paid single day. */
const TRIAL_ASK_RE =
  /\b(?:clases?|dias?) (?:de )?(?:prueba|muestra|gratis|gratuit[oa]s?)\b|\bprueba gratis\b|\bfree (?:trial|class)\b|\btrial class\b/;
/** Adult classes come up in the parent's own words (normalized text). */
const ADULT_ASK_RE = /\badult[oa]s?\b|\bmayores de edad\b|\bpapas tambien\b|\bpara mi tambien\b|\bfor adults\b/;

function storedAgeMonths(contact: Pick<Contact, "qualification"> | null): number | null {
  if (!contact?.qualification) return null;
  try {
    const q = JSON.parse(contact.qualification) as { child_age_months?: unknown };
    return typeof q.child_age_months === "number" && Number.isFinite(q.child_age_months) ? q.child_age_months : null;
  } catch {
    return null;
  }
}

/**
 * Pure. The child's age in months: the latest one the parent stated in the
 * chat (about a child, or as the answer to our age question), else the stored
 * qualification's.
 */
export function courseChildAgeMonths(
  contact: Pick<Contact, "qualification"> | null,
  recent: readonly CourseMessage[],
): number | null {
  const sorted = [...recent].sort((a, b) => a.ts - b.ts);
  let prevOut: string | null = null;
  let stated: number | null = null;
  for (const m of sorted) {
    if (m.direction !== "in") {
      prevOut = m.body ?? null;
      continue;
    }
    const body = m.body ?? "";
    const asked = botAskedAge(prevOut);
    if (!programSignalFromText(body) && !asked) continue;
    const age = childAgeMonthsFromText(body, { expectingAge: asked });
    if (age !== null) stated = age;
  }
  return stated ?? storedAgeMonths(contact);
}

/**
 * Pure. Why this course lead is no longer on the course track, or null. The
 * parent asking for a trial or an adult class (any message in the window), or
 * a child under the course's minimum age. Order: age first (a 2-year-old is a
 * Baby Fight Club lead whatever else was said).
 */
export function courseExit(
  contact: Pick<Contact, "qualification"> | null,
  recent: readonly CourseMessage[],
  course: CourseConfig,
): CourseExit | null {
  const age = courseChildAgeMonths(contact, recent);
  if (age !== null && age < course.minAgeMonths) return "under_age";
  for (const m of recent) {
    if (m.direction !== "in") continue;
    const raw = m.body ?? "";
    const n = norm(raw);
    if (!n) continue;
    if (TRIAL_ASK_RE.test(n)) return "asked_trial";
    if (ADULT_ASK_RE.test(n) || adultSelfSignal(raw)) return "asked_adult";
  }
  return null;
}

export interface CourseTrack {
  course: CourseConfig;
  ageMonths: number | null;
}

/**
 * Pure. THE question: does this lead get the course's follow-ups (and never
 * the free-trial drip)? null ⇒ the ordinary drip applies.
 */
export function courseTrack(input: {
  contact: Pick<Contact, "qualification"> | null;
  campaignName: string | null | undefined;
  recent: readonly CourseMessage[];
  now: number;
  /** kv `course_followups` (missing = on). */
  enabled?: boolean;
  courses?: readonly CourseConfig[];
}): CourseTrack | null {
  if (input.enabled === false) return null;
  const course = activeCourseFor(input.campaignName, input.now, input.courses ?? shippedCourses());
  if (!course) return null;
  if (courseExit(input.contact, input.recent, course)) return null;
  return { course, ageMonths: courseChildAgeMonths(input.contact, input.recent) };
}

// ---- copy -----------------------------------------------------------------------

/** Pure. The age group label for an age, or null (unknown age, or no group takes it). */
export function courseGroupFor(course: CourseConfig, ageMonths: number | null): CourseGroup | null {
  if (ageMonths === null) return null;
  return course.groups.find((g) => ageMonths >= g.minMonths && (g.maxMonths === undefined || ageMonths < g.maxMonths)) ?? null;
}

/** Pure. The landing page with utm tags (`medium` = bot | template), or "" without a landing page. */
export function courseLink(course: CourseConfig, medium: "bot" | "template" = "bot"): string {
  if (!course.landingUrl) return "";
  return `${course.landingUrl}?utm_source=whatsapp&utm_medium=${medium}&utm_campaign=curso-${course.key}`;
}

/** Pure. Fills {nombre} / {grupo} / {cuando} / {link}. */
export function fillCourseCopy(tpl: string, vars: { name?: string; group?: string; when?: string; link?: string }): string {
  return tpl
    .split("{nombre}")
    .join(vars.name ? ` ${vars.name}` : "")
    .split("{grupo}")
    .join(vars.group ?? "")
    .split("{cuando}")
    .join(vars.when ?? "")
    .split("{link}")
    .join(vars.link ?? "");
}

/** Pure. The early price still applies at `now` (through the last day, CDMX). */
export function earlyPriceValid(course: CourseConfig, now: number): boolean {
  return !!course.earlyPriceUntil && now <= endOfCdmxDay(course.earlyPriceUntil);
}

/** Pure. The same-day follow-up text (page link), or null when the config has no copy / no page. */
export function courseSameDayText(course: CourseConfig, name: string, ageMonths: number | null): string | null {
  const group = courseGroupFor(course, ageMonths);
  const tpl = group ? course.copy.sameDayWithGroup : course.copy.sameDayNoAge;
  if (!tpl || !course.landingUrl) return null;
  return fillCourseCopy(tpl, { name, group: group?.label ?? "", link: courseLink(course) });
}

/**
 * Pure. The day-after follow-up text: the group pitch when the age is known
 * (early prices while they apply, then the regular-price copy), else the age
 * question.
 */
export function courseNextDayText(course: CourseConfig, name: string, ageMonths: number | null, now = 0): string {
  const group = courseGroupFor(course, ageMonths);
  const link = courseLink(course);
  if (!group) return fillCourseCopy(course.copy.nextDayNoAge, { name, link });
  const regular = course.earlyPriceUntil !== undefined && !earlyPriceValid(course, now);
  const tpl = regular && course.copy.nextDayWithGroupRegular ? course.copy.nextDayWithGroupRegular : course.copy.nextDayWithGroup;
  return fillCourseCopy(tpl, { name, group: group.label, link });
}

/** Pure. The last-call text, or null after the eve of the first day (or no copy / no start date). */
export function courseLastCallText(course: CourseConfig, name: string, now: number): string | null {
  if (!course.startsOn || !course.copy.lastCall) return null;
  if (now > endOfCdmxDay(course.startsOn) - DAY) return null;
  return fillCourseCopy(course.copy.lastCall, { name, link: courseLink(course) });
}

/**
 * Pure. The early-price reminder text for `now`: "mañana" on the eve of the
 * deadline, "hoy" on the day itself, null on any other day (or no deadline /
 * no copy) — the text names the day, so it never goes on a third day.
 */
export function courseEarlyPriceText(course: CourseConfig, name: string, now: number): string | null {
  if (!course.earlyPriceUntil || !course.copy.earlyPriceReminder) return null;
  const today = cdmxDateStr(now);
  const deadline = course.earlyPriceUntil;
  const eve = cdmxDateStr(endOfCdmxDay(deadline) - DAY);
  const when = today === deadline ? "hoy" : today === eve ? "mañana" : null;
  return when ? fillCourseCopy(course.copy.earlyPriceReminder, { name, when, link: courseLink(course) }) : null;
}

/** Every "$7,970"-style amount in a text, as numbers. */
export function pricesInText(text: string): number[] {
  return [...text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)/g)].map((m) => Number(m[1]!.replace(/,/g, "")));
}

/** Pure. Copy problems in a course config (a price the config does not list, an unknown placeholder,
 *  a template body with a variable or an unlisted price). [] = ok. */
export function courseCopyProblems(course: CourseConfig): string[] {
  const out: string[] = [];
  for (const [key, text] of Object.entries(course.copy)) {
    if (typeof text !== "string") continue;
    for (const p of pricesInText(text)) if (!course.prices.includes(p)) out.push(`${key}: $${p} no está en prices`);
    for (const ph of text.match(/\{[^}]*\}/g) ?? []) {
      if (!["{nombre}", "{grupo}", "{cuando}", "{link}"].includes(ph)) out.push(`${key}: marcador desconocido ${ph}`);
    }
    if (text.includes("{link}") && !course.landingUrl) out.push(`${key}: usa {link} pero no hay landingUrl`);
  }
  for (const [key, t] of Object.entries(course.templates ?? {})) {
    if (!t) continue;
    for (const p of pricesInText(t.body)) if (!course.prices.includes(p)) out.push(`plantilla ${key}: $${p} no está en prices`);
    if (/\{/.test(t.body)) out.push(`plantilla ${key}: el texto no lleva variables`);
  }
  return out;
}

/** Our own course follow-up (so the drip's chat readers never take it for a bot offer). */
export function isCourseCopy(body: string | null | undefined): boolean {
  return /te escribo para seguir con el Curso de|el último día del precio de pronto pago del Curso de|te dejo la página del Curso de|el Curso de \p{L}+ empieza este (?:lunes|martes|miércoles|jueves|viernes|sábado|domingo)/u.test(
    body ?? "",
  );
}

// ---- when ----------------------------------------------------------------------

/**
 * Pure. Stable per-phone offset in whole minutes, 0 … COURSE_SPREAD_MINUTES-1
 * (FNV-1a of the phone string). Spreads a dated batch (early price, last call)
 * over 11:00–15:59 instead of one minute. 0 without a phone.
 */
export function phoneSpreadMinutes(phone: string | null | undefined): number {
  const s = (phone ?? "").trim();
  if (!s) return 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % COURSE_SPREAD_MINUTES;
}

/** Pure. 11:00 CDMX + the phone's offset on the CDMX day of `dayEpoch`. */
function spreadSlot(dayEpoch: number, phone: string | null | undefined): number {
  const p = cdmxParts(dayEpoch);
  return cdmxToEpoch(p.year, p.month, p.day, COURSE_EARLY_REMINDER_HOUR, 0, 0) + phoneSpreadMinutes(phone) * 60;
}

/**
 * Pure. When the same-day follow-up (page link) goes: 2 h after the lead's last
 * message, only if that moment is between 08:00 and 21:00 CDMX — otherwise null
 * (not armed; the day-after one covers that lead). Never before `now`.
 */
export function courseSameDayDue(lastInbound: number, now: number): number | null {
  const due = lastInbound + COURSE_SAME_DAY_AFTER_SECONDS;
  const p = cdmxParts(due);
  const min = p.hour * 60 + p.minute;
  if (min < COURSE_SAME_DAY_FROM_MIN || min >= COURSE_SAME_DAY_UNTIL_MIN) return null;
  return Math.max(due, now);
}

/**
 * Pure. When the day-after follow-up goes: 22 h after the lead's last message,
 * kept inside the 24 h window. If that lands in quiet hours: an evening slot
 * (from 21:00) is pulled back to 20:30 the same day; an early-morning one
 * moves to 08:00. Never before `now`.
 */
export function courseNextDayDue(lastInbound: number, now: number): number {
  let due = lastInbound + COURSE_NEXT_DAY_AFTER_SECONDS;
  const p = cdmxParts(due);
  const min = p.hour * 60 + p.minute;
  if (min >= 21 * 60) due = cdmxToEpoch(p.year, p.month, p.day, 20, 30, 0);
  else if (min < 8 * 60) due = cdmxToEpoch(p.year, p.month, p.day, 8, 0, 0);
  return Math.max(due, now);
}

/**
 * Pure. When the early-price reminder goes: 11:00 CDMX + the phone's offset on
 * the eve of the deadline; once that is past, the same slot on the deadline
 * day; null after that (or when the course has no early price).
 */
export function courseEarlyReminderDue(course: CourseConfig, now: number, phone?: string | null): number | null {
  if (!course.earlyPriceUntil || !course.copy.earlyPriceReminder) return null;
  const onDay = spreadSlot(endOfCdmxDay(course.earlyPriceUntil), phone);
  const onEve = onDay - DAY;
  if (now <= onEve) return onEve;
  if (now <= onDay) return onDay;
  return null;
}

/**
 * Pure. When the last call goes: COURSE_LAST_CALL_DAYS_BEFORE days before
 * `startsOn`, 11:00 CDMX + the phone's offset; null once that moment has
 * passed (or no start date / no copy).
 */
export function courseLastCallDue(course: CourseConfig, now: number, phone?: string | null): number | null {
  if (!course.startsOn || !course.copy.lastCall) return null;
  const due = spreadSlot(endOfCdmxDay(course.startsOn) - COURSE_LAST_CALL_DAYS_BEFORE * DAY, phone);
  return now <= due ? due : null;
}

export interface CourseRow {
  kind: CourseKind;
  dueAt: number;
}

/**
 * Pure. The course follow-ups to arm after a bot reply, each at most once
 * (never a kind already sent):
 *  - same day (page link) 2 h after the last message, 08:00–21:00 only;
 *  - the day after, unless it would land within COURSE_MIN_GAP_SECONDS of a
 *    dated one (the dated one asks for the same thing and carries the date);
 *  - the early-price reminder and the last call on their dates.
 * A deferral ("lo pienso y te aviso") drops the two chat-timed ones; nothing
 * is armed past the course's last day.
 */
export function courseFollowupPlan(input: {
  course: CourseConfig;
  lastInbound: number;
  now: number;
  /** The lead deferred ("lo pienso y te aviso", "la próxima semana"). */
  deferred: boolean;
  /** Course kinds already sent to this lead. */
  sent: readonly string[];
  /** The lead's phone (the per-phone offset of the dated rows). */
  phone?: string;
}): CourseRow[] {
  const { course, now } = input;
  const end = endOfCdmxDay(course.endsOn);
  const has = (k: CourseKind) => input.sent.includes(k);
  const rows: CourseRow[] = [];
  const early = has("course_early_price") ? null : courseEarlyReminderDue(course, now, input.phone);
  const last = has("course_last_call") ? null : courseLastCallDue(course, now, input.phone);
  if (!input.deferred && !has("course_same_day")) {
    const due = courseSameDayDue(input.lastInbound, now);
    if (due !== null && due <= end) rows.push({ kind: "course_same_day", dueAt: due });
  }
  if (!input.deferred && !has("course_next_day")) {
    const due = courseNextDayDue(input.lastInbound, now);
    const clash = [early, last].some((d) => d !== null && Math.abs(d - due) < COURSE_MIN_GAP_SECONDS);
    if (due <= end && !clash) rows.push({ kind: "course_next_day", dueAt: due });
  }
  if (early !== null) rows.push({ kind: "course_early_price", dueAt: early });
  if (last !== null) rows.push({ kind: "course_last_call", dueAt: last });
  return rows.sort((a, b) => a.dueAt - b.dueAt);
}

// ---- send-time decision ---------------------------------------------------------

export type CourseStopReason =
  | "off_track"
  | "deferred"
  | "past_deadline"
  | "too_soon"
  | "already_said"
  | "link_sent"
  | "started"
  | "no_copy";

export type CourseSendVerdict =
  | { act: "send"; text: string }
  | { act: "wait"; retryAt: number }
  | { act: "stop"; reason: CourseStopReason };

/** Pure. One of our messages in the chat already carries the course page. */
export function courseLinkSent(course: CourseConfig, recent: readonly CourseMessage[]): boolean {
  const page = (course.landingUrl ?? "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!page) return false;
  return recent.some((m) => m.direction !== "in" && (m.body ?? "").includes(page));
}

/**
 * Pure. What a due course row does, once the contact-state and chat stops
 * (cron/course-followups.ts, the follow-up gate's) let it through.
 */
export function courseSendDecision(input: {
  kind: CourseKind;
  track: CourseTrack | null;
  name: string;
  recent: readonly CourseMessage[];
  now: number;
  /** The lead deferred (soft or dated) since our last offer. */
  deferred: boolean;
  /** When the last other course follow-up was sent, if one was. */
  lastCourseSendTs: number | null;
  lastInbound: number | null;
}): CourseSendVerdict {
  const { track, now } = input;
  if (!track) return { act: "stop", reason: "off_track" };
  const tooSoon = input.lastCourseSendTs !== null && now - input.lastCourseSendTs < COURSE_MIN_GAP_SECONDS;
  const liveChat = input.lastInbound !== null && now - input.lastInbound < COURSE_LIVE_CHAT_SECONDS;
  if (input.kind === "course_same_day") {
    if (tooSoon) return { act: "stop", reason: "too_soon" };
    if (input.deferred) return { act: "stop", reason: "deferred" };
    // The bot (or a person) already sent the page in this chat.
    if (courseLinkSent(track.course, input.recent)) return { act: "stop", reason: "link_sent" };
    const text = courseSameDayText(track.course, input.name, track.ageMonths);
    return text ? { act: "send", text } : { act: "stop", reason: "no_copy" };
  }
  if (input.kind === "course_next_day") {
    if (tooSoon) return { act: "stop", reason: "too_soon" };
    if (input.deferred) return { act: "stop", reason: "deferred" };
    return { act: "send", text: courseNextDayText(track.course, input.name, track.ageMonths, now) };
  }
  if (input.kind === "course_last_call") {
    const text = courseLastCallText(track.course, input.name, now);
    if (!text) return { act: "stop", reason: "started" };
    if (tooSoon) return { act: "wait", retryAt: input.lastCourseSendTs! + COURSE_MIN_GAP_SECONDS };
    if (liveChat) return { act: "wait", retryAt: input.lastInbound! + COURSE_LIVE_CHAT_SECONDS };
    return { act: "send", text };
  }
  const text = courseEarlyPriceText(track.course, input.name, now);
  if (!text) return { act: "stop", reason: "past_deadline" };
  // The reminder carries a date: it waits out the gap (and is re-read then).
  if (tooSoon) return { act: "wait", retryAt: input.lastCourseSendTs! + COURSE_MIN_GAP_SECONDS };
  // A person or the bot already told them the deadline in the last day (our own
  // course follow-up does not count — the gap above spaces those).
  const said = input.recent.some(
    (m) =>
      m.direction !== "in" &&
      now - m.ts < DAY &&
      !isCourseCopy(m.body) &&
      /pronto pago|15 de diciembre/i.test(m.body ?? ""),
  );
  if (said) return { act: "stop", reason: "already_said" };
  // A live chat: never talk over it; try again shortly (the text is re-checked then).
  if (liveChat) return { act: "wait", retryAt: input.lastInbound! + COURSE_LIVE_CHAT_SECONDS };
  return { act: "send", text };
}

// ---- closed window: the template fallback ----------------------------------------

export type CourseTemplateChoice =
  | { key: CourseTemplateKey; name: string }
  | { none: "free_form_only" | "no_template" | "template_cap" | "template_repeat" };

/**
 * Pure. The template a course row falls back to when the 24 h window is
 * closed: next_day → `info` while the early price applies, `dates` after;
 * early_price → `earlyPrice`; last_call → `dates`; same_day → none (free-form
 * only). Never a template this lead already got, never more than
 * COURSE_MAX_TEMPLATES_PER_LEAD of them.
 */
export function courseTemplateChoice(input: {
  kind: CourseKind;
  course: CourseConfig;
  now: number;
  /** Template keys already sent to this lead (kv). */
  sentTemplates: readonly string[];
}): CourseTemplateChoice {
  const { kind, course } = input;
  let key: CourseTemplateKey;
  if (kind === "course_same_day") return { none: "free_form_only" };
  if (kind === "course_next_day") key = earlyPriceValid(course, input.now) ? "info" : "dates";
  else if (kind === "course_early_price") key = "earlyPrice";
  else key = "dates";
  const tpl = course.templates?.[key];
  if (!tpl) return { none: "no_template" };
  if (input.sentTemplates.includes(key)) return { none: "template_repeat" };
  if (input.sentTemplates.length >= COURSE_MAX_TEMPLATES_PER_LEAD) return { none: "template_cap" };
  return { key, name: tpl.name };
}

export type CourseClosedWindowVerdict =
  | { act: "template"; key: CourseTemplateKey; name: string }
  | { act: "stop"; reason: "window_closed" | "template_cap" | "template_pending" | "template_unavailable" };

/**
 * Pure. A course row whose free-form send found the window closed: the
 * template from courseTemplateChoice, ONLY when Meta's catalog shows it
 * APPROVED; otherwise the row closes softly (no error, no retry).
 */
export function courseClosedWindowVerdict(input: {
  choice: CourseTemplateChoice;
  /** kv `course_templates` (missing = on). */
  templatesOn: boolean;
  /** The template's status in Meta's catalog ("APPROVED", "PENDING"…), null when it is not there. */
  status: string | null;
  /** The catalog could be read. */
  catalogOk: boolean;
}): CourseClosedWindowVerdict {
  const { choice } = input;
  if (!input.templatesOn || "none" in choice) {
    const capped = "none" in choice && (choice.none === "template_cap" || choice.none === "template_repeat");
    return { act: "stop", reason: input.templatesOn && capped ? "template_cap" : "window_closed" };
  }
  if (!input.catalogOk) return { act: "stop", reason: "template_unavailable" };
  if (input.status !== "APPROVED") return { act: "stop", reason: "template_pending" };
  return { act: "template", key: choice.key, name: choice.name };
}

/** Pure. 09:00 CDMX of the CDMX day after `now`. */
export function nextCdmx9am(now: number): number {
  const p = cdmxParts(now + DAY);
  return cdmxToEpoch(p.year, p.month, p.day, 9, 0, 0);
}

/**
 * Pure. May a course template go at `now`, with `sentThisTick` already gone in
 * this cron tick? Only 09:00–20:30 CDMX (before: 09:00 today; after: 09:00
 * tomorrow) and at most COURSE_TEMPLATES_PER_TICK per tick (the rest +5 min).
 * The per-day cap is an atomic kv counter (courseTemplateDayKey).
 */
export function courseTemplateTiming(now: number, sentThisTick: number): { ok: true } | { ok: false; retryAt: number; why: "hours" | "tick" } {
  const p = cdmxParts(now);
  const min = p.hour * 60 + p.minute;
  if (min < COURSE_TEMPLATE_FROM_MIN) return { ok: false, why: "hours", retryAt: cdmxToEpoch(p.year, p.month, p.day, 9, 0, 0) };
  if (min >= COURSE_TEMPLATE_UNTIL_MIN) return { ok: false, why: "hours", retryAt: nextCdmx9am(now) };
  if (sentThisTick >= COURSE_TEMPLATES_PER_TICK) return { ok: false, why: "tick", retryAt: now + COURSE_TICK_DEFER_SECONDS };
  return { ok: true };
}

/** kv counter of course templates sent on a CDMX day. */
export function courseTemplateDayKey(now: number): string {
  return `course_tpl_day:${cdmxDateStr(now)}`;
}

/** kv list of the course template keys a lead already got. */
export function courseTemplatesSentKey(course: CourseConfig, phone: string): string {
  return `course_tpl_sent:${course.key}:${phone}`;
}

/** Pure. The kv list → template keys (garbage ⇒ []). */
export function parseSentTemplates(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

// ---- the claims check ------------------------------------------------------------

/** A reply that is about the regular free trial, not the course. */
/** The full-course bonus: a free month of regular classes. */
const BONUS_MONTH_RE = /\bmes(?:es)?\s+(?:gratis\s+)?de\s+clases(?:\s+(?:gratis|gratuitas?))?\b/gi;
const TRIAL_TALK_RE = /\bclases?\s+(?:de\s+)?(?:prueba|muestra|gratis|gratuitas?)\b|\bd[ií]a\s+(?:gratis|gratuito)\b/i;

/**
 * Pure. Skip the class-grid claims check for this outgoing text? Yes for a
 * lead of a live course campaign (its dates and hours are not on the grid:
 * "9 am a 2 pm" was parked or rewritten 169 times, Dec 5–8), unless the text
 * itself talks about a trial class / free day (the chat moved to the regular
 * classes, where the grid is the truth again).
 */
export function skipClaimsForCourse(
  campaignName: string | null | undefined,
  text: string,
  now: number,
  courses: readonly CourseConfig[] = shippedCourses(),
): boolean {
  // The course's own bonus ("un mes de clases gratis") is not trial talk
  // (2026-12-08: it kept the standard price reply under the grid check).
  const body = (text ?? "").replace(BONUS_MONTH_RE, " ");
  return activeCourseFor(campaignName, now, courses) !== null && !TRIAL_TALK_RE.test(body);
}

/** Pure. A lead of a live course campaign (no schedule image, no trial-first enrol block). */
export function isCourseLead(
  campaignName: string | null | undefined,
  now: number,
  courses: readonly CourseConfig[] = shippedCourses(),
): boolean {
  return activeCourseFor(campaignName, now, courses) !== null;
}

/** Pure. "2026-12-07T11:00" (CDMX wall clock, offset ignored) → epoch seconds; null if unparseable. */
export function cdmxIsoEpoch(iso: string | null | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso ?? "");
  if (!m) return null;
  return cdmxToEpoch(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), 0);
}

// ---- the brain's per-turn line ----------------------------------------------------

/**
 * Pure. The <curso> block for a lead on the course track: sell the course;
 * the free trial and adult classes only if the parent asks. Facts stay in the
 * campaign's info (campaign_info); this block carries the rules the code also
 * enforces (minimum age) and, from the course config only (2026-12-08), the
 * page link and when to send it, the sibling discount, the interest-free
 * months and how a sign-up closes (a person, or the page when it can charge).
 */
export function courseContextLines(track: CourseTrack): string[] {
  const c = track.course;
  const years = Math.round(c.minAgeMonths / 12);
  const lines = [
    "<curso>",
    `Este lead llegó por la campaña del ${c.name}, un curso PAGADO para niños desde ${years} años (los datos están en <campaign_info>). Tu meta es inscribir al niño en el curso.`,
    "- NO ofrezcas clase de prueba, día gratis ni clases de adultos. Solo si el papá o la mamá lo pide, contéstale sobre eso.",
    `- Menores de ${years} años no entran al curso: ofrece Baby Fight Club.`,
  ];
  const link = courseLink(c);
  if (link) {
    lines.push(
      `- Página del curso (fotos, videos, fechas, lo que incluye y todos los precios): ${link} — mándala tal cual, completa. Mándala: la primera vez que le des precios; cuando pida fotos, videos, más información o algo para enseñar o compartir en casa; y cuando quiera apartar o inscribirse. No la repitas en cada mensaje.`,
    );
  }
  if (c.siblingPct) {
    const keep = 100 - c.siblingPct;
    lines.push(
      `- Hermanos: si inscribe a 2 o más hijos de la misma familia, cada uno tiene ${c.siblingPct}% de descuento, además del pronto pago. Si menciona 2 o más hijos, díselo aunque no lo pregunte. Haz la cuenta solo si te la pide: precio por niño × ${keep} / 100, por cada niño.`,
    );
  }
  if (c.msiMonths) {
    lines.push(
      `- Hay ${c.msiMonths} meses sin intereses con tarjeta de crédito para las primeras familias y son limitados. Nunca digas cuántos quedan.`,
    );
  }
  const page = link ? "mándale la página" : "confírmale lo que elige";
  lines.push(
    c.payOnline
      ? `- Cierre: cuando quiera inscribirse, apartar o pagar, ${page} y dile que ahí puede apartar y pagar en línea; si prefiere, una persona del equipo le ayuda por aquí.`
      : `- Cierre: cuando quiera inscribirse, apartar o pagar, ${page} y dile que una persona del equipo le escribe en unos minutos con el link de pago (esa frase le pasa el chat al equipo; pon escalation_reason "inscripción ${c.name}"). No pidas datos de pago ni prometas un precio distinto al de <campaign_info>.`,
  );
  lines.push("</curso>");
  return lines;
}
