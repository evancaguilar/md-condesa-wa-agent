// A quick-reply button on a template never books by itself (2026-12-15).
//
// Deep dive Dec 1–14: a tap on «Domingo» in a blast was booked 27 seconds
// later with no question asked. One lead tapped «Sábado», then «Domingo», was
// booked for Sunday, wrote back that they work that day — and the Sunday
// booking with its reminders stayed, because "es que trabajo" is not a
// cancellation phrase (pipeline/lead-cancel.ts keeps those strict on purpose).
//
// Two rules, both under kv `blast_tap_confirm` (missing = on):
//  1. While everything the lead has sent since our newest template is that
//     template's own button labels, book_trial is refused and the turn asks
//     ONE confirming question (day with date, time, who trains). Anything the
//     lead typed in words, or any message of ours after the template, lifts it.
//  2. A booking made in a chat where a button was tapped is remembered for
//     48 h (kv `blast_booking:<phone>`). A soft "can't" from the lead in that
//     time ("es que trabajo", "no puedo", "me equivoqué") releases the class
//     and its reminders through services/trial-cancel.ts, exactly like a
//     spoken cancellation, and the turn offers another day.
//
// History here is the brain's history: template sends already expanded by
// services/template-text.ts describeTemplateSend ("[Plantilla "name" …]" +
// body + "(botón: A · B)"). An unexpanded placeholder has no button list, so
// nothing is detected and booking works as before (fail open).
// Pure.

import type { ConvoContext, StoredMessage } from "../types.js";
import { normalizeText } from "./campaigns.js";

type Msg = Pick<StoredMessage, "direction" | "body"> & Partial<Pick<StoredMessage, "ts">>;

export const BLAST_BOOKING_KV_PREFIX = "blast_booking:";
/** How long after a button-led booking a soft "can't" releases it. */
export const BLAST_RELEASE_SECONDS = 48 * 3600;
/** A template older than this is not what the lead is answering. */
export const TEMPLATE_TAP_MAX_AGE_SECONDS = 72 * 3600;

export function blastBookingKey(phone: string): string {
  return `${BLAST_BOOKING_KV_PREFIX}${phone}`;
}

export interface TemplateSend {
  name: string;
  /** Quick-reply labels as the lead saw them. */
  buttons: string[];
}

const HEAD_RE = /^\[Plantilla "([a-z0-9_]+)" enviada el /;
const BUTTON_LINE_RE = /^\(botón: (.+)\)$/m;

/** Pure. An expanded template send → its name and buttons, else null. */
export function parseTemplateSend(body: string | null | undefined): TemplateSend | null {
  const text = body ?? "";
  const head = HEAD_RE.exec(text);
  if (!head) return null;
  const line = BUTTON_LINE_RE.exec(text);
  const buttons = line ? line[1]!.split(" · ").map((b) => b.trim()).filter(Boolean) : [];
  return { name: head[1]!, buttons };
}

export interface TemplateTap {
  template: string;
  /** The labels the lead tapped, in order, as written on the buttons. */
  taps: string[];
  /** True when the lead has sent NOTHING but button labels since the template and we have not written since. */
  only: boolean;
}

/**
 * Pure. The lead's taps on the buttons of our newest template, or null when
 * there is no such template (or it had no buttons, or none was tapped).
 * `now` + message `ts` bound the template's age; without them age is ignored.
 */
export function templateTap(history: readonly Msg[], now?: number): TemplateTap | null {
  let at = -1;
  let send: TemplateSend | null = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.direction === "in") continue;
    const s = parseTemplateSend(m.body);
    if (s) {
      at = i;
      send = s;
      break;
    }
  }
  if (at < 0 || !send || send.buttons.length === 0) return null;
  const ts = history[at]!.ts;
  if (now !== undefined && ts !== undefined && now - ts > TEMPLATE_TAP_MAX_AGE_SECONDS) return null;

  const labels = new Map(send.buttons.map((b) => [normalizeText(b), b] as const));
  const after = history.slice(at + 1);
  const taps: string[] = [];
  let only = after.length > 0;
  for (const m of after) {
    if (m.direction !== "in") {
      only = false;
      continue;
    }
    const label = labels.get(normalizeText(m.body ?? ""));
    if (label) taps.push(label);
    else only = false;
  }
  if (taps.length === 0) return null;
  return { template: send.name, taps, only };
}

type TapCtx = Pick<ConvoContext, "history"> & Partial<Pick<ConvoContext, "bookingQuality">>;

/** Pure. The tap that must be confirmed in words before anything is booked, or null. */
export function unconfirmedTap(ctx: TapCtx): TemplateTap | null {
  if (ctx.bookingQuality?.blastTapConfirm !== true) return null;
  const tap = templateTap(ctx.history ?? []);
  return tap && tap.only ? tap : null;
}

function quoted(taps: readonly string[]): string {
  return [...new Set(taps)].map((t) => `«${t}»`).join(" y ");
}

/** Pure. The per-turn <context> line, or []. */
export function blastTapContextLines(ctx: TapCtx): string[] {
  const tap = unconfirmedTap(ctx);
  if (!tap) return [];
  const several = new Set(tap.taps).size > 1;
  return [
    `botón de plantilla: lo único que el lead ha enviado es un toque en el botón ${quoted(tap.taps)} de la plantilla "${tap.template}". Un toque NO es una reserva: book_trial se rechaza en este turno. Responde con UNA sola pregunta de confirmación que diga el día con fecha, la hora y quién entrena («¿Te aparto el domingo 14 a las 10:00 am para ti?»)${several ? "; tocó más de un botón, así que pregunta cuál de los dos días quiere" : ""}. Si es para un niño y no sabes su edad, pregúntala ahí mismo. No digas que ya quedó agendado. Cuando conteste, agenda.`,
  ];
}

/** Pure. Why book_trial must not run yet, or null. */
export function blastTapBookingError(ctx: TapCtx): string | null {
  const tap = unconfirmedTap(ctx);
  if (!tap) return null;
  return `the lead has only tapped the template button ${quoted(tap.taps)} — a tap is not a booking. Do not book: end this turn with send_reply asking ONE confirming question that states the day with its date, the time and who will train (and the child's age if it is for a child and unknown). Never say the class is booked. When they answer, call book_trial.`;
}

// ---- release: a soft "can't" after a button-led booking ---------------------

export interface BlastBookingMarker {
  /** Epoch seconds of the booking. */
  ts: number;
  template: string;
}

export function parseBlastBookingMarker(raw: string | null | undefined): BlastBookingMarker | null {
  if (!raw) return null;
  try {
    const m = JSON.parse(raw) as Partial<BlastBookingMarker>;
    return typeof m.ts === "number" && typeof m.template === "string" ? { ts: m.ts, template: m.template } : null;
  } catch {
    return null;
  }
}

/** Pure. The marker to store when a booking follows a button tap in this chat, or null. */
export function blastBookingMarker(history: readonly Msg[], now: number): BlastBookingMarker | null {
  const tap = templateTap(history, now);
  return tap ? { ts: now, template: tap.template } : null;
}

const DAY = "(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|ese dia|esa hora|ese horario|a esa hora|en ese horario|manana|hoy)";

/** Statements (never questions) that say "that class doesn't work for me". */
const SOFT_EXCUSE: readonly RegExp[] = [
  /\bno (?:puedo|podre|podremos|podemos|voy a poder|vamos a poder|podria|alcanzo|alcanzamos|llego|llegamos|me da tiempo|creo poder|creo que pueda)\b/,
  /\bes que\b[^.]{0,40}\b(?:trabajo|trabajando|chamba|turno|guardia|escuela|clases?|salgo|compromiso|viaje)\b/,
  new RegExp(`\\b(?:trabajo|tengo (?:trabajo|turno|guardia|escuela|clases?|un compromiso|una cita|cita))\\b[^.]{0,24}\\b${DAY}\\b`),
  new RegExp(`\\b${DAY}\\b[^.]{0,16}\\b(?:trabajo|no puedo|no me queda|no me acomoda|se me complica)\\b`),
  /\bse (?:me|nos) complica\b/,
  /\bno (?:me|nos) (?:queda|acomoda|funciona|sirve)\b/,
  /\bme (?:equivoque|confundi)\b|\bfue (?:un|por) error\b|\bsin querer\b|\bno era (?:ese|el|para)\b|\bno queria (?:agendar|reservar|apartar)\b/,
  /\b(?:i )?(?:cant|cannot|can not|wont be able)\b|\bi(?: have to| gotta)? work\b|\bby mistake\b|\bdoesnt work for me\b/,
];

const norm = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Pure. A soft "that class doesn't work for me", said as a statement. */
export function isSoftExcuse(body: string | null | undefined): boolean {
  const clauses = (body ?? "").split(/(?<=[.!?\n])/);
  return clauses.some((c) => {
    if (/[?¿]/.test(c)) return false; // "¿no puedo llevar a alguien?" is a question
    const n = norm(c);
    return n !== "" && SOFT_EXCUSE.some((re) => re.test(n));
  });
}

/** Pure. This message releases the button-led booking the marker remembers. */
export function releasesBlastBooking(markerRaw: string | null | undefined, body: string | null | undefined, now: number): boolean {
  const m = parseBlastBookingMarker(markerRaw);
  if (!m || now - m.ts > BLAST_RELEASE_SECONDS || now < m.ts) return false;
  return isSoftExcuse(body);
}
