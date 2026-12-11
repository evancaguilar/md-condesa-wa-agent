// Claims check, pure half (2026-12-01). What a reply CLAIMS about classes
// existing or not existing, judged against the real grid in code.
//
// Why: the regex guards (slot-claims.ts, fact-guards.ts, claude.ts tiers 1–3)
// re-read free prose, and every new phrasing was a new hole — "No hay
// Jiu-Jitsu a las 6 pm mañana" (it exists), "a las 9 am (MMA y Jiu-Jitsu)"
// (no Jiu-Jitsu at 9), "A las 9 o 10 am tenemos Jiu-Jitsu y Muay Thai
// seguidas" with no day named. Here a small model call (claims-check.ts) only
// TRANSCRIBES the claims into ScheduleClaim records; everything that decides
// truth is below, deterministic and unit-tested. When a claim cannot be judged
// with confidence it is NOT flagged (a false alarm delays a real sale).
//
// Claim `type` is a tag so a price / promo claim type can be added later
// without touching the class-claim validator.

import { SLOTS, type Slot } from "./slots.gen.js";
import { CLIENT } from "../client.gen.js";
import type { ClosedDate } from "../client-config.js";
import { bandLabel, slotGroup, slotMatchesBand, slotOpenToBand, type ProgramBand } from "../services/age-band.js";
import { closedDateInfo, closureBlocksDay, scheduleOn, weekdayIndex } from "./tools.js";
import { dayOptionsText } from "./slot-claims.js";
import type { Language } from "../types.js";

// ---- claim model ------------------------------------------------------------

/** One day a claim talks about: a concrete date, or a recurring weekday (0=Mon). */
export type ClaimDay = { kind: "date"; ymd: string } | { kind: "weekday"; weekday: number };

export type PartOfDay = "morning" | "afternoon" | "evening";

/** Disciplines a claim may name ("blindaje" = the renamed Saturday 12 pm class). */
export const CLAIM_DISCIPLINES = ["jiu", "muay", "mma", "box", "baby", "blindaje"] as const;
export type ClaimDiscipline = (typeof CLAIM_DISCIPLINES)[number];

export interface ClassClaim {
  type: "class";
  /** The words of the reply the claim comes from (for the approver / ops_log). */
  quote: string;
  /** Days the claim covers; empty = no day named. */
  days: ClaimDay[];
  /** "HH:mm" 24 h class START time, or null. */
  time: string | null;
  /** false when "a las 6" could be am or pm. */
  ampmExplicit: boolean;
  /** Only when no clock time is named ("en la mañana"). */
  partOfDay: PartOfDay | null;
  /** In the order the text names them. */
  disciplines: ClaimDiscipline[];
  /** Back to back from `time` ("Jiu-Jitsu y luego Muay Thai", "seguidas"). */
  sequence: boolean;
  /** Group the text itself names for these classes, or null. */
  group: ProgramBand | null;
  polarity: "exists" | "not_exists";
  /** "solo / únicamente": the named classes are the ONLY ones at that time / part of day. */
  exclusive: boolean;
  /** The text itself says the class takes no trial visitors (sparring). */
  noTrial: boolean;
}

/** Union kept open on purpose: a "price" / "promo" claim type slots in here. */
export type ScheduleClaim = ClassClaim;

// ---- prefilter --------------------------------------------------------------

const CLOCK_RE =
  /\b\d{1,2}(?::\d{2})?\s*(?:a\.?\s?m\.?|p\.?\s?m\.?|hrs?\b|horas\b)|\ba\s+las?\s+\d{1,2}\b|\b\d{1,2}:\d{2}\b|\bmediod[ií]a\b|\b(?:at|by)\s+\d{1,2}\b/i;
const DENY_RE =
  /\bno\s+(?:hay|tenemos|tienen|damos|contamos|abrimos|manejamos|imparti\w*|corre\w*)\b|\bya\s+no\b|\bno\s+(?:es|son)\s+(?:de\s+)?(?:jiu|muay|mma|box)|\bno\s+(?:class|classes)\b|\bthere(?:'s|\s+is|\s+are)\s+no\b/i;
const LIMIT_RE = /\bs[oó]lo\b|\bsolamente\b|\b[uú]nicamente\b|\bnada\s+m[aá]s\b|\bonly\b|\bjust\b/i;
const DAY_RE =
  /\b(?:hoy|ma[ñn]ana|pasado\s+ma[ñn]ana|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bados?|domingos?|entre\s+semana|fin(?:es)?\s+de\s+semana|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekdays?|weekends?)\b/i;
const CLASS_WORD_RE =
  /jiu|bjj|jitsu|muay|thai|\bmma\b|striking|\bbox|baby\s*fight|\bbfc\b|blindaje|\bclases?\b|\bhorarios?\b|\bclass(?:es)?\b|\bkids\b|\bteens?\b|\bmini\b|\bni[ñn]os\b|\badultos\b|ma[ñn]anas?|tardes?|noches?|morning|afternoon|evening/i;

/**
 * Pure. Does this reply need the claims check? Any clock time; or a denial /
 * limit ("no hay", "solo hay", "únicamente") next to a class or day word; or a
 * day paired with a class word. Errs toward running (the extractor is cheap).
 */
export function needsClaimsCheck(text: string): boolean {
  const t = text ?? "";
  if (!t.trim()) return false;
  if (CLOCK_RE.test(t)) return true;
  const classy = CLASS_WORD_RE.test(t);
  if ((DENY_RE.test(t) || LIMIT_RE.test(t)) && (classy || DAY_RE.test(t))) return true;
  return DAY_RE.test(t) && classy;
}

// ---- extractor I/O ----------------------------------------------------------

const DAY_CODES = ["lun", "mar", "mie", "jue", "vie", "sab", "dom"] as const;
const DAY_NAMES_ES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"] as const;

/** Stable JSON schema for the extractor's structured output. */
export const EXTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["claims"],
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "quote",
          "days",
          "time",
          "ampm_explicit",
          "part_of_day",
          "disciplines",
          "sequence",
          "group",
          "polarity",
          "exclusive",
          "no_trial",
        ],
        properties: {
          quote: { type: "string" },
          days: { type: "array", items: { type: "string" } },
          time: { type: "string" },
          ampm_explicit: { type: "boolean" },
          part_of_day: { type: "string", enum: ["none", "morning", "afternoon", "evening"] },
          disciplines: { type: "array", items: { type: "string", enum: [...CLAIM_DISCIPLINES] } },
          sequence: { type: "boolean" },
          group: { type: "string", enum: ["none", "adults", "kids", "teens", "mini", "baby"] },
          polarity: { type: "string", enum: ["exists", "not_exists"] },
          exclusive: { type: "boolean" },
          no_trial: { type: "boolean" },
        },
      },
    },
  },
} as const;

/** The extractor's system prompt. It never sees the KB and never judges truth. */
export const EXTRACT_SYSTEM = [
  "You transcribe what a message from a martial-arts gym (Mexico City) says about CLASSES EXISTING OR NOT EXISTING at given days and times. You do not know the real schedule and you never judge whether a claim is true: you only copy what the text asserts, as JSON.",
  "",
  "One claim per (day set, start time) the text asserts. Split lists: «7 am, 8 am o 9 am (MMA y Jiu-Jitsu)» = three claims; the disciplines named for an hour (also in a parenthesis right after it) belong to THAT hour only. «a las 7 u 8 am Jiu-Jitsu y Muay Thai seguidas» = two claims (7 and 8), each with both disciplines and sequence=true.",
  "",
  "Fields:",
  "- quote: the exact words the claim comes from (short).",
  "- days: the days the claim covers. A specific upcoming day (hoy, mañana, «el sábado», «martes 8») → its date YYYY-MM-DD taken from the calendar given. A recurring/general day («los martes», «de lunes a jueves», «entre semana» = lun..vie, «fin de semana» = sab,dom) → weekday codes lun mar mie jue vie sab dom. No day named → [].",
  "- time: class START time as HH:MM 24 h, or \"\" when no clock time. «a las 6 pm» → 18:00. Without am/pm use the context («en la tarde», «en la mañana») and set ampm_explicit=false only when the hour is truly ambiguous. Ignore opening/closing hours and spans («de 7 am a 9 pm», «cerramos a las 10»), arrival advice («llega 10 min antes»), the lead's own schedule («sales a las 8»), and times of past events.",
  "- part_of_day: when no clock time is named but the claim is about mornings/afternoons/evenings («solo en la mañana») → morning/afternoon/evening; else none.",
  "- disciplines: only the disciplines named for that claim, in text order: jiu (Jiu-Jitsu, BJJ), muay (Muay Thai), mma (MMA, MMA Striking), box (Box, Boxing), baby (Baby Fight Club), blindaje (Blindaje 8, defensa personal course). None named → [].",
  "- sequence: true when the text says the named classes are taken one after the other starting at that time («seguidas», «y luego», «después», «dos clases»). Alternatives joined by «o» («Jiu-Jitsu o Muay Thai») are NOT a sequence: sequence=false.",
  "- group: the age group the text names for that claim (adults, kids/niños, teens, mini = 3–5 años, baby) or none.",
  "- polarity: exists when the text says the class is available/happens; not_exists when it says there is no such class («no hay», «no tenemos», «ya no»).",
  "- exclusive: true only when the text says these are the ONLY classes at that time or part of day («solo hay Jiu-Jitsu a las 7», «solo trabajamos en la mañana»). Not for lists of the only days of a discipline.",
  "- no_trial: true when the text says that class takes no trial visitors (e.g. sparring, «sin clase de prueba»).",
  "",
  "Statements that are not about a class existing at a day/time (prices, location, links, questions to the lead, greetings) produce no claim. No claims at all → {\"claims\": []}.",
].join("\n");

function ymdAdd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12));
  return dt.toISOString().slice(0, 10);
}

/** Pure. The user turn for the extractor: clock, a 14-day calendar, the text. */
export function extractUserMessage(text: string, nowCdmx: string): string {
  const today = nowCdmx.slice(0, 10);
  const cal: string[] = [];
  for (let i = 0; i < 14; i++) {
    const ymd = ymdAdd(today, i);
    const wd = weekdayIndex(ymd) ?? 0;
    cal.push(`${ymd} ${DAY_NAMES_ES[wd]}${i === 0 ? " (hoy)" : i === 1 ? " (mañana)" : ""}`);
  }
  const safe = text.replace(/<\/?\s*texto\s*>/gi, "");
  return [
    `Ahora (America/Mexico_City): ${nowCdmx}`,
    `Calendario: ${cal.join(" · ")}`,
    "<texto>",
    safe,
    "</texto>",
  ].join("\n");
}

const GROUPS: Record<string, ProgramBand | null> = {
  none: null,
  adults: "adults",
  kids: "kids",
  teens: "teens",
  mini: "mini",
  baby: "baby",
};

/**
 * Pure. The extractor's JSON → claims, or null when the shape is unusable
 * (caller fails open). Individual malformed claims are dropped, never guessed;
 * a date outside [today − 1, today + 60] drops its claim (not judgeable).
 */
export function parseExtractorOutput(raw: unknown, todayYmd: string): ScheduleClaim[] | null {
  let v: unknown = raw;
  if (typeof v === "string") {
    const s = v.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    try {
      v = JSON.parse(s);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object" || !Array.isArray((v as { claims?: unknown }).claims)) return null;
  const lo = ymdAdd(todayYmd, -1);
  const hi = ymdAdd(todayYmd, 60);
  const out: ScheduleClaim[] = [];
  for (const c of (v as { claims: unknown[] }).claims) {
    if (!c || typeof c !== "object") continue;
    const o = c as Record<string, unknown>;
    const polarity = o.polarity === "not_exists" ? "not_exists" : o.polarity === "exists" ? "exists" : null;
    if (!polarity) continue;
    let bad = false;
    const days: ClaimDay[] = [];
    for (const d of Array.isArray(o.days) ? o.days : []) {
      const s = String(d).trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        if (s < lo || s > hi || weekdayIndex(s) === null) bad = true;
        else days.push({ kind: "date", ymd: s });
      } else {
        const i = DAY_CODES.indexOf(s.slice(0, 3) as (typeof DAY_CODES)[number]);
        if (i < 0) bad = true;
        else days.push({ kind: "weekday", weekday: i });
      }
    }
    if (bad) continue;
    let time: string | null = null;
    const ts = typeof o.time === "string" ? o.time.trim() : "";
    if (ts) {
      const m = /^(\d{1,2}):(\d{2})$/.exec(ts);
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) continue;
      time = `${m[1]!.padStart(2, "0")}:${m[2]}`;
    }
    const discs: ClaimDiscipline[] = [];
    for (const d of Array.isArray(o.disciplines) ? o.disciplines : []) {
      const k = String(d) as ClaimDiscipline;
      if (CLAIM_DISCIPLINES.includes(k) && !discs.includes(k)) discs.push(k);
    }
    const pod = o.part_of_day;
    out.push({
      type: "class",
      quote: typeof o.quote === "string" ? o.quote.slice(0, 200) : "",
      days,
      time,
      ampmExplicit: o.ampm_explicit !== false,
      partOfDay: !time && (pod === "morning" || pod === "afternoon" || pod === "evening") ? pod : null,
      disciplines: discs,
      sequence: o.sequence === true && discs.length >= 2,
      group: GROUPS[String(o.group ?? "none")] ?? null,
      polarity,
      exclusive: o.exclusive === true,
      noTrial: o.no_trial === true,
    });
  }
  return out;
}

// ---- validation ---------------------------------------------------------------

/** Who the reply is for, as the existing guards see it (guardUnverifiedSlotClaim). */
export interface ClaimLeadContext {
  todayYmd: string;
  /** Band evidence (booking / qualification / campaign), null = unknown. */
  band: ProgramBand | null;
  /** True when the band comes from the lead's stated age / qualification or a
   *  booking — not a campaign guess. A guessed kids band still lets adult rows
   *  pass for a positive claim (a parent on a Kids ad asking for their own class). */
  bandStated: boolean;
  ageMonths: number | null;
  /** Minutes after CDMX midnight now (today's past classes are not options). */
  nowMin?: number;
  /** The reply itself talks about adult classes. */
  mentionsAdults: boolean;
  schedule?: readonly Slot[];
  closedDates?: readonly ClosedDate[];
}

export type ClaimIssueKind = "missing" | "denied_but_exists" | "closed" | "not_only" | "lead_constraint";

export interface ClaimIssue {
  kind: ClaimIssueKind;
  quote: string;
  /** Approver/model-facing Spanish line, incl. the real options. */
  note: string;
}

const MIN = (hhmm: string) => {
  const [h, m] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
};
const HHMM = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

function clock12(hhmm: string): string {
  const h = Math.floor(MIN(hhmm) / 60);
  const m = MIN(hhmm) % 60;
  return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "am" : "pm"}`;
}

/** The other reading of an hour written without am/pm. */
function otherReading(hhmm: string): string | null {
  const h = Math.floor(MIN(hhmm) / 60);
  const m = MIN(hhmm) % 60;
  if (h >= 1 && h <= 11) return HHMM((h + 12) * 60 + m);
  if (h >= 13 && h <= 23) return HHMM((h - 12) * 60 + m);
  return null;
}

/** Part-of-day windows (start minutes, inclusive). Wide for positive claims, narrow for denials. */
const PART_WIDE: Record<PartOfDay, [number, number]> = {
  morning: [5 * 60, 13 * 60 - 1],
  afternoon: [12 * 60, 21 * 60 - 1],
  evening: [18 * 60, 24 * 60 - 1],
};
const PART_NARROW: Record<PartOfDay, [number, number]> = {
  morning: [6 * 60, 11 * 60 + 59],
  afternoon: [13 * 60, 18 * 60 + 59],
  evening: [19 * 60, 23 * 60 - 1],
};
/** The part of day a class start hour belongs to (morning < 12:00 ≤ afternoon < 18:00 ≤ evening). */
function partOfHour(hhmm: string): PartOfDay {
  const m = MIN(hhmm);
  return m < 12 * 60 ? "morning" : m < 18 * 60 ? "afternoon" : "evening";
}
const PART_ES: Record<PartOfDay, string> ={ morning: "en la mañana", afternoon: "en la tarde", evening: "en la noche" };

interface ResolvedDay {
  label: string;
  weekday: number;
  rows: readonly Slot[];
  closed: boolean;
}

function resolveDay(d: ClaimDay, ctx: ClaimLeadContext): ResolvedDay {
  const schedule = ctx.schedule ?? SLOTS;
  if (d.kind === "weekday") {
    return { label: `el ${DAY_NAMES_ES[d.weekday]}`, weekday: d.weekday, rows: schedule.filter((s) => s.weekday === d.weekday), closed: false };
  }
  const wd = weekdayIndex(d.ymd)!;
  const closedDates = ctx.closedDates ?? CLIENT.closedDates ?? [];
  const c = closedDateInfo(d.ymd, closedDates);
  const label = `el ${DAY_NAMES_ES[wd]} ${Number(d.ymd.slice(8, 10))}`;
  if (closureBlocksDay(c) || (c && (c.slots ?? []).length === 0)) return { label, weekday: wd, rows: [], closed: true };
  return { label, weekday: wd, rows: scheduleOn(d.ymd, schedule, closedDates).filter((s) => s.weekday === wd), closed: false };
}

function discMatch(s: Slot, d: ClaimDiscipline): boolean {
  if (d === "blindaje") return !!s.name && /blindaje/i.test(s.name);
  // A renamed row (Blindaje 8 is booked under `jiu`) is not its discipline.
  return s.discipline === d && !s.name;
}

/** Band filter for a POSITIVE claim (lenient). */
function okPositive(s: Slot, claim: ClassClaim, ctx: ClaimLeadContext): boolean {
  if (claim.group) return slotOpenToBand(s, claim.group, ctx.ageMonths);
  if (!ctx.band) return true;
  if (slotOpenToBand(s, ctx.band, ctx.ageMonths)) return true;
  const adultRowOk = ctx.band !== "adults" && (!ctx.bandStated || ctx.mentionsAdults);
  return adultRowOk && slotGroup(s) === "adult" && !s.pp;
}

/**
 * Band filter for a DENIAL (strict). A group the text names means THAT
 * group's own classes ("no hay Teens el sábado" is true even though a teen may
 * join the adult class); otherwise the lead's band incl. the teen → adult rows
 * they may book; unknown = adults.
 */
function okDenial(s: Slot, claim: ClassClaim, ctx: ClaimLeadContext): boolean {
  if (claim.group) return claim.group === "adults" ? slotMatchesBand(s, "adults") && !s.pp : slotMatchesBand(s, claim.group, ctx.ageMonths);
  const band = ctx.band ?? "adults";
  if (band === "adults") return slotMatchesBand(s, "adults") && !s.pp;
  return slotOpenToBand(s, band, ctx.ageMonths);
}

/**
 * The grid lists MMA Striking (lun–vie 9 am) as two rows, `mma` and `muay`, at
 * the same hour — one class that "counts as Muay Thai". Naming either one
 * covers its twin at that hour.
 */
function twinCovered(s: Slot, rows: readonly Slot[], named: readonly ClaimDiscipline[]): boolean {
  const twin = s.discipline === "muay" ? "mma" : s.discipline === "mma" ? "muay" : null;
  if (!twin || !named.includes(twin as ClaimDiscipline)) return false;
  return rows.some((r) => r.time === s.time && r.discipline === twin);
}

function trialRows(rows: readonly Slot[], allowNoTrial: boolean): Slot[] {
  return rows.filter((s) => allowNoTrial || s.trial !== false);
}

/** Does the positive claim hold on this day at start `t`? */
function positiveHoldsAt(rows: Slot[], claim: ClassClaim, t: string): boolean {
  const ds = claim.disciplines;
  if (ds.length === 0) return rows.some((s) => s.time === t);
  if (claim.sequence) {
    // In the order named: first at t, each next one starts within the hour after the previous.
    const chain = (i: number, at: number): boolean => {
      if (i >= ds.length) return true;
      const cands = rows.filter((s) => discMatch(s, ds[i]!) && (i === 0 ? MIN(s.time) === at : MIN(s.time) > at && MIN(s.time) <= at + 60));
      return cands.some((s) => chain(i + 1, MIN(s.time)));
    };
    return chain(0, MIN(t));
  }
  return ds.every((d) => rows.some((s) => discMatch(s, d) && s.time === t));
}

function positiveHolds(rows: Slot[], claim: ClassClaim): boolean {
  if (claim.time) {
    if (positiveHoldsAt(rows, claim, claim.time)) return true;
    const alt = claim.ampmExplicit ? null : otherReading(claim.time);
    return alt !== null && positiveHoldsAt(rows, claim, alt);
  }
  const inPart = (s: Slot) => {
    if (!claim.partOfDay) return true;
    const [a, b] = PART_WIDE[claim.partOfDay];
    return MIN(s.time) >= a && MIN(s.time) <= b;
  };
  if (claim.disciplines.length === 0) return claim.partOfDay ? rows.some(inPart) : true;
  return claim.disciplines.every((d) => rows.some((s) => discMatch(s, d) && inPart(s)));
}

function labelOf(d: ClaimDiscipline): string {
  if (d === "blindaje") return "Blindaje 8";
  return CLIENT.services.find((s) => s.key === d)?.label ?? d;
}

function claimWhat(claim: ClassClaim): string {
  const what = claim.disciplines.length ? claim.disciplines.map(labelOf).join(claim.sequence ? " y luego " : " y ") : "clase";
  const when = claim.time ? ` a las ${clock12(claim.time)}` : claim.partOfDay ? ` ${PART_ES[claim.partOfDay]}` : "";
  const grp = claim.group ? ` (${bandLabel(claim.group)})` : "";
  return `${what}${grp}${when}`;
}

/** " — a esa hora es «Blindaje 8»" when the hour's row of that discipline is a renamed class. */
function renamedAt(rows: readonly Slot[], claim: ClassClaim): string {
  if (!claim.time) return "";
  const r = rows.find((s) => s.time === claim.time && s.name && claim.disciplines.includes(s.discipline as ClaimDiscipline));
  return r ? ` — a esa hora es «${r.name}», no ${labelOf(r.discipline as ClaimDiscipline)}` : "";
}

/** The day's real trial options — only the claim's disciplines when it names any (and the day has them). */
function optionsFor(rows: readonly Slot[], claim?: ClassClaim): string {
  const trial = rows.filter((s) => s.trial !== false);
  const mine = claim?.disciplines.length ? trial.filter((s) => claim.disciplines.some((d) => discMatch(s, d))) : [];
  return dayOptionsText(mine.length ? mine : trial) || "ninguna clase de su grupo";
}

/**
 * Pure. Every claim the grid contradicts, for the lead's band. A positive
 * claim must hold on EVERY day it covers (no day named → on at least one day
 * of the week); a denial is an error when the grid has that class (trial row)
 * for the lead's band that day. Ambiguous hours on a denial, denials with no
 * day, and "solo" claims without a time or part of day are never flagged.
 */
export function validateClaims(claims: readonly ScheduleClaim[], ctx: ClaimLeadContext): ClaimIssue[] {
  const issues: ClaimIssue[] = [];
  const seen = new Set<string>();
  const push = (i: ClaimIssue) => {
    if (seen.has(i.note)) return;
    seen.add(i.note);
    issues.push(i);
  };
  const schedule = ctx.schedule ?? SLOTS;
  for (const claim of claims) {
    if (claim.type !== "class") continue;
    const days = claim.days.map((d) => resolveDay(d, ctx));

    if (claim.polarity === "exists") {
      if (!claim.time && !claim.partOfDay && claim.disciplines.length === 0) continue;
      if (days.length === 0) {
        // No day named: true when SOME day of the regular week has it.
        const any = [0, 1, 2, 3, 4, 5, 6].some((wd) =>
          positiveHolds(
            trialRows(schedule.filter((s) => s.weekday === wd && okPositive(s, claim, ctx)), claim.noTrial),
            claim,
          ),
        );
        if (!any) {
          push({
            kind: "missing",
            quote: claim.quote,
            note: `«${claim.quote}»: no existe ${claimWhat(claim)} ningún día${ctx.band ? ` para ${bandLabel(claim.group ?? ctx.band)}` : ""}.`,
          });
        }
      } else {
        const bad: string[] = [];
        for (const d of days) {
          if (d.closed) {
            bad.push(`${d.label} está cerrado (no hay clases)`);
            continue;
          }
          const rows = trialRows(d.rows.filter((s) => okPositive(s, claim, ctx)), claim.noTrial);
          if (positiveHolds(rows, claim)) continue;
          const sparring = !claim.noTrial && positiveHolds(d.rows.filter((s) => okPositive(s, claim, ctx)), claim);
          bad.push(
            sparring
              ? `${d.label} esa clase es sparring y NO acepta clase de prueba (opciones reales: ${optionsFor(d.rows.filter((s) => okPositive(s, claim, ctx)), claim)})`
              : `${d.label} no hay ${claimWhat(claim)}${renamedAt(d.rows, claim)} (opciones reales: ${optionsFor(d.rows.filter((s) => okPositive(s, claim, ctx)), claim)})`,
          );
        }
        if (bad.length) {
          push({
            kind: days.every((d) => d.closed) ? "closed" : "missing",
            quote: claim.quote,
            note: `«${claim.quote}»: ${bad.join("; ")}.`,
          });
        }
      }

      // "Solo hay Jiu-Jitsu a las 7" / "solo trabajamos en la mañana".
      if (claim.exclusive && (claim.time || claim.partOfDay)) {
        const others: string[] = [];
        // "Solo trabajamos por la mañana entre semana (7-10 am)": the extractor
        // returns the range's start hour, no discipline, no part of day. An
        // exclusive hour with no discipline is about the WHOLE day's hours:
        // read it as the part of day that hour falls in (2026-12-01).
        const part: PartOfDay | null =
          claim.partOfDay ?? (claim.time && claim.disciplines.length === 0 ? partOfHour(claim.time) : null);
        for (let di = 0; di < days.length; di++) {
          const d = days[di]!;
          if (d.closed) continue;
          const cd = claim.days[di];
          // Today's classes already over are not "also there" ("hoy solo queda la de las 7 pm").
          const past = (s: Slot) =>
            cd?.kind === "date" && cd.ymd === ctx.todayYmd && ctx.nowMin !== undefined && MIN(s.time) <= ctx.nowMin;
          const rows = d.rows.filter((s) => s.trial !== false && okDenial(s, claim, ctx) && !past(s));
          let extra: Slot[];
          if (claim.time && claim.disciplines.length > 0) {
            extra = rows.filter(
              (s) =>
                s.time === claim.time &&
                !claim.disciplines.some((x) => discMatch(s, x)) &&
                !twinCovered(s, rows, claim.disciplines),
            );
          } else {
            if (!part) continue;
            const [a, b] = PART_WIDE[part];
            extra = rows.filter(
              (s) =>
                (MIN(s.time) < a || MIN(s.time) > b) &&
                (claim.disciplines.length === 0 || claim.disciplines.some((x) => discMatch(s, x))),
            );
          }
          if (extra.length) others.push(`${d.label} también hay: ${dayOptionsText(extra)}`);
        }
        if (others.length) {
          push({ kind: "not_only", quote: claim.quote, note: `«${claim.quote}»: no es lo único — ${others.join("; ")}.` });
        }
      }
      continue;
    }

    // Denial.
    if (days.length === 0) continue;
    if (claim.time && !claim.ampmExplicit && otherReading(claim.time)) continue;
    const exists: string[] = [];
    for (const d of days) {
      if (d.closed) continue;
      const rows = d.rows.filter((s) => s.trial !== false && okDenial(s, claim, ctx));
      const atTime = (s: Slot) => {
        if (claim.time) return s.time === claim.time;
        if (claim.partOfDay) {
          const [a, b] = PART_NARROW[claim.partOfDay];
          return MIN(s.time) >= a && MIN(s.time) <= b;
        }
        return true;
      };
      const hits = rows.filter(
        (s) =>
          atTime(s) &&
          (claim.disciplines.length === 0 || claim.disciplines.some((x) => discMatch(s, x))) &&
          // "A las 9 no hay Muay Thai, es MMA Striking" is fair copy: the 9 am
          // muay row is the MMA Striking twin, not a separate Muay Thai class.
          !(s.discipline === "muay" && rows.some((r) => r.time === s.time && r.discipline === "mma")),
      );
      if (hits.length) {
        exists.push(`${d.label} SÍ hay ${dayOptionsText(hits)} (opciones del día: ${optionsFor(rows, claim)})`);
      }
    }
    if (exists.length) {
      push({
        kind: "denied_but_exists",
        quote: claim.quote,
        note: `«${claim.quote}»: dice que no hay ${claimWhat(claim)}, pero ${exists.join("; ")}.`,
      });
    }
  }
  return issues;
}

// ---- lead constraints (what the lead said about their availability) --------

export interface LeadConstraints {
  /** HARD time windows [from, to) in minutes (after 6:30 pm, salgo a las 8…); null = none. */
  timeRanges: readonly (readonly [number, number])[] | null;
  /** Weekdays the lead said work ("solo lunes"); null = none. */
  preferredWeekdays: readonly number[] | null;
  declinedWeekdays: readonly number[];
  excludeDates: readonly string[];
  /** Short Spanish description for the note ("solo después de las 6:30 pm"). */
  label: string;
}

function dayFits(c: LeadConstraints, wd: number, ymd: string | null): boolean {
  if (c.declinedWeekdays.includes(wd)) return false;
  if (c.preferredWeekdays && !c.preferredWeekdays.includes(wd)) return false;
  if (ymd && c.excludeDates.includes(ymd)) return false;
  return true;
}

function timeFits(c: LeadConstraints, min: number): boolean {
  if (!c.timeRanges) return true;
  return c.timeRanges.some(([a, b]) => min >= a && min < b);
}

/**
 * The lead's hour window on a given weekday (0 = Monday … 6 = Sunday). A
 * window that only opens in the afternoon or later ("salgo a las 8", "sale de
 * la escuela a las 4", "después de las 6:30") describes a work / school day:
 * no weekend class starts that late, so applied literally it would rule out
 * every Saturday and Sunday class — which is never what the lead meant. On a
 * weekend such a window does not apply (a declined weekend day still does).
 */
const AFTER_WORK_FROM_MIN = 15 * 60;
function timeFitsOn(c: LeadConstraints, min: number, weekday: number): boolean {
  if (!c.timeRanges) return true;
  if (weekday >= 5 && c.timeRanges.every(([a]) => a >= AFTER_WORK_FROM_MIN)) return true;
  return timeFits(c, min);
}

/** Start minutes of every class an offer makes the lead attend (a sequence = all of them). */
function offerTimes(claim: ClassClaim, rows: readonly Slot[]): number[] {
  const t0 = MIN(claim.time!);
  if (!claim.sequence) return [t0];
  const out = [t0];
  let at = t0;
  for (const d of claim.disciplines.slice(1)) {
    const next = rows.filter((s) => discMatch(s, d) && MIN(s.time) > at && MIN(s.time) <= at + 60).map((s) => MIN(s.time));
    if (!next.length) break;
    at = Math.min(...next);
    out.push(at);
  }
  return out;
}

/**
 * Pure. A reply whose OFFERS all fall outside what the lead said works
 * (hours, days, dates) — only when the grid HAS something that fits (a reply
 * explaining the nearest alternative because nothing fits is correct). An
 * offer = a positive claim with a clock time. One issue at most.
 */
export function constraintIssues(
  claims: readonly ScheduleClaim[],
  constraints: LeadConstraints | null,
  ctx: ClaimLeadContext,
): ClaimIssue[] {
  if (!constraints) return [];
  const c = constraints;
  if (!c.timeRanges && !c.preferredWeekdays && c.declinedWeekdays.length === 0 && c.excludeDates.length === 0) return [];
  const offers = claims.filter((x) => x.type === "class" && x.polarity === "exists" && x.time && x.ampmExplicit);
  if (offers.length === 0) return [];
  const schedule = ctx.schedule ?? SLOTS;
  const fits = (claim: ClassClaim): boolean => {
    if (claim.days.length === 0) {
      return offerTimes(claim, schedule).every((m) => timeFits(c, m));
    }
    return claim.days.some((d) => {
      const r = resolveDay(d, ctx);
      const ymd = d.kind === "date" ? d.ymd : null;
      return dayFits(c, r.weekday, ymd) && offerTimes(claim, r.rows).every((m) => timeFitsOn(c, m, r.weekday));
    });
  };
  if (offers.some(fits)) return [];

  // Is there anything real that fits, in the next 14 days, for this band?
  // First in the disciplines offered; if none, in ANY discipline of the band
  // (2026-12-01: a lead who leaves work at 8 pm was offered the 8 pm
  // Jiu-Jitsu twice — nothing later exists for Jiu-Jitsu, but Box at 9 pm and
  // the weekend classes do fit). Nothing at all ⇒ the reply is explaining —
  // let it pass.
  const discs = [...new Set(offers.flatMap((o) => o.disciplines))];
  const probe: ClassClaim = { ...offers[0]!, group: offers[0]!.group, disciplines: [] };
  const optionsFor = (onlyOffered: boolean): [string, string][] => {
    const out: [string, string][] = [];
    for (let i = 0; i < 14 && out.length < 4; i++) {
      const ymd = ymdAdd(ctx.todayYmd, i);
      const r = resolveDay({ kind: "date", ymd }, ctx);
      if (r.closed || !dayFits(c, r.weekday, ymd)) continue;
      const rows = r.rows.filter(
        (s) =>
          s.trial !== false &&
          (i > 0 || ctx.nowMin === undefined || MIN(s.time) > ctx.nowMin) &&
          okPositive(s, probe, ctx) &&
          timeFitsOn(c, MIN(s.time), r.weekday) &&
          (!onlyOffered || discs.length === 0 || discs.some((d) => discMatch(s, d))),
      );
      if (rows.length) out.push([r.label, dayOptionsText(rows)]);
    }
    return out;
  };
  // Up to two days in the offered disciplines, then days where another
  // discipline fits (so a weekday alternative shows next to the weekend ones).
  const byDay = new Map<string, string>(optionsFor(true).slice(0, 2));
  if (discs.length > 0) {
    for (const [label, text] of optionsFor(false)) {
      if (byDay.size >= 4) break;
      if (!byDay.has(label)) byDay.set(label, text);
    }
  }
  const options = [...byDay].map(([label, text]) => `${label}: ${text}`);
  if (options.length === 0) return [];
  const offered = [...new Set(offers.map((o) => o.quote).filter(Boolean))].slice(0, 3).join(" / ");
  return [
    {
      kind: "lead_constraint",
      quote: offered,
      note: `«${offered}»: el lead dijo ${c.label}, y ninguna opción ofrecida lo cumple. Opciones reales que sí le quedan: ${options.join(" · ")}.`,
    },
  ];
}

// ---- corrective instruction / notes -----------------------------------------------

/** One line, no tags / guillemets, capped. */
function oneLine(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").replace(/[<>]/g, "").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/**
 * Pure. The corrective block appended LAST to the per-turn <context>
 * (ConvoContext.claimsCheckInstruction). Names each wrong claim with the real
 * options for the days involved.
 */
export function claimsRetryInstruction(lang: Language, reply: string, issues: readonly ClaimIssue[]): string {
  const lines = issues.slice(0, 6).map((i) => `- ${oneLine(i.note, 400)}`);
  if (lang === "en") {
    return [
      "<revision_horarios>",
      `Your previous reply («${oneLine(reply, 300).replace(/[«»]/g, "")}») states class times that do not match the real schedule:`,
      ...lines,
      "Rewrite the reply with send_reply: keep what was right, fix or remove each wrong statement, and offer only real classes from the options above. Do not mention that you corrected anything.",
      "</revision_horarios>",
    ].join("\n");
  }
  return [
    "<revision_horarios>",
    `Tu respuesta anterior («${oneLine(reply, 300).replace(/[«»]/g, "")}») afirma horarios que NO coinciden con el horario real:`,
    ...lines,
    "Reescribe la respuesta con send_reply: conserva lo que estaba bien, corrige o quita cada afirmación equivocada y ofrece solo clases reales de las opciones de arriba. No menciones que corregiste algo.",
    "</revision_horarios>",
  ].join("\n");
}

/** A copy-guard note without its "⚠️" lead and approver tail ("Verifica antes de aprobar."). */
function guardNoteForModel(note: string): string {
  return oneLine(
    note
      .replace(/^\s*⚠️\s*/u, "")
      .replace(/\s*(?:Verifica|Quítalo|Corrige la fecha)\s+antes de aprobar\.?\s*$/u, ""),
    400,
  );
}

/**
 * Pure. The corrective block for a reply a COPY guard demoted to a ⚠️ draft
 * (guardUnverifiedSlotClaim / guardFactClaims / guardBookingDateClaim —
 * 2026-12-01, work package J). Rides in the same per-turn slot as the claims
 * retry (ConvoContext.claimsCheckInstruction), last in <context>. The guard
 * may be wrong (a correct reply phrased so a regex misread it), so the model
 * either fixes the fact or rewrites the reply unambiguously.
 *
 * 2026-12-03: after a false alarm on a correct Box offer, the rewrite that went
 * out was "Box sí existe hoy jueves a las 9 pm 🥊" — an answer to the NOTE,
 * not to the lead, and the lead's real questions (schedule, prices) were
 * dropped. So the block says the note is internal, the lead never saw the first
 * draft, the rewrite is a complete reply to the lead's last message, and a note
 * the model thinks is wrong is never argued with. brain/guard-rebuttal.ts
 * holds a rewrite that argues anyway.
 */
export function guardRetryInstruction(lang: Language, reply: string, notes: readonly string[]): string {
  const q = oneLine(reply, 300).replace(/[«»]/g, "");
  const lines = notes.slice(0, 4).map((n) => `- ${guardNoteForModel(n)}`);
  if (lang === "en") {
    return [
      "<revision_guardia>",
      `Your previous reply («${q}») was NOT sent: the automatic checker stopped it with this INTERNAL note:`,
      ...lines,
      "The lead never saw your previous reply nor this note. Write your FULL reply to the lead's last message again, answering everything they asked (schedule, prices, etc.).",
      "If the note is right, correct that fact. If you believe the note is wrong, still write a normal, complete reply — never argue with it: one option per sentence, each with its day, hour and discipline together, and no talk of places, spots or capacity.",
      "Never mention, confirm or dispute the correction (no «yes, it exists», «as I said», «correction», «sorry, my mistake»). End with send_reply.",
      "</revision_guardia>",
    ].join("\n");
  }
  return [
    "<revision_guardia>",
    `Tu respuesta anterior («${q}») NO se envió: el revisor automático la detuvo con esta nota INTERNA:`,
    ...lines,
    "El lead nunca vio tu respuesta anterior ni esta nota. Escribe de nuevo tu respuesta COMPLETA al último mensaje del lead, contestando todo lo que preguntó (horarios, precios, etc.).",
    "Si la nota tiene razón, corrige ese dato. Si crees que la nota se equivoca, igual escribe una respuesta normal y completa, sin discutirla: una opción por oración, cada una con su día, hora y disciplina juntos, y sin hablar de lugares, cupo o disponibilidad.",
    "Nunca menciones, confirmes ni contradigas la corrección (nada de «sí existe», «como te decía», «corrijo», «perdón, me equivoqué»). Termina con send_reply.",
    "</revision_guardia>",
  ].join("\n");
}

/** Pure. The ⚠️ reason a draft carries when the claims check could not fix it. */
export function claimsDraftReason(issues: readonly ClaimIssue[]): string {
  return `⚠️ Horario que no coincide con el calendario real: ${issues.map((i) => oneLine(i.note, 400)).join(" ")} Verifica antes de aprobar.`;
}

export type ClaimsCheckEnding =
  | "fixed" // the corrective reply passed the check and replaced the first one
  | "booked" // the corrective call booked a (validated) class
  | "still_wrong" // the corrective reply was wrong again → ⚠️ draft
  | "timeout"
  | "error"
  | "no_reply"
  | "no_retry" // no budget / human-path reply → ⚠️ draft without a retry
  | "booking_warned" // a booking confirmation → confirmationWarning (human path)
  // Copy-guard self-correction (guardRetryInstruction), one per turn:
  | "guard_fixed" // the rewrite passed every guard and replaced the ⚠️ draft
  | "guard_booked" // the rewrite booked a (validated) class
  | "guard_held" // tripped a guard again / timeout / error / no send_reply → original ⚠️ draft
  // Course "price only when asked" backstop (services/course.ts coursePriceBackstop), one per turn:
  | "price_fixed" // the rewrite has no price and passed every guard: it went instead
  | "price_booked" // the rewrite booked a (validated) class
  | "price_kept"; // still a price / tripped a guard / timeout / error → the original reply, as it was

export interface ClaimsCheckEvent {
  phone: string;
  ending: ClaimsCheckEnding;
  issues: string[];
  /** The text that went out instead, when the retry fixed it. */
  sent?: string;
  ms: number;
  detail?: string;
}

const ENDING_ES: Record<ClaimsCheckEnding, string> = {
  fixed: "corregido por el reintento",
  booked: "el reintento agendó una clase válida",
  still_wrong: "el reintento siguió mal → borrador ⚠️ para humano",
  timeout: "se agotó el tiempo → borrador ⚠️ para humano",
  error: "error de la API → borrador ⚠️ para humano",
  no_reply: "sin send_reply → borrador ⚠️ para humano",
  no_retry: "sin reintento (tiempo/ruta humana) → borrador ⚠️",
  booking_warned: "confirmación de reserva → aviso al aprobador",
  guard_fixed: "el bot se corrigió solo y pasó los filtros",
  guard_booked: "el bot se corrigió y agendó una clase válida",
  guard_held: "sigue detenido → borrador ⚠️ original para humano",
  price_fixed: "el bot la reescribió sin precio y con la invitación a la clase gratis",
  price_booked: "el bot la reescribió y agendó una clase válida",
  price_kept: "no se pudo quitar el precio → salió la respuesta original tal cual",
};

/** Pure. The ONE ops_log line per catch (claims check or copy-guard self-correction). */
export function claimsCheckNote(ev: ClaimsCheckEvent): string {
  const claimed = ev.issues.map((i) => oneLine(i.replace(/^\s*⚠️\s*/u, ""), 220)).join(" | ");
  const sent = ev.sent ? ` Se envió: «${oneLine(ev.sent, 220)}».` : "";
  const tail = ev.detail ? ` (${oneLine(ev.detail, 120)})` : "";
  const head = ev.ending.startsWith("guard_")
    ? "🛡️ Autocorrección de guardia"
    : ev.ending.startsWith("price_")
      ? "💲 Curso: precio sin que lo pidieran"
      : "🕒 Revisión de horarios";
  return `${head} ${ev.phone}: ${claimed} → ${ENDING_ES[ev.ending]} en ${(ev.ms / 1000).toFixed(1)} s.${sent}${tail}`;
}
