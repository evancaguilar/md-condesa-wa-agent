// A cold ad lead reads where the academy is BEFORE a class is booked (2026-12-15).
//
// Deep dive Dec 1–14: adult leads from ads showed up to 7 % of their trials
// (organic 52 %). The ad welcomes end with "¿Qué día te gustaría venir a
// probar?" and never say where the academy is, so a lead from the other side
// of the city books in two messages and finds out later. The address + zone
// now go out in one line with the first slot offer, and book_trial waits until
// the lead has read that line and written back.
//
// What is enforced in code (kv `location_check`, missing = on):
//  - a per-turn <context> line while the address is still owed — the model
//    puts the line + the question in the reply it was already writing, so the
//    usual chat gains no extra turn;
//  - book_trial is refused for a lead who has not read it yet, or whose latest
//    messages say it is far.
//
// "Cold ad lead" = arrived from a Meta ad, not a student, has not attended, and
// has no recent booking on file (moving a class never re-asks). A course lead's
// free day is not held back either (services/course.ts owns that path).
//
// The line itself is client copy (clients/<id>/client.mjs `copy.locationLine*`
// / `locationAsk*`), written from the site; a client without it has no check.
// Pure.

import { CLIENT } from "../client.gen.js";
import { isDistanceObjection } from "../pipeline/decline.js";
import type { ConvoContext, Language, StoredMessage } from "../types.js";
import { namesStreet } from "./cuestionario-core.js";

type Msg = Pick<StoredMessage, "direction" | "body">;

export type LocationState =
  /** Not a cold ad lead, or the client has no location line. */
  | "exempt"
  /** No message of ours has named the street yet. */
  | "owed"
  /** The lead's latest messages say it is far. */
  | "far"
  /** We named it and the lead wrote back. */
  | "ok";

export type LocationCtx = Pick<ConvoContext, "contact" | "history"> &
  Partial<Pick<ConvoContext, "adRef" | "recordedBooking" | "offer" | "bookingQuality">>;

/** The lead's own words that say they know the place or are near it. */
const NEAR_RE =
  /\b(?:me queda|vivo|trabajo|estoy|paso|ando|quedo)\b[^.?!\n]{0,24}\b(?:cerca|cerquita|a la vuelta|a (?:unas|dos|tres|pocas) cuadras|en la condesa)\b|\b(?:ya (?:se|conozco) (?:donde|el lugar|la academia)|ya he ido|ya fui)\b|\b(?:i (?:live|work)|i'?m) (?:near|close|nearby|around the corner|in condesa)\b/;

const strip = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

/** Pure. One of the lead's messages says they are near or already know the place. */
export function saysNearby(history: readonly Msg[]): boolean {
  return history.some((m) => m.direction === "in" && NEAR_RE.test(strip(m.body ?? "")));
}

/** Pure. Index of the newest message of ours that names the street, or -1. */
export function locationShownAt(history: readonly Msg[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.direction !== "in" && namesStreet(m.body)) return i;
  }
  return -1;
}

/** Pure. The one-line address + the question, in the lead's language ("" = none configured). */
export function locationLineFor(lang: Language, copy: Partial<typeof CLIENT.copy> = CLIENT.copy): string {
  const en = lang === "en";
  const line = ((en ? copy.locationLineEn : copy.locationLineEs) ?? "").trim();
  const ask = ((en ? copy.locationAskEn : copy.locationAskEs) ?? "").trim();
  return line ? [line, ask].filter(Boolean).join(" ") : "";
}

/** Pure. Came from a Meta ad (this turn's referral or the first one on file). */
function fromAd(ctx: LocationCtx): boolean {
  return !!ctx.adRef || !!(ctx.contact.ad_ref && ctx.contact.ad_ref.trim());
}

/** Pure. Where this lead stands on the address check. */
export function locationState(ctx: LocationCtx, copy: Partial<typeof CLIENT.copy> = CLIENT.copy): LocationState {
  if (ctx.bookingQuality?.locationCheck !== true) return "exempt";
  if (!locationLineFor(ctx.contact.lang === "en" ? "en" : "es", copy)) return "exempt";
  if (!fromAd(ctx)) return "exempt";
  if (ctx.contact.status === "student") return "exempt";
  if (ctx.recordedBooking) return "exempt";
  const stage = ctx.offer?.stage.stage;
  if (stage === "attended" || stage === "student") return "exempt";

  const history = ctx.history ?? [];
  let start = history.length;
  while (start > 0 && history[start - 1]!.direction === "in") start--;
  const run = history.slice(start);
  const far = run.some((m) => isDistanceObjection(m.body ?? ""));

  // "Me queda lejos" in the messages being answered: the distance rule owns the turn.
  if (far) return "far";
  if (saysNearby(history)) return "ok";
  const at = locationShownAt(history);
  if (at < 0) return "owed";
  // Named in a message the lead could answer: anything they wrote after it.
  return history.slice(at + 1).some((m) => m.direction === "in") ? "ok" : "owed";
}

/**
 * Pure. The per-turn <context> line, or [] when nothing is owed. "far" has its
 * own line already (brain/prompt.ts distanceObjectionLines).
 */
export function locationContextLines(ctx: LocationCtx, copy: Partial<typeof CLIENT.copy> = CLIENT.copy): string[] {
  if (locationState(ctx, copy) !== "owed") return [];
  const line = locationLineFor(ctx.contact.lang === "en" ? "en" : "es", copy);
  return [
    `ubicación: este lead llegó por un anuncio y todavía NO ha leído dónde estamos. Si en ESTA respuesta le propones o aceptas un día u hora, incluye tal cual esta línea (una sola vez, en su idioma): «${line}». Va junto con el horario, no en un mensaje aparte, y no la conviertas en un interrogatorio. book_trial se rechaza hasta que el lead haya leído la dirección y contestado; si ya eligió día y hora, dile cuál clase le apartarías y pregunta, sin decir que ya quedó agendado. Si responde que le queda lejos, no insistas.`,
  ];
}

/** Pure. Why book_trial must not run yet, or null. */
export function locationBookingError(ctx: LocationCtx, copy: Partial<typeof CLIENT.copy> = CLIENT.copy): string | null {
  const state = locationState(ctx, copy);
  if (state === "exempt" || state === "ok") return null;
  if (state === "far") {
    return "the lead's latest messages say the academy is far for them. Do not book: follow the distance rule in <context> and end this turn with send_reply.";
  }
  const line = locationLineFor(ctx.contact.lang === "en" ? "en" : "es", copy);
  return `this lead came from an ad and has not read where the academy is yet, so nothing is booked. End this turn with send_reply: name the class you would hold (day, date, time), then this line as written, once: «${line}». Phrase it as a question — never say the class is booked or the spot is held. When they answer that they can make it, call book_trial again with the same class.`;
}
