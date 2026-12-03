// The hours the bot proposes must already fit what the lead said (2026-12-03).
//
// The per-turn <context> hands the model the next valid class hours of the
// lead's age band (prompt.ts upcomingSlotLines). Until now that list ignored
// the conversation: a lead who wrote "salgo a las 8" still got "hoy 7 pm"
// first, and only the claims check flagged the drafted reply afterwards. This
// module turns what the lead said into BandSlotOpts for that list:
//   - stated hour windows ("salgo a las 8", "solo en la mañana"), "solo lunes
//     y miércoles", declined days and dates ("hoy no puedo"), a deferral ("la
//     próxima semana") — read with the SAME parsers the nudges and the claims
//     check use (cron/nudge-context.ts conversationFacts, brain/claims-check.ts
//     leadConstraintsFromHistory), imported, not copied;
//   - the hours WE already proposed in this chat that the lead turned down,
//     recovered from our own outbound text ("hoy a las 7:00 pm", "mañana
//     martes a las 8:00 am", "el sábado a las 10:00 am" — the phrasing the
//     context line itself hands the model) followed by a lead message that
//     says no.
// Pure: no D1, clock passed in, CDMX wall time.

import type { StoredMessage } from "../types.js";
import type { BandSlotOpts } from "../cron/next-slot.js";
import { conversationFacts, type MinuteRange } from "../cron/nudge-context.js";
import { leadConstraintsFromHistory } from "./claims-check.js";
import { cdmxParts, DAY } from "../cron/time.js";
import { weekdayIndex } from "./tools.js";

const DAY_ES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];

/** What the lead said about when they can come, as list filters + a label. */
export interface LeadSlotLimits {
  opts: Pick<BandSlotOpts, "timeRanges" | "onlyWeekdays" | "excludeWeekdays" | "excludeDates" | "notBefore">;
  /** Spanish summary for the context line ("después de las 8:30 pm; no hoy"), null when the lead stated nothing. */
  label: string | null;
  /** Service key the lead named last in the chat ("muay", "box"…), or null. */
  discipline: string | null;
}

function ymdOf(epoch: number): string {
  const p = cdmxParts(epoch);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** "YYYY-MM-DDTHH:mm" (CDMX wall time) with its fixed offset, so Date.parse reads it right. */
function cdmxIsoWithOffset(epoch: number): string {
  const p = cdmxParts(epoch);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00-06:00`;
}

function clockLabel(min: number): string {
  const h = Math.floor(min / 60) % 24;
  const m = min % 60;
  return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "am" : "pm"}`;
}

function rangeLabel([a, b]: MinuteRange): string {
  if (b >= 24 * 60) return `después de las ${clockLabel(a)}`;
  if (a <= 0) return `antes de las ${clockLabel(b)}`;
  return `entre ${clockLabel(a)} y ${clockLabel(b)}`;
}

/** "hoy" / "mañana" / "el jueves 4" for a CDMX date relative to today. */
function dateWords(ymd: string, todayYmd: string): string {
  const days = Math.round((Date.parse(`${ymd}T12:00:00Z`) - Date.parse(`${todayYmd}T12:00:00Z`)) / 86400000);
  if (days === 0) return "hoy";
  if (days === 1) return "mañana";
  const wd = weekdayIndex(ymd);
  return `el ${wd === null ? "" : `${DAY_ES[wd]} `}${Number(ymd.slice(8, 10))}`;
}

/**
 * Pure. The lead's stated limits on WHEN, from the chat history (oldest →
 * newest). Hour windows: every window the lead stated (a hard "salgo a las 8"
 * and a plain "en la tarde" alike — the list is the soonest that fits, and the
 * line says when nothing does). Weekdays: only an exclusive "solo lunes y
 * miércoles" (leadConstraintsFromHistory) restricts the days; a merely named
 * day does not. `qualDeclined` = the stored declined weekdays (0=Mon…6=Sun).
 */
export function leadSlotLimits(
  history: readonly StoredMessage[],
  nowEpoch: number,
  qualDeclined: ReadonlySet<number> = new Set(),
): LeadSlotLimits {
  const facts = conversationFacts(history, nowEpoch);
  const strict = history.length ? leadConstraintsFromHistory(history, cdmxIsoWithOffset(nowEpoch)) : null;
  const today = ymdOf(nowEpoch);
  const parts: string[] = [];
  const opts: LeadSlotLimits["opts"] = {};

  if (facts.timeRanges?.length) {
    opts.timeRanges = facts.timeRanges;
    parts.push(facts.timeRanges.map(rangeLabel).join(" o "));
  }
  const declined = new Set<number>(qualDeclined);
  for (const d of facts.declinedWeekdays) declined.add(d);
  if (declined.size) opts.excludeWeekdays = declined;
  const only = (strict?.preferredWeekdays ?? []).filter((d) => !declined.has(d));
  if (only.length) {
    opts.onlyWeekdays = new Set(only);
    parts.push(`solo ${only.map((d) => DAY_ES[d]).join(", ")}`);
  }
  if (facts.declinedWeekdays.length) parts.push(`no ${facts.declinedWeekdays.map((d) => DAY_ES[d]).join(", ")}`);
  if (facts.excludeDates.length) {
    opts.excludeDates = new Set(facts.excludeDates);
    parts.push(`no ${facts.excludeDates.map((d) => dateWords(d, today)).join(", ")}`);
  }
  if (facts.deferUntil !== null && facts.deferUntil > nowEpoch) {
    opts.notBefore = facts.deferUntil;
    parts.push(`desde ${dateWords(ymdOf(facts.deferUntil), today)}`);
  }
  return { opts, label: parts.length ? parts.join("; ") : null, discipline: facts.discipline };
}

// ---- hours we already offered ----------------------------------------------------

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

const WD_WORDS = ["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"];

function addDays(ymd: string, n: number): string {
  const d = new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86400000);
  return d.toISOString().slice(0, 10);
}

/** Next date strictly after `today` with weekday `wd` (and day-of-month `dom` when given, ≤ 45 days). */
function weekdayDate(today: string, wd: number, dom: number | null): string | null {
  for (let i = 1; i <= 45; i++) {
    const d = addDays(today, i);
    if (weekdayIndex(d) !== wd) continue;
    if (dom === null || Number(d.slice(8, 10)) === dom) return d;
  }
  return dom === null ? null : weekdayDate(today, wd, null);
}

// One scan: a day token (hoy / pasado mañana / mañana / weekday [+ day of month])
// or a clock time with an explicit am/pm (or 13–23 h, or "de la tarde/noche").
const TOKEN_RE = new RegExp(
  [
    "\\b(hoy)\\b",
    "\\b(pasado manana)\\b",
    "(?<!\\bla |\\blas |\\bpor la |\\ben la |\\bde la )\\b(manana)\\b",
    `\\b(${WD_WORDS.join("|")})\\b(?:,? (?:el |dia )?(\\d{1,2})\\b(?!\\s*(?::\\d|am|pm|a\\.?\\s?m|p\\.?\\s?m|hrs|de la)))?`,
    "\\b(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a\\.\\s?m\\.?|p\\.\\s?m\\.?|de la manana|de la tarde|de la noche|hrs)",
    "\\b(\\d{1,2}):(\\d{2})\\b",
  ].join("|"),
  "g",
);

/**
 * Pure. "YYYY-MM-DD HH:mm" keys of every class hour OUR message proposes,
 * resolved against the CDMX day it was sent: "hoy a las 7:00 pm", "mañana
 * martes a las 8:00 am", "el sábado 14 a las 10 am", "hoy 6 pm o 7 pm".
 * A clock time with no day before it in the message, or an hour with no
 * am/pm that could be either (a las 8), is skipped — never guessed.
 */
export function offeredSlotKeys(text: string | null | undefined, msgTs: number): string[] {
  const t = norm(text ?? "");
  if (!t) return [];
  const today = ymdOf(msgTs);
  let day: string | null = null;
  let relative = false;
  const out: string[] = [];
  for (const m of t.matchAll(TOKEN_RE)) {
    if (m[1]) {
      day = today;
      relative = true;
    } else if (m[2]) {
      day = addDays(today, 2);
      relative = true;
    } else if (m[3]) {
      day = addDays(today, 1);
      relative = true;
    } else if (m[4]) {
      const wd = WD_WORDS.indexOf(m[4]);
      // "mañana martes" / "hoy sábado": the weekday names the day just said.
      if (!(relative && day && weekdayIndex(day) === wd)) {
        day = weekdayDate(today, wd, m[5] ? Number(m[5]) : null);
      }
      relative = false;
    } else if (m[6]) {
      relative = false;
      if (!day) continue;
      let h = Number(m[6]);
      const min = Number(m[7] ?? 0);
      const suf = m[8] ?? "";
      if (h > 23 || min > 59) continue;
      if (/^(?:pm|p\.|de la tarde|de la noche)/.test(suf) && h < 12) h += 12;
      else if (/^(?:am|a\.|de la manana)/.test(suf) && h === 12) h = 0;
      else if (suf === "hrs" && h < 7) h += 12;
      out.push(`${day} ${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`);
    } else if (m[9]) {
      relative = false;
      if (!day) continue;
      const h = Number(m[9]);
      const min = Number(m[10]);
      // "7:00" with no am/pm is ambiguous; 13:00–23:59 is not.
      if (h < 13 || h > 23 || min > 59) continue;
      out.push(`${day} ${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`);
    }
  }
  return [...new Set(out)];
}

/** A lead message that turns an offer down ("no puedo", "otro día", "más tarde", a bare "no"). */
const DECLINE_RE =
  /^\s*no\b|\bno (?:puedo|podre|podria|podemos|alcanzo|llego|voy a poder|se va a poder|me (?:queda|quedan|acomoda|acomodan|late|funciona|da tiempo|es posible))\b|\b(?:otro|otra) (?:dia|hora|horario|opcion|fecha)\b|\botros (?:dias|horarios)\b|\bmas (?:tarde|temprano)\b|\bimposible\b|\bmejor (?:otro|otra|en otro|en otra)\b|\bno me sirve\b|\bese no\b|\besa no\b|\bningun[oa]?\b/;

/** Pure. Does this lead message say no to what we offered? */
export function declinesOffer(body: string | null | undefined): boolean {
  return DECLINE_RE.test(norm(body ?? ""));
}

/**
 * Pure. Keys of hours we proposed (our outbound, the last `windowSec`) that the
 * lead's very next messages turned down. An hour the lead named back in that
 * same reply ("no a las 7, mejor a las 8 pm") is not counted as turned down.
 * Past hours are dropped. Conservative by design: no clear "no" → not excluded.
 */
export function declinedOfferKeys(
  history: readonly Pick<StoredMessage, "direction" | "body" | "ts">[],
  nowEpoch: number,
  windowSec = 2 * DAY,
): Set<string> {
  const out = new Set<string>();
  const msgs = [...history].sort((a, b) => a.ts - b.ts);
  const today = ymdOf(nowEpoch);
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.direction === "in" || nowEpoch - m.ts > windowSec) continue;
    if (/^\[template:/.test(m.body ?? "")) continue;
    const keys = offeredSlotKeys(m.body, m.ts);
    if (keys.length === 0) continue;
    // The lead's reply to THIS message: their run of messages until our next one.
    const reply: Pick<StoredMessage, "body" | "ts">[] = [];
    for (let j = i + 1; j < msgs.length && msgs[j]!.direction === "in"; j++) reply.push(msgs[j]!);
    if (reply.length === 0 || !reply.some((r) => declinesOffer(r.body))) continue;
    const kept = new Set<string>();
    for (const r of reply) {
      const named = norm(r.body ?? "");
      for (const k of keys) {
        const hh = Number(k.slice(11, 13));
        const mm = k.slice(14, 16);
        const h12 = hh % 12 === 0 ? 12 : hh % 12;
        const re = new RegExp(`\\b${h12}(?::${mm})?\\s*(?:${hh < 12 ? "am|a\\.\\s?m" : "pm|p\\.\\s?m"})|\\b${hh}:${mm}\\b`);
        if (re.test(named) && !/\bno\b[^.]{0,12}$/.test(named.slice(0, named.search(re)))) kept.add(k);
      }
    }
    for (const k of keys) if (!kept.has(k) && k.slice(0, 10) >= today) out.add(k);
  }
  return out;
}
