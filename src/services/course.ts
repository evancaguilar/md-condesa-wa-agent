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
//
// Free day (2026-12-08, Evan; config `freeDay`, kv switch `course_free_day`):
// a hesitant course lead may come one free day to the REGULAR classes for the
// child's age, through `freeDay.lastDay`; after that, until the course starts,
// the first hour of the first day is free (a person confirms, no booking). With
// a free day live, a trial ask keeps the lead ON the course track; book_trial
// after the cutoff is refused (freeDayBookingError); the residents-only rule
// does not apply to that free day; the day-after follow-up carries the offer
// once prices were given; chat-timed course steps stop while a free day is
// booked (stop `free_day_booked`); the post-class touch points to the course
// (coursePostClassText). Switch off or no `freeDay` ⇒ exactly the old behavior.
//
// Trial first (2026-12-11, Evan: "only include price if they explicitly ask.
// otherwise the goal is free trial class"; kv switch `course_trial_first`,
// missing = on, "0" = off; only with the free day on). While the free day is
// bookable (`free_day` phase) and the lead has none booked / taken, the goal of
// the chat is the free regular class: the <curso> block invites to it once the
// age is known and gives prices (with the page) only when the parent asks
// (courseTrialFirstLines); a course price in a reply nobody asked for gets ONE
// rewrite (coursePriceBackstop, wired in brain/claude.ts); the same-day
// follow-up is the free-class invitation and the next-day one the course page
// (courseSendDecision; stop `free_day_offered` when we already offered it).
// Every other phase, the switch off or no `freeDay` ⇒ the behavior above.

import type { CourseConfig, CourseGroup, CourseTemplateKey } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import type { ClassClaim } from "../brain/schedule-claims.js";
import type { Contact } from "../types.js";
import { cdmxDateStr, cdmxParts, cdmxToEpoch, DAY } from "../cron/time.js";
import { isQuietHour, shiftOutOfQuiet } from "../cron/quiet.js";
import { childAgeMonthsFromText } from "./age-band.js";
import { adultSelfSignal, botAskedAge, programSignalFromText } from "./program-signal.js";
import { detectDecline, detectDeferral } from "../pipeline/decline.js";
import { normalizeText } from "../pipeline/campaigns.js";

const HOUR = 3600;

/** kv kill switch (services/switches.ts). */
export const COURSE_FOLLOWUPS_KEY = "course_followups";
/** kv kill switch for the closed-window template fallback (missing = on, "0" = off). */
export const COURSE_TEMPLATES_KEY = "course_templates";
/** kv kill switch of the free day for course leads (missing = on, "0" = off). */
export const COURSE_FREE_DAY_KEY = "course_free_day";
/** kv kill switch of "trial first" for course leads (missing = on, "0" = off; needs the free day on). */
export const COURSE_TRIAL_FIRST_KEY = "course_trial_first";

/** kv kill switch of the presale for course leads (missing = on, "0" = off). */
export const COURSE_PRESALE_KEY = "course_presale";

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
/** A soft deferral ("lo consulto con mi esposo", "mañana te aviso") holds the next course step this long (2026-12-15). */
export const COURSE_DEFERRAL_HOLD_SECONDS = 20 * HOUR;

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

// ---- the free day (2026-12-08) -----------------------------------------------------

/**
 * Which free-day offer applies now: `free_day` (one free day in the regular
 * classes, through `freeDay.lastDay`), `first_hour` (after that, until the
 * first-hour window ends: the course's first hour is free), or null (no
 * `freeDay` in config, or past both).
 */
export type CourseFreeDayPhase = "free_day" | "first_hour";

/** "HH:mm" → minutes. */
function hhmmMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number) as [number, number];
  return h * 60 + (m || 0);
}

/** "YYYY-MM-DD" + "HH:mm" (CDMX wall clock) → epoch seconds. */
function cdmxAt(date: string, time: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  return cdmxToEpoch(y, m, d, hh, mm || 0, 0);
}

/** Pure. The free-day phase of a course at `now` (see CourseFreeDayPhase). */
export function courseFreeDayPhase(course: CourseConfig, now: number): CourseFreeDayPhase | null {
  const f = course.freeDay;
  if (!f) return null;
  if (now <= endOfCdmxDay(f.lastDay)) return "free_day";
  if (f.firstHourFree && now < cdmxAt(f.firstHourFree.date, f.firstHourFree.until)) return "first_hour";
  return null;
}

const WEEKDAYS_ES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MONTHS_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** Pure. "2026-12-19" → "sábado 19 de diciembre". */
export function spanishDateLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const wd = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  return `${WEEKDAYS_ES[wd]} ${d} de ${MONTHS_ES[m - 1]}`;
}

/** Pure. "09:00" → "9:00 am", "14:00" → "2:00 pm". */
export function spanishClock(t: string): string {
  const min = hhmmMinutes(t);
  const h = Math.floor(min / 60);
  const mm = String(min % 60).padStart(2, "0");
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${mm} ${h < 12 ? "am" : "pm"}`;
}

// ---- the presale (2026-12-19) --------------------------------------------------------
//
// Evan, 2026-12-19 (the bot offered a course lead a free regular class on the
// Monday the course starts): from `presale.from` on, a course lead gets no
// free class of any kind. Through `presale.until` the offer is the presale
// price (`pct` off the regular one), "quedan N lugares" and the first-day
// guarantee; from the next day, the regular price and the same guarantee.
//
// Same day, afternoon (the blast's «Día gratis el lunes»): ONE exception,
// config `presale.freeTrialDay`. Until its date + hour, a parent who ASKS to
// try first may bring the child that day for a free trial day of the course,
// only if a place is left: a person confirms, nothing is booked, and enrolling
// after it is the regular price. The bot never offers it on its own.

/** `live` = the presale price applies; `over` = it ended (regular price, still no free class). */
export type CoursePresalePhase = "live" | "over";

/** Pure. The presale phase of a course at `now`; null = no presale in config, or before it starts. */
export function coursePresalePhase(course: CourseConfig, now: number): CoursePresalePhase | null {
  const p = course.presale;
  if (!p || now < cdmxAt(p.from, "00:00")) return null;
  return now <= endOfCdmxDay(p.until) ? "live" : "over";
}

/**
 * Pure. The presale's free trial day, while a parent can still ask for it
 * (Evan, 2026-12-19 afternoon: the blast tells course leads they can reserve
 * with the presale price OR come on Monday for a free day if a place is left):
 * config `presale.freeTrialDay`, before its date + hour (CDMX). null = no such
 * key, or that moment passed. The caller decides whether the presale applies
 * (courseTrack sets it only with a presale phase).
 */
export function coursePresaleFreeTrialDay(course: CourseConfig, now: number): { date: string; from: string } | null {
  const f = course.presale?.freeTrialDay;
  if (!f) return null;
  return now < cdmxAt(f.date, f.from) ? f : null;
}

/** The free hours still ahead: the course's own (a person confirms) and the regular-class dates (book_trial). */
export interface CourseTrialSteps {
  hours: { date: string; from: string; until: string }[];
  regular: string[];
}

/**
 * Pure. The free one-hour trial the bot offers after the presale (Evan,
 * 2026-12-21; config `presale.trialSteps`), or null: no such key, before its
 * `from`, or its last course hour already started.
 */
export function coursePresaleTrialSteps(course: CourseConfig, now: number): CourseTrialSteps | null {
  const t = course.presale?.trialSteps;
  if (!t || coursePresalePhase(course, now) !== "over" || now < cdmxAt(t.from, "00:00")) return null;
  const hours = t.hours.filter((h) => now < cdmxAt(h.date, h.from));
  if (!hours.length) return null;
  const today = cdmxDateStr(now);
  return { hours, regular: t.regular.filter((d) => d >= today) };
}

/** Pure. The escalation_reason of a free course hour ("hora gratis miércoles 23 de diciembre Curso de Invierno"). */
export function courseTrialHourReason(course: CourseConfig, hour: { date: string }): string {
  return `hora gratis ${spanishDateLabel(hour.date)} ${course.name}`;
}

/** Pure. "lunes" for "2026-12-21". */
function spanishWeekday(date: string): string {
  return spanishDateLabel(date).split(" ")[0]!;
}

/** Pure. The escalation_reason of a free-trial-day ask ("día gratis lunes Curso de Invierno"). */
export function coursePresaleFreeTrialReason(course: CourseConfig, day: { date: string }): string {
  return `día gratis ${spanishWeekday(day.date)} ${course.name}`;
}

/** Pure. A regular price with the presale discount (whole pesos). */
export function presalePrice(regular: number, pct: number): number {
  return Math.round((regular * (100 - pct)) / 100);
}

/** Pure. Every presale price of a course (same order as `regular`: full, week, day × long, short); [] without a presale. */
export function coursePresalePrices(course: CourseConfig): number[] {
  const p = course.presale;
  if (!p) return [];
  return (["full", "week", "day"] as const).flatMap((k) => [presalePrice(p.regular[k].long, p.pct), presalePrice(p.regular[k].short, p.pct)]);
}

/** kv counter: children paid on the course page while the presale is live (cron/course-followups.ts recordCoursePaid). */
export function coursePresaleSoldKey(courseKey: string): string {
  return `course_presale_sold:${courseKey}`;
}

/** Pure. A kv counter value → a whole number ≥ 0 (missing / garbage = 0). */
export function parsePresaleSold(raw: string | null | undefined): number {
  const n = Math.floor(Number(raw ?? ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Pure. The places the bot may name: `presale.seatsLeft` minus the children
 * paid since the presale started. null = say no number (no `seatsLeft` in
 * config, or the count reached zero: the bot never says a made-up number and
 * never says the course is full on its own).
 */
export function presaleSeatsLeft(course: CourseConfig, sold = 0): number | null {
  const start = course.presale?.seatsLeft;
  if (!start) return null;
  const left = start - Math.max(0, Math.floor(sold));
  return left >= 1 ? left : null;
}

/** Pure. "quedan 4 lugares" / "queda 1 lugar". */
export function seatsPhrase(n: number): string {
  return n === 1 ? "queda 1 lugar" : `quedan ${n} lugares`;
}

/** One of OUR messages already told this lead about the presale. */
export function coursePresaleSaid(recent: readonly CourseMessage[]): boolean {
  return recent.some((m) => m.direction !== "in" && /\bpreventa\b/i.test(m.body ?? ""));
}

/** Pure. The presale follow-up text (`copy.presale`), or null without the copy. `sold` = children paid since the presale started. */
export function coursePresaleText(course: CourseConfig, name: string, sold = 0): string | null {
  const tpl = course.copy.presale;
  if (!tpl) return null;
  const left = presaleSeatsLeft(course, sold);
  return fillCourseCopy(tpl, { name, link: courseLink(course), seats: left === null ? "" : ` y ${seatsPhrase(left)}` });
}

/**
 * Pure. A book_trial for a course-track lead that the free-day rules refuse,
 * as the tool-result reason for the model; null = allowed (or no free day on
 * this track). `free_day`: the class date must be on or before the last free
 * day. `first_hour`: nothing is booked — the first hour of the course is the
 * offer and a person confirms it.
 */
export function freeDayBookingError(track: CourseTrack | null, trialDate: string): string | null {
  if (track?.presaleTrialSteps && !track.paid) {
    const { hours, regular } = track.presaleTrialSteps;
    if (!track.freeDayUsed && regular.includes(trialDate)) return null;
    const c = track.course;
    const h = hours[0]!;
    const booked = track.freeDayUsed
      ? "this lead already has (or took) a free class; do not book another one. "
      : regular.length
        ? `a free regular class for ${c.name} leads can only be booked on ${regular.map((d) => `${spanishDateLabel(d)} (${d})`).join(", ")}; trial_date ${trialDate} is not one of them. `
        : `there are no free regular classes left for ${c.name} leads. `;
    const hour = track.freeDayUsed
      ? ""
      : `The free hour of the course itself is never booked with this tool: the next one is ${spanishDateLabel(h.date)} from ${spanishClock(h.from)} to ${spanishClock(h.until)}; if the parent wants it, say a person from the team writes to confirm («una persona del equipo te escribe para confirmar» — that phrase hands the chat to the team) and never say the place is reserved. `;
    return `${booked}${hour}End with send_reply.`;
  }
  if (track?.presale && !track.paid) {
    const c = track.course;
    const price =
      track.presale === "live" && c.presale
        ? `the presale price (${c.presale.pct}% off, until ${spanishDateLabel(c.presale.until)})`
        : "the regular price";
    const guarantee = c.firstDayGuarantee
      ? " If they want to try before deciding: the first-day guarantee (after the first day of the course, a child who does not want to continue gets 100% back)."
      : "";
    const day = track.presaleFreeTrialDay;
    if (day) {
      // The one exception (config presale.freeTrialDay): same facts as the <curso> block.
      const after =
        track.presale === "live"
          ? `if they enrol after that day it is the regular price, without the presale discount, so reserving now at ${price}${c.firstDayGuarantee ? " with the first-day guarantee (after the first day of the course, a child who does not want to continue gets 100% back)" : ""} is the safer option`
          : `if they enrol it is the regular price (the presale ended)${c.firstDayGuarantee ? ", and that with the first-day guarantee (after the first day of the course, a child who does not want to continue gets 100% back) they can enrol now without risk" : ""}`;
      return (
        `nothing is booked with book_trial for ${c.name} leads: there are no free classes in the regular schedule for them. Do not book any class and do not call book_trial again for this lead. ` +
        `If the parent asked to try first, or for a free or trial class or day: tell them the child can come on ${spanishDateLabel(day.date)} at ${spanishClock(day.from)} to try the opening hour of the course for free («la primera hora del curso») ONLY if a place is still left («solo si todavía queda lugar»); only that opening hour is free, not the whole day (staying the full day means enrolling), and that a person from the team writes to them to confirm whether there is space («una persona del equipo te escribe para confirmar» — that phrase hands the chat to the team); set escalation_reason "${coursePresaleFreeTrialReason(c, day)}". ` +
        `Do not promise the place: never say that there is or is not a place, and never say «te esperamos» or that it is reserved, booked or confirmed. Say clearly that ${after}. ` +
        "If the parent wants the academy's regular classes instead of the course, say a person from the team writes to them («una persona del equipo te escribe» — that phrase hands the chat to the team). End with send_reply."
      );
    }
    return `there are no free classes for ${c.name} leads any more. Do not book any class and do not call book_trial again for this lead. Invite them to reserve the course place at ${price}.${guarantee} If the parent wants the academy's regular classes instead of the course, say a person from the team writes to them («una persona del equipo te escribe» — that phrase hands the chat to the team). End with send_reply.`;
  }
  if (!track?.freeDay) return null;
  const c = track.course;
  const f = c.freeDay!;
  const last = spanishDateLabel(f.lastDay);
  const firstHour = f.firstHourFree
    ? ` Offer instead the free first hour of the course: ${spanishDateLabel(f.firstHourFree.date)} from ${spanishClock(f.firstHourFree.from)} to ${spanishClock(f.firstHourFree.until)} — tell them to come that day at ${spanishClock(f.firstHourFree.from)}, say a person from the team writes to them to confirm («una persona del equipo te escribe para confirmar» — that phrase hands the chat to the team), and set escalation_reason "primera hora gratis ${c.name}".`
    : "";
  if (track.freeDay === "first_hour") {
    return `the free day in regular classes for ${c.name} leads ended on ${last} (${f.lastDay}). Do not book any class and do not call book_trial again for this lead.${firstHour} End with send_reply.`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trialDate) && trialDate > f.lastDay) {
    return `the free day in regular classes for ${c.name} leads is only until ${last} (${f.lastDay}); trial_date ${trialDate} is after that. Do not book it: offer a day of the child's regular class on or before ${last}, or invite them to reserve the course place on the course page. End with send_reply.`;
  }
  return null;
}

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
 *  it: without a free day the guide answers that with a paid single day; with
 *  the free day live (courseFreeDayPhase) it is answered with the free day, and
 *  no trial ask takes the lead off the course track. */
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
 * Baby Fight Club lead whatever else was said). `keepOnTrialAsk` (a free day
 * is live): a trial ask is answered inside the course track, not an exit.
 */
export function courseExit(
  contact: Pick<Contact, "qualification"> | null,
  recent: readonly CourseMessage[],
  course: CourseConfig,
  opts: { keepOnTrialAsk?: boolean } = {},
): CourseExit | null {
  const age = courseChildAgeMonths(contact, recent);
  if (age !== null && age < course.minAgeMonths) return "under_age";
  for (const m of recent) {
    if (m.direction !== "in") continue;
    const raw = m.body ?? "";
    const n = norm(raw);
    if (!n) continue;
    if (!opts.keepOnTrialAsk && TRIAL_ASK_RE.test(n)) return "asked_trial";
    if (ADULT_ASK_RE.test(n) || adultSelfSignal(raw)) return "asked_adult";
  }
  return null;
}

export interface CourseTrack {
  course: CourseConfig;
  ageMonths: number | null;
  /** The family already paid this course (the site's paid signal, kv `course_paid:<key>:<phone>`). */
  paid?: CoursePaidMarker | null;
  /** Config `freeDay` present and switch `course_free_day` on (a trial ask keeps the track). */
  freeDayOn?: boolean;
  /** The free-day offer live now (courseFreeDayPhase); absent = none at this moment. */
  freeDay?: CourseFreeDayPhase;
  /** This lead already has a free day booked or taken (do not offer another). */
  freeDayUsed?: boolean;
  /** Switch `course_trial_first` on (with the free day on). Mode: courseTrialFirstMode. */
  trialFirst?: boolean;
  /** The presale started (config + switch `course_presale`): no free-day phase and no trial first on this track. */
  presale?: CoursePresalePhase;
  /** Children paid since the presale started (kv coursePresaleSoldKey); absent = 0. */
  presaleSold?: number;
  /** The presale's free trial day can still be asked for (coursePresaleFreeTrialDay); only with `presale`. */
  presaleFreeTrialDay?: { date: string; from: string };
  /** The free hour the bot offers after the presale (coursePresaleTrialSteps). */
  presaleTrialSteps?: CourseTrialSteps;
}

/**
 * Pure. "Trial first" applies to this track now: switch on, the free day
 * bookable (`free_day` phase), no free day booked / taken, not paid.
 */
export function courseTrialFirstMode(track: CourseTrack | null | undefined): boolean {
  return !!track && !!track.trialFirst && track.freeDay === "free_day" && !track.freeDayUsed && !track.paid;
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
  /**
   * Paid-signal markers of this phone (kv `course_paid:<key>:<phone>`, read
   * only while the `course_paid_signal` switch is on). A paid family is on the
   * track of the course it paid for while that course runs, whatever the
   * campaign, the chat exits or the `course_followups` switch say: nothing
   * chases it, and the brain is told it already paid.
   */
  paid?: readonly CoursePaidMarker[];
  /**
   * kv `course_free_day` as read by the caller (missing kv = on). Absent here
   * = OFF: a pure caller that does not pass it gets the pre-free-day behavior.
   */
  freeDayOn?: boolean;
  /** A free day is already booked / taken (copied onto the track). */
  freeDayUsed?: boolean;
  /** kv `course_trial_first` as read by the caller (missing kv = on). Absent here = OFF. Needs freeDayOn. */
  trialFirstOn?: boolean;
  /** kv `course_presale` as read by the caller (missing kv = on). Absent here = OFF. */
  presaleOn?: boolean;
  /** Children paid since the presale started (kv coursePresaleSoldKey). */
  presaleSold?: number;
}): CourseTrack | null {
  const courses = input.courses ?? shippedCourses();
  for (const m of input.paid ?? []) {
    const c = courses.find((x) => x.key === m.courseKey);
    if (c && courseLive(c, input.now)) {
      return { course: c, ageMonths: courseChildAgeMonths(input.contact, input.recent), paid: m };
    }
  }
  if (input.enabled === false) return null;
  const course = activeCourseFor(input.campaignName, input.now, courses);
  if (!course) return null;
  // A free day configured and switched on: a trial ask is answered inside the
  // course track (whatever the phase), so the free-trial drip never takes over.
  const freeDayOn = input.freeDayOn === true && !!course.freeDay;
  // The presale started: a trial ask is answered inside the course track too
  // (with the guarantee), and no free-day phase applies.
  const presale = input.presaleOn === true ? coursePresalePhase(course, input.now) : null;
  if (courseExit(input.contact, input.recent, course, { keepOnTrialAsk: freeDayOn || !!presale })) return null;
  const track: CourseTrack = { course, ageMonths: courseChildAgeMonths(input.contact, input.recent) };
  if (presale) track.presale = presale;
  if (presale && input.presaleSold) track.presaleSold = input.presaleSold;
  const freeTrialDay = presale ? coursePresaleFreeTrialDay(course, input.now) : null;
  if (freeTrialDay) track.presaleFreeTrialDay = freeTrialDay;
  const trialSteps = presale ? coursePresaleTrialSteps(course, input.now) : null;
  if (trialSteps) track.presaleTrialSteps = trialSteps;
  if (freeDayOn) {
    track.freeDayOn = true;
    const phase = presale ? null : courseFreeDayPhase(course, input.now);
    if (phase) track.freeDay = phase;
    if (input.freeDayUsed) track.freeDayUsed = true;
    if (input.trialFirstOn === true && !presale) track.trialFirst = true;
  }
  return track;
}

/** Pure. A free regular class of this course can be booked on this track now (the residents-only rule does not apply to it). */
export function courseFreeClassBookable(track: CourseTrack | null | undefined): boolean {
  return !!track && !track.paid && (track.freeDay === "free_day" || !!track.presaleTrialSteps?.regular.length);
}

/** Pure. One of our messages already gave this lead the course's prices or its page. */
export function coursePricesGiven(course: CourseConfig, recent: readonly CourseMessage[]): boolean {
  if (courseLinkSent(course, recent)) return true;
  return recent.some((m) => m.direction !== "in" && pricesInText(m.body ?? "").some((p) => course.prices.includes(p)));
}

/** The brain turn's view of the course track (prompt.ts courseLines, claude.ts book_trial). */
export interface CourseTurnInput {
  contact: Pick<Contact, "qualification">;
  campaign?: { name: string } | null;
  history?: readonly CourseMessage[];
  nowCdmx: string;
  courseGate?: boolean;
  coursePaid?: readonly CoursePaidMarker[];
  /** kv `course_free_day` (ConvoContext.courseFreeDay): absent = off. */
  courseFreeDay?: boolean;
  /** kv `course_trial_first` (ConvoContext.courseTrialFirst): absent = off. */
  courseTrialFirst?: boolean;
  /** kv `course_presale` (ConvoContext.coursePresale): absent = off. */
  coursePresale?: boolean;
  /** kv coursePresaleSoldKey (ConvoContext.coursePresaleSold): absent = 0. */
  coursePresaleSold?: number;
  /** kv booking_recorded (ConvoContext.recordedBooking): a booking on file. */
  recordedBooking?: unknown;
  /** ConvoContext.offer: stage "attended" = already came to a trial. */
  offer?: { stage?: { stage?: string } };
}

/** Pure. The course track of a brain turn, or null. Same rules as courseTrack. */
export function courseTrackOfTurn(ctx: CourseTurnInput): CourseTrack | null {
  const paid = ctx.coursePaid ?? [];
  if ((ctx.courseGate === false || !ctx.campaign) && !paid.length) return null;
  const now = cdmxIsoEpoch(ctx.nowCdmx);
  if (now === null) return null;
  return courseTrack({
    contact: ctx.contact,
    campaignName: ctx.campaign?.name ?? null,
    recent: ctx.history ?? [],
    now,
    paid,
    ...(ctx.courseGate === false ? { enabled: false } : {}),
    freeDayOn: ctx.courseFreeDay === true,
    freeDayUsed: !!ctx.recordedBooking || ctx.offer?.stage?.stage === "attended",
    trialFirstOn: ctx.courseTrialFirst === true,
    presaleOn: ctx.coursePresale === true,
    ...(ctx.coursePresaleSold ? { presaleSold: ctx.coursePresaleSold } : {}),
  });
}

// ---- trial first: prices only when asked (2026-12-11) ---------------------------------

/**
 * The parent asks about money (normalized text: lowercase, no accents, no
 * punctuation). "Cuánto" alone counts unless it is about time / age / people
 * ("cuánto dura"). A "$" amount in their own words counts too (checked raw).
 */
const PRICE_ASK_RE =
  /\b(?:precios?|costos?|cuesta|cuestan|costaria|costarian|cobran?|inversion|mensualidad(?:es)?|tarifas?|pagos?|pagar|descuentos?|promocion|promo|meses sin intereses|msi|how much|prices?|pricing|costs?|fees?|payment)\b|\bcuanto\b(?!\s+(?:dura|duran|tiempo|tarda|tardan|anos|dias|horas|semanas|ninos|alumnos|personas|minutos|mide|pesa))/;
/** The parent wants to enrol / reserve / pay now (normalized text): prices are part of the close then. */
const ENROL_ASK_RE = /\b(?:inscrib\w*|inscripcion|apart(?:ar|arle|arlo|arla|o|a|e|en|amos)|reserv\w*|enroll?\w*|sign (?:him|her|them) up)\b/;

/** Pure. One of the lead's own messages asks about price / cost / payment. */
export function leadAskedCoursePrice(recent: readonly CourseMessage[]): boolean {
  return recent.some((m) => {
    if (m.direction !== "in") return false;
    const raw = m.body ?? "";
    return /\$\s?\d/.test(raw) || PRICE_ASK_RE.test(norm(raw));
  });
}

/** Pure. One of the lead's own messages wants to enrol, reserve or pay. */
export function leadWantsToEnrol(recent: readonly CourseMessage[]): boolean {
  return recent.some((m) => m.direction === "in" && ENROL_ASK_RE.test(norm(m.body ?? "")));
}

/**
 * Pure. The deterministic backstop of "price only when asked": the course
 * prices a reply to a trial-first course lead states although no message of
 * the lead asked about price (or wants to enrol / pay); [] = nothing to fix
 * (not trial first, no course price in the text, or the parent asked).
 */
export function coursePriceBackstop(ctx: CourseTurnInput, text: string): number[] {
  const track = courseTrackOfTurn(ctx);
  if (!courseTrialFirstMode(track)) return [];
  const prices = [...new Set(pricesInText(text ?? "").filter((p) => track!.course.prices.includes(p)))];
  if (!prices.length) return [];
  const recent = ctx.history ?? [];
  if (leadAskedCoursePrice(recent) || leadWantsToEnrol(recent)) return [];
  return prices;
}

/** Pure. The ops/internal note for a backstop catch (Spanish, for the log). */
export function coursePriceNote(prices: readonly number[]): string {
  return `Precio del curso sin que lo pidieran: ${prices.map((p) => `$${p.toLocaleString("en-US")}`).join(", ")}`;
}

/**
 * Pure. The corrective block for the ONE rewrite of a reply that gave course
 * prices nobody asked for (ConvoContext.claimsCheckInstruction slot, last in
 * the per-turn <context>). Dates from config.
 */
export function coursePriceRetryInstruction(lang: "es" | "en" | string, reply: string, course: CourseConfig): string {
  const q = (reply ?? "").replace(/\s+/g, " ").replace(/[<>«»]/g, "").trim().slice(0, 300);
  const last = course.freeDay ? spanishDateLabel(course.freeDay.lastDay) : "";
  if (lang === "en") {
    return [
      "<revision_precio>",
      `Your previous reply («${q}») was NOT sent: it states prices of the ${course.name} and the parent did not ask about prices. The lead never saw it.`,
      `Write your FULL reply to the lead's last message again WITHOUT any price or peso amount, and invite them to bring the child FREE to a regular class for the child's age: offer the 2 or 3 nearest real classes${last ? ` (no later than ${last})` : ""}, soonest first, and ask which day suits them. If you do not know the child's age yet, ask it. Send the course page only if they asked for photos, videos, more information or to enrol.`,
      "Never mention this correction. End with send_reply.",
      "</revision_precio>",
    ].join("\n");
  }
  return [
    "<revision_precio>",
    `Tu respuesta anterior («${q}») NO se envió: da precios del ${course.name} y el papá o la mamá no preguntó por precios. El lead nunca la vio.`,
    `Escribe de nuevo tu respuesta COMPLETA a su último mensaje SIN ningún precio ni cantidad en pesos, e invítalo a que su hijo o hija venga GRATIS a una clase regular de su edad: ofrece las 2 o 3 clases reales más próximas${last ? ` (a más tardar el ${last})` : ""}, de la más cercana a la más lejana, y pregunta qué día les queda. Si todavía no sabes la edad, pregúntala. Manda la página del curso solo si pidió fotos, videos, más información o inscribirse.`,
    "Nunca menciones esta corrección. Termina con send_reply.",
    "</revision_precio>",
  ].join("\n");
}

/** One of OUR messages offers the free day / a free (trial) class (normalized text). */
const FREE_DAY_OFFER_RE =
  /\bdias? gratis\b|\bdias? gratuitos?\b|\bclases? (?:de )?(?:prueba|muestra)\b|\bclases? (?:regulares? )?(?:gratis|gratuitas?|sin costo)\b|\bprueba gratis\b|\bvenir gratis\b|\bfree (?:day|class|trial)\b|\btrial class\b/;

/**
 * Pure. One of our messages in the chat (bot or staff, our own follow-ups
 * included) already offered the free day / a free class. The course's own
 * bonus ("un mes de clases gratis") does not count.
 */
export function courseFreeDayOffered(recent: readonly CourseMessage[]): boolean {
  return recent.some((m) => m.direction !== "in" && FREE_DAY_OFFER_RE.test(norm((m.body ?? "").replace(BONUS_MONTH_RE, " "))));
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
export function fillCourseCopy(
  tpl: string,
  vars: { name?: string; group?: string; when?: string; link?: string; seats?: string },
): string {
  return tpl
    .split("{lugares}")
    .join(vars.seats ?? "")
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
export function courseNextDayText(
  course: CourseConfig,
  name: string,
  ageMonths: number | null,
  now = 0,
  /** The free-day variant (courseNextDayFreeDay decided it may go). */
  freeDay = false,
): string {
  const group = courseGroupFor(course, ageMonths);
  const link = courseLink(course);
  if (freeDay && course.copy.nextDayFreeDay) return fillCourseCopy(course.copy.nextDayFreeDay, { name, link });
  if (!group) return fillCourseCopy(course.copy.nextDayNoAge, { name, link });
  const regular = course.earlyPriceUntil !== undefined && !earlyPriceValid(course, now);
  const tpl = regular && course.copy.nextDayWithGroupRegular ? course.copy.nextDayWithGroupRegular : course.copy.nextDayWithGroup;
  return fillCourseCopy(tpl, { name, group: group.label, link });
}

/** Pure. Trial first, same day: the free-class invitation (`sameDayTrialFirst`), or null without the copy. */
export function courseSameDayTrialFirstText(course: CourseConfig, name: string): string | null {
  const tpl = course.copy.sameDayTrialFirst;
  return tpl ? fillCourseCopy(tpl, { name, link: courseLink(course) }) : null;
}

/** Pure. Trial first, day after: the course page + the free-class clause (`nextDayTrialFirst`), or null without copy / page. */
export function courseNextDayTrialFirstText(course: CourseConfig, name: string): string | null {
  const tpl = course.copy.nextDayTrialFirst;
  if (!tpl || !course.landingUrl) return null;
  return fillCourseCopy(tpl, { name, link: courseLink(course) });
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
      if (!["{nombre}", "{grupo}", "{cuando}", "{link}", "{lugares}"].includes(ph)) out.push(`${key}: marcador desconocido ${ph}`);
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
  return /te escribo para seguir con el Curso de|el último día del precio de pronto pago del Curso de|te dejo la página del Curso de|antes de inscribirse al Curso de|el Curso de \p{L}+ empieza este (?:lunes|martes|miércoles|jueves|viernes|sábado|domingo)/u.test(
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
 * Pure. The earliest moment the next course step may go after a soft deferral
 * at `deferralTs`: COURSE_DEFERRAL_HOLD_SECONDS later, moved out of the night
 * (before 08:00 → 08:00 that day; from 21:00 → 08:00 the next day).
 */
export function courseSoftHoldUntil(deferralTs: number): number {
  const t = deferralTs + COURSE_DEFERRAL_HOLD_SECONDS;
  const p = cdmxParts(t);
  const min = p.hour * 60 + p.minute;
  if (min < 8 * 60) return cdmxToEpoch(p.year, p.month, p.day, 8, 0, 0);
  if (min >= 21 * 60) return cdmxToEpoch(p.year, p.month, p.day, 8, 0, 0) + DAY;
  return t;
}

/** Pure. 20:30 CDMX on the day of `now`: a dated step held by a soft deferral never waits past it. */
function courseDayLatest(now: number): number {
  const p = cdmxParts(now);
  return cdmxToEpoch(p.year, p.month, p.day, 20, 30, 0);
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
 * A dated deferral ("en enero", "después de las fiestas") drops the two
 * chat-timed ones. A soft one ("lo pienso y te aviso", "lo consulto con mi
 * esposo", "mañana te confirmo"; 2026-12-15) DELAYS instead: no same-day
 * step, the day-after one no sooner than COURSE_DEFERRAL_HOLD_SECONDS after
 * the deferral (courseSoftHoldUntil). Nothing is armed past the course's last day.
 */
export function courseFollowupPlan(input: {
  course: CourseConfig;
  lastInbound: number;
  now: number;
  /** The lead deferred to a later date ("la próxima semana", "en enero"), or any
   *  deferral when `softDeferralTs` is not given (the pre-2026-12-15 callers). */
  deferred: boolean;
  /** A SOFT deferral (no date) at this time: delays the chat-timed steps instead of dropping them. */
  softDeferralTs?: number | null;
  /** Course kinds already sent to this lead. */
  sent: readonly string[];
  /** The lead's phone (the per-phone offset of the dated rows). */
  phone?: string;
  /** The family already paid (CourseTrack.paid): nothing is armed. */
  paid?: boolean;
  /** A free day is booked (upcoming class): only the dated rows are armed. */
  booked?: boolean;
}): CourseRow[] {
  const { course, now } = input;
  if (input.paid) return [];
  const end = endOfCdmxDay(course.endsOn);
  const has = (k: CourseKind) => input.sent.includes(k);
  const rows: CourseRow[] = [];
  const early = has("course_early_price") ? null : courseEarlyReminderDue(course, now, input.phone);
  const last = has("course_last_call") ? null : courseLastCallDue(course, now, input.phone);
  const chatTimed = !input.deferred && !input.booked;
  const soft = input.softDeferralTs ?? null;
  if (chatTimed && soft === null && !has("course_same_day")) {
    const due = courseSameDayDue(input.lastInbound, now);
    if (due !== null && due <= end) rows.push({ kind: "course_same_day", dueAt: due });
  }
  if (chatTimed && !has("course_next_day")) {
    const next = courseNextDayDue(input.lastInbound, now);
    const due = soft === null ? next : Math.max(next, courseSoftHoldUntil(soft));
    const clash = [early, last].some((d) => d !== null && Math.abs(d - due) < COURSE_MIN_GAP_SECONDS);
    if (due <= end && !clash) rows.push({ kind: "course_next_day", dueAt: due });
  }
  if (early !== null) rows.push({ kind: "course_early_price", dueAt: early });
  if (last !== null) rows.push({ kind: "course_last_call", dueAt: last });
  return rows.sort((a, b) => a.dueAt - b.dueAt);
}

// ---- soft deferral, course only (2026-12-15) ----------------------------------------
//
// "Lo voy a consultar con mi esposo", "sí me encantaría, mañana los contacto",
// "te confirmo": the parent is not saying no. For a course lead that DELAYS
// the next step (courseFollowupPlan / courseSendDecision `softDeferralTs`);
// the adult free-trial drip keeps its own rules (pipeline/decline.ts
// detectDeferral, unchanged). These extra phrasings are read only here.

const SOFT_TIME = "(?:manana|al rato|mas tarde|en la noche|en la tarde|hoy en la noche|en un rato|despues|luego|pronto|el fin de semana|en estos dias|en la semana)";
const SOFT_COURTESY = "(?:si|ok|okey|va|sale|claro|perfecto|gracias|muchas gracias|muy bien|de acuerdo|bueno|vale|super|genial|excelente|me encantaria|me interesa|nos interesa|me gusta)";
// Verbs that are a deferral on their own ("te confirmo", "les aviso"). The
// rest ("te comento", "les escribo", "te digo") are also how a parent OPENS a
// message ("te comento, mi hijo tiene 5 años"), so they count only next to a
// time word ("mañana los contacto", "les escribo al rato").
const SOFT_VERB_ALONE = "(?:aviso|avisamos|confirmo|confirmamos)";
const SOFT_VERB = "(?:aviso|avisamos|confirmo|confirmamos|contacto|contactamos|escribo|escribimos|marco|marcamos|busco|buscamos|comento|comentamos|digo|decimos)";
const SOFT_OBJ = "(?:te|les|le|los|las)";
const SOFT_TALK =
  "(?:consulto|consultar|consultarlo|consultarla|platico|platicar|platicarlo|comento|comentar|comentarlo|hablo|hablar|hablarlo|pregunto|preguntar|preguntarle|checo|checar|checarlo|reviso|revisar|revisarlo|pienso|pensar|pensarlo|veo|ver|verlo)";
const SOFT_PARTNER = "(?:esposo|esposa|pareja|marido|mujer|papa|mama|novio|novia|familia)";
const COURSE_SOFT_DEFERRAL_RES: RegExp[] = [
  // The whole clause: "te confirmo", "te confirmo gracias", "sí, mañana te aviso", "les aviso al rato"
  new RegExp(`^(?:${SOFT_COURTESY} )*(?:${SOFT_TIME} )?(?:yo |nosotros )?${SOFT_OBJ} ${SOFT_VERB_ALONE}(?: ${SOFT_TIME})?(?: ${SOFT_COURTESY}| por favor)*$`),
  // With a time word, anywhere in the clause: "lo voy a comentar con él y mañana los contacto", "les escribo al rato"
  new RegExp(`\\b${SOFT_TIME} (?:yo |nosotros )?${SOFT_OBJ} ${SOFT_VERB}\\b`),
  new RegExp(`\\b${SOFT_OBJ} ${SOFT_VERB} ${SOFT_TIME}\\b`),
  // "lo voy a consultar con mi esposo", "tengo que platicarlo con mi pareja", "le pregunto a mi esposo"
  new RegExp(`\\b${SOFT_TALK} (?:con|a) (?:mi|el|la|su) ${SOFT_PARTNER}\\b`),
  // "lo voy a comentar con él", "lo platico con ella y te digo"
  new RegExp(`\\b${SOFT_TALK} con (?:el|ella)(?: y\\b|$)`),
  // "cualquier cosa me pongo en contacto", "yo me comunico con ustedes"
  /\b(?:me pongo|nos ponemos) en contacto\b|\b(?:me comunico|nos comunicamos)\b/,
];

/** Non-question clauses of a message (split on sentence punctuation and commas). */
function statementClausesOf(body: string): string[] {
  return body
    .split(/[.!;\n…,]+/)
    .map((c) => c.trim())
    .filter((c) => c && !/[?¿]/.test(c));
}

/**
 * Pure. A soft deferral as the course reads it: pipeline/decline.ts
 * detectDeferral, or one of the course-only phrasings above. Never a decline
 * ("no me interesa", "está caro") — those keep their stop.
 */
export function courseSoftDeferralText(body: string | null | undefined): boolean {
  const b = body ?? "";
  if (!b.trim() || detectDecline(b)) return false;
  if (detectDeferral(b)) return true;
  return statementClausesOf(b).some((c) => {
    const n = normalizeText(c);
    return n !== "" && COURSE_SOFT_DEFERRAL_RES.some((re) => re.test(n));
  });
}

/**
 * Pure. The lead's soft deferral in their LAST burst (the inbound messages
 * after the outbound that precedes their newest message — our reply to it may
 * already be stored), course phrasings included, or null.
 */
export function courseSoftDeferral(recent: readonly CourseMessage[]): { ts: number; text: string } | null {
  const sorted = [...recent].sort((a, b) => a.ts - b.ts);
  let end = -1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (sorted[i]!.direction === "in") {
      end = i;
      break;
    }
  }
  let out: { ts: number; text: string } | null = null;
  for (let i = end; i >= 0 && sorted[i]!.direction === "in"; i--) {
    const m = sorted[i]!;
    if (!out && courseSoftDeferralText(m.body)) out = { ts: m.ts, text: (m.body ?? "").slice(0, 160) };
  }
  return out;
}

/**
 * Pure. A declined stop (pipeline/decline.ts marker) that, for the COURSE
 * follow-ups only, is really a soft deferral: set by the brain's
 * `lead_declined` on a message that is a soft deferral and states no decline
 * or objection. Course steps then treat it as a soft deferral at the marker's
 * time (delay, not stop). Every other source (not interested, objection,
 * promise, complaint, autoresponder) stays a stop.
 */
export function courseSoftDecline(marker: { source: string; ts: number; text?: string } | null | undefined): boolean {
  if (!marker || marker.source !== "brain" || !marker.text) return false;
  return courseSoftDeferralText(marker.text);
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
  | "no_copy"
  /** The site said this family paid (labelled `course_paid` in cron/followup-gate.ts). */
  | "paid"
  /** A free day is booked and still ahead: the chat-timed steps wait it out (the booking reminders speak). */
  | "free_day_booked"
  /** Trial first: we already offered the free day in this chat (never two near-identical invitations). */
  | "free_day_offered"
  /** A soft deferral and a same-day step (it would land within COURSE_DEFERRAL_HOLD_SECONDS). */
  | "soft_deferred";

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
 * Pure. Does the day-after follow-up carry the free-day offer? Only in the
 * `free_day` phase (through the last free day), to a lead who already got the
 * course's prices or page from us, has no free day booked / taken, and when the
 * config has the copy. Otherwise the regular next-day copy goes unchanged.
 */
export function courseNextDayFreeDay(track: CourseTrack, recent: readonly CourseMessage[]): boolean {
  if (track.freeDay !== "free_day" || track.freeDayUsed || !track.course.copy.nextDayFreeDay) return false;
  return coursePricesGiven(track.course, recent);
}

/**
 * Pure. The post-class message of a course-track lead who came to the free
 * day (cron/post-trial.ts: post_trial_d0 → `afterFreeDay`, post_trial_d3 →
 * `afterFreeDayFollowup`), or null = the regular copy. Only while the free day
 * is configured and switched on for this track and before the course ends.
 */
export function coursePostClassText(track: CourseTrack | null, kind: string, name: string): string | null {
  if (!track || track.paid || !track.freeDayOn) return null;
  const c = track.course;
  const tpl = kind === "post_trial_d0" ? c.copy.afterFreeDay : kind === "post_trial_d3" ? c.copy.afterFreeDayFollowup : undefined;
  if (!tpl || !c.landingUrl) return null;
  return fillCourseCopy(tpl, { name, link: courseLink(c) });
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
  /** The lead deferred to a later date since our last offer (or any deferral when
   *  `softDeferralTs` is not given: the pre-2026-12-15 behaviour). */
  deferred: boolean;
  /** A SOFT deferral (no date; 2026-12-15) at this time: it delays, it does not stop. */
  softDeferralTs?: number | null;
  /** When the last other course follow-up was sent, if one was. */
  lastCourseSendTs: number | null;
  lastInbound: number | null;
  /** A free-class booking whose class time is still ahead (cron/course-followups.ts classAhead). */
  bookingLive?: boolean;
}): CourseSendVerdict {
  const { track, now } = input;
  if (!track) return { act: "stop", reason: "off_track" };
  if (track.paid) return { act: "stop", reason: "paid" };
  const tooSoon = input.lastCourseSendTs !== null && now - input.lastCourseSendTs < COURSE_MIN_GAP_SECONDS;
  const liveChat = input.lastInbound !== null && now - input.lastInbound < COURSE_LIVE_CHAT_SECONDS;
  // A free class on the calendar and still ahead: the booking reminders /
  // anti-no-show sequence speak; no course step asks the family to reserve
  // before they came (2026-12-15: the dated ones too). After the class the
  // post-class messages take over (coursePostClassText).
  if (input.bookingLive) return { act: "stop", reason: "free_day_booked" };
  // A soft deferral ("lo consulto con mi esposo", "mañana te aviso"): the
  // same-day step never goes; the day-after one waits out the hold; the dated
  // ones keep their day (held to the hold only while it ends that same day).
  const soft = input.deferred ? null : (input.softDeferralTs ?? null);
  if (soft !== null) {
    const hold = courseSoftHoldUntil(soft);
    if (input.kind === "course_same_day") return { act: "stop", reason: "soft_deferred" };
    if (now < hold) {
      if (input.kind === "course_next_day") return { act: "wait", retryAt: hold };
      if (cdmxDateStr(hold) === cdmxDateStr(now) && hold <= courseDayLatest(now)) return { act: "wait", retryAt: hold };
    }
  }
  // Trial first (2026-12-11): same day = the free-class invitation, whatever
  // was sent before (prices, page); day after = the page (+ the free-class
  // clause), or the invitation when the page is already there. Never a second
  // free-day offer from us.
  // Presale live (2026-12-19): the chat-timed steps carry the presale offer,
  // once per lead (never after one of our messages already named it).
  if (track.presale === "live" && (input.kind === "course_same_day" || input.kind === "course_next_day")) {
    const text = coursePresaleText(track.course, input.name, track.presaleSold ?? 0);
    if (text) {
      if (tooSoon) return { act: "stop", reason: "too_soon" };
      if (input.deferred) return { act: "stop", reason: "deferred" };
      if (coursePresaleSaid(input.recent)) return { act: "stop", reason: "already_said" };
      return { act: "send", text };
    }
  }
  const trialFirst = courseTrialFirstMode(track);
  if (trialFirst && input.kind === "course_same_day") {
    if (tooSoon) return { act: "stop", reason: "too_soon" };
    if (input.deferred) return { act: "stop", reason: "deferred" };
    if (courseFreeDayOffered(input.recent)) return { act: "stop", reason: "free_day_offered" };
    const text = courseSameDayTrialFirstText(track.course, input.name);
    return text ? { act: "send", text } : { act: "stop", reason: "no_copy" };
  }
  if (trialFirst && input.kind === "course_next_day") {
    if (tooSoon) return { act: "stop", reason: "too_soon" };
    if (input.deferred) return { act: "stop", reason: "deferred" };
    const page = courseLinkSent(track.course, input.recent) ? null : courseNextDayTrialFirstText(track.course, input.name);
    if (page) return { act: "send", text: page };
    if (courseFreeDayOffered(input.recent)) return { act: "stop", reason: "free_day_offered" };
    const invite = courseSameDayTrialFirstText(track.course, input.name);
    return invite ? { act: "send", text: invite } : { act: "stop", reason: "no_copy" };
  }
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
    const freeDay = courseNextDayFreeDay(track, input.recent);
    return { act: "send", text: courseNextDayText(track.course, input.name, track.ageMonths, now, freeDay) };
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
  /** Trial first (courseTrialFirstMode): the day-after step never falls back to the price template. */
  trialFirst?: boolean;
}): CourseTemplateChoice {
  const { kind, course } = input;
  let key: CourseTemplateKey;
  if (kind === "course_same_day") return { none: "free_form_only" };
  // Trial first: `info` / `dates` would put unasked prices / no free class in
  // front of the lead; the day-after step stays free-form only.
  if (kind === "course_next_day" && input.trialFirst) return { none: "free_form_only" };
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

// ---- the copy guards and the presale's free trial day (2026-12-19) ----------------------
//
// The reply to «Día gratis el lunes» says "el lunes a las 9 am … solo si
// todavía queda lugar". Two regex guards of brain/claude.ts would hold it and
// ask for a rewrite that breaks it:
//  - the capacity guard (brain/fact-guards.ts capacityClaim, in
//    factGuardIssues) reads "queda lugar" as a capacity claim and asks for a
//    reply "sin hablar de lugares" — dropping the one condition it must carry;
//  - the slot guard (guardUnverifiedSlotClaim) reads "lunes 9 am" as a regular
//    Kids class that is not on the grid and names the real Monday classes —
//    inviting a regular class, which this lead does not get. (With the day of
//    the month, "lunes 21 a las 9", courseNeutralText already blanks it.)
// So for a lead the free trial day applies to, and only then: the capacity
// guard reads a reply that names that day without its place CONDITIONS ("si
// todavía queda lugar", "siempre que haya cupo"), and the slot guard reads the
// reply without that weekday at that hour. A claim ("todavía hay lugar", "ya
// no hay cupo") and any other day or hour are untouched and still held.

/** Pure. The free course hours that apply to this turn's lead (the asked-for Monday, or the trial steps); [] = none. */
function freeTrialDaysOfTurn(ctx: CourseTurnInput): { date: string; from: string }[] {
  const track = courseTrackOfTurn(ctx);
  if (!track || track.paid) return [];
  return [...(track.presaleFreeTrialDay ? [track.presaleFreeTrialDay] : []), ...(track.presaleTrialSteps?.hours ?? [])];
}

const PLACE_CONDITION_RE =
  /\b(?:si|siempre\s+que|siempre\s+y\s+cuando|mientras|en\s+caso\s+de\s+que|sujeto\s+a\s+que|depende\s+de\s+(?:si|que))\s+(?:(?:es\s+que|todav[ií]a|a[uú]n|para\s+entonces|(?:para\s+)?ese\s+d[ií]a|el\s+(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)|nos)\s+){0,3}(?:hay|haya|queda|quede|quedan|queden|tenemos|tengamos)\s+(?:todav[ií]a\s+|a[uú]n\s+)?(?:un\s+|alg[uú]n\s+)?(?:lugar(?:es)?|cupos?|espacios?|disponibilidad)(?:\s+(?:disponibles?|libres?))?(?![\p{L}\p{N}])/giu;

/**
 * Pure. The reply as the capacity guard should read it: for a lead the
 * presale's free trial day applies to (CourseTrack.presaleFreeTrialDay, not
 * paid) and a reply that names that day (its weekday or its day of the month),
 * without its place conditions. Anyone else, any other reply: unchanged.
 */
export function coursePlaceConditionNeutral(ctx: CourseTurnInput, text: string): string {
  const folded = fold(text);
  const namesDay = freeTrialDaysOfTurn(ctx).some((day) => {
    const dayOfMonth = String(Number(day.date.slice(8, 10)));
    return new RegExp(String.raw`\b${fold(spanishWeekday(day.date))}\b|\b${dayOfMonth}\s+de\s+${MONTHS_ES[Number(day.date.slice(5, 7)) - 1]}\b`).test(folded);
  });
  return namesDay ? text.replace(PLACE_CONDITION_RE, " ") : text;
}

/**
 * Pure. The reply as the regex slot guard should read it: for a lead the
 * presale's free trial day applies to, without that day's weekday at its hour
 * ("el lunes a las 9 am", "lunes 9 am", "lunes, a partir de las 9:00"). Another
 * hour, another weekday, anyone else: unchanged.
 */
export function courseFreeTrialSlotNeutral(ctx: CourseTurnInput, text: string): string {
  return freeTrialDaysOfTurn(ctx).reduce((out, day) => {
    const weekday = spanishWeekday(day.date).replace(/[áéíóú]/g, (ch) => `[${ch}${fold(ch)}]`);
    const at = hhmmMinutes(day.from);
    const re = new RegExp(String.raw`\b${weekday}\s*,?\s*(?:desde\s+|a\s+partir\s+de\s+)?(?:(?:a\s+|de\s+)?las\s+)?${TIME_TOKEN}`, "gi");
    return out.replace(re, (all: string, h: string, m?: string, suf?: string) => (tokenMinutes(h, m, suf) === at ? " " : all));
  }, text);
}

// ---- mixed replies: regular class + the course's own sessions (2026-12-08) -------------
//
// With the free day, one reply can offer a regular class (judged against the
// grid) AND name the course's sessions ("9 am a 2 pm", "lunes 21 a las 9").
// Those course parts are taken out before the grid judges the rest: the claims
// check drops claims that are course sessions (dropCourseSessionClaims, in
// brain/claims-check.ts judgeClaims) and the regex slot guard reads the reply
// without them (courseNeutralText, in brain/claude.ts guardUnverifiedSlotClaim).

function courseSessionSets(course: CourseConfig): {
  dates: Set<string>;
  weekdays: Set<number>;
  starts: Set<string>;
  ends: Set<string>;
  windows: { from: number; until: number }[];
} | null {
  const s = course.sessions;
  if (!s || !s.dates.length || !s.times.length) return null;
  const dates = new Set(s.dates);
  // ClaimDay weekday: 0 = Monday.
  const weekdays = new Set(
    s.dates.map((d) => {
      const [y, m, dd] = d.split("-").map(Number) as [number, number, number];
      return (new Date(Date.UTC(y, m - 1, dd, 12)).getUTCDay() + 6) % 7;
    }),
  );
  const times = [...s.times, ...(course.freeDay?.firstHourFree ? [course.freeDay.firstHourFree] : [])];
  return {
    dates,
    weekdays,
    starts: new Set(times.map((t) => t.from)),
    ends: new Set(times.map((t) => t.until)),
    windows: times.map((t) => ({ from: hhmmMinutes(t.from), until: hhmmMinutes(t.until) })),
  };
}

/**
 * Pure. Is this extracted claim about the course's own sessions (not a class
 * on the grid)? A claim on course dates only, at no time or inside a session;
 * a claim on the course's weekdays at a session's start; a claim with no day at
 * a session's start / end; or a claim whose own words name the course.
 */
export function isCourseSessionClaim(claim: ClassClaim, course: CourseConfig): boolean {
  const s = courseSessionSets(course);
  if (!s) return false;
  if (/\bcurso\b|campamento/i.test(claim.quote) && claim.disciplines.length === 0) return true;
  if (claim.days.length === 0) {
    return claim.time !== null && claim.disciplines.length === 0 && (s.starts.has(claim.time) || s.ends.has(claim.time));
  }
  const onCourseDays = claim.days.every((d) => (d.kind === "date" ? s.dates.has(d.ymd) : s.weekdays.has(d.weekday)));
  if (!onCourseDays) return false;
  if (claim.days.some((d) => d.kind === "weekday")) {
    return claim.time === null ? claim.partOfDay === null || claim.partOfDay === "morning" : s.starts.has(claim.time);
  }
  if (claim.time === null) return true;
  const t = hhmmMinutes(claim.time);
  return s.windows.some((w) => t >= w.from && t < w.until) || s.ends.has(claim.time);
}

/**
 * Pure. The claims the grid should judge: for a lead of a live course
 * campaign, without the course's own sessions; anyone else, unchanged.
 */
export function dropCourseSessionClaims<T extends ClassClaim>(
  claims: readonly T[],
  campaignName: string | null | undefined,
  now: number,
  courses: readonly CourseConfig[] = shippedCourses(),
): T[] {
  const course = activeCourseFor(campaignName, now, courses);
  if (!course) return [...claims];
  return claims.filter((c) => !isCourseSessionClaim(c, course));
}

const TIME_TOKEN = String.raw`(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?|hrs?\.?|h\b)?`;
const SPAN_RE = new RegExp(String.raw`(?:\bde\s+(?:las\s+)?)?\b${TIME_TOKEN}\s*(?:a|-|–|al|hasta)\s+(?:las\s+)?${TIME_TOKEN}`, "gi");
const WEEKDAY_WORD = String.raw`(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)`;
const MONTH_WORD = String.raw`(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)`;
const TRAIL_TIME = String.raw`(?:\s*,?\s*(?:desde\s+|a\s+partir\s+de\s+)?(?:a\s+|de\s+)?las\s+${TIME_TOKEN})?`;
// Date ranges say "al" ("21 al 23", "4 al 6 de enero"); "a" / "y" are left alone ("a las 4 y 5 pm").
const RANGE_RE = new RegExp(String.raw`\b(\d{1,2})\s+al\s+(?:el\s+)?(\d{1,2})\b(?:\s+de\s+${MONTH_WORD})?`, "gi");
const DAY_MONTH_RE = new RegExp(String.raw`(?:\b${WEEKDAY_WORD}\s+)?\b(\d{1,2})\s+de\s+${MONTH_WORD}${TRAIL_TIME}`, "gi");
const WEEKDAY_DAY_RE = new RegExp(String.raw`\b${WEEKDAY_WORD}\s+(\d{1,2})\b${TRAIL_TIME}`, "gi");

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** A parsed clock token → minutes (am/pm from the suffix; `pmIfBefore` for a bare end hour). */
function tokenMinutes(h: string, m: string | undefined, suf: string | undefined, pmIfBefore?: number): number {
  let hour = Number(h);
  const sfx = (suf ?? "").replace(/[\s.]/g, "").toLowerCase();
  if (sfx === "pm" && hour < 12) hour += 12;
  if (sfx === "am" && hour === 12) hour = 0;
  let min = hour * 60 + (m ? Number(m) : 0);
  if (!sfx && pmIfBefore !== undefined && min <= pmIfBefore && hour < 12) min += 12 * 60;
  return min;
}

/**
 * Pure. The reply as the regex slot guard should read it for a course lead:
 * the course's session spans ("9 am a 2 pm", "de 9 a 12"), its date mentions
 * ("21 al 23 de diciembre", "lunes 21 a las 9", "4 de enero") and its weekday
 * range ("de lunes a miércoles") blanked out. Everything else is untouched, so
 * a regular class in the same reply is still judged.
 */
export function courseNeutralText(text: string, course: CourseConfig): string {
  const s = courseSessionSets(course);
  if (!s) return text;
  const sessionDays = new Map<string, Set<number>>(); // "21" → weekdays (0 = Sunday) it falls on
  const dayMonth = new Set<string>(); // "21 diciembre"
  for (const d of s.dates) {
    const [y, m, dd] = d.split("-").map(Number) as [number, number, number];
    const wd = new Date(Date.UTC(y, m - 1, dd, 12)).getUTCDay();
    const k = String(dd);
    if (!sessionDays.has(k)) sessionDays.set(k, new Set());
    sessionDays.get(k)!.add(wd);
    dayMonth.add(`${dd} ${MONTHS_ES[m - 1]}`);
  }
  const startMin = new Set([...s.starts].map(hhmmMinutes));
  const trailOk = (h?: string, m?: string, suf?: string) => h === undefined || startMin.has(tokenMinutes(h, m, suf));
  const wdIndex = (w: string) => WEEKDAYS_ES.map(fold).indexOf(fold(w));
  let out = text.replace(SPAN_RE, (all, h1, m1, s1, h2, m2, s2) => {
    const from = tokenMinutes(h1, m1, s1);
    const until = tokenMinutes(h2, m2, s2, from);
    return s.windows.some((w) => w.from === from && w.until === until) ? " " : all;
  });
  out = out.replace(RANGE_RE, (all, a, b, month) => {
    const ok = sessionDays.has(String(Number(a))) && sessionDays.has(String(Number(b)));
    const monthOk = !month || [...dayMonth].some((x) => x.endsWith(fold(month)));
    return ok && monthOk ? " " : all;
  });
  out = out.replace(DAY_MONTH_RE, (all, wd, d, month, h, m, suf) => {
    if (!dayMonth.has(`${Number(d)} ${fold(month)}`)) return all;
    if (wd && !sessionDays.get(String(Number(d)))?.has(wdIndex(wd))) return all;
    return trailOk(h, m, suf) ? " " : all;
  });
  out = out.replace(WEEKDAY_DAY_RE, (all, wd, d, h, m, suf) => {
    if (!sessionDays.get(String(Number(d)))?.has(wdIndex(wd))) return all;
    return trailOk(h, m, suf) ? " " : all;
  });
  // The course's weekday range ("de lunes a miércoles").
  const wds = [...new Set([...s.dates].map((d) => {
    const [y, m, dd] = d.split("-").map(Number) as [number, number, number];
    return new Date(Date.UTC(y, m - 1, dd, 12)).getUTCDay();
  }))].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  if (wds.length >= 2) {
    const first = WEEKDAYS_ES[wds[0]!]!;
    const last = WEEKDAYS_ES[wds[wds.length - 1]!]!;
    const accent = (w: string) => w.replace(/[áéíóú]/g, (ch) => `[${ch}${fold(ch)}]`);
    out = out.replace(new RegExp(String.raw`(?:\bde\s+)?\b${accent(first)}\s+a\s+${accent(last)}\b`, "gi"), " ");
  }
  return out.replace(/[ \t]{2,}/g, " ");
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
export function courseContextLines(
  track: CourseTrack,
  /** The turn's time (epoch s): trial first names the early-price deadline only while it applies. */
  now?: number,
): string[] {
  if (track.paid) return coursePaidContextLines(track.course, track.paid);
  if (track.presale === "live" && track.course.presale) return coursePresaleLines(track);
  if (courseTrialFirstMode(track)) return courseTrialFirstLines(track, now);
  const c = track.course;
  const years = Math.round(c.minAgeMonths / 12);
  const lines = [
    "<curso>",
    `Este lead llegó por la campaña del ${c.name}, un curso PAGADO para niños desde ${years} años (los datos están en <campaign_info>). Tu meta es inscribir al niño en el curso.`,
    ...(track.presale
      ? coursePresaleOverLines(track)
      : track.freeDay
        ? courseFreeDayLines(track)
        : ["- NO ofrezcas clase de prueba, día gratis ni clases de adultos. Solo si el papá o la mamá lo pide, contéstale sobre eso."]),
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
  const guarantee = courseGuaranteeLine(c);
  if (guarantee) lines.push(guarantee);
  const page = link ? "mándale la página" : "confírmale lo que elige";
  lines.push(
    c.payOnline
      ? `- Cierre: cuando quiera inscribirse, apartar o pagar, ${page} y dile que ahí puede apartar y pagar en línea; si prefiere, una persona del equipo le ayuda por aquí.`
      : `- Cierre: cuando quiera inscribirse, apartar o pagar, ${page} y dile que una persona del equipo le escribe en unos minutos con el link de pago (esa frase le pasa el chat al equipo; pon escalation_reason "inscripción ${c.name}"). No pidas datos de pago ni prometas un precio distinto al de <campaign_info>.`,
  );
  lines.push("</curso>");
  return lines;
}

/** Pure. The "no free class" rule of the <curso> block once the presale started. */
function courseNoFreeClassLine(c: CourseConfig, used: boolean, freeTrialDay?: { date: string; from: string }): string {
  const had = used ? " Este lead ya tiene agendada (o ya tomó) una clase gratis: eso se respeta, pero no le ofrezcas otra." : "";
  const regular =
    "No ofrezcas clases de adultos. Si el papá o la mamá pregunta por las clases regulares de la academia, contéstale con la base de conocimiento; si quiere agendar una, dile que una persona del equipo le escribe (esa frase le pasa el chat al equipo).";
  if (freeTrialDay) {
    // The one exception (config presale.freeTrialDay): its rules are the next line of the block.
    return (
      `- NO ofrezcas clase de prueba, clase gratis, día gratis ni primera hora gratis, y no llames book_trial: para el ${c.name} ya no hay clases gratis en el horario regular. ` +
      `La única excepción es la primera hora gratis del ${spanishDateLabel(freeTrialDay.date)} (abajo), y solo si el papá o la mamá lo pide: tú no lo ofrezcas.${had} ${regular}`
    );
  }
  const tryIt = c.firstDayGuarantee
    ? " Si pide probar antes de decidir, o una clase de prueba o gratis, la respuesta es la garantía del primer día (abajo): aparta su lugar y, si después del primer día no quiere seguir, se le devuelve todo."
    : "";
  return `- NO ofrezcas clase de prueba, clase gratis, día gratis ni primera hora gratis, y no llames book_trial: ya no hay para el ${c.name}.${tryIt}${had} ${regular}`;
}

/**
 * Pure. The free-trial-day rule of the <curso> block (Evan, 2026-12-19
 * afternoon; config `presale.freeTrialDay`), or null when it does not apply
 * (no such key, its date + hour passed, or no presale on the track). Only on
 * the parent's ask: the child may come that day for a free trial day of the
 * course if a place is left; a person confirms (the phrase hands the chat to
 * the team); nothing is booked or promised; enrolling after it is the regular
 * price, so reserving now stays the first option.
 */
export function coursePresaleFreeTrialLine(track: CourseTrack): string | null {
  const day = track.presaleFreeTrialDay;
  if (!day || !track.presale || track.paid) return null;
  const c = track.course;
  const label = spanishDateLabel(day.date);
  const guarantee = c.firstDayGuarantee ? " y la garantía del primer día" : "";
  const after =
    track.presale === "live"
      ? `En esa MISMA respuesta dile claro que si se inscribe después de ese día paga el precio normal, sin el descuento de preventa, y que por eso lo más seguro es apartar ya con el precio de preventa${guarantee}.`
      : `En esa MISMA respuesta dile claro que si se inscribe es al precio normal (la preventa ya terminó)${c.firstDayGuarantee ? " y que con la garantía del primer día puede inscribirse ya sin riesgo" : ""}.`;
  const used = track.freeDayUsed ? " Aplica aunque ya tenga agendada o haya tomado una clase gratis." : "";
  return (
    `- Primera hora gratis el ${label}, SOLO si lo pide: si el papá o la mamá pide probar antes de decidir, pide una clase o un día de prueba o gratis, o escribe o toca «Día gratis el ${spanishWeekday(day.date)}», contéstale que su hijo o hija puede venir el ${label} a las ${spanishClock(day.from)} a probar gratis la primera hora del curso, solo si todavía queda lugar, y que una persona del equipo le escribe para confirmar si hay espacio (esa frase le pasa el chat al equipo; pon escalation_reason "${coursePresaleFreeTrialReason(c, day)}"). ` +
    `Dile claro que lo gratis es SOLO esa primera hora, no el día completo: para quedarse el día completo tiene que inscribirse${c.firstDayGuarantee ? " (con la garantía del primer día: si después de ese día no quiere seguir, se le devuelve el 100%)" : ""}. No llames book_trial. No le asegures el lugar: no digas que sí hay ni que ya no hay lugar, ni «te esperamos», ni que quedó apartado, agendado o confirmado. ${after}${used}`
  );
}

/**
 * Pure. The free-hour rules of the <curso> block after the presale (Evan,
 * 2026-12-21; track.presaleTrialSteps): offered by the bot, one option at a
 * time, in order. A parent ready to enrol is never sent to a trial first.
 */
function coursePresaleTrialStepLines(track: CourseTrack, steps: CourseTrialSteps): string[] {
  const c = track.course;
  const adults = "- No ofrezcas clases de adultos. Solo si el papá o la mamá lo pide, contéstale sobre eso.";
  if (track.freeDayUsed) {
    return ["- Este lead ya tiene agendada (o ya tomó) una clase gratis: eso se respeta, pero no le ofrezcas otra ni llames book_trial.", adults];
  }
  const hour = (h: CourseTrialSteps["hours"][number]) =>
    `la primera hora del curso, gratis, el ${spanishDateLabel(h.date)} de ${spanishClock(h.from)} a ${spanishClock(h.until)}`;
  const regular = (dates: string[]) =>
    `una clase regular gratis de su edad el ${dates.map(spanishDateLabel).join(" o el ")} (solo horarios reales del horario regular que todavía no pasan)`;
  const saturday = (d: string) => spanishWeekday(d) === "sábado";
  const weekdays = steps.regular.filter((d) => !saturday(d));
  const saturdays = steps.regular.filter(saturday);
  // Evan's order: the course on Wednesday, the afternoon classes, Saturday, the
  // course on Monday. Once Wednesday's hour passed, Monday's stays last.
  const last = steps.hours[steps.hours.length - 1]!;
  const options = [
    ...steps.hours.slice(0, -1).map(hour),
    ...(weekdays.length ? [regular(weekdays)] : []),
    ...(saturdays.length ? [regular(saturdays)] : []),
    hour(last),
  ];
  return [
    `- Prueba gratis de UNA hora: ofrécela tú, aunque no la pida, en cuanto sepas la edad del niño o la niña (si no la sabes, pregúntala). Si pidió precios, dalos en la misma respuesta. Ofrece en este orden, una opción a la vez, y pasa a la siguiente solo si no puede: ${options.map((o, i) => `${i + 1}) ${o}`).join("; ")}. Si pide un día de esta lista, dale ese. Esta regla manda sobre lo que diga <campaign_info> de clases de prueba.`,
    `- Si elige la hora del curso: no llames book_trial. Dile que una persona del equipo le escribe para confirmar su lugar (esa frase le pasa el chat al equipo; pon escalation_reason "hora gratis [día elegido] ${c.name}", por ejemplo "${courseTrialHourReason(c, steps.hours[0]!)}"). No digas «te esperamos» ni que quedó apartado, agendado o confirmado. Lo gratis es solo esa hora, no el día completo.`,
    ...(steps.regular.length ? ["- Si elige la clase regular: agéndala con book_trial. Es para cualquier familia, viva o no en la Ciudad de México: no preguntes dónde vive."] : []),
    "- Si ya quiere inscribirse, apartar o pagar, no le pidas que pruebe antes: dale el cierre de abajo.",
    adults,
  ];
}

/**
 * Pure. The lines that replace the free-day rules after the presale ended
 * (`over`): no free class, the regular price.
 */
export function coursePresaleOverLines(track: CourseTrack): string[] {
  const c = track.course;
  const p = c.presale;
  const lines = track.presaleTrialSteps
    ? coursePresaleTrialStepLines(track, track.presaleTrialSteps)
    : [courseNoFreeClassLine(c, !!track.freeDayUsed, track.presaleFreeTrialDay)];
  const freeTrial = coursePresaleFreeTrialLine(track);
  if (freeTrial) lines.push(freeTrial);
  if (p) {
    lines.push(
      `- La preventa terminó el ${spanishDateLabel(p.until)}: ahora aplica el precio normal (curso completo ${money(p.regular.full.long)} o ${money(p.regular.full.short)}; una semana ${money(p.regular.week.long)} o ${money(p.regular.week.short)}; un día ${money(p.regular.day.long)} o ${money(p.regular.day.short)}). No ofrezcas el precio de preventa ni el de pronto pago.`,
    );
  }
  return lines;
}

/**
 * Pure. The <curso> block while the presale is live (Evan, 2026-12-19): the
 * goal is to reserve now at the presale price; no free class of any kind; the
 * first-day guarantee answers "quiero probar"; from the day after `until` the
 * regular price. Every number comes from config (`presale`).
 */
export function coursePresaleLines(track: CourseTrack): string[] {
  const c = track.course;
  const p = c.presale!;
  const years = Math.round(c.minAgeMonths / 12);
  const until = spanishDateLabel(p.until);
  const after = spanishDateLabel(cdmxDateStr(endOfCdmxDay(p.until) + 1));
  const starts = c.startsOn ? ` El curso empieza el ${spanishDateLabel(c.startsOn)}.` : "";
  const [long, short] = c.sessions?.times.map((t) => `${spanishClock(t.from)} a ${spanishClock(t.until)}`) ?? [];
  const slots = long && short ? ` El primer precio es de ${long} y el segundo de ${short}.` : "";
  const pair = (k: "full" | "week" | "day", pre: boolean) =>
    pre
      ? `${money(presalePrice(p.regular[k].long, p.pct))} o ${money(presalePrice(p.regular[k].short, p.pct))}`
      : `${money(p.regular[k].long)} o ${money(p.regular[k].short)}`;
  const link = courseLink(c);
  const freeTrial = coursePresaleFreeTrialLine(track);
  const lines = [
    "<curso>",
    `Este lead llegó por la campaña del ${c.name}, un curso PAGADO para niños desde ${years} años (los datos están en <campaign_info>).${starts} Tu meta es que aparte su lugar ya, con el precio de preventa.`,
    courseNoFreeClassLine(c, !!track.freeDayUsed, track.presaleFreeTrialDay),
    ...(freeTrial ? [freeTrial] : []),
    `- Preventa, hasta el ${until}: ${p.pct}% menos que el precio normal. Precios de preventa: curso completo ${pair("full", true)}; una semana ${pair("week", true)}; un día ${pair("day", true)}. Precio normal: curso completo ${pair("full", false)}; una semana ${pair("week", false)}; un día ${pair("day", false)}.${slots} Usa solo estos precios: el pronto pago de <campaign_info> ya terminó, no lo ofrezcas ni des sus precios.`,
    `- Desde el ${after} se paga el precio normal, sin descuento. Si paga ese día, es precio normal.`,
  ];
  const seats = presaleSeatsLeft(c, track.presaleSold ?? 0);
  lines.push(
    seats === null
      ? "- No digas cuántos lugares quedan ni que el curso está lleno. Si pregunta por lugares, dile que una persona del equipo le confirma (esa frase le pasa el chat al equipo)."
      : `- Lugares: ${seatsPhrase(seats)}. Dilo una sola vez, junto con el precio. No digas otro número.`,
  );
  lines.push(
    "- Si no sabes la edad del niño o la niña, pregúntala.",
    `- Ya con la edad, en la MISMA respuesta: a qué grupo entra, el precio de preventa (empieza por el curso completo y agrega una línea con las opciones más económicas)${seats === null ? "" : ", cuántos lugares quedan"}${c.firstDayGuarantee ? ", la garantía del primer día" : ""} y pregunta si le apartas su lugar. No preguntes "¿te paso los precios?".`,
    `- Menores de ${years} años no entran al curso: ofrece Baby Fight Club.`,
  );
  if (c.siblingPct) {
    const keep = 100 - c.siblingPct;
    lines.push(
      `- Hermanos: si inscribe a 2 o más hijos de la misma familia, cada uno tiene ${c.siblingPct}% de descuento, además de la preventa. Si menciona 2 o más hijos, díselo aunque no lo pregunte. Haz la cuenta solo si te la pide: precio por niño × ${keep} / 100, por cada niño.`,
    );
  }
  if (c.msiMonths) {
    lines.push(
      `- Hay ${c.msiMonths} meses sin intereses con tarjeta de crédito para las primeras familias y son limitados. Nunca digas cuántos quedan.`,
    );
  }
  if (c.firstDayGuarantee) {
    lines.push(
      "- Garantía del primer día: si después del primer día del curso su hijo o hija no quiere continuar, le devolvemos el 100% de lo que pagó. Por eso puede apartar ya con precio de preventa, sin riesgo. " +
        "No la amplíes: aplica solo después del primer día del curso; fuera de eso no hay reembolsos ni reposición de días que el niño falte.",
    );
  }
  if (p.payOnline && c.payOnline && link) {
    lines.push(
      `- Página del curso (fotos, videos, fechas, lo que incluye y los precios): ${link} — mándala tal cual, completa, cuando des precios por primera vez, cuando pida fotos, videos o más información, y cuando quiera apartar. No la repitas en cada mensaje.`,
      "- Cierre: cuando quiera inscribirse, apartar o pagar, mándale la página y dile que ahí puede apartar y pagar en línea con el precio de preventa; si prefiere, una persona del equipo le ayuda por aquí.",
    );
  } else {
    if (link) {
      lines.push(
        `- Página del curso (fotos, videos, fechas y lo que incluye): ${link} — mándala tal cual, completa, solo si pide fotos, videos o más información. La página muestra el precio normal: si la mandas, dile que el precio de preventa se lo aplica el equipo en la liga de pago. No la mandes para pagar.`,
      );
    }
    lines.push(
      `- Cierre: cuando quiera inscribirse, apartar o pagar, confírmale la opción y el precio de preventa y dile que una persona del equipo le escribe en unos minutos con la liga de pago (esa frase le pasa el chat al equipo; pon escalation_reason "preventa ${c.name}"). No pidas datos de pago ni prometas un precio distinto a los de este bloque.`,
    );
  }
  lines.push("</curso>");
  return lines;
}

/**
 * Pure. The first-day guarantee line of the <curso> block (config
 * `firstDayGuarantee`, the landing page's promise; 2026-12-15), or null. Same
 * line in both modes. It says exactly what the page says and when to use it
 * (a hesitant parent can reserve now without risk); every other case keeps
 * "no refunds, no make-up days".
 */
export function courseGuaranteeLine(c: CourseConfig): string | null {
  if (!c.firstDayGuarantee) return null;
  return (
    "- Garantía del primer día: si después del primer día del curso su hijo o hija no quiere continuar, le devolvemos el 100% de lo que pagó. " +
    "Úsala cuando el papá o la mamá duda («quiero ver si le gusta», «lo consulto con mi pareja», le parece caro, o quiere venir antes a la clase gratis pero el pronto pago termina antes de esa clase): puede apartar ya, sin riesgo. " +
    "No la amplíes: aplica solo después del primer día del curso; fuera de eso no hay reembolsos ni reposición de días que el niño falte."
  );
}

/**
 * Pure. The <curso> block in trial-first mode (courseTrialFirstMode; Evan
 * 2026-12-11): the goal of the chat is the free regular class; prices (with
 * the page) only when the parent asks; enrol / pay now is never pushed to a
 * trial. Dates from config.
 */
export function courseTrialFirstLines(track: CourseTrack, now?: number): string[] {
  const c = track.course;
  const years = Math.round(c.minAgeMonths / 12);
  const last = c.freeDay ? spanishDateLabel(c.freeDay.lastDay) : "";
  const link = courseLink(c);
  const early =
    c.earlyPriceUntil && (now === undefined || earlyPriceValid(c, now))
      ? ` Solo en esa respuesta con precios, di una vez que el precio de pronto pago es hasta el ${spanishDateLabel(c.earlyPriceUntil)}.`
      : "";
  const lines = [
    "<curso>",
    `Este lead llegó por la campaña del ${c.name}, un curso PAGADO para niños desde ${years} años (los datos están en <campaign_info>). La meta de este chat es que el niño o la niña venga GRATIS a una clase regular de la academia (la clase de su edad del horario regular), para que la familia conozca la academia. La inscripción al curso se cierra ese día en recepción, o en la página.`,
    "- Si no sabes la edad del niño o la niña, pregúntala.",
    `- Ya con la edad: dile en una línea corta a qué grupo del curso entraría e invítalo a una clase gratis: ofrece las 2 o 3 clases reales más próximas para su edad del horario regular, de la más cercana a la más lejana, todas a más tardar el ${last}, y pregunta qué día les queda. Agéndala con book_trial (la clase regular de niños de su edad). Respuesta corta.`,
    `- Precios: en esa invitación NO des precios ni mandes la página del curso. Da precios SOLO si el papá o la mamá los pide (precio, costo, cuánto cuesta, inversión, formas de pago). Si los pide: contesta con los precios tal como vienen en <campaign_info>, manda la página del curso y cierra invitándolo igual a la clase gratis.${early}`,
    "- Si quiere inscribirse, apartar o pagar ya, no le pidas que venga antes a la clase gratis: dale el cierre de abajo.",
    `- Menores de ${years} años no entran al curso: ofrece Baby Fight Club.`,
    "- Es para cualquier familia, viva o no en la Ciudad de México: no preguntes dónde vive.",
    "- No ofrezcas clases de adultos. Solo si el papá o la mamá lo pide, contéstale sobre eso.",
  ];
  if (link) {
    lines.push(
      `- Página del curso (fotos, videos, fechas, lo que incluye y todos los precios): ${link} — mándala tal cual, completa. Mándala: cuando pida precios; cuando pida fotos, videos, más información o algo para enseñar o compartir en casa; y cuando quiera apartar, inscribirse o pagar. No la mandes en la invitación a la clase gratis si no pidió nada de eso, y no la repitas en cada mensaje.`,
    );
  }
  if (c.siblingPct) {
    const keep = 100 - c.siblingPct;
    lines.push(
      `- Hermanos: cuando des precios, si inscribe a 2 o más hijos de la misma familia, cada uno tiene ${c.siblingPct}% de descuento, además del pronto pago; si menciona 2 o más hijos, díselo en esa respuesta aunque no lo pregunte. Haz la cuenta solo si te la pide: precio por niño × ${keep} / 100, por cada niño.`,
    );
  }
  if (c.msiMonths) {
    lines.push(
      `- Si pregunta por precios o formas de pago: hay ${c.msiMonths} meses sin intereses con tarjeta de crédito para las primeras familias y son limitados. Nunca digas cuántos quedan.`,
    );
  }
  const guarantee = courseGuaranteeLine(c);
  if (guarantee) lines.push(guarantee);
  const page = link ? "mándale la página" : "confírmale lo que elige";
  lines.push(
    c.payOnline
      ? `- Cierre: cuando quiera inscribirse, apartar o pagar, ${page} y dile que ahí puede apartar y pagar en línea; si prefiere, una persona del equipo le ayuda por aquí.`
      : `- Cierre: cuando quiera inscribirse, apartar o pagar, ${page} y dile que una persona del equipo le escribe en unos minutos con el link de pago (esa frase le pasa el chat al equipo; pon escalation_reason "inscripción ${c.name}"). No pidas datos de pago ni prometas un precio distinto al de <campaign_info>.`,
  );
  lines.push("</curso>");
  return lines;
}

/**
 * Pure. The free-day rules of the <curso> block (replace the "NO ofrezcas
 * clase de prueba…" line while a free-day phase is live). Dates from config.
 */
export function courseFreeDayLines(track: CourseTrack): string[] {
  const c = track.course;
  const f = c.freeDay;
  if (!f || !track.freeDay) return [];
  const last = spanishDateLabel(f.lastDay);
  const lines = [
    "- Primero el curso, siempre: en tu primera respuesta y cuando des precios habla solo del curso, sus precios y su página. Nunca menciones un día gratis ni una clase de prueba en el primer mensaje ni antes de haberle dado los precios.",
  ];
  if (track.freeDayUsed) {
    lines.push(
      "- Este lead ya tiene agendado (o ya tomó) su día gratis: no le ofrezcas otro. Invítalo a apartar su lugar del curso en recepción o en la página.",
    );
  } else if (track.freeDay === "free_day") {
    lines.push(
      `- Día gratis, solo si duda o lo pide: si después de darle precios el papá o la mamá duda ("lo voy a pensar", "está caro", "no conozco la academia", "¿puede probar primero?") o pide una clase de prueba o gratis, ofrécele que su hijo o hija venga UN día gratis a nuestras clases regulares, a la clase de su edad del horario regular, para que conozcan la academia. Es hasta el ${last}. Agéndalo con book_trial (la clase regular de niños de su edad). Dile que si le gusta, ese mismo día puede apartar su lugar del curso en recepción o en la página.`,
    );
  } else if (f.firstHourFree) {
    const fh = f.firstHourFree;
    lines.push(
      `- El día gratis en clases regulares terminó el ${last}. Ahora, solo si después de darle precios duda o pide una clase de prueba o gratis: la primera hora del curso es gratis, el ${spanishDateLabel(fh.date)} de ${spanishClock(fh.from)} a ${spanishClock(fh.until)}. Dile que su hijo o hija venga ese día a las ${spanishClock(fh.from)} a conocer y que si le gusta puede quedarse e inscribirse ahí mismo. No llames book_trial. Dile que una persona del equipo le escribe para confirmar (esa frase le pasa el chat al equipo; pon escalation_reason "primera hora gratis ${c.name}").`,
    );
  }
  lines.push(
    "- Es para cualquier familia, viva o no en la Ciudad de México: no preguntes dónde vive.",
    "- No ofrezcas clases de adultos. Solo si el papá o la mamá lo pide, contéstale sobre eso.",
  );
  return lines;
}

// ---- the site's paid signal (2026-12-08) --------------------------------------------
//
// The course page charges online (Mercado Pago). Before this, the bot never
// learnt a family had paid, so a parent who paid could still get «¿Te aparto
// su lugar?». The site now calls POST /api/course/paid (routes/course-paid.ts)
// once the payment is approved; the bot stores a per-phone marker and from then
// on: no course follow-up is armed or sent (stop `course_paid`), no free-trial
// drip either, and the brain's <curso> block says the family already paid.
// kv switch `course_paid_signal` (missing = on, "0" = off: markers are still
// stored, but nothing reads them and nothing is cancelled).

/** kv kill switch of the paid signal. */
export const COURSE_PAID_SIGNAL_KEY = "course_paid_signal";

/** The durable "this phone paid course <key>" marker (kv JSON). */
export interface CoursePaidMarker {
  courseKey: string;
  /** Latest payment id the site sent. */
  paymentId: string;
  /** First paid signal (epoch s). */
  paidAt: number;
  /** Payments received for this course and phone (a second child paid apart ⇒ 2). */
  payments: number;
  amount?: number;
  option?: string;
  children?: number;
}

/** kv key of the marker (phone = contacts.phone shape). */
export function coursePaidKvKey(courseKey: string, phone: string): string {
  return `course_paid:${courseKey}:${phone}`;
}

/** kv key of the idempotency claim: one per payment id, whatever the phone. */
export function coursePaymentKvKey(paymentId: string): string {
  return `course_payment:${paymentId}`;
}

/** Pure. The marker kv keys to read for a phone: one per course still running. */
export function coursePaidKeysFor(
  phone: string,
  now: number,
  courses: readonly CourseConfig[] = shippedCourses(),
): string[] {
  return courses.filter((c) => courseLive(c, now)).map((c) => coursePaidKvKey(c.key, phone));
}

/** Pure. kv JSON → marker (garbage ⇒ null). */
export function parseCoursePaidMarker(raw: string | null | undefined): CoursePaidMarker | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CoursePaidMarker>;
    if (!v || typeof v.courseKey !== "string" || typeof v.paymentId !== "string" || typeof v.paidAt !== "number") return null;
    const out: CoursePaidMarker = {
      courseKey: v.courseKey,
      paymentId: v.paymentId,
      paidAt: v.paidAt,
      payments: typeof v.payments === "number" && v.payments > 0 ? v.payments : 1,
    };
    if (typeof v.amount === "number") out.amount = v.amount;
    if (typeof v.option === "string") out.option = v.option;
    if (typeof v.children === "number") out.children = v.children;
    return out;
  } catch {
    return null;
  }
}

/** A validated body of POST /api/course/paid. */
export interface CoursePaidInput {
  /** As the site sent it, digits only. */
  phoneDigits: string;
  courseKey: string;
  paymentId: string;
  amount?: number;
  option?: string;
  children?: number;
  payerName?: string;
}

export type CoursePaidParse = { ok: true; value: CoursePaidInput } | { ok: false; error: string };

/** Free text from the site: control chars out, spaces folded, only safe characters, capped. */
export function cleanSiteLabel(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[^\p{L}\p{N} .,:;()+\-–—/·#%$]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Pure. Strict validation of the site's JSON body. Required: phone (10–15
 * digits after stripping +, spaces, dashes), courseKey (a configured course),
 * paymentId (1–64 of [A-Za-z0-9_-], a number is accepted). Optional, rejected
 * when present with the wrong type: amount (number > 0, ≤ 1,000,000), option
 * (string ≤ 120), children (integer 1–20, or an array whose length is taken),
 * payerName (string ≤ 80). Unknown fields are ignored.
 */
export function parseCoursePaidBody(
  body: unknown,
  courses: readonly CourseConfig[] = shippedCourses(),
): CoursePaidParse {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "bad_body" };
  const b = body as Record<string, unknown>;
  const rawPhone = typeof b.phone === "string" ? b.phone : typeof b.phone === "number" ? String(b.phone) : "";
  if (!/^[+\d\s().-]{10,24}$/.test(rawPhone.trim())) return { ok: false, error: "phone" };
  const phoneDigits = rawPhone.replace(/\D/g, "");
  if (phoneDigits.length < 10 || phoneDigits.length > 15) return { ok: false, error: "phone" };
  const courseKey = typeof b.courseKey === "string" ? b.courseKey.trim() : "";
  if (!courseKey || !courses.some((c) => c.key === courseKey)) return { ok: false, error: "courseKey" };
  const pid =
    typeof b.paymentId === "string" ? b.paymentId.trim() : typeof b.paymentId === "number" && Number.isInteger(b.paymentId) ? String(b.paymentId) : "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(pid)) return { ok: false, error: "paymentId" };
  const out: CoursePaidInput = { phoneDigits, courseKey, paymentId: pid };
  if (b.amount !== undefined && b.amount !== null) {
    if (typeof b.amount !== "number" || !Number.isFinite(b.amount) || b.amount <= 0 || b.amount > 1_000_000) {
      return { ok: false, error: "amount" };
    }
    out.amount = Math.round(b.amount * 100) / 100;
  }
  if (b.option !== undefined && b.option !== null) {
    if (typeof b.option !== "string" || b.option.length > 120) return { ok: false, error: "option" };
    const o = cleanSiteLabel(b.option, 120);
    if (o) out.option = o;
  }
  if (b.children !== undefined && b.children !== null) {
    const n = Array.isArray(b.children) ? b.children.length : b.children;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 20) return { ok: false, error: "children" };
    out.children = n;
  }
  if (b.payerName !== undefined && b.payerName !== null) {
    if (typeof b.payerName !== "string" || b.payerName.length > 80) return { ok: false, error: "payerName" };
    const p = cleanSiteLabel(b.payerName, 80);
    if (p) out.payerName = p;
  }
  return { ok: true, value: out };
}

/** Pure. The marker after this payment (a repeat id is filtered out earlier by the claim). */
export function mergeCoursePaidMarker(prev: CoursePaidMarker | null, input: CoursePaidInput, now: number): CoursePaidMarker {
  const m: CoursePaidMarker = {
    courseKey: input.courseKey,
    paymentId: input.paymentId,
    paidAt: prev?.paidAt ?? now,
    payments: (prev?.payments ?? 0) + 1,
  };
  const amount = input.amount ?? prev?.amount;
  const option = input.option ?? prev?.option;
  const children = input.children ?? prev?.children;
  if (amount !== undefined) m.amount = amount;
  if (option !== undefined) m.option = option;
  if (children !== undefined) m.children = children;
  return m;
}

function money(n: number): string {
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/**
 * Pure. The one #wa-leads line for a paid signal: last 4 digits only (no
 * name), option and amount when the site sent them, whether the bot knows the
 * chat, and how many follow-ups were stopped.
 */
export function coursePaidNote(input: {
  course: CourseConfig;
  phone: string;
  option?: string;
  amount?: number;
  children?: number;
  contactFound: boolean;
  cancelled: number;
}): string {
  const tail = input.phone.replace(/\D/g, "").slice(-4);
  const parts = [input.option, input.children ? `${input.children} ${input.children === 1 ? "niño" : "niños"}` : "", input.amount !== undefined ? money(input.amount) : ""].filter(Boolean);
  const detail = parts.length ? ` — ${parts.join(" · ")}` : "";
  const chat = input.contactFound
    ? input.cancelled > 0
      ? ` Se detuvieron ${input.cancelled} seguimiento(s) automático(s); el bot ya no le vende el curso.`
      : " El bot ya no le manda seguimientos ni le vende el curso."
    : " Ese número no tiene chat con el bot (pagó desde la página).";
  return `💳 Una familia pagó el ${input.course.name} en la página (WhatsApp …${tail})${detail}.${chat}`;
}

/**
 * Pure. The <curso> block for a family that already paid: answer logistics
 * from the course info, never sell, never ask for a payment again; anything
 * about money or changes goes to a person.
 */
export function coursePaidContextLines(c: CourseConfig, m: CoursePaidMarker): string[] {
  const what = [m.option ? `opción: ${cleanSiteLabel(m.option, 120)}` : "", m.children ? `${m.children} ${m.children === 1 ? "niño" : "niños"}` : ""]
    .filter(Boolean)
    .join("; ");
  return [
    "<curso>",
    `Esta familia YA PAGÓ el ${c.name} en la página${what ? ` (${what})` : ""}. Ya está inscrita: no es un lead por vender.`,
    "- No le vendas el curso: no le mandes precios, la página para apartar ni links de pago, no le preguntes si quiere apartar y nunca le pidas que pague otra vez.",
    "- Contesta lo práctico (fechas, horario, qué traer, dónde es, cómo llegar) solo con datos de <campaign_info> o de tu información. Si no lo tienes, dile que alguien del equipo le confirma; no lo inventes.",
    `- Si pregunta por su pago, factura, un cambio de fechas u horario, inscribir a otro hijo, o un reembolso: dile que alguien del equipo le escribe y pon escalation_reason "curso pagado: <tema>".`,
    "- No ofrezcas clase de prueba, día gratis ni clases de adultos, salvo que lo pida.",
    "</curso>",
  ];
}

// ---- confirmation to the parent after the paid signal (2026-12-15) --------------------
//
// The site's thank-you page promises "Te escribimos por WhatsApp para
// confirmar". recordCoursePaid (cron/course-followups.ts) queues ONE followups
// row of kind `course_paid_confirm` per payment id (airtable_record_id
// `pay:<id>`: UNIQUE(phone, kind, record) dedupes), due now or at 08:00 CDMX
// when it lands in quiet hours. The 5-minute cron sends it: free-form text in
// an open 24 h window, else the course's APPROVED UTILITY template with {{1}} =
// the option. kv switch `course_paid_confirm` (missing = on, "0" = off). Not a
// chasing kind: a decline marker, a hand-off and the `course_paid` stop leave
// it alone; opt-out stops it.

/** kv kill switch of the confirmation. */
export const COURSE_PAID_CONFIRM_KEY = "course_paid_confirm";

/** The followups kind. */
export const COURSE_PAID_CONFIRM_KIND = "course_paid_confirm";

/** An open window this close to its 24 h end counts as closed (the send could cross it). */
export const COURSE_PAID_CONFIRM_WINDOW_MARGIN = 15 * 60;

/** kv "the confirmation of this payment went out" (claimed before the send, released on a definite failure). */
export function coursePaidConfirmSentKey(paymentId: string): string {
  return `course_paid_confirm_sent:${paymentId}`;
}

/** followups.airtable_record_id of the row: one per payment id. */
export function coursePaidConfirmToken(paymentId: string): string {
  return `pay:${paymentId}`;
}

/** Pure. The site's $10 test payments ("PRUEBA …") never get a confirmation. */
export function isTestCoursePayment(option: string | undefined | null): boolean {
  return /^\s*prueba\b/i.test(option ?? "");
}

/** Pure. "{option}" + ", N niños" when 2+; null when the site sent no option. */
export function coursePaidOptionText(input: { option?: string | null; children?: number | null }): string | null {
  const o = cleanSiteLabel(input.option ?? "", 120);
  if (!o) return null;
  const n = input.children ?? 1;
  return n > 1 ? `${o}, ${n} niños` : o;
}

const PEQUE_ONE = "tu peque la va a pasar";
const PEQUE_MANY = "tus peques la van a pasar";

/**
 * Pure. The free-form confirmation from the configured text: {opcion} filled
 * (no option ⇒ the ": {opcion}" clause is dropped so the sentence still reads
 * right), and "tus peques la van a pasar" for 2+ children.
 */
export function coursePaidConfirmText(text: string, input: { option?: string | null; children?: number | null }): string {
  const opt = coursePaidOptionText(input);
  let out = opt === null ? text.replace(/:\s*\{opcion\}/g, "").replace(/\{opcion\}/g, "") : text.replace(/\{opcion\}/g, opt);
  if ((input.children ?? 1) > 1) out = out.replace(PEQUE_ONE, PEQUE_MANY);
  return out;
}

/** Pure. The template's {{1}}: the option text, else the course name (a template variable can't be empty). */
export function coursePaidTemplateParam(course: { name: string }, input: { option?: string | null; children?: number | null }): string {
  return coursePaidOptionText(input) ?? course.name;
}

/** The row's note (JSON): what the send needs, nothing personal. */
export interface CoursePaidConfirmNote {
  paymentId: string;
  courseKey: string;
  option?: string;
  children?: number;
}

/** Pure. note JSON → payload (garbage ⇒ null). */
export function parseCoursePaidConfirmNote(raw: string | null | undefined): CoursePaidConfirmNote | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CoursePaidConfirmNote>;
    if (!v || typeof v.paymentId !== "string" || !v.paymentId || typeof v.courseKey !== "string") return null;
    const out: CoursePaidConfirmNote = { paymentId: v.paymentId, courseKey: v.courseKey };
    if (typeof v.option === "string" && v.option) out.option = v.option;
    if (typeof v.children === "number" && Number.isInteger(v.children) && v.children > 0) out.children = v.children;
    return out;
  } catch {
    return null;
  }
}

/**
 * Pure. Queue a confirmation for this paid signal? `skip` reasons: `no_config`
 * (the course has no paidConfirm), `off` (switch), `test_payment` ("PRUEBA").
 * Otherwise due now, or 08:00 CDMX when `now` is in quiet hours (cron/quiet.ts
 * isQuietHour — the same window every unsolicited send uses).
 */
export function coursePaidConfirmPlan(input: {
  course: CourseConfig;
  option?: string | null;
  switchOn: boolean;
  now: number;
}): { act: "skip"; reason: "no_config" | "off" | "test_payment" } | { act: "queue"; dueAt: number } {
  if (!input.course.paidConfirm?.text || !input.course.paidConfirm.template) return { act: "skip", reason: "no_config" };
  if (!input.switchOn) return { act: "skip", reason: "off" };
  if (isTestCoursePayment(input.option)) return { act: "skip", reason: "test_payment" };
  return { act: "queue", dueAt: shiftOutOfQuiet(input.now) };
}

export type CoursePaidConfirmDecision =
  | { act: "stop"; reason: "off" | "no_config" | "bad_note" | "already_sent" | "opted_out" | "test_payment" }
  | { act: "wait"; retryAt: number }
  | { act: "text" }
  | { act: "template" };

/**
 * Pure. Send time of a `course_paid_confirm` row. Order: config / note / switch
 * / test payment / opt-out / already sent ⇒ stop; quiet hours ⇒ 08:00 CDMX;
 * then the channel: a known chat whose last inbound is inside the 24 h window
 * (minus COURSE_PAID_CONFIRM_WINDOW_MARGIN) ⇒ free-form text; a closed window
 * or no chat at all ⇒ the template. Nothing about declines, hand-offs, bookings
 * or the `course_paid` marker: this answers a payment the parent just made.
 */
export function coursePaidConfirmDecision(input: {
  hasConfig: boolean;
  note: CoursePaidConfirmNote | null;
  switchOn: boolean;
  optedOut: boolean;
  alreadySent: boolean;
  contactExists: boolean;
  lastInbound: number | null;
  now: number;
}): CoursePaidConfirmDecision {
  if (!input.hasConfig) return { act: "stop", reason: "no_config" };
  if (!input.note) return { act: "stop", reason: "bad_note" };
  if (!input.switchOn) return { act: "stop", reason: "off" };
  if (isTestCoursePayment(input.note.option)) return { act: "stop", reason: "test_payment" };
  if (input.optedOut) return { act: "stop", reason: "opted_out" };
  if (input.alreadySent) return { act: "stop", reason: "already_sent" };
  if (isQuietHour(input.now)) return { act: "wait", retryAt: shiftOutOfQuiet(input.now) };
  const open =
    input.contactExists &&
    input.lastInbound !== null &&
    input.now - input.lastInbound < DAY - COURSE_PAID_CONFIRM_WINDOW_MARGIN;
  return open ? { act: "text" } : { act: "template" };
}
