// Every "(día) (hora)" a reply names, checked against the real grid for the
// lead's AGE BAND (2026-10-11). Pure — unit-tested with fixed clocks.
//
// Why: guardUnverifiedSlotClaim's pairing tier only reads copy with ONE day and
// ONE hour, so multi-offer replies went unchecked — and the audit's worst
// slot errors were exactly there: "el lunes a la 1:15 pm" re-offered four
// times to a Mini Muay Thai parent (Mini runs lun/mié 3:15 pm, sáb 1:15 pm),
// "No hay Kids el sábado" (there are two), Sunday-morning classes. Here each
// hour is paired with the nearest day named before it in the same sentence
// (or right after it), and a pair is only judged when that day is explicit —
// a weekday name, or "hoy"/"mañana" resolved from the <context> clock. Copy
// with no day stays untouched (low false positives over full coverage).

import { SLOTS, type Slot } from "./slots.gen.js";
import { CLIENT } from "../client.gen.js";
import { bandLabel, slotGroup, slotMatchesBand, slotOpenToBand, type ProgramBand } from "../services/age-band.js";
import type { ClosedDate } from "../client-config.js";
import { findDateRefs, weekdayOfYmd } from "./stated-date.js";
import { scheduleOn } from "./tools.js";

const WEEKDAY_ES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"] as const;

/** Lowercase + strip accents WITHOUT changing string length (positions stay valid). */
function fold(s: string): string {
  return s
    .toLowerCase()
    .replace(/[áàä]/g, "a")
    .replace(/[éèë]/g, "e")
    .replace(/[íìï]/g, "i")
    .replace(/[óòö]/g, "o")
    .replace(/[úùü]/g, "u")
    .replace(/ñ/g, "n");
}

const DAY_TOKEN_RE =
  /\b(hoy|pasado\s+manana|manana|lunes|martes|miercoles|jueves|viernes|sabados?|domingos?)\b/g;
const DAY_INDEX: Record<string, number> = {
  lunes: 0, martes: 1, miercoles: 2, jueves: 3, viernes: 4, sabado: 5, sabados: 5, domingo: 6, domingos: 6,
};

interface DayTok {
  at: number;
  end: number;
  weekday: number;
}

interface TimeTok {
  at: number;
  end: number;
  /** Candidate "HH:mm" readings (a bare "a las 4" may be 04:00 or 16:00). */
  times: string[];
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function meridiem(h: number, m: string | undefined): number {
  if (!m) return h;
  if (/p/.test(m)) return h === 12 ? 12 : h + 12;
  return h === 12 ? 0 : h;
}

function dayTokens(t: string, todayWd: number): DayTok[] {
  const out: DayTok[] = [];
  for (const m of t.matchAll(DAY_TOKEN_RE)) {
    const w = m[1]!;
    const at = m.index ?? 0;
    let wd: number | undefined;
    if (w === "hoy") wd = todayWd;
    else if (/^pasado/.test(w)) wd = (todayWd + 2) % 7;
    else if (w === "manana") {
      // "en/de/por la mañana" is a time of day, not tomorrow.
      if (/\b(?:la|las)\s+$/.test(t.slice(Math.max(0, at - 6), at))) continue;
      wd = (todayWd + 1) % 7;
    } else wd = DAY_INDEX[w];
    if (wd !== undefined) out.push({ at, end: at + m[0].length, weekday: wd });
  }
  return out;
}

const MER = "(a\\.?\\s?m\\.?|p\\.?\\s?m\\.?)";

function timeTokens(t: string): TimeTok[] {
  const out: TimeTok[] = [];
  const taken = (a: number, b: number) => out.some((x) => a < x.end && b > x.at);
  // "7 u 8 am" — one meridiem covering a run of hours.
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})((?:\\s*(?:,|u|o|y)\\s*\\d{1,2})+)\\s*${MER}(?![a-z])`, "g"))) {
    const at = m.index ?? 0;
    for (const h of m[0].matchAll(/\d{1,2}/g)) {
      const raw = Number(h[0]);
      const hAt = at + (h.index ?? 0);
      if (raw >= 1 && raw <= 12) out.push({ at: hAt, end: hAt + h[0].length, times: [`${pad2(meridiem(raw, m[3]))}:00`] });
    }
  }
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2}):(\\d{2})\\s*${MER}?`, "g"))) {
    const at = m.index ?? 0;
    const end = at + m[0].length;
    if (taken(at, end)) continue;
    const raw = Number(m[1]);
    const min = Number(m[2]);
    if (raw > 23 || min > 59) continue;
    if (m[3] || raw > 12) {
      const h = m[3] && raw <= 12 ? meridiem(raw, m[3]) : raw;
      out.push({ at, end, times: [`${pad2(h % 24)}:${pad2(min)}`] });
    } else {
      out.push({ at, end, times: [`${pad2(raw)}:${pad2(min)}`, `${pad2(raw + 12)}:${pad2(min)}`] });
    }
  }
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})\\s*${MER}(?![a-z])`, "g"))) {
    const at = m.index ?? 0;
    const end = at + m[0].length;
    if (taken(at, end)) continue;
    const raw = Number(m[1]);
    if (raw >= 1 && raw <= 12) out.push({ at, end, times: [`${pad2(meridiem(raw, m[2]))}:00`] });
  }
  for (const m of t.matchAll(/\ba\s+las?\s+(\d{1,2})(?![\d:])(?!\s*(?:a\.?\s?m|p\.?\s?m|hrs?|horas?\b|min))/g)) {
    const numAt = (m.index ?? 0) + m[0].length - m[1]!.length;
    const end = numAt + m[1]!.length;
    if (taken(numAt, end)) continue;
    const raw = Number(m[1]);
    if (raw >= 1 && raw <= 11) out.push({ at: numAt, end, times: [`${pad2(raw)}:00`, `${pad2(raw + 12)}:00`] });
    else if (raw === 12 || (raw >= 13 && raw <= 23)) out.push({ at: numAt, end, times: [`${pad2(raw)}:00`] });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Sentence boundaries: newline, ?/!/¿/¡, or a period followed by a space. */
function sentenceBounds(t: string, at: number): [number, number] {
  const isBreak = (i: number) => {
    const c = t[i];
    if (c === "\n" || c === "?" || c === "!" || c === "¿" || c === "¡") return true;
    return c === "." && /\s/.test(t[i + 1] ?? "") && !/[ap]\.?\s?m$/.test(t.slice(Math.max(0, i - 5), i));
  };
  let a = at;
  while (a > 0 && !isBreak(a - 1)) a--;
  let b = at;
  while (b < t.length && !isBreak(b)) b++;
  return [a, b];
}

/** Discipline keys named in `seg`, each with the position of its LAST mention. */
function disciplinePositions(seg: string): { key: string; at: number }[] {
  const out: { key: string; at: number }[] = [];
  const add = (key: string, re: RegExp) => {
    let last = -1;
    for (const m of seg.matchAll(new RegExp(re.source, "g"))) last = m.index ?? last;
    if (last >= 0 && !out.some((x) => x.key === key)) out.push({ key, at: last });
  };
  add("baby", /baby\s*fight|\bbfc\b/);
  for (const svc of CLIENT.services) if (svc.match) add(svc.key, new RegExp(svc.match));
  return out;
}

/** "…, no Jiu-Jitsu", "ni Box", "en vez de MMA": words right before a mention that rule the discipline OUT. */
const RULED_OUT_BEFORE_RE = /(?:\b(?:no|ni|tampoco)\s+(?:es\s+|son\s+|seria\s+)?|\ben\s+(?:vez|lugar)\s+de\s+)$/;

/**
 * Like disciplinesIn, minus a discipline the copy names ONLY to rule it out
 * ("A esa edad es Mini Muay Thai, no Jiu-Jitsu 🙌 … miércoles 3:15 pm" —
 * 2026-12-01: the 3:15 was paired with Jiu-Jitsu and a correct reply was held
 * for a person). A discipline with at least one plain mention still counts.
 * Used only to pair an OFFERED hour with its discipline; denials ("no hay
 * Jiu-Jitsu a las 6") are judged by the claims check.
 */
function offeredDisciplinesIn(seg: string): string[] {
  const out: string[] = [];
  const consider = (key: string, re: RegExp) => {
    if (out.includes(key)) return;
    // One mention can match the pattern twice ("jiu" + "jitsu"): judge the
    // words before the START of each run of adjacent matches.
    let runStart = -1;
    let runEnd = -1;
    const plain = (start: number) => !RULED_OUT_BEFORE_RE.test(seg.slice(Math.max(0, start - 16), start));
    for (const m of seg.matchAll(new RegExp(re.source, "g"))) {
      const at = m.index ?? 0;
      if (runStart >= 0 && at - runEnd <= 2) {
        runEnd = at + m[0].length;
        continue;
      }
      if (runStart >= 0 && plain(runStart)) {
        out.push(key);
        return;
      }
      runStart = at;
      runEnd = at + m[0].length;
    }
    if (runStart >= 0 && plain(runStart)) out.push(key);
  };
  consider("baby", /baby\s*fight|\bbfc\b/);
  for (const svc of CLIENT.services) if (svc.match) consider(svc.key, new RegExp(svc.match));
  return out;
}

function disciplinesIn(seg: string): string[] {
  const out: string[] = [];
  if (/baby\s*fight|\bbfc\b/.test(seg)) out.push("baby");
  for (const svc of CLIENT.services) {
    if (svc.match && new RegExp(svc.match).test(seg) && !out.includes(svc.key)) out.push(svc.key);
  }
  return out;
}

function groupHint(seg: string): ProgramBand | null {
  if (/\bmini\b/.test(seg)) return "mini";
  if (/baby\s*fight|\bbfc\b/.test(seg)) return "baby";
  if (/\bteens?\b/.test(seg)) return "teens";
  if (/\bkids?\b|\bninos?\b|infantil/.test(seg)) return "kids";
  if (/\badultos?\b/.test(seg)) return "adults";
  return null;
}

export interface SlotClaimIssue {
  /** 0=Mon … 6=Sun — absent for a week-wide claim ("cerramos a las 8 pm"). */
  weekday?: number;
  /** "HH:mm" as read (first candidate) — absent for a "no hay … el sábado" claim. */
  time?: string;
  band: ProgramBand | null;
  /** Approver-facing Spanish line incl. the real options. */
  note: string;
}

export interface SlotClaimOpts {
  /** The lead's band when we have real evidence (qualification / campaign); null = any group. */
  band: ProgramBand | null;
  /** The lead's discipline key (adults only constrain on it). */
  discipline: string | null;
  schedule?: readonly Slot[];
  /** The lead's known child age in months: widens a TEEN lead's rows to the
   *  adult/Kids rows they may book (age-band.ts teenAdultRow) — only when the
   *  copy itself names no group ("Teens el sábado" stays strict). */
  ageMonths?: number | null;
}

function rowsFor(
  schedule: readonly Slot[],
  weekday: number,
  band: ProgramBand | null,
  open?: { ageMonths: number | null } | null,
  adultsToo = false,
): Slot[] {
  return schedule.filter(
    (s) =>
      s.weekday === weekday &&
      s.trial !== false &&
      (band === null ||
        (open ? slotOpenToBand(s, band, open.ageMonths) : slotMatchesBand(s, band)) ||
        (adultsToo && slotGroup(s) === "adult" && !s.pp)),
  );
}

function time12(hhmm: string): string {
  const [hs, ms] = hhmm.split(":");
  const h = Number(hs);
  return `${h % 12 === 0 ? 12 : h % 12}:${ms} ${h < 12 ? "am" : "pm"}`;
}

/** "4:00 pm Muay Thai, 5:00 pm Jiu-Jitsu" for a band's day. */
/**
 * Pure. The grid to judge `message` against (findSlotClaimIssues reads days as
 * weekdays): a weekday the copy pins to a "special" holiday-schedule date ("el
 * lunes" on Sat 14 = Mon 16, "hoy" on the day, "lunes 16") gets that date's
 * slots instead of the regular rows — unless the copy also names ANOTHER date
 * on the same weekday ("lunes 16 … y el lunes 23"), where the weekday is
 * ambiguous and the regular grid stays.
 */
export function scheduleForCopy(
  message: string,
  todayYmd: string,
  schedule: readonly Slot[] = SLOTS,
  closedDates: readonly ClosedDate[] = CLIENT.closedDates ?? [],
): readonly Slot[] {
  const special = new Set(closedDates.filter((c) => c.mode === "special").map((c) => c.date));
  if (special.size === 0) return schedule;
  const refs = findDateRefs(message, todayYmd).filter((r) => r.kind !== "week");
  let out = schedule;
  for (const ymd of new Set(refs.map((r) => r.ymd))) {
    if (!special.has(ymd)) continue;
    const wd = weekdayOfYmd(ymd);
    if (refs.some((r) => r.ymd !== ymd && weekdayOfYmd(r.ymd) === wd)) continue;
    out = scheduleOn(ymd, out, closedDates);
  }
  return out;
}

export function dayOptionsText(rows: readonly Slot[]): string {
  const seen: string[] = [];
  for (const s of rows.slice().sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))) {
    const what = s.name ?? CLIENT.services.find((x) => x.key === s.discipline)?.label ?? s.discipline;
    const label = `${time12(s.time)} ${what}`;
    if (!seen.includes(label)) seen.push(label);
  }
  return seen.join(", ");
}

// ---- range / summary claims (2026-10-21) -----------------------------------
//
// The pairing tier below only judges ONE named day + ONE hour. The nightly
// auditor kept catching schedule SUMMARIES that name no single slot yet are
// false: "lunes a viernes mañana y tarde" (Friday has nothing after 10 am),
// "todos los días de lunes a domingo, en la mañana y en la tarde-noche",
// "el horario cierra a las 8 pm" (Box runs until 10 pm Tue/Thu), "las clases
// de adultos empiezan a las 6 pm" (from 7 am), "Teens el sábado". Every rule
// below reads the generated grid (slots.gen.ts) — nothing is hardcoded — and
// leans to precision: anything ambiguous (no am/pm on a span, an exception
// word like "solo"/"salvo", two ranges in one sentence) is left alone.

const DAY_WORD = "(lunes|martes|miercoles|jueves|viernes|sabados?|domingos?)";
const RANGE_RE = new RegExp(`\\b(?:de\\s+)?${DAY_WORD}\\s+(?:a|al)\\s+${DAY_WORD}\\b`, "g");
const ALL_WEEK_RE = /\b(?:todos\s+los\s+dias|toda\s+la\s+semana)\b/g;
/** "entre semana" = lunes–viernes; "(el) fin de semana" = sábado–domingo. */
const WEEKDAYS_RE = /\bentre\s+semana\b/g;
const WEEKEND_RE = /\bfin(?:es)?\s+de\s+semana\b/g;
/** Words that make a summary sentence carry its own exception — never judged. */
const EXCEPTION_RE = /\b(?:solo|solamente|salvo|excepto|menos|pero|aunque|sin\s+contar)\b/;
/** The sentence itself says the slot takes no trial — a correct warning, not an offer. */
const NO_TRIAL_RE = /sparring|sin\s+(?:clase\s+de\s+)?prueba|no\s+(?:acepta|aplica|admite|tiene)\s+(?:clase\s+de\s+)?prueba|no\s+se\s+puede\s+agendar/;

/**
 * A part of the day or an hour (folded text): "por la tarde", "en la noche",
 * "mañanas", "después de las 10", "a las 6 pm", "7:30", "temprano". A denial
 * carrying one is limited to that part of the day, not the whole day.
 */
const PARTIAL_DAY_RE =
  /\b(?:por|en|de|a|durante)\s+la\s+(?:manana|tarde|noche)\b|\b(?:mananas|tardes|noches)\b|\btarde-?noche\b|\b(?:despues|antes)\s+de\s+(?:las?\s+)?\d|\ba\s+las?\s+\d|\b\d{1,2}(?::\d{2})?\s*(?:a\.?\s?m\b|p\.?\s?m\b|hrs?\b|horas\b)|\b\d{1,2}:\d{2}\b|\btemprano\b|\bmediodia\b|\bvespertin|\bmatutin|\bnocturn/;

interface DayGroup {
  at: number;
  end: number;
  days: number[];
  /** A "lunes a viernes" / "todos los días" claim (vs one named day). */
  range: boolean;
}

function dayGroups(t: string, todayWd: number): DayGroup[] {
  const out: DayGroup[] = [];
  for (const m of t.matchAll(RANGE_RE)) {
    const a = DAY_INDEX[m[1]!];
    const b = DAY_INDEX[m[2]!];
    if (a === undefined || b === undefined || a === b) continue;
    const days: number[] = [];
    for (let d = a; ; d = (d + 1) % 7) {
      days.push(d);
      if (d === b) break;
    }
    const at = m.index ?? 0;
    out.push({ at, end: at + m[0].length, days, range: true });
  }
  for (const m of t.matchAll(ALL_WEEK_RE)) {
    const at = m.index ?? 0;
    out.push({ at, end: at + m[0].length, days: [0, 1, 2, 3, 4, 5, 6], range: true });
  }
  for (const m of t.matchAll(WEEKDAYS_RE)) {
    const at = m.index ?? 0;
    out.push({ at, end: at + m[0].length, days: [0, 1, 2, 3, 4], range: true });
  }
  for (const m of t.matchAll(WEEKEND_RE)) {
    const at = m.index ?? 0;
    out.push({ at, end: at + m[0].length, days: [5, 6], range: true });
  }
  for (const d of dayTokens(t, todayWd)) {
    if (out.some((g) => g.range && d.at >= g.at && d.end <= g.end)) continue;
    out.push({ at: d.at, end: d.end, days: [d.weekday], range: false });
  }
  return out.sort((x, y) => x.at - y.at);
}

/** The day group a phrase at [at, end) talks about: nearest before it in the sentence, else right after. */
function groupFor(groups: DayGroup[], sa: number, sb: number, at: number, end: number): DayGroup | undefined {
  const before = groups.filter((g) => g.end <= at && g.at >= sa).pop();
  return before ?? groups.find((g) => g.at >= end && g.at <= Math.min(sb, end + 25));
}

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

function hm12(min: number): string {
  return time12(`${pad2(Math.floor(min / 60) % 24)}:${pad2(min % 60)}`);
}

function clockMin(h: number, m: string | undefined, mer: string | undefined): number | null {
  if (mer) {
    if (h < 1 || h > 12) return null;
    h = meridiem(h, mer);
  }
  const mm = m === undefined ? 0 : Number(m);
  if (h > 23 || mm > 59) return null;
  return h * 60 + mm;
}

/** Every reading of a clock time in a claim ("a las 8" → 8:00 and 20:00), in minutes. */
function readings(h: number, m: string | undefined, mer: string | undefined): number[] {
  if (mer) {
    const v = clockMin(h, m, mer);
    return v === null ? [] : [v];
  }
  const v = clockMin(h, m, undefined);
  if (v === null) return [];
  return h >= 1 && h <= 11 ? [v, v + 12 * 60] : [v];
}

interface Span {
  at: number;
  end: number;
  /** null for an end-only "hasta las 10 pm". */
  from: number | null;
  to: number;
}

const HH = "(\\d{1,2})(?::(\\d{2}))?";

/**
 * "de 7 am a 9 pm", "desde las 7 am hasta las 9 pm", "(6-7 pm)", "hasta las
 * 10 pm". These name the edges of a schedule, not class start times, so the
 * pairing tier skips their hours (the KB's own canonical summary "desde las
 * 7 am hasta las 9 pm de lunes a jueves" used to be flagged as "lunes 9 pm
 * no existe"). A span with no am/pm at all is too ambiguous and is ignored.
 */
function spanTokens(t: string): Span[] {
  const out: Span[] = [];
  const overlaps = (a: number, b: number) => out.some((s) => a < s.end && b > s.at);
  const push = (at: number, len: number, h1: string, m1: string | undefined, r1: string | undefined, h2: string, m2: string | undefined, r2: string | undefined) => {
    if (!r1 && !r2) return;
    const a = Number(h1);
    const b = Number(h2);
    let from: number | null;
    let to: number | null;
    if (r1 && r2) {
      from = clockMin(a, m1, r1);
      to = clockMin(b, m2, r2);
    } else if (r2) {
      to = clockMin(b, m2, r2);
      const same = clockMin(a, m1, r2);
      from = same !== null && to !== null && same <= to ? same : clockMin(a, m1, "am");
    } else {
      from = clockMin(a, m1, r1);
      const same = clockMin(b, m2, r1);
      to = same !== null && from !== null && same >= from ? same : clockMin(b, m2, "pm");
    }
    if (from === null || to === null || to <= from) return;
    out.push({ at, end: at + len, from, to });
  };
  const SPAN_RE = new RegExp(`\\b(?:de|desde)\\s+(?:las?\\s+)?${HH}\\s*${MER}?\\s*(?:a|hasta|-|–)\\s*(?:las?\\s+)?${HH}\\s*${MER}?(?![a-z])`, "g");
  for (const m of t.matchAll(SPAN_RE)) push(m.index ?? 0, m[0].length, m[1]!, m[2], m[3], m[4]!, m[5], m[6]);
  const DASH_RE = new RegExp(`\\b${HH}\\s*${MER}?\\s*[-–]\\s*${HH}\\s*${MER}(?![a-z])`, "g");
  for (const m of t.matchAll(DASH_RE)) {
    if (!overlaps(m.index ?? 0, (m.index ?? 0) + m[0].length)) push(m.index ?? 0, m[0].length, m[1]!, m[2], m[3], m[4]!, m[5], m[6]);
  }
  const UNTIL_RE = new RegExp(`\\bhasta\\s+(?:las?\\s+)?${HH}\\s*${MER}(?![a-z])`, "g");
  for (const m of t.matchAll(UNTIL_RE)) {
    const at = m.index ?? 0;
    if (overlaps(at, at + m[0].length)) continue;
    const to = clockMin(Number(m[1]), m[2], m[3]);
    if (to !== null) out.push({ at, end: at + m[0].length, from: null, to });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Classes that EXIST that day for the band (sparring included); no band → every non-parent class. */
function existRows(schedule: readonly Slot[], wd: number, band: ProgramBand | null, disc: string | null): Slot[] {
  return schedule.filter(
    (s) =>
      s.weekday === wd &&
      (band ? slotMatchesBand(s, band) : !s.pp) &&
      (!disc || s.discipline === disc),
  );
}

const PARTS: { label: string; re: RegExp; from: number; to: number }[] = [
  { label: "la mañana", re: /\b(?:(?:en|por|de)\s+la\s+manana|mananas|manana\s+y\s+(?:tarde|noche))\b/, from: 6 * 60, to: 12 * 60 },
  { label: "la tarde", re: /(?<!buenas\s|llegar\s|llegues\s|llega\s|mas\s|muy\s)\btardes?\b/, from: 13 * 60, to: 20 * 60 - 1 },
  { label: "la noche", re: /(?<!buenas\s)\bnoches?\b/, from: 19 * 60, to: 24 * 60 - 1 },
];

const OPEN_CLAIM_RE = new RegExp(
  `\\b(?:(?:las\\s+)?clases(?:\\s+de\\s+[a-z-]+)?\\s+(?:empiezan|comienzan|inician|arrancan)|(?:empiezan|comienzan|inician|arrancan)\\s+las\\s+clases|abrimos|abre(?:n)?\\s+(?:el\\s+gimnasio|la\\s+academia)|(?:adultos|ninos|kids|teens)\\s+(?:empiezan|comienzan|inician|entran))\\b[^.\\n!?]{0,25}?\\ba\\s+las?\\s+${HH}\\s*${MER}?(?![a-z])`,
  "g",
);
const CLOSE_CLAIM_RE = new RegExp(
  `\\b(?:cierra(?:mos|n)?|cerramos|(?:las\\s+)?clases\\s+(?:terminan|acaban)|(?:terminan|acaban)\\s+las\\s+clases|ultima\\s+clase(?:\\s+del\\s+dia)?(?:\\s+es)?)\\b[^.\\n!?]{0,25}?\\ba\\s+las?\\s+${HH}\\s*${MER}?(?![a-z])`,
  "g",
);
const EDGE_CLAIMS: { re: RegExp; kind: "open" | "close" }[] = [
  { re: OPEN_CLAIM_RE, kind: "open" },
  { re: CLOSE_CLAIM_RE, kind: "close" },
];

/** Text ranges of opening/closing claims: their hour is an edge, not a class start. */
/**
 * The LEAD's own clock, echoed back: "Si sales a las 8, …", "como terminas a
 * las 7 pm". Not a class start — a reply that says "sales a las 8, el jueves a
 * las 9 pm hay Box" was parked as "jueves 8 pm no existe" (replay suite
 * 2026-12-03). Text is already folded (no accents, lower case).
 */
const LEAD_CLOCK_RE =
  /\b(?:sal(?:es|go|e|en|imos|gas)|termin(?:as|o|a|an|amos)|te desocupas|me desocupo|se desocupa|trabaj(?:as|o|a) hasta|llegas?(?: del trabajo| de trabajar)?)(?: del trabajo| de trabajar| de la oficina| de la escuela)?\s+(?:como |mas o menos )?(?:a|hasta|despues de)?\s*(?:las?\s+)?\d{1,2}(?::\d{2})?(?:\s*(?:am|pm|a\.?\s?m\.?|p\.?\s?m\.?))?/g;

/**
 * "después de las 8:30 pm solo tenemos Box", "antes de las 7 no hay nada": the
 * hour is a boundary, not a class hour (replay suite 2026-12-03: parked as
 * "Boxing 8:30 pm no existe"). Text is already folded.
 */
const BOUNDARY_CLOCK_RE =
  /\b(?:despues|antes|mas tarde|mas temprano|pasadas?)\s+(?:de\s+)?las?\s+\d{1,2}(?:[:.]\d{2})?(?:\s*(?:am|pm|a\.?\s?m\.?|p\.?\s?m\.?))?/g;

/**
 * Pure. The reply with boundary hours blanked ("después de las 8:30 pm solo
 * tenemos Box a las 9 pm" → "… solo tenemos Box a las 9 pm"), for checks that
 * read every clock time as a class hour. Works on raw (accented) copy.
 */
export function withoutBoundaryClocks(message: string): string {
  return message.replace(
    /\b(?:despu[eé]s|antes|m[aá]s tarde|m[aá]s temprano|pasadas?)\s+(?:de\s+)?las?\s+\d{1,2}(?:[:.]\d{2})?(?:\s*(?:am|pm|a\.?\s?m\.?|p\.?\s?m\.?))?/gi,
    (m) => m.replace(/\d/g, " "),
  );
}

function edgeClaimRanges(t: string): { at: number; end: number }[] {
  const out: { at: number; end: number }[] = [];
  for (const m of t.matchAll(BOUNDARY_CLOCK_RE)) out.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  for (const m of t.matchAll(LEAD_CLOCK_RE)) out.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  for (const { re } of EDGE_CLAIMS) {
    for (const m of t.matchAll(re)) out.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  return out;
}

/**
 * Pure. Summary claims that name no single (day, hour): day ranges with parts
 * of the day / hours / spans, week-wide opening and closing times, and "hay
 * Teens el sábado"-style existence claims. Issues are keyed into `seen` so a
 * pair the slot tier already reported is not repeated.
 */
function findRangeClaimIssues(
  t: string,
  todayWd: number,
  opts: SlotClaimOpts,
  schedule: readonly Slot[],
  spans: Span[],
  times: TimeTok[],
  seen: Set<string>,
): SlotClaimIssue[] {
  const issues: SlotClaimIssue[] = [];
  const groups = dayGroups(t, todayWd);
  const sentenceOf = (at: number) => sentenceBounds(t, at);
  const discOf = (seg: string) => {
    const d = disciplinesIn(seg);
    return d.length === 1 ? d[0]! : null;
  };
  const push = (key: string, issue: SlotClaimIssue) => {
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(issue);
  };
  const realDay = (wd: number, band: ProgramBand | null, disc: string | null) =>
    dayOptionsText(existRows(schedule, wd, band, disc)) || "ninguna clase";

  // 1. Spans ("de 7 am a 9 pm", "(6-7 pm)", "hasta las 10 pm") against the days they describe.
  for (const sp of spans) {
    const [sa, sb] = sentenceOf(sp.at);
    const g = groupFor(groups, sa, sb, sp.at, sp.end);
    if (!g) continue;
    const seg = t.slice(sa, sb);
    const band = groupHint(seg) ?? opts.band;
    const disc = discOf(seg);
    for (const wd of g.days) {
      const starts = existRows(schedule, wd, band, disc).map((s) => minutesOf(s.time));
      const startOk = sp.from === null || starts.some((m) => m >= sp.from! && m <= sp.from! + 120);
      const endOk = starts.some((m) => m <= sp.to && m >= sp.to - 120);
      if (startOk && endOk) continue;
      const what = sp.from === null ? `hasta las ${hm12(sp.to)}` : `de ${hm12(sp.from)} a ${hm12(sp.to)}`;
      push(`span ${wd} ${sp.from}-${sp.to}`, {
        weekday: wd,
        band,
        note: `dice que el ${WEEKDAY_ES[wd]} hay clases ${what}${band ? ` (${bandLabel(band)})` : ""}, pero ese día solo hay: ${realDay(wd, band, disc)}.`,
      });
    }
  }

  // 2. A day RANGE + parts of the day ("lunes a viernes mañana y tarde").
  for (const g of groups) {
    if (!g.range) continue;
    const [sa, sb] = sentenceOf(g.at);
    // One claim per sentence ("todos los días de lunes a domingo" is ONE);
    // two different ranges ("L–J … y de vie a dom …") are left alone.
    const kinds = new Set(groups.filter((x) => x.range && x.at >= sa && x.at < sb).map((x) => x.days.join()));
    if (kinds.size !== 1) continue;
    if (groups.some((x) => x.range && x.at >= sa && x.at < g.at && x.days.join() === g.days.join())) continue; // judged once
    const seg = t.slice(sa, sb);
    if (EXCEPTION_RE.test(seg)) continue;
    const band = groupHint(seg) ?? opts.band;
    const disc = discOf(seg);
    for (const part of PARTS) {
      if (!part.re.test(seg)) continue;
      for (const wd of g.days) {
        const ok = existRows(schedule, wd, band, disc).some((s) => {
          const m = minutesOf(s.time);
          return m >= part.from && m <= part.to;
        });
        if (ok) continue;
        push(`part ${wd} ${part.label}`, {
          weekday: wd,
          band,
          note: `dice que hay clases el ${WEEKDAY_ES[wd]} en ${part.label}, pero ese día solo hay: ${realDay(wd, band, disc)}.`,
        });
      }
    }
  }

  // 3. A day RANGE + an hour ("MMA de lunes a jueves a las 8 pm"): every day
  //    of the range must have a TRIAL slot at that hour.
  for (const tok of times) {
    if (spans.some((s) => tok.at < s.end && tok.end > s.at)) continue;
    const [sa, sb] = sentenceOf(tok.at);
    const g = groupFor(groups, sa, sb, tok.at, tok.end);
    if (!g || !g.range) continue;
    const seg = t.slice(sa, sb);
    if (EXCEPTION_RE.test(seg) || NO_TRIAL_RE.test(seg)) continue;
    const band = groupHint(seg) ?? opts.band;
    const disc = discOf(seg);
    for (const wd of g.days) {
      const rows = existRows(schedule, wd, band, disc);
      if (rows.some((s) => s.trial !== false && tok.times.includes(s.time))) continue;
      const sparring = rows.some((s) => s.trial === false && tok.times.includes(s.time));
      const label = `${WEEKDAY_ES[wd]} ${time12(tok.times[tok.times.length - 1]!)}${disc ? ` (${disc})` : ""}`;
      push(`${wd} ${tok.times[0]}`, {
        weekday: wd,
        time: tok.times[0]!,
        band,
        note: sparring
          ? `${label} es sparring: NO acepta clase de prueba. Opciones reales el ${WEEKDAY_ES[wd]}: ${dayOptionsText(rows.filter((s) => s.trial !== false))}.`
          : `${label} no existe${band ? ` para ${bandLabel(band)}` : ""} (el mensaje lo incluye en un rango de días). Opciones reales el ${WEEKDAY_ES[wd]}: ${realDay(wd, band, disc)}.`,
      });
    }
  }

  // 4. Opening / closing claims ("las clases de adultos empiezan a las 6 pm",
  //    "el horario cierra a las 8 pm"). True when SOME day the claim covers
  //    really starts (first class) / ends (last class + 1 h, or its start for
  //    "última clase") at that time.
  for (const { re, kind } of EDGE_CLAIMS) {
    for (const m of t.matchAll(re)) {
      const at = m.index ?? 0;
      const [sa, sb] = sentenceOf(at);
      const seg = t.slice(sa, sb);
      if (EXCEPTION_RE.test(seg)) continue;
      const claimed = readings(Number(m[1]), m[2], m[3]);
      if (claimed.length === 0) continue;
      const band = groupHint(seg) ?? opts.band;
      const disc = discOf(seg);
      const g = groupFor(groups, sa, sb, at, at + m[0].length);
      const days = g ? g.days : [0, 1, 2, 3, 4, 5, 6];
      const edges: number[] = [];
      for (const wd of days) {
        const starts = existRows(schedule, wd, band, disc).map((s) => minutesOf(s.time)).sort((a, b) => a - b);
        if (starts.length === 0) continue;
        const last = starts[starts.length - 1]!;
        if (kind === "open") edges.push(starts[0]!);
        // "cerramos / terminan las clases" = when the last class ENDS (≈ 1 h
        // after it starts); "la última clase es a las…" may mean its start.
        else edges.push(last + 60, ...(/ultima/.test(m[0]) ? [last] : []));
      }
      if (edges.length === 0) continue;
      if (claimed.some((c) => edges.some((e) => Math.abs(e - c) <= 30))) continue;
      const scope = g ? ` el ${g.days.map((d) => WEEKDAY_ES[d]).join("/")}` : "";
      const real = kind === "open"
        ? `la primera clase${band ? ` de ${bandLabel(band)}` : ""}${scope} es a las ${hm12(Math.min(...edges))}`
        : `la última clase${band ? ` de ${bandLabel(band)}` : ""}${scope} termina a las ${hm12(Math.max(...edges))}`;
      push(`${kind} ${m[0]}`, {
        band,
        note: `dice que las clases ${kind === "open" ? "empiezan" : "terminan"} a las ${hm12(claimed[claimed.length - 1]!)}${scope}, pero no es así: ${real}.`,
      });
    }
  }

  // 5. "Tenemos Teens el sábado" / "el domingo hay Kids" — an existence claim
  //    for an explicitly named group on a day it has no class at all.
  const POS: { re: RegExp; day: number; grp: number }[] = [
    { re: new RegExp(`\\b(?:hay|tenemos|damos)\\b([^.\\n!?]{0,40}?)\\b(?:el|los)\\s+${DAY_WORD}\\b`, "g"), day: 2, grp: 1 },
    { re: new RegExp(`\\b(?:el|los)\\s+${DAY_WORD}\\s+(?:si\\s+|tambien\\s+)?(?:hay|tenemos|damos)\\b([^.\\n!?]{0,30})`, "g"), day: 1, grp: 2 },
  ];
  for (const { re, day, grp } of POS) {
    for (const m of t.matchAll(re)) {
      const at = m.index ?? 0;
      if (/\bno\s+$/.test(t.slice(Math.max(0, at - 4), at)) || /\bno\s+(?:hay|tenemos|damos)\b/.test(m[0])) continue;
      const wd = DAY_INDEX[m[day]!];
      if (wd === undefined) continue;
      const [sa] = sentenceOf(at);
      if (EXCEPTION_RE.test(t.slice(sa, sentenceOf(at)[1]))) continue;
      // The group named in the claim itself, or just before it ("Para Teens también hay clase el sábado").
      const lead = t.slice(Math.max(sa, at - 30), at);
      const band = groupHint(m[grp] ?? "") ?? groupHint(lead.slice(Math.max(lead.lastIndexOf(","), lead.lastIndexOf(";")) + 1));
      if (!band) continue;
      if (existRows(schedule, wd, band, null).length > 0) continue;
      push(`exists ${wd} ${band}`, {
        weekday: wd,
        band,
        note: `dice que hay ${bandLabel(band)} el ${WEEKDAY_ES[wd]}, pero ese día NO hay ninguna clase de ese grupo.`,
      });
    }
  }
  return issues;
}

/**
 * Pure. Every explicit (day, hour) the reply names that does NOT exist for
 * the lead's band (+ discipline for adults), plus "no hay X el <día>" claims
 * the grid contradicts, plus the range / summary claims of
 * findRangeClaimIssues. `todayWd` is the <context> weekday (0=Mon).
 */
export function findSlotClaimIssues(
  message: string,
  todayWd: number,
  opts: SlotClaimOpts,
): SlotClaimIssue[] {
  const schedule = opts.schedule ?? SLOTS;
  const t = fold(message);
  // Day GROUPS, not bare tokens (2026-11-11): the endpoints of "de lunes a
  // sábado" / "entre semana" are not single days — "de lunes a sábado: entre
  // semana 7, 8 y 10 am" was read as "sábado 7 am". An hour whose nearest day
  // is a range is judged by the range tier (every day of the range), not here.
  const groups = dayGroups(t, todayWd);
  // The reply itself talks about adult classes ("desde los 13 puede entrar a
  // cualquier clase de adultos"): an un-grouped hour may be an adult row even
  // when the lead is qualified kids/teens (age fit is book_trial's check).
  const mentionsAdults = /\badult(?:o|a|os|as)\b/.test(t);
  const spans = spanTokens(t);
  // Span edges ("hasta las 9 pm") and opening/closing hours ("cerramos a las
  // 10 pm") are not class start times.
  const edges = [...spans, ...edgeClaimRanges(t)];
  const times = timeTokens(t).filter((tok) => !edges.some((s) => tok.at < s.end && tok.end > s.at));
  const issues: SlotClaimIssue[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < times.length; i++) {
    const tok = times[i]!;
    const [sa, sb] = sentenceBounds(t, tok.at);
    // Nearest day named BEFORE the hour in the same sentence; else one right after it.
    const before = groups.filter((d) => d.end <= tok.at && d.at >= sa).pop();
    const after = groups.find((d) => d.at >= tok.end && d.at <= Math.min(sb, tok.end + 25));
    const g = before ?? after;
    if (!g || g.range) continue;
    const day = { weekday: g.days[0]! };

    const nextAt = times[i + 1]?.at ?? sb;
    const prevEnd = Math.max(times[i - 1]?.end ?? sa, sa);
    // A discipline AFTER the hour belongs to it only up to the next clause
    // ("9 am (Jiu-Jitsu) y seguido…", but not "Box a las 9 pm, o Muay Thai…").
    const tail = t.slice(tok.end, Math.min(nextAt, sb)).split(/[,;]|\s(?:o|y|u)\s/)[0] ?? "";
    const headRaw = t.slice(prevEnd, tok.at);
    const head = headRaw.slice(Math.max(headRaw.lastIndexOf(","), headRaw.lastIndexOf(";")) + 1);
    const discs = offeredDisciplinesIn(tail);
    const disc = discs.length === 1 ? discs[0]! : (() => {
      const h = offeredDisciplinesIn(head);
      return h.length === 1 ? h[0]! : null;
    })();
    // No discipline in the hour's own clause: the disciplines the sentence
    // names are the plausible readings ("El martes tenemos Jiu-Jitsu a las 6,
    // 7 u 8 pm" — the 7 is Jiu-Jitsu, not the lead's MMA). The hour passes
    // when one of them has the row; only a sentence naming NONE falls back to
    // the lead's own discipline below.
    const sentenceDiscs = disc ? [] : offeredDisciplinesIn(t.slice(sa, sb));
    const namedGroup = groupHint(tail) ?? groupHint(head);
    const band = namedGroup ?? opts.band;
    // A teen lead on a row they may book (adult Muay Thai, Saturday adult
    // classes, any adult class at 16–17) — only when the copy names no group.
    const open = namedGroup === null && band === "teens" ? { ageMonths: opts.ageMonths ?? null } : null;
    const adultsToo = namedGroup === null && mentionsAdults && band !== null && band !== "adults";

    let rows = rowsFor(schedule, day.weekday, band, open, adultsToo);
    const fits = (r: Slot[]) => r.some((s) => tok.times.includes(s.time));
    let candidates = rows.filter((s) =>
      disc ? s.discipline === disc : sentenceDiscs.length ? sentenceDiscs.includes(s.discipline) : true,
    );
    if (!disc && sentenceDiscs.length === 0 && band === "adults" && opts.discipline) {
      const mine = candidates.filter((s) => s.discipline === opts.discipline && !s.name);
      if (mine.length > 0) candidates = mine;
    }
    const seg = t.slice(sa, sb);
    // The sentence names no discipline, but the REPLY does elsewhere ("Tenemos
    // Box martes y jueves. Hoy jueves es a las 9 pm 🥊" to a lead stored as
    // Muay Thai — 2026-12-03: the 9 pm was judged against Muay Thai only and a
    // correct Box offer was held). An hour that exists that day for the band
    // under a discipline the reply names anywhere passes. A reply naming no
    // discipline at all still falls back to the lead's own above.
    if (!disc && sentenceDiscs.length === 0 && !fits(candidates)) {
      const anywhere = offeredDisciplinesIn(t);
      if (anywhere.length && fits(rows.filter((s) => anywhere.includes(s.discipline) && !s.name))) continue;
    }
    if (fits(candidates)) {
      // "12 pm (Jiu-Jitsu)" on a Saturday: the only row at that hour is a
      // renamed class (Blindaje 8, booked under `jiu`) — offering it under the
      // discipline's name is wrong unless the copy names the class.
      const hit = candidates.filter((s) => tok.times.includes(s.time));
      const named = hit.every((s) => s.name) ? hit.find((s) => s.name) : undefined;
      if (disc && named && !seg.includes(fold(named.name!))) {
        const key = `${day.weekday} ${tok.times[0]}`;
        if (!seen.has(key)) {
          seen.add(key);
          issues.push({
            weekday: day.weekday,
            time: tok.times[0]!,
            band,
            note: `${WEEKDAY_ES[day.weekday]} ${time12(named.time)} no es ${CLIENT.services.find((x) => x.key === disc)?.label ?? disc}: es «${named.name}».`,
          });
        }
      }
      continue;
    }
    // The slot exists but takes no trial (sparring). A sentence that SAYS so
    // ("el sábado 11 am es sparring, sin prueba") is the correct warning.
    const sparring = schedule.some(
      (s) =>
        s.weekday === day.weekday &&
        s.trial === false &&
        tok.times.includes(s.time) &&
        (!disc || s.discipline === disc) &&
        (band === null || (open ? slotOpenToBand(s, band, open.ageMonths) : slotMatchesBand(s, band))),
    );
    if (sparring && NO_TRIAL_RE.test(seg)) continue;

    const key = `${day.weekday} ${tok.times[0]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (sparring) {
      const trialRows = rowsFor(schedule, day.weekday, band, open).filter((s) => (disc ? s.discipline === disc : true));
      issues.push({
        weekday: day.weekday,
        time: tok.times[0]!,
        band,
        note: `${WEEKDAY_ES[day.weekday]} ${time12(tok.times[tok.times.length - 1]!)}${disc ? ` (${disc})` : ""} es sparring: NO acepta clase de prueba. Opciones reales el ${WEEKDAY_ES[day.weekday]}: ${dayOptionsText(trialRows.length ? trialRows : rowsFor(schedule, day.weekday, band)) || "ninguna"}.`,
      });
      continue;
    }
    if (band === null) rows = rowsFor(schedule, day.weekday, null);
    const groupWords = band ? bandLabel(band) : "ningún grupo";
    const discRows = disc ? rows.filter((s) => s.discipline === disc) : [];
    const realOpts = dayOptionsText(discRows.length ? discRows : rows);
    issues.push({
      weekday: day.weekday,
      time: tok.times[0]!,
      band,
      note: `${WEEKDAY_ES[day.weekday]} ${time12(tok.times[tok.times.length - 1]!)}${disc ? ` (${disc})` : ""} no existe para ${groupWords}. Opciones reales ${band ? `de ${bandLabel(band)} ` : ""}el ${WEEKDAY_ES[day.weekday]}: ${realOpts || "ninguna — no hay clase de su grupo ese día"}.`,
    });
  }

  // "No hay Kids el sábado" / "el sábado no hay clases para niños" — a
  // WHOLE-DAY denial the grid contradicts. A denial limited to a part of the
  // day or an hour ("No hay clases por la tarde los viernes — solo en la
  // mañana", "no hay Jiu-Jitsu el martes a las 6") is not a whole-day claim:
  // it was read as "no adults on Friday" and parked a correct reply (2026-12-01).
  const NEG_BEFORE = new RegExp(`\\bno\\s+(?:hay|tenemos|damos|abrimos)\\b([^.\\n!?]{0,40}?)\\b(?:el|los)?\\s*${DAY_WORD}\\b`, "g");
  const NEG_AFTER = new RegExp(`\\b(?:el|los)\\s+${DAY_WORD}\\s+no\\s+(?:hay|tenemos|damos|abrimos)\\b([^.\\n!?]{0,40})`, "g");
  const negs: { at: number; end: number; wd: number | undefined; mid: string }[] = [];
  for (const m of t.matchAll(NEG_BEFORE)) negs.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, wd: DAY_INDEX[m[2]!], mid: m[1] ?? "" });
  for (const m of t.matchAll(NEG_AFTER)) {
    const at = m.index ?? 0;
    if (negs.some((n) => at < n.end && at + m[0].length > n.at)) continue;
    // The clause ends at the next day word ("el sábado no hay Teens, el domingo…").
    const mid = (m[2] ?? "").split(new RegExp(`\\b(?:el|los)\\s+${DAY_WORD}\\b`))[0] ?? "";
    negs.push({ at, end: at + m[0].length, wd: DAY_INDEX[m[1]!], mid });
  }
  const seenNeg = new Set<string>();
  for (const n of negs) {
    const wd = n.wd;
    if (wd === undefined) continue;
    const [, sb] = sentenceBounds(t, n.at);
    // Rest of the denial's clause after the match, up to a contrast or another day.
    const rest = (t.slice(n.end, sb).split(/\bpero\b|\bsino\b|\bsi\s+hay\b|\b(?:el|los)\s+(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?)\b/)[0] ?? "");
    if (PARTIAL_DAY_RE.test(n.mid) || PARTIAL_DAY_RE.test(rest)) continue;
    const band = groupHint(n.mid) ?? opts.band;
    if (band === null) continue;
    const rows = rowsFor(schedule, wd, band);
    if (rows.length === 0) continue;
    const key = `${wd} ${band}`;
    if (seenNeg.has(key)) continue;
    seenNeg.add(key);
    issues.push({
      weekday: wd,
      band,
      note: `dice que no hay ${bandLabel(band)} el ${WEEKDAY_ES[wd]}, pero SÍ hay: ${dayOptionsText(rows)}.`,
    });
  }
  issues.push(...findRangeClaimIssues(t, todayWd, opts, schedule, spans, times, seen));
  issues.push(...findPartOfDayClaimIssues(t, todayWd, opts, schedule));
  return issues;
}

// ---- week-wide part-of-day claims (2026-12-03) ------------------------------
//
// "Solo por la mañana manejamos clases de adultos (7 a 11 am)" and "Por ahora
// solo manejamos clases de adultos en la mañana" went to a lead who asked "Y no
// hay por la tarde" — adults train Mon–Thu 6–9 pm. Neither guard read it: the
// whole-day denial above needs a named day, the range tier needs a day range.
// Here: an exclusivity ("solo / únicamente en la mañana") or a denial ("no hay
// / no manejamos clases por la tarde") with NO day in its sentence is a claim
// about the whole week, judged against every weekday of the band's trial grid.
// Day-scoped versions ("No hay clases por la tarde los viernes") stay with the
// tiers above.

const PART_WINDOWS: Record<"manana" | "tarde" | "noche", { label: string; from: number; to: number }> = {
  manana: { label: "la mañana", from: 0, to: 12 * 60 + 59 },
  tarde: { label: "la tarde", from: 13 * 60, to: 19 * 60 + 59 },
  noche: { label: "la noche", from: 19 * 60, to: 24 * 60 - 1 },
};
const PART_WORD = "(?:(?:por|en)\\s+la\\s+(manana|tarde|noche)|(?:por|en)\\s+las\\s+(mananas|tardes|noches))";
/** "solo (manejamos clases de adultos) en la mañana" — up to 6 filler words, no digits. */
const EXCLUSIVE_PART_RE = new RegExp(
  `\\b(?:solo|solamente|unicamente|nada\\s+mas)\\s+((?:[a-z-]+\\s+){0,6}?)${PART_WORD}\\b`,
  "g",
);
const DENIED_PART_RE = new RegExp(
  `\\bno\\s+(?:hay|tenemos|manejamos|damos|ofrecemos|impartimos|abrimos)\\s+((?:[a-z-]+\\s+){0,5}?)${PART_WORD}\\b` +
    `|${PART_WORD}\\s+no\\s+(?:hay|tenemos|manejamos|damos|ofrecemos|impartimos|abrimos)\\b`,
  "g",
);
/** Filler that makes "solo … en la mañana" the LEAD's limit, not our grid ("si solo puedes en la mañana"). */
const LEAD_LIMIT_RE =
  /\b(?:puedes|puede|pueden|puedo|podrias|podria|quieres|quiere|quieren|queda|quedan|tienes|tiene|trabajas|trabaja|sales|estas|vas|vienes|prefieres|prefiere|te|les|le)\b/;
const WD_SHORT = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"] as const;

function partOf(m: RegExpMatchArray, a: number, b: number): "manana" | "tarde" | "noche" | null {
  const w = m[a] ?? (m[b] ? m[b]!.replace(/s$/, "") : undefined);
  return w === "manana" || w === "tarde" || w === "noche" ? w : null;
}

/** "lun, mié, vie" / "lun–jue": weekdays with consecutive runs of 3+ merged. */
function weekdaysText(days: readonly number[]): string {
  const ds = [...new Set(days)].sort((a, b) => a - b);
  const out: string[] = [];
  let i = 0;
  while (i < ds.length) {
    let j = i;
    while (j + 1 < ds.length && ds[j + 1] === ds[j]! + 1) j++;
    if (j - i >= 2) out.push(`${WD_SHORT[ds[i]!]}–${WD_SHORT[ds[j]!]}`);
    else for (let k = i; k <= j; k++) out.push(WD_SHORT[ds[k]!]!);
    i = j + 1;
  }
  return out.join(", ");
}

/** "6:00 pm (lun–jue), 9:00 pm (mar, jue), 2:00 pm (sáb)": each start time with its days, from the grid. */
function weekOptionsText(rows: readonly Slot[]): string {
  const byTime = new Map<string, number[]>();
  for (const s of rows) byTime.set(s.time, [...(byTime.get(s.time) ?? []), s.weekday]);
  return [...byTime.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([time, days]) => `${time12(time)} (${weekdaysText(days)})`)
    .join(", ");
}

function findPartOfDayClaimIssues(
  t: string,
  todayWd: number,
  opts: SlotClaimOpts,
  schedule: readonly Slot[],
): SlotClaimIssue[] {
  const issues: SlotClaimIssue[] = [];
  const groups = dayGroups(t, todayWd);
  const seen = new Set<string>();
  const judge = (at: number, end: number, filler: string, part: "manana" | "tarde" | "noche", kind: "only" | "none") => {
    const [sa, sb] = sentenceBounds(t, at);
    // A day in the sentence scopes the claim to that day: the tiers above.
    if (groups.some((g) => g.at >= sa && g.at < sb)) return;
    const seg = t.slice(sa, sb);
    if (kind === "only" && (LEAD_LIMIT_RE.test(filler) || /\bsi\s+$/.test(t.slice(Math.max(sa, at - 4), at)))) return;
    const band = groupHint(seg) ?? opts.band;
    const discs = offeredDisciplinesIn(t.slice(Math.max(sa, at - 40), Math.min(sb, end + 40)));
    const win = PART_WINDOWS[part];
    const inWin = (s: Slot) => {
      const m = minutesOf(s.time);
      return m >= win.from && m <= win.to;
    };
    const rows = schedule.filter(
      (s) =>
        s.trial !== false &&
        (band === null ? !s.pp : slotMatchesBand(s, band)) &&
        (discs.length === 0 || discs.includes(s.discipline)),
    );
    // "solo en la mañana" denies every other part; "no hay por la tarde" denies that part.
    const contradicting = rows.filter((s) => (kind === "only" ? !inWin(s) : inWin(s)));
    if (contradicting.length === 0) return;
    // One claim per sentence ("No hay clases por la tarde, solo en la mañana" is one).
    const key = `${sa}`;
    if (seen.has(key)) return;
    seen.add(key);
    const discLabel = discs.length
      ? ` de ${discs.map((d) => CLIENT.services.find((x) => x.key === d)?.label ?? d).join("/")}`
      : "";
    const forWho = band ? ` para ${bandLabel(band)}` : "";
    const claim = kind === "only" ? `solo hay clases${discLabel}${forWho} en ${win.label}` : `no hay clases${discLabel}${forWho} en ${win.label}`;
    const where = kind === "only" ? `fuera de ${win.label}` : `en ${win.label}`;
    issues.push({
      band,
      note: `dice que ${claim}, pero SÍ hay clases${discLabel}${forWho} ${where}: ${weekOptionsText(contradicting)}.`,
    });
  };
  for (const m of t.matchAll(EXCLUSIVE_PART_RE)) {
    const part = partOf(m, 2, 3);
    if (part) judge(m.index ?? 0, (m.index ?? 0) + m[0].length, m[1] ?? "", part, "only");
  }
  for (const m of t.matchAll(DENIED_PART_RE)) {
    const part = partOf(m, 2, 3) ?? partOf(m, 4, 5);
    if (part) judge(m.index ?? 0, (m.index ?? 0) + m[0].length, m[1] ?? "", part, "none");
  }
  return issues;
}
