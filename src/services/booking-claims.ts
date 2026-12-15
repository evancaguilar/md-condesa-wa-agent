// Pure regex + helpers for detecting a WhatsApp reply that CLAIMS a completed
// booking, and for pulling the booking's fields back out of that copy. Shared by
// src/brain/claude.ts (guardUnbackedBookingClaim — blocks auto-send when
// book_trial didn't actually run this turn), src/cron/booking-recon.ts (nightly
// reconciliation backstop) and src/services/booking-guard.ts (post-send audit of
// HUMAN-originated confirmations → Slack capture card).
//
// Everything here is pure: no D1, no fetch, no Env. CLIENT is read only for the
// client's service keys/match patterns (a compile-time constant).

import { CLIENT } from "../client.gen.js";

/**
 * Past-participle / confirmatory booking claims ("ya quedó agendado", "tu
 * clase está reservada", "you're booked", "te esperamos mañana a las 7 pm",
 * "nos vemos el sábado 11 am"). Deliberately does NOT match offers or
 * questions ("¿quieres agendar?", "puedo agendarte", "¿nos vemos mañana?") —
 * offering to book, or asking about a future meetup, is fine.
 *
 * Patterns:
 *  - bare past participles: agendad(o/a)(s), reservad(o/a)(s), booked,
 *    "you're all set", confirmad(o/a)(s) (not immediately followed by "?").
 *    The bare "agendad…" form excludes an immediately preceding "no (has/ha)
 *    " so nudge copy ("todavía no has agendado") doesn't trip it — the
 *    reconciliation layer (booking-recon-core.ts) also excludes these bodies
 *    explicitly as a second line of defense.
 *  - "quedó/quedo agendado/apartado/reservado…" and "ya quedaste apartado".
 *  - "te esperamos"/"te espero" or "nos vemos" followed, within the same
 *    sentence, by a weekday/hoy/mañana/clock-time — i.e. a specific promised
 *    meetup, not a vague pleasantry ("te esperamos pronto" does NOT match).
 *    "nos vemos …" additionally does not match when the sentence is a
 *    question ("¿nos vemos mañana?" does NOT match).
 */
export const CLAIMS_BOOKED =
  /(?<!\bno\s(?:has\s|ha\s)?)\bagendad[oa]s?\b|\breservad[oa]s?\b|\bbooked\b|\byou'?re all set\b|\bte esper(?:amos|o)\b(?=[^.?!]*(?:hoy|mañana|lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado|domingo|\d{1,2}\s*(?::\d{2})?\s*[ap]m))|\bqued(?:ó|o)\s+(?:agendad|apartad|reservad)\w*|\bya\s+quedaste\b|\bconfirmad[oa]s?\b(?!\?)|\bnos vemos\b(?=[^.!?]*(?:hoy|mañana|lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado|domingo|\d{1,2}\s*(?::\d{2})?\s*[ap]m)(?:[^.!?]*[.!]|[^.!?]*$))/i;

/**
 * A message that ASKS for the data needed to book ("¿me confirmas tu nombre…
 * para dejarlo agendado?") proves the booking has NOT happened yet — even
 * though it contains "agendado". These false positives produced most of the
 * capture-card + recon noise on 2026-08-27/28 (Tannya, ☪️, CARLA cards).
 */
const ASKS_TO_BOOK =
  /(?:me\s+(?:confirmas|compartes|pasas|dices)|conf[ií]rmame|comp[áa]rteme)[^.?!]{0,60}nombre|\bpara\s+(?:dejarl[oa]s?|dejarte|dejarles|poder)\s+agendar|\bpara\s+dejarl[oa]s?\s+agendad/i;

/**
 * First-person booking PROMISES ("Les apunto el sábado 2 pm", "te aparto
 * lugar", "quedan apartadas") — 2026-10 …6601 (Mayra): the bot wrote "Les
 * apunto el sábado 2 pm" without running book_trial and it auto-sent; nothing
 * reached Airtable. Matched per sentence; a question ("¿te aparto el
 * sábado?") or a conditional offer ("dime qué día y te aparto") is not a claim.
 */
const PROMISES_BOOKING =
  /\b(?:te|les)\s+(?:apunto|aparto|anoto)\b|\bqueda(?:n)?\s+(?:apartad|agendad|reservad)[oa]s?\b/i;
const CONDITIONAL_CUE =
  /\b(?:si|dime|d[ií]game|d[ií]ganme|cuando|en cuanto|me (?:dices|confirmas)|confirm[aá]ndome|quieres que|quieren que|te late|les late)\b/i;

/** True when one sentence of `text` promises a booking as done/being done. */
export function promisesBooking(text: string): boolean {
  const sentences = text.match(/[^.!?¿¡\n]+[.!?]?/g) ?? [];
  return sentences.some((s) => {
    const t = s.trim();
    if (!PROMISES_BOOKING.test(t)) return false;
    if (t.endsWith("?")) return false;
    return !CONDITIONAL_CUE.test(t);
  });
}

// ---- a slot held for a name (2026-12-15) --------------------------------------

/** Our reply asks the lead's or the child's name. */
const NAME_ASK =
  /(?:me\s+(?:confirmas|compartes|pasas|dices|das|regalas)|conf[ií]rmame|comp[áa]rteme|p[áa]same|d[ií]me|reg[áa]lame)[^.?!]{0,60}\bnombres?\b|\bc[oó]mo\s+(?:te\s+llamas|se\s+llama)\b|\bcu[áa]l\s+es\s+(?:tu|su|el)\s+nombre\b/i;
/** …and holds a slot for it: "les aparto…", "te apunto…", "para dejarlo agendado / agendarte". */
const HOLDS_SLOT =
  /\b(?:te|les|lo|la|los|las)\s+(?:apunto|aparto|anoto|agendo|reservo)\b|\bqueda(?:n)?\s+(?:apartad|agendad|reservad)[oa]s?\b|\bpara\s+(?:dejarl[oa]s?|dejarte|dejarles|poder)\s+agendar|\bpara\s+dejarl[oa]s?\s+agendad|\bpara\s+(?:agendarte|agendarles|agendarlos|agendarla|agendarlo|apartarte|apartarles|apartarlo|apartarla|reservarte|reservarles)\b/i;
/** …for a concrete time ("a la 1 pm", "5:00 pm", "a las 4"). */
const NAMES_TIME = /\b\d{1,2}(?::\d{2})?\s?(?:am|pm|a\.\s?m\.|p\.\s?m\.)|\ba\s+las?\s+\d{1,2}\b/i;

/**
 * Pure. The reply holds a concrete slot while it asks for a name ("¡Va! Les
 * aparto mañana a la 1 pm. ¿Me confirmas tu nombre y el de tu peque?") — the
 * pattern ASKS_TO_BOOK lets through claimsBooking. Since 2026-12-15 a booking
 * never waits for a name (book_trial falls back to the WhatsApp profile name),
 * so brain/booking-retry.ts treats this like an unbacked claim: one corrective
 * call that books now.
 */
export function holdsSlotForName(text: string): boolean {
  return NAME_ASK.test(text) && HOLDS_SLOT.test(text) && NAMES_TIME.test(text);
}

/** True when `text` reads as a confirmed (not offered) booking claim. */
export function claimsBooking(text: string): boolean {
  if (ASKS_TO_BOOK.test(text)) return false;
  return CLAIMS_BOOKED.test(text) || promisesBooking(text);
}

// ---- "your class is moved" claims (2026-12-01) ------------------------------

/**
 * A statement that the lead's class now sits on a day/time: "Tu clase ya quedó
 * el miércoles 2 a las 7 am", "ya quedó para el miércoles", "te la cambié al
 * miércoles", "quedó reagendada", "quedamos el miércoles". Matched per
 * sentence; questions and conditional offers are excluded by the caller.
 */
const MOVED_CLAIM_RE = new RegExp(
  [
    String.raw`\b(?:tu|su|la)\s+clase\s+(?:de\s+prueba\s+)?(?:ya\s+)?(?:qued[oó]|queda|est[aá])\s+(?:agendad[oa]\s+|reservad[oa]\s+|lista\s+|cambiada\s+|movida\s+)?(?:para\s+)?(?:el|hoy|ma[ñn]ana|este|esta|a\s+las)\b`,
    String.raw`\bya\s+qued[oó]\s+(?:para\s+)?(?:el|hoy|ma[ñn]ana|a\s+las)\b`,
    String.raw`\b(?:te|se|les)\s+la\s+(?:cambi[eé]|mov[ií]|pas[eé]|reagend[eé]|reprogram[eé]|recorr[ií])\b`,
    String.raw`\b(?:la\s+|ya\s+la\s+)(?:cambi|pas|reagend|reprogram)(?:amos|[eé])\s+(?:para|al|a)\b`,
    String.raw`\b(?:la\s+|ya\s+la\s+)(?:mov|recorr)(?:imos|[ií])\s+(?:para|al|a)\b`,
    String.raw`\b(?:cambiad|movid|reagendad|reprogramad|recorrid)[oa]s?\s+(?:para|al|a)\b`,
    String.raw`\bquedamos\s+(?:entonces\s+)?(?:el|para\s+el|hoy|ma[ñn]ana)\b`,
  ].join("|"),
  "i",
);

/** One sentence of a reply, and whether it asks (¿…? / …?). */
function sentencesOf(text: string): { text: string; question: boolean }[] {
  return (text.match(/[¿¡]?[^.;!?¿¡\n]+[.;!?]*/g) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => ({ text: s, question: s.startsWith("¿") || s.endsWith("?") }));
}

/** Where a sentence states a class (moved / booked / promised), or -1. */
function claimIndex(s: string): number {
  const moved = MOVED_CLAIM_RE.exec(s);
  if (moved) return moved.index;
  if (ASKS_TO_BOOK.test(s)) return -1;
  const booked = CLAIMS_BOOKED.exec(s);
  if (booked) return booked.index;
  return promisesBooking(s) ? 0 : -1;
}

/**
 * Pure. The part of each sentence that STATES the lead's class: from the claim
 * up to a conditional offer that follows it ("…; si prefieres, el miércoles
 * también hay" is an offer, not the claim). Questions and claims behind a
 * conditional ("si quieres la cambiamos al miércoles") are not claims.
 */
export function classClaimSentences(text: string): string[] {
  const out: string[] = [];
  for (const s of sentencesOf(text)) {
    if (s.question) continue;
    const i = claimIndex(s.text);
    if (i < 0 || CONDITIONAL_CUE.test(s.text.slice(0, i))) continue;
    const rest = s.text.slice(i);
    const cue = new RegExp(CONDITIONAL_CUE.source, "i").exec(rest.slice(1));
    out.push((cue ? s.text.slice(0, i + 1 + cue.index) : s.text).trim());
  }
  return out;
}

export interface MovedClaim {
  /** The sentence that states the class. */
  sentence: string;
  /** The date it names (CDMX YYYY-MM-DD) when that differs from the booking. */
  date?: string;
  /** The hour it names (HH:mm) when it differs from the booking. */
  time?: string;
}

/**
 * Pure. Does this reply STATE that the lead's class is booked / moved /
 * reserved for a date or hour that is NOT the recorded booking? A restatement
 * of the booking ("ya tienes tu clase mañana lunes a las 10 am") and a
 * question about moving it ("¿te la cambio al miércoles?") return null.
 *
 * `findDates(text, today)` resolves the dates a sentence names (stated-date
 * findDateRefs, injected so this module stays free of the brain's imports). A
 * bare weekday equal to the booked weekday is the booking. An hour counts as
 * different only when the sentence names no date other than the booked one
 * and none of its hours is the booked hour.
 */
export function movedBookingClaim(
  text: string,
  booking: { trialDate?: string; trialTime?: string } | undefined,
  todayYmd: string,
  findDates: (text: string, todayYmd: string) => { kind: string; ymd: string; statedWeekday?: number }[],
): MovedClaim | null {
  if (!booking?.trialDate) return null;
  const booked = booking.trialDate;
  const bookedWd = weekdayOf(booked);
  for (const sentence of classClaimSentences(text)) {
    const refs = findDates(sentence, todayYmd).filter((r) => r.kind !== "week");
    const other = refs.find(
      (r) => r.ymd !== booked && !(r.kind === "weekday" && r.statedWeekday === bookedWd),
    );
    if (other) return { sentence, date: other.ymd };
    if (!booking.trialTime) continue;
    const times = parseAllTimes(sentence);
    if (times.length > 0 && !times.includes(booking.trialTime)) return { sentence, time: times[0]! };
  }
  return null;
}

/** 0=Mon … 6=Sun for a YYYY-MM-DD (UTC-noon anchored). */
function weekdayOf(ymd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  if (!m) return -1;
  return (new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)).getUTCDay() + 6) % 7;
}

// ---- shared booking-capture vocabulary -----------------------------------

/**
 * Where a non-brain outbound came from (drives the Slack card copy).
 * "auto_timeout" is the bot's own best-bet send after an hour with no human
 * review (owner directive 2026-08-25) — not human-originated, but it goes down
 * the same audit path because nothing verified the text before it left.
 */
export type HumanSendSource =
  | "approved"
  | "edited"
  | "staff"
  | "staff_later"
  | "auto_timeout";

/** validateSlot's answer, flattened for storage on a capture record. */
export interface BookingVerdict {
  ok: boolean;
  reason?: string;
  alternatives?: string[];
}

/**
 * One "a human confirmed a class but Airtable has no record" capture, persisted
 * in kv under `booking_capture:<epoch>:<phone>` and rendered as the Slack card.
 */
export interface BookingCapture {
  phone: string;
  name?: string;
  childName?: string;
  discipline?: string;
  audience?: "adult" | "kid";
  trialDate?: string; // YYYY-MM-DD (CDMX)
  trialTime?: string; // HH:mm 24h (CDMX)
  /** The outbound text that made the claim, capped at 500 chars. */
  sentText: string;
  source: HumanSendSource;
  by?: string;
  verdict: BookingVerdict;
  /**
   * Set when the lead ALREADY has a fresh registered booking, for a different
   * slot than the one this text promises ("…esto parece OTRA clase"). Rendered
   * on the card so whoever taps «Registrar» knows they're adding a second class.
   */
  conflictNote?: string;
  status: "open" | "registered" | "skipped";
  /** ts of the Slack card, so apply/skip can swap it. */
  slackTs?: string | null;
  /** Airtable record id once registered. */
  recordId?: string;
  createdAt?: number;
}

// ---- deterministic field extraction (parseBookingHints) -------------------

export interface BookingHints {
  trialDate?: string;
  trialTime?: string;
  discipline?: string;
  audience?: "adult" | "kid";
  childName?: string;
  /** full = date + time + discipline all found; none = none of the three. */
  confidence: "full" | "partial" | "none";
}

/** Lowercase + strip diacritics ("mañana" → "manana", "miércoles" → "miercoles"). */
function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Shift a YYYY-MM-DD calendar date by `n` days (UTC-noon anchored, DST-proof). */
function addDays(ymd: string, n: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  if (!m) return ymd;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  dt.setUTCDate(dt.getUTCDate() + n);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Weekday name → index, 0=Mon … 6=Sun (same convention as brain/tools.ts). */
const WEEKDAYS: [RegExp, number][] = [
  [/\blunes\b/, 0],
  [/\bmartes\b/, 1],
  [/\bmiercoles\b/, 2],
  [/\bjueves\b/, 3],
  [/\bviernes\b/, 4],
  [/\bsabados?\b/, 5],
  [/\bdomingos?\b/, 6],
];

const BABY_RE = /baby\s*fight\s*club|\bbfc\b/;
const MINI_RE = /\bmini\s*(?:muay(?:\s*thai)?|mt)\b/;
const KID_WORDS =
  /\bbebes?\b|\bpeques?\b|\bpequen\w*|\bnin[oa]s?\b|\bhij[oa]s?\b|\bkids?\b|\binfantil\b/;
/** Conservative: only a Capitalized word right after a child noun counts. */
const CHILD_NAME_RE =
  /(?:hij[oa]|peque|niñ[oa]|nin[oa]|bebé|bebe)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]{1,19})\b/;

/** Resolve the promised DATE (YYYY-MM-DD, CDMX) mentioned in `t` (normalized). */
function parseDate(t: string, todayYmd: string, weekdayIdx: number): string | undefined {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(t);
  if (iso) return iso[1];

  // "5 de septiembre" — an explicit day-month beats every relative branch
  // below. Without this, "el sábado 5 de septiembre" resolved to the NEAREST
  // Saturday and the recon flagged perfectly correct Sept-5 bookings as
  // broken (digest of 2026-08-28).
  const dm =
    /\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/.exec(
      t,
    );
  if (dm) {
    const MONTHS: Record<string, number> = {
      enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7,
      agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11,
      diciembre: 12,
    };
    const day = Number(dm[1]);
    const mon = MONTHS[dm[2]!]!;
    if (day >= 1 && day <= 31) {
      const year = Number(todayYmd.slice(0, 4));
      const pad = (n: number): string => String(n).padStart(2, "0");
      let ymd = `${year}-${pad(mon)}-${pad(day)}`;
      // Promises are about the future: a date that already passed (with a
      // 2-day grace for "ayer te agendé" phrasing) means NEXT year.
      if (ymd < addDays(todayYmd, -2)) ymd = `${year + 1}-${pad(mon)}-${pad(day)}`;
      return ymd;
    }
  }

  // "pasado mañana" must be tested before the bare "mañana".
  if (/\bpasado\s+manana\b/.test(t)) return addDays(todayYmd, 2);
  // "de/por/en la mañana" is a time of day, not tomorrow — drop those first.
  const withoutMorning = t.replace(/\b(?:de|por|en)\s+la\s+manana\b/g, " ");
  if (/\bmanana\b/.test(withoutMorning)) return addDays(todayYmd, 1);

  const saysToday = /\bhoy\b/.test(t);
  for (const [re, idx] of WEEKDAYS) {
    if (!re.test(t)) continue;
    let delta = (idx - weekdayIdx + 7) % 7;
    // A weekday that IS today means next week unless the copy also says "hoy".
    if (delta === 0 && !saysToday) delta = 7;
    return addDays(todayYmd, delta);
  }
  if (saysToday) return todayYmd;
  return undefined;
}

/** Apply an am/pm marker to a 1–12 hour. */
function applyMeridiem(hour: number, meridiem: string | undefined): number {
  if (!meridiem) return hour;
  const pm = /p/.test(meridiem);
  if (pm) return hour === 12 ? 12 : hour + 12;
  return hour === 12 ? 0 : hour;
}

/**
 * Resolve the promised TIME (HH:mm 24h) mentioned in `t` (normalized). Three
 * tiers, most specific first:
 *  1. "19:00" / "3:15 pm"  — HH:mm, meridiem optional (bare HH:mm is 24h).
 *  2. "7 pm" / "11am"      — bare hour WITH a meridiem.
 *  3. "a las 7"            — bare hour, no meridiem. Disambiguated against this
 *     gym's grid: 1–6 ⇒ pm, 7 ⇒ 19:00 (evening dominates confirmations), 8–12
 *     ⇒ am. A wrong guess is visible on the Slack card before anyone registers.
 */
function parseTime(t: string): string | undefined {
  const hm = /\b(\d{1,2}):(\d{2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)?/.exec(t);
  if (hm) {
    const raw = Number(hm[1]);
    const min = Number(hm[2]);
    if (raw <= 23 && min <= 59) {
      // A meridiem only applies to a 1–12 hour ("19:00 pm" stays 19:00).
      const h = hm[3] && raw <= 12 ? applyMeridiem(raw, hm[3]) : raw;
      return `${pad2(h % 24)}:${pad2(min)}`;
    }
  }
  const withMeridiem = /\b(\d{1,2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])/.exec(t);
  if (withMeridiem) {
    const raw = Number(withMeridiem[1]);
    if (raw >= 1 && raw <= 12) {
      return `${pad2(applyMeridiem(raw, withMeridiem[2]))}:00`;
    }
  }
  // (?!\d) keeps "a las 1130" out; the ":"/"." guards keep this tier from
  // half-reading a time tier 1 should own. A trailing "." (end of sentence) is
  // deliberately allowed — "nos vemos el lunes a las 7." is the common shape.
  const bare = /\ba\s+la(?:s)?\s+(\d{1,2})(?!\d)(?!\s*:\s*\d)(?!\.\d)/.exec(t);
  if (bare) {
    const raw = Number(bare[1]);
    if (raw >= 1 && raw <= 12) {
      const h = raw <= 7 ? raw + 12 : raw;
      return `${pad2(h)}:00`;
    }
    if (raw >= 13 && raw <= 23) return `${pad2(raw)}:00`;
  }
  return undefined;
}

/** Resolve the discipline key (jiu/muay/…) named in `t` (normalized). */
function parseDiscipline(t: string): string | undefined {
  if (BABY_RE.test(t)) return "baby";
  if (MINI_RE.test(t)) return "muay"; // Mini Muay Thai lives on the muay grid
  for (const svc of CLIENT.services) {
    if (svc.match && new RegExp(svc.match).test(t)) return svc.key;
  }
  return undefined;
}

/**
 * EVERY clock time named in the text, in "HH:mm", de-duplicated in reading
 * order. `parseTime` deliberately returns only the FIRST — that's right for
 * reconstructing one booking, but a reply may legitimately offer up to three
 * hours, and a guard has to see all of them.
 *
 * Same three tiers as parseTime ("6:30 pm", "9 pm", "a las 7"), plus the
 * "7 u 8 am" / "7 y 8 am" shape where one meridiem covers a run of hours.
 */
export function parseAllTimes(text: string): string[] {
  const t = norm(text);
  const out: string[] = [];
  const push = (v: string | undefined) => {
    if (v && !out.includes(v)) out.push(v);
  };
  // "7 u 8 am" / "7, 8 o 9 pm": bare hours sharing a trailing meridiem.
  const RUN = /\b(\d{1,2})(?:\s*(?:,|u|o|y|a)\s*(\d{1,2}))+\s*(a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])/g;
  for (const m of t.matchAll(RUN)) {
    for (const h of m[0].matchAll(/\d{1,2}/g)) {
      const raw = Number(h[0]);
      if (raw >= 1 && raw <= 12) push(`${pad2(applyMeridiem(raw, m[3]!))}:00`);
    }
  }
  const HM = /\b(\d{1,2}):(\d{2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)?/g;
  for (const m of t.matchAll(HM)) {
    const raw = Number(m[1]);
    const min = Number(m[2]);
    if (raw > 23 || min > 59) continue;
    const h = m[3] && raw <= 12 ? applyMeridiem(raw, m[3]) : raw;
    push(`${pad2(h % 24)}:${pad2(min)}`);
  }
  const MER = /\b(\d{1,2})\s*(a\.?\s?m\.?|p\.?\s?m\.?)(?![a-z])/g;
  for (const m of t.matchAll(MER)) {
    const raw = Number(m[1]);
    if (raw >= 1 && raw <= 12) push(`${pad2(applyMeridiem(raw, m[2]!))}:00`);
  }
  return out;
}

/**
 * How many distinct DAY references the text makes ("hoy", "mañana", a weekday
 * name, an ISO date). Lets a caller tell a single-offer message ("el jueves a
 * las 7 pm") from multi-offer copy ("hoy 6 pm o mañana 7 am"), where pairing a
 * day with an hour is guesswork.
 */
export function countDayTokens(text: string): number {
  const t = norm(text);
  let n = 0;
  if (/\b\d{4}-\d{2}-\d{2}\b/.test(t)) n++;
  if (/\bhoy\b/.test(t)) n++;
  if (/\bpasado\s+manana\b/.test(t)) n++;
  // "de/por/en la mañana" is a time of day, not tomorrow (same carve-out as parseDate).
  const withoutMorning = t
    .replace(/\bpasado\s+manana\b/g, " ")
    .replace(/\b(?:de|por|en)\s+la\s+manana\b/g, " ");
  if (/\bmanana\b/.test(withoutMorning)) n++;
  for (const [re] of WEEKDAYS) if (re.test(t)) n++;
  return n;
}

/**
 * All distinct discipline keys named in the text. The impossible-hour guard
 * only trusts a message that names exactly ONE — "Box a las 9 pm o Muay Thai
 * a las 7 am" is two offers, and 7 am is perfectly real for Muay Thai.
 */
export function parseAllDisciplines(text: string): string[] {
  const t = norm(text);
  const out: string[] = [];
  if (BABY_RE.test(t)) out.push("baby");
  for (const svc of CLIENT.services) {
    if (!svc.match) continue;
    if (new RegExp(svc.match).test(t) && !out.includes(svc.key)) out.push(svc.key);
  }
  return out;
}

/**
 * Pull the booking fields out of a human-written confirmation. Pure and clock-
 * injected: `nowCdmxIso` is "YYYY-MM-DDTHH:mm" in CDMX and `weekdayIdx` is that
 * day's index (0=Mon … 6=Sun) — same shape the brain's <context> block carries.
 *
 * Anything it can't read with confidence is simply left undefined; the caller
 * (booking-guard) falls back to one cheap model call only when the result is
 * not `full`.
 */
export function parseBookingHints(
  text: string,
  nowCdmxIso: string,
  weekdayIdx: number,
): BookingHints {
  const t = norm(text);
  const todayYmd = /^(\d{4}-\d{2}-\d{2})/.exec(nowCdmxIso)?.[1] ?? "";

  const trialDate = todayYmd ? parseDate(t, todayYmd, weekdayIdx) : undefined;
  const trialTime = parseTime(t);
  const discipline = parseDiscipline(t);

  // Mini Muay Thai is inherently a kids program; otherwise any child word flips
  // the audience. Baby Fight Club runs under both audiences, so it stays unset.
  const audience: "adult" | "kid" | undefined =
    MINI_RE.test(t) || KID_WORDS.test(t) ? "kid" : undefined;
  const childName = CHILD_NAME_RE.exec(text)?.[1];

  const found = [trialDate, trialTime, discipline].filter(Boolean).length;
  const confidence: BookingHints["confidence"] =
    found === 3 ? "full" : found === 0 ? "none" : "partial";

  const hints: BookingHints = { confidence };
  if (trialDate) hints.trialDate = trialDate;
  if (trialTime) hints.trialTime = trialTime;
  if (discipline) hints.discipline = discipline;
  if (audience) hints.audience = audience;
  if (childName) hints.childName = childName;
  return hints;
}
