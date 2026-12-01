// Stale relative dates (2026-11-11 review): a draft written at 19:00 that says
// "mañana sábado a las 10 am" means Saturday — sent at 08:00 the next day it
// would invite the lead to SUNDAY. Same for "hoy a las 6 pm" approved at 18:40.
// Before any draft leaves late (a human tapping Aprobar long after, the timeout
// send, the 08:00 release of an overnight draft) this re-reads the text against
// the send time. Pure: no clock, no I/O; fake clocks in test/stale-dates.test.ts.
//
// Deliberately conservative: a false positive only costs a regenerated reply
// (or a human edit); a false negative sends a wrong day. Times we cannot pin to
// a day ("a las 7" with no am/pm) are ignored.

import { CDMX_OFFSET_SECONDS, DAY } from "../cron/time.js";

export type StaleDateIssue =
  | { kind: "day_changed"; word: string }
  | { kind: "time_passed"; time: string }
  /** "mañana sábado" on a Saturday: the relative word and the weekday disagree. */
  | { kind: "weekday_mismatch"; phrase: string };

/** Lowercase, accents folded, so "mañana" / "manana" match alike. */
function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

// "hoy", "esta tarde/noche", "en la noche", "ahorita", "today", "tonight"…
const TODAY_RE =
  /\bhoy\b|\besta (?:tarde|noche|manana)\b|\ben la noche\b|\bahorita\b|\btoday\b|\btonight\b|\bthis (?:morning|afternoon|evening)\b/;
// "mañana" = tomorrow, but NOT "en/por/de la mañana", "esta mañana"; the plural
// ("las mañanas") is always "mornings".
const TOMORROW_RE = /(?<!\b(?:la|esta|una|cada)\s)\bmanana\b|\btomorrow\b/;
const WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const WEEKDAYS_EN = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
// "6 pm", "6:30 pm", "10 am", "7 p.m." — explicit meridiem only.
const TIME_RE = /\b(\d{1,2})(?::([0-5]\d))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])/g;

/** CDMX calendar day index (days since epoch) and minute-of-day. */
function local(epoch: number): { day: number; minute: number; weekday: number } {
  const t = epoch + CDMX_OFFSET_SECONDS;
  const day = Math.floor(t / DAY);
  // 1970-01-01 was a Thursday (4).
  return { day, minute: Math.floor((t - day * DAY) / 60), weekday: (day + 4) % 7 };
}

/** Explicit-meridiem clock times in the text, as minutes of the day. */
export function clockMinutes(text: string): { minute: number; label: string }[] {
  const out: { minute: number; label: string }[] = [];
  for (const m of fold(text).matchAll(TIME_RE)) {
    let h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    if (h < 1 || h > 12) continue;
    const pm = m[3]!.startsWith("p");
    if (pm && h !== 12) h += 12;
    if (!pm && h === 12) h = 0;
    out.push({ minute: h * 60 + min, label: m[0].trim() });
  }
  return out;
}

/**
 * Clock times WITHOUT a meridiem after "a la(s)" ("te esperamos hoy a las 11",
 * 2026-11 week review: sent at 11:40, after the class began). Candidates are
 * the am and pm readings that fall inside class hours (06:00–22:00); 24 h
 * forms ("a las 18:00") have one reading. Explicit-meridiem times are left to
 * clockMinutes.
 */
export function bareClockCandidates(text: string): { minutes: number[]; label: string }[] {
  const out: { minutes: number[]; label: string }[] = [];
  const re = /\ba las? (\d{1,2})(?::([0-5]\d))?(?![\d:]|\s*(?:a\.?\s?m\b|p\.?\s?m\b|a\.\s?m|p\.\s?m))/g;
  for (const m of fold(text).matchAll(re)) {
    const h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    if (h > 23) continue;
    const readings = h >= 13 || h === 0 ? [h * 60 + min] : h === 12 ? [12 * 60 + min] : [h * 60 + min, (h + 12) * 60 + min];
    const minutes = readings.filter((x) => x >= 6 * 60 && x <= 22 * 60);
    if (minutes.length) out.push({ minutes, label: m[0].trim() });
  }
  return out;
}

const WEEKDAY_ALT = [...WEEKDAYS, ...WEEKDAYS_EN].join("|");
// "hoy sábado", "mañana, sábado", "mañana es sábado", "mañana el sábado 6",
// "today Saturday", "tomorrow (is) Sunday". Not "en/la mañana sábado".
const RELATIVE_WEEKDAY_RE = new RegExp(
  `(?<!\\b(?:la|esta|una|cada|en)\\s)\\b(hoy|manana|today|tomorrow)\\s*,?\\s*(?:(?:es|el|is)\\s+)?(${WEEKDAY_ALT})\\b`,
  "g",
);

/**
 * Pure. A relative day word glued to a weekday that is not that day at `at`
 * ("mañana sábado" sent on the Saturday itself, "hoy viernes" sent on
 * Saturday). Wrong whoever wrote it and whenever: checked on every send.
 */
export function weekdayMismatch(text: string, at: number): StaleDateIssue | null {
  const t = fold(text);
  const today = local(at).weekday;
  for (const m of t.matchAll(RELATIVE_WEEKDAY_RE)) {
    const rel = m[1]!;
    const wd = m[2]!;
    const idx = WEEKDAYS.indexOf(wd) >= 0 ? WEEKDAYS.indexOf(wd) : WEEKDAYS_EN.indexOf(wd);
    const want = rel === "hoy" || rel === "today" ? today : (today + 1) % 7;
    if (idx !== want) return { kind: "weekday_mismatch", phrase: m[0].replace(/manana/g, "mañana").replace(/sabado/g, "sábado").replace(/miercoles/g, "miércoles") };
  }
  return null;
}

/** Minutes before a class that are too late to still offer it. */
export const TOO_LATE_BEFORE_CLASS_MIN = 30;

/**
 * Does `text`, written at `writtenAt`, still mean the same thing at `sendAt`?
 * - day_changed: the CDMX day rolled over and the text says hoy / mañana /
 *   esta tarde / en la noche (or today/tomorrow/tonight): those now point at
 *   a different day than the draft meant.
 * - time_passed: same day, the text says "hoy" (or names today's weekday) and
 *   a clock time that was still ahead when written is now past, or less than
 *   TOO_LATE_BEFORE_CLASS_MIN away.
 * Null = safe to send as written.
 */
export function staleDateIssue(
  text: string,
  writtenAt: number,
  sendAt: number,
  opts: { tooCloseMin?: number } = {},
): StaleDateIssue | null {
  if (sendAt <= writtenAt) return weekdayMismatch(text, sendAt);
  const tooClose = opts.tooCloseMin ?? TOO_LATE_BEFORE_CLASS_MIN;
  const t = fold(text);
  const w = local(writtenAt);
  const s = local(sendAt);
  const today = t.match(TODAY_RE);
  const tomorrow = t.match(TOMORROW_RE);
  if (s.day !== w.day) {
    const word = today?.[0] ?? tomorrow?.[0];
    if (word) return { kind: "day_changed", word: word.replace(/manana/g, "mañana") };
  }
  const mismatch = weekdayMismatch(text, sendAt);
  if (mismatch) return mismatch;
  // A clock time "for today": the text says hoy/esta tarde, or names the send
  // day's weekday. (A same-day "mañana" offer can't have passed yet.)
  const namesSendDay =
    new RegExp(`\\b(?:${WEEKDAYS[s.weekday]}|${WEEKDAYS_EN[s.weekday]})\\b`).test(t);
  if (!today && !namesSendDay) return null;
  // Was still ahead (or not today at all) when written, too close/past now.
  const aheadWhenWritten = (minute: number): boolean => s.day !== w.day || minute > w.minute;
  const late = (minute: number): boolean => minute <= s.minute + tooClose;
  for (const c of clockMinutes(text)) {
    if (aheadWhenWritten(c.minute) && late(c.minute)) return { kind: "time_passed", time: c.label };
  }
  // "a las 11" with no am/pm: the nearest reading that was still ahead when
  // the draft was written is what it meant.
  for (const c of bareClockCandidates(text)) {
    const meant = c.minutes.find(aheadWhenWritten);
    if (meant !== undefined && late(meant)) return { kind: "time_passed", time: c.label };
  }
  return null;
}

/**
 * Pure. The check every path runs before a draft leaves (Aprobar, the
 * timeout best-bet, the night best-bet, an Editar that keeps the draft's
 * words). A weekday mismatch, a day change since it was written and a clock
 * time already PAST are checked on every send, however young the draft (a
 * draft written 23:50 and sent 00:05 said "mañana" about the wrong day). A
 * time that is merely close (< 30 min away) only counts once the draft is
 * `staleAfterSec` old — a fresh "hoy a las 6 pm" at 17:40 is the bot's call.
 */
export function lateSendIssue(text: string, writtenAt: number, sendAt: number, staleAfterSec: number): StaleDateIssue | null {
  const old = sendAt - writtenAt >= staleAfterSec;
  return staleDateIssue(text, writtenAt, sendAt, old ? {} : { tooCloseMin: 0 });
}

/** Sentences, accent-folded and squashed, for "did the edit keep this line?". */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…\n])/)
    .map((x) => fold(x).replace(/[^\p{L}\p{N}:]+/gu, " ").trim())
    .filter(Boolean);
}

/**
 * Pure. A staff EDIT of a draft, sent at `sendAt`. The week of 2026-11-24 two
 * of three «mañana sábado»-on-Saturday sends were drafts a person had edited:
 * Editar was the way around Aprobar's refusal. Now:
 *  - an edit that left the text unchanged is an approval: lateSendIssue;
 *  - otherwise the sentences the edit KEPT from the draft are judged as the
 *    draft's (written at `writtenAt`) — a person who rewrote the day wrote it
 *    now; a person who fixed a typo next to it did not re-date it;
 *  - and the whole edit gets the weekday check at `sendAt`.
 */
export function editedSendIssue(
  edit: string,
  draft: string | null | undefined,
  writtenAt: number,
  sendAt: number,
  staleAfterSec: number,
): StaleDateIssue | null {
  const mismatch = weekdayMismatch(edit, sendAt);
  if (mismatch) return mismatch;
  const d = draft ?? "";
  if (!d.trim()) return null;
  const kept = new Set(sentences(d));
  const carried = edit
    .split(/(?<=[.!?…\n])/)
    .filter((x) => {
      const n = fold(x).replace(/[^\p{L}\p{N}:]+/gu, " ").trim();
      return n && kept.has(n);
    });
  if (!carried.length) return null;
  return lateSendIssue(carried.join(" "), writtenAt, sendAt, staleAfterSec);
}

/** One-line Spanish label for a card / Slack note. */
export function staleDateLabel(issue: StaleDateIssue): string {
  switch (issue.kind) {
    case "day_changed":
      return `el borrador dice «${issue.word}» pero se escribió otro día`;
    case "time_passed":
      return `el borrador ofrece las ${issue.time} y esa hora ya pasó (o falta muy poco)`;
    case "weekday_mismatch":
      return `el mensaje dice «${issue.phrase}» y ese día no corresponde a la fecha de hoy`;
  }
}
