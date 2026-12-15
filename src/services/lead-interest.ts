// Lead interest per offer — 2026-12-10.
//
// Why: Evan wants to see, per paid offer (Curso de Verano, Curso de Invierno,
// the Yazmin Jauregui seminar, any campaign), WHO showed real buying interest,
// so those people can be followed up by a person now and invited first the
// next time a similar offer runs. Until now the only "stage" the system knew
// was about the free trial (services/lead-stage.ts: new / attended / student).
//
// What this module decides (pure; the I/O lives in lead-interest-db.ts):
//   - the OFFER a chat is about: a live event the person named (client.mjs
//     `events`), else the course of their campaign (`courses`), else the
//     campaign itself (so a past campaign such as «curso de verano» works with
//     no config);
//   - the interest LEVEL from the person's OWN messages, by fixed rules:
//       alto  — asked to reserve / enrol / buy, asked how to pay, said they are
//               very interested, or booked the free day;
//       medio — kept talking after our first answer with a real question or
//               detail (price, dates, hours, the child's age…);
//       bajo  — only the opening message, or only "ok / gracias";
//       pago  — the page's paid signal (set by the caller, never from text).
//     The FIRST message of the chat never counts towards «alto»: ads and page
//     buttons prefill it («quiero mi lugar para el seminario…»).
//   - that the level FOLLOWS the chat, up and down (Evan, 2026-12-15): what
//     the lead did last decides. Asking how to pay raises it to «alto»; a later
//     "no gracias / está caro" (the same decline rules that stop the follow-ups,
//     pipeline/decline.ts, or the brain's own `lead_declined`) lowers it to
//     «bajo»; a later real question brings it back to «medio». Silence, or old
//     messages leaving the graded window, never lower it. «pago» is never
//     lowered by the bot. The highest level ever reached is kept apart (peak).
//   - that a level a PERSON set in the panel wins: the bot leaves it alone
//     (except to record a payment) until someone puts it back on automatic.
// No model call: the same rules grade today's chat and a chat from last July
// (the backfill), cost nothing, and are unit-tested.
// kv kill switch `lead_interest` (missing = on, "0" = off).

import type { CourseConfig, EventConfig } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import { cdmxDateStr } from "../cron/time.js";
import { detectDecline } from "../pipeline/decline.js";
import { courseForCampaign, courseLive } from "./course.js";
import { eventFor } from "./event.js";

/** kv kill switch (services/switches.ts). */
export const LEAD_INTEREST_KEY = "lead_interest";

export const INTEREST_LEVELS = ["bajo", "medio", "alto", "pago"] as const;
export type InterestLevel = (typeof INTEREST_LEVELS)[number];

export function isInterestLevel(v: unknown): v is InterestLevel {
  return typeof v === "string" && (INTEREST_LEVELS as readonly string[]).includes(v);
}

const RANK: Record<InterestLevel, number> = { bajo: 0, medio: 1, alto: 2, pago: 3 };

/** Pure. The higher of two levels (a missing one loses). */
export function maxLevel(a: InterestLevel | null | undefined, b: InterestLevel): InterestLevel {
  return a && RANK[a] >= RANK[b] ? a : b;
}

/** Pure. Does `next` raise the stored level? (No stored level ⇒ yes.) */
export function raisesLevel(prev: InterestLevel | null | undefined, next: InterestLevel): boolean {
  return !prev || RANK[next] > RANK[prev];
}

/** Pure. Reason text of a level a person set in the panel. */
export function manualReason(by: string): string {
  return `lo puso ${by.trim() || "el equipo"} a mano`;
}

/** Spanish label of a level, for the panel chip and the CRM tag. */
export const LEVEL_LABEL: Record<InterestLevel, string> = {
  bajo: "Interés bajo",
  medio: "Interés medio",
  alto: "Interés alto",
  pago: "Pagó",
};

/** Minimal message shape (same as cron/nudge-context ConvoMessage). */
export interface InterestMessage {
  direction: string;
  body: string | null;
  ts?: number;
}

// ---- the offer --------------------------------------------------------------------

export interface InterestOffer {
  /** Stable id: `evento:<key>` | `curso:<key>` | `camp:<campaign id>`. */
  key: string;
  /** Human name, as shown in the panel and in the CRM tag. */
  label: string;
  kind: "evento" | "curso" | "campana";
}

function capitalize(s: string): string {
  const t = s.trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : t;
}

export interface OfferInput {
  campaignId: number | null;
  campaignName: string | null;
  messages: readonly InterestMessage[];
  /** Epoch seconds: "today" for the event's end date (a backfill passes the chat's last message). */
  now: number;
}

/**
 * Pure. The offer this chat is about, or null (a lead with no campaign who
 * named no event: the plain free-trial lead, which lead-stage.ts covers).
 * `courses` / `events` default to the shipped client config.
 */
export function offerFor(
  input: OfferInput,
  courses?: readonly CourseConfig[],
  events?: readonly EventConfig[],
): InterestOffer | null {
  const ev = eventFor(input.messages, input.now, events);
  if (ev) return { key: `evento:${ev.key}`, label: capitalize(ev.name), kind: "evento" };
  const name = (input.campaignName ?? "").trim();
  const course = courseForCampaign(name, courses);
  if (course) return { key: `curso:${course.key}`, label: course.name, kind: "curso" };
  if (input.campaignId !== null && name) return { key: `camp:${input.campaignId}`, label: name, kind: "campana" };
  return null;
}

// ---- the level --------------------------------------------------------------------

/** Lowercased, diacritics stripped, punctuation to spaces. */
export function foldText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9$%]+/g, " ")
    .trim();
}

/** Signals of «alto», on folded text. `reason` is what the panel shows. */
const HIGH_SIGNALS: ReadonlyArray<{ reason: string; re: RegExp }> = [
  {
    reason: "pidió apartar o inscribirse",
    re: /\b(?:apart(?:ar|arle|arles|arlo|arla|ame|amelo|ale|o|en|enme)|inscrib(?:ir|irlo|irla|irlos|irlas|irme|irnos|o|elo|ela|eme|an)|inscripcion(?:es)?|anot(?:ar|arlo|arla|arme|ame|alo|ala|enme)|reserv(?:ar|arle|o|ame|ale)|me apunto|apunt(?:ame|alo|ala|enme)|cuenten conmigo|quiero (?:mi|un|el|su|\d+|dos|tres) lugar(?:es)?|quiero comprar|quiero (?:mi|un|el|\d+|dos|tres) boletos?|lo quiero|la quiero|si quiero|si me interesa|vamos a entrar|va a entrar|van a entrar)\b/,
  },
  {
    reason: "preguntó cómo pagar",
    re: /\b(?:como|donde|a donde|en donde|cuando)\b[a-z0-9 ]{0,30}\b(?:pago|pagar|pagarlo|pagarles|pagamos|deposito|depositar|transferir|transferencia)\b|\b(?:link|liga|datos|numero|cuenta|clabe|formas?|metodos?|opciones) (?:de|para|del)(?: el| la)? (?:pago|pagar|transferencia|deposito|cuenta)\b|\bclabe\b|\bmeses sin intereses\b|\bmsi\b|\b(?:aceptan|acepta|puedo pagar|se puede pagar|pago|pagar) con tarjeta\b|\bpuedo pagar\b|\bpasame (?:el link|la liga|la cuenta|los datos)\b/,
  },
  {
    reason: "dijo que le interesa mucho",
    re: /\b(?:me interesa (?:mucho|muchisimo|bastante)|muy interesad[oa]s?|super interesad[oa]s?|nos interesa (?:mucho|muchisimo|bastante)|estamos (?:muy )?interesad[oa]s|estoy (?:muy )?interesad[oa])\b/,
  },
  {
    reason: "dijo que ya pagó",
    re: /\bya (?:pague|pagamos|hice (?:el|la) (?:pago|transferencia|deposito)|transferi|deposite|quedo (?:el|mi) pago)\b/,
  },
];

/** A real question or detail about the offer (folded text). */
const ENGAGED_RE =
  /\b(?:cuanto|precio|precios|costo|costos|cuesta|cuestan|sale|vale|horario|horarios|hora|fecha|fechas|cuando|dia|dias|semana|semanas|edad|edades|anos|meses|donde|ubicacion|direccion|incluye|incluido|descuento|promocion|hermano|hermanos|hermana|cupo|lugares|duracion|dura|requisitos|llevar|uniforme|comida|lunch|informacion|info|informes|detalles)\b/;

/** A pure acknowledgement ("ok", "gracias", "👍"): no engagement. */
const ACK_RE =
  /^(?:ok|okay|okey|oki|va|vale|sale|si|no|listo|perfecto|gracias|muchas gracias|mil gracias|ok gracias|si gracias|de acuerdo|entendido|enterad[oa]|bien|muy bien|super|genial|excelente|hola|buenas?|buen dia|buenos dias|buenas tardes|buenas noches|claro|ya|ah ok|a ok|orale)(?: (?:ok|gracias|muchas gracias|perfecto|bien|si))?$/;

/** A "no" shortly before the match ("no quiero inscribirlo todavía") voids it. */
function negated(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 28), index);
  return /\b(?:no|nunca|tampoco|todavia no|aun no|ya no)(?: [a-z]+){0,3} ?$/.test(before);
}

function highReasons(text: string): string[] {
  const out: string[] = [];
  for (const s of HIGH_SIGNALS) {
    const re = new RegExp(s.re.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (!negated(text, m.index)) {
        out.push(s.reason);
        break;
      }
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  return out;
}

export interface InterestVerdict {
  level: InterestLevel;
  /** Short Spanish reasons (deduped), e.g. ["preguntó cómo pagar"]. */
  reasons: string[];
  /** The last decisive thing the lead did was to say no: this verdict may LOWER a stored level. */
  lowered: boolean;
}

export interface InterestFacts {
  /** The page's paid signal for this offer (course paid marker…). */
  paid?: boolean;
  /** When the lead booked the free day / a class (epoch seconds), if ever. */
  bookedAt?: number | null;
  /** The stored follow-up stop (pipeline/decline.ts marker): when, and the lead's words. */
  declinedAt?: number | null;
  declinedText?: string | null;
}

type InterestEvent =
  | { at: number; type: "high"; reasons: string[] }
  | { at: number; type: "no"; text: string }
  | { at: number; type: "engaged" };

function clip(s: string, n = 80): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/**
 * Pure. The interest level a chat shows, from the person's own messages
 * (oldest → newest) plus the facts the system already holds. The level follows
 * the chat: each buying signal, each "no" and each real question moves it, in
 * the order they happened.
 */
export function decideInterest(messages: readonly InterestMessage[], facts: InterestFacts = {}): InterestVerdict {
  if (facts.paid) return { level: "pago", reasons: ["pagó en la página"], lowered: false };
  const inbound = messages.filter((m) => m.direction === "in");
  const events: InterestEvent[] = [];
  // The opening message is the ad / page prefill: it never moves the level.
  inbound.slice(1).forEach((m, i) => {
    const raw = m.body ?? "";
    const text = foldText(raw);
    if (!text) return;
    // Messages without a clock keep their order (tiny fractions after the previous one).
    const at = m.ts ?? i / 1000;
    const high = highReasons(text);
    if (high.length > 0) events.push({ at, type: "high", reasons: high });
    else if (detectDecline(raw)) events.push({ at, type: "no", text: clip(raw) });
    else if (!ACK_RE.test(text) && (ENGAGED_RE.test(text) || text.split(" ").length >= 4)) events.push({ at, type: "engaged" });
  });
  if (facts.bookedAt) events.push({ at: facts.bookedAt, type: "high", reasons: ["agendó un día de prueba"] });
  if (facts.declinedAt) events.push({ at: facts.declinedAt, type: "no", text: clip(facts.declinedText ?? "") });
  events.sort((a, b) => a.at - b.at);

  let level: InterestLevel = "bajo";
  let reasons: string[] = [];
  let lowered = false;
  let questions = 0;
  for (const e of events) {
    if (e.type === "high") {
      if (level !== "alto") reasons = [];
      level = "alto";
      lowered = false;
      for (const r of e.reasons) if (!reasons.includes(r)) reasons.push(r);
    } else if (e.type === "no") {
      level = "bajo";
      lowered = true;
      questions = 0;
      reasons = [e.text ? `después dijo que no: «${e.text}»` : "después dijo que no"];
    } else if (level !== "alto") {
      level = "medio";
      lowered = false;
      questions++;
      reasons = [questions === 1 ? "siguió la conversación con una pregunta" : `siguió la conversación (${questions} mensajes con preguntas o datos)`];
    }
  }
  if (level === "bajo" && !lowered) reasons = [inbound.length <= 1 ? "solo el primer mensaje" : "solo respuestas cortas"];
  return { level, reasons, lowered };
}

// ---- the CRM tag --------------------------------------------------------------------

/** Levels that get a tag in the CRM (the others would only add noise there). */
export const TAGGED_LEVELS: readonly InterestLevel[] = ["alto", "pago"];

/** Pure. The CRM tag for a level of an offer, or null when that level is not tagged. */
export function interestTag(offerLabel: string, level: InterestLevel): string | null {
  if (!TAGGED_LEVELS.includes(level)) return null;
  // Commas would split a multi-select value.
  const label = offerLabel.replace(/[,"]/g, " ").replace(/\s+/g, " ").trim();
  return `${LEVEL_LABEL[level]}: ${label}`;
}

/**
 * Pure. The lead's Tags after removing one tag and adding another (either may
 * be null). Returns null when nothing changes (no write needed).
 */
export function nextTags(current: unknown, add: string | null, remove: string | null): string[] | null {
  const cur = Array.isArray(current) ? current.filter((t): t is string => typeof t === "string") : [];
  let next = remove ? cur.filter((t) => t !== remove) : [...cur];
  if (add && !next.includes(add)) next = [...next, add];
  const same = next.length === cur.length && next.every((t, i) => t === cur[i]);
  return same ? null : next;
}

// ---- stored rows --------------------------------------------------------------------

export interface InterestRow {
  phone: string;
  offerKey: string;
  offerLabel: string;
  level: InterestLevel;
  /** The highest level this lead ever reached for the offer. */
  peak: InterestLevel;
  /** A person set this level in the panel: the bot leaves it alone. */
  manual: boolean;
  /** Who set it (panel user), when manual. */
  setBy: string | null;
  reasons: string[];
  updatedAt: number;
}

/** Pure. Parse the stored reasons column (JSON array of strings; anything else ⇒ []). */
export function parseReasons(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 6) : [];
  } catch {
    return [];
  }
}

export interface InterestChange {
  /** Write the row (new, the level rose, or the lead's "no" lowered it). */
  write: boolean;
  level: InterestLevel;
  peak: InterestLevel;
  reasons: string[];
  /** CRM tag to add (the level just reached «alto» / «pago»), and the one to take off. */
  tagAdd: string | null;
  tagRemove: string | null;
}

/**
 * Pure. What the BOT does with a fresh verdict given the stored row:
 *   - a level a person set stays (only a payment overrides it);
 *   - a higher level is written;
 *   - a lower one is written only when the lead said no (verdict.lowered), and
 *     never under «pago»;
 *   - anything else (same level, or lower without a "no") changes nothing.
 */
export function interestChange(
  prev: Pick<InterestRow, "level" | "peak" | "manual"> | null,
  offer: InterestOffer,
  verdict: InterestVerdict,
): InterestChange {
  const keep: InterestChange = {
    write: false,
    level: prev?.level ?? verdict.level,
    peak: prev?.peak ?? verdict.level,
    reasons: [],
    tagAdd: null,
    tagRemove: null,
  };
  if (prev) {
    if (prev.manual && verdict.level !== "pago") return keep;
    const up = RANK[verdict.level] > RANK[prev.level];
    const down = verdict.lowered && RANK[verdict.level] < RANK[prev.level] && prev.level !== "pago";
    if (!up && !down) return keep;
  }
  return levelChange(prev, offer, verdict.level, verdict.reasons);
}

/** Pure. The row and tag changes of moving an offer to `level` (bot or person). */
export function levelChange(
  prev: Pick<InterestRow, "level" | "peak"> | null,
  offer: InterestOffer,
  level: InterestLevel,
  reasons: string[],
): InterestChange {
  const oldTag = prev ? interestTag(offer.label, prev.level) : null;
  const newTag = interestTag(offer.label, level);
  return {
    write: true,
    level,
    peak: maxLevel(prev?.peak, level),
    reasons,
    tagAdd: newTag !== oldTag ? newTag : null,
    tagRemove: oldTag !== newTag ? oldTag : null,
  };
}

/** Pure. `evento:x` → "evento" etc.; an unknown prefix reads as a campaign. */
export function offerKind(key: string): InterestOffer["kind"] {
  return key.startsWith("evento:") ? "evento" : key.startsWith("curso:") ? "curso" : "campana";
}

/**
 * Pure. The offers a person may set a level for on this lead, in the panel:
 * the ones the lead already has, the lead's own campaign, and every course and
 * event that is still on (so "came for a trial, asked about the seminar at the
 * front desk" can be recorded).
 */
export function offerOptions(
  input: { campaignId: number | null; campaignName: string | null; now: number },
  rows: ReadonlyArray<Pick<InterestRow, "offerKey" | "offerLabel">>,
  courses: readonly CourseConfig[] = CLIENT.courses ?? [],
  events: readonly EventConfig[] = CLIENT.events ?? [],
): InterestOffer[] {
  const out = new Map<string, InterestOffer>();
  const put = (o: InterestOffer): void => {
    if (!out.has(o.key)) out.set(o.key, o);
  };
  for (const r of rows) put({ key: r.offerKey, label: r.offerLabel, kind: offerKind(r.offerKey) });
  const own = offerFor({ campaignId: input.campaignId, campaignName: input.campaignName, messages: [], now: input.now }, courses, events);
  if (own) put(own);
  for (const c of courses) if (courseLive(c, input.now)) put({ key: `curso:${c.key}`, label: c.name, kind: "curso" });
  const today = cdmxDateStr(input.now);
  for (const e of events) if (today <= e.endsOn) put({ key: `evento:${e.key}`, label: capitalize(e.name), kind: "evento" });
  return [...out.values()];
}

/** Pure. Counts per offer and level, for the panel / API summary. */
export function summarizeInterest(
  rows: ReadonlyArray<{ offerKey: string; offerLabel: string; level: string; n: number }>,
): Array<{ key: string; label: string; counts: Record<InterestLevel, number>; total: number }> {
  const by = new Map<string, { key: string; label: string; counts: Record<InterestLevel, number>; total: number }>();
  for (const r of rows) {
    if (!isInterestLevel(r.level)) continue;
    let o = by.get(r.offerKey);
    if (!o) {
      o = { key: r.offerKey, label: r.offerLabel, counts: { bajo: 0, medio: 0, alto: 0, pago: 0 }, total: 0 };
      by.set(r.offerKey, o);
    }
    o.counts[r.level] += r.n;
    o.total += r.n;
  }
  return [...by.values()].sort((a, b) => b.total - a.total);
}
