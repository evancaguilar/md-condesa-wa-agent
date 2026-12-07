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
//   - the course's own follow-ups: one the day after the lead's last message,
//     one on the eve of the early-price deadline — free-form only (never a
//     template), so only to a lead who wrote to us inside the WhatsApp window;
//   - their copy, from the owner's text in client.mjs.
// The free-trial drip stops on the course track (cron/followup-gate.ts stop
// `course_lead`); the I/O lives in cron/course-followups.ts.
// kv kill switch `course_followups` (missing = on, "0" = off).

import type { CourseConfig, CourseGroup } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import type { Contact } from "../types.js";
import { cdmxDateStr, cdmxParts, cdmxToEpoch, DAY } from "../cron/time.js";
import { childAgeMonthsFromText } from "./age-band.js";
import { adultSelfSignal, botAskedAge, programSignalFromText } from "./program-signal.js";

const HOUR = 3600;

/** kv kill switch (services/switches.ts). */
export const COURSE_FOLLOWUPS_KEY = "course_followups";

/** The course follow-up kinds, in send order. */
export const COURSE_KINDS = ["course_next_day", "course_early_price"] as const;
export type CourseKind = (typeof COURSE_KINDS)[number];

export function isCourseKind(kind: string): kind is CourseKind {
  return (COURSE_KINDS as readonly string[]).includes(kind);
}

/** The day-after follow-up goes this long after the lead's last message (inside the 24 h window). */
export const COURSE_NEXT_DAY_AFTER_SECONDS = 22 * HOUR;
/** Two course follow-ups are never closer than this. */
export const COURSE_MIN_GAP_SECONDS = 20 * HOUR;
/** The early-price reminder goes at this CDMX hour. */
export const COURSE_EARLY_REMINDER_HOUR = 11;
/** A lead who wrote this recently is in a live chat: the reminder waits. */
export const COURSE_LIVE_CHAT_SECONDS = 2 * HOUR;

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

/** Pure. Fills {nombre} / {grupo} / {cuando}. */
export function fillCourseCopy(tpl: string, vars: { name?: string; group?: string; when?: string }): string {
  return tpl
    .split("{nombre}")
    .join(vars.name ? ` ${vars.name}` : "")
    .split("{grupo}")
    .join(vars.group ?? "")
    .split("{cuando}")
    .join(vars.when ?? "");
}

/** Pure. The day-after follow-up text: the group pitch when the age is known, else the age question. */
export function courseNextDayText(course: CourseConfig, name: string, ageMonths: number | null): string {
  const group = courseGroupFor(course, ageMonths);
  return group
    ? fillCourseCopy(course.copy.nextDayWithGroup, { name, group: group.label })
    : fillCourseCopy(course.copy.nextDayNoAge, { name });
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
  return when ? fillCourseCopy(course.copy.earlyPriceReminder, { name, when }) : null;
}

/** Every "$7,970"-style amount in a text, as numbers. */
export function pricesInText(text: string): number[] {
  return [...text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)/g)].map((m) => Number(m[1]!.replace(/,/g, "")));
}

/** Pure. Copy problems in a course config (a price the config does not list, an unknown placeholder). [] = ok. */
export function courseCopyProblems(course: CourseConfig): string[] {
  const out: string[] = [];
  for (const [key, text] of Object.entries(course.copy)) {
    if (typeof text !== "string") continue;
    for (const p of pricesInText(text)) if (!course.prices.includes(p)) out.push(`${key}: $${p} no está en prices`);
    for (const ph of text.match(/\{[^}]*\}/g) ?? []) {
      if (!["{nombre}", "{grupo}", "{cuando}"].includes(ph)) out.push(`${key}: marcador desconocido ${ph}`);
    }
  }
  return out;
}

/** Our own course follow-up (so the drip's chat readers never take it for a bot offer). */
export function isCourseCopy(body: string | null | undefined): boolean {
  return /te escribo para seguir con el Curso de|el último día del precio de pronto pago del Curso de/.test(body ?? "");
}

// ---- when ----------------------------------------------------------------------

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
 * Pure. When the early-price reminder goes: 11:00 CDMX on the eve of the
 * deadline; once that is past, 11:00 on the deadline day; null after that (or
 * when the course has no early price).
 */
export function courseEarlyReminderDue(course: CourseConfig, now: number): number | null {
  if (!course.earlyPriceUntil || !course.copy.earlyPriceReminder) return null;
  const end = endOfCdmxDay(course.earlyPriceUntil);
  const deadline = cdmxParts(end);
  const onDay = cdmxToEpoch(deadline.year, deadline.month, deadline.day, COURSE_EARLY_REMINDER_HOUR, 0, 0);
  const onEve = onDay - DAY;
  if (now <= onEve) return onEve;
  if (now <= onDay) return onDay;
  return null;
}

export interface CourseRow {
  kind: CourseKind;
  dueAt: number;
}

/**
 * Pure. The course follow-ups to arm after a bot reply: the day-after one
 * (unless the lead deferred, or it was already sent) and the early-price
 * reminder (unless sent). When both would land within COURSE_MIN_GAP_SECONDS
 * only the reminder is kept — it asks for the same thing and carries the date.
 * A day-after follow-up past the course's last day is not armed.
 */
export function courseFollowupPlan(input: {
  course: CourseConfig;
  lastInbound: number;
  now: number;
  /** The lead deferred ("lo pienso y te aviso", "la próxima semana"). */
  deferred: boolean;
  /** Course kinds already sent to this lead. */
  sent: readonly string[];
}): CourseRow[] {
  const { course, now } = input;
  const rows: CourseRow[] = [];
  const early = input.sent.includes("course_early_price") ? null : courseEarlyReminderDue(course, now);
  if (!input.deferred && !input.sent.includes("course_next_day")) {
    const due = courseNextDayDue(input.lastInbound, now);
    const clash = early !== null && Math.abs(early - due) < COURSE_MIN_GAP_SECONDS;
    if (due <= endOfCdmxDay(course.endsOn) && !clash) rows.push({ kind: "course_next_day", dueAt: due });
  }
  if (early !== null) rows.push({ kind: "course_early_price", dueAt: early });
  return rows;
}

// ---- send-time decision ---------------------------------------------------------

export type CourseSendVerdict =
  | { act: "send"; text: string }
  | { act: "wait"; retryAt: number }
  | { act: "stop"; reason: "off_track" | "deferred" | "past_deadline" | "too_soon" | "already_said" };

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
  /** When the other course follow-up was sent, if it was. */
  lastCourseSendTs: number | null;
  lastInbound: number | null;
}): CourseSendVerdict {
  const { track, now } = input;
  if (!track) return { act: "stop", reason: "off_track" };
  const tooSoon = input.lastCourseSendTs !== null && now - input.lastCourseSendTs < COURSE_MIN_GAP_SECONDS;
  if (input.kind === "course_next_day") {
    if (tooSoon) return { act: "stop", reason: "too_soon" };
    if (input.deferred) return { act: "stop", reason: "deferred" };
    return { act: "send", text: courseNextDayText(track.course, input.name, track.ageMonths) };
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
  if (input.lastInbound !== null && now - input.lastInbound < COURSE_LIVE_CHAT_SECONDS) {
    return { act: "wait", retryAt: input.lastInbound + COURSE_LIVE_CHAT_SECONDS };
  }
  return { act: "send", text };
}

// ---- the brain's per-turn line ----------------------------------------------------

/**
 * Pure. The <curso> block for a lead on the course track: sell the course;
 * the free trial and adult classes only if the parent asks. Facts stay in the
 * campaign's info (campaign_info) — this block carries only the rule and the
 * minimum age, which the code also enforces.
 */
export function courseContextLines(track: CourseTrack): string[] {
  const c = track.course;
  const years = Math.round(c.minAgeMonths / 12);
  return [
    "<curso>",
    `Este lead llegó por la campaña del ${c.name}, un curso PAGADO para niños desde ${years} años (los datos están en <campaign_info>). Tu meta es inscribir al niño en el curso.`,
    "- NO ofrezcas clase de prueba, día gratis ni clases de adultos. Solo si el papá o la mamá lo pide, contéstale sobre eso.",
    `- Menores de ${years} años no entran al curso: ofrece Baby Fight Club.`,
    "</curso>",
  ];
}
