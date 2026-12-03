// Free trial = Mexico City residents only (owner, 2026-12-03).
//
// The KB always said so, but nothing made the bot check: a +44 number writing
// in English "I want to drop in for the no Gi" was booked a free trial, and the
// front desk could no longer charge the drop-in. Per the owner's call the
// residency question is asked ONLY on a signal (a non-Mexican number, an
// English chat, or the lead's own words about visiting) — a local writing in
// Spanish from a +52 number gets no extra step.
//
// What is enforced in code:
//  - book_trial is refused while a signal is present and residency is unknown
//    (the model asks, then calls again with lives_in_cdmx);
//  - a visitor's booking is a PAID drop-in: its confirmation must state the
//    price, the Airtable row gets the visitor tag, the Slack FYI says "cobrar".
//
// Pure. kv kill switch `residency_gate` (missing = on, "0" = off) is read in
// the pipeline and arrives as ConvoContext.residencyGate.

import { CLIENT } from "../client.gen.js";
import type { Contact, Qualification, StoredMessage } from "../types.js";

export type Residency = "resident" | "visitor";
export type ResidencySignal = "foreign_number" | "english" | "said_visiting";

export const RESIDENCY_GATE_KEY = "residency_gate";

/** Drop-in prices in MXN (clients/<id>/client.mjs `dropIn`), or null when the
 *  client has none configured — then nothing here quotes a price. */
export function dropInPrices(): { perClass: number; withReview: number | null } | null {
  const d = CLIENT.dropIn;
  if (!d || !(d.perClass > 0)) return null;
  return { perClass: d.perClass, withReview: d.withReview && d.withReview > 0 ? d.withReview : null };
}

/** "$600 MXN por clase, o $400 MXN si deja una reseña en Google". */
export function dropInPhrase(lang: "es" | "en" = "es"): string {
  const p = dropInPrices();
  if (!p) return lang === "en" ? "the drop-in rate" : "la tarifa de drop-in";
  if (lang === "en") {
    return `$${p.perClass} MXN per class${p.withReview ? `, or $${p.withReview} MXN with a Google review` : ""}`;
  }
  return `$${p.perClass} MXN por clase${p.withReview ? `, o $${p.withReview} MXN si deja una reseña en Google` : ""}`;
}

/** Country code of the academy's own market: a WhatsApp number outside it is a signal. */
const HOME_CC = "52";

/** Pure. True for a WhatsApp number that is clearly not Mexican. IG/FB ids
 *  (namespaced, not phone numbers) and anything unparseable are never a signal. */
export function isForeignNumber(phone: string, channel?: "wa" | "ig" | "fb"): boolean {
  if (channel && channel !== "wa") return false;
  if (!/^\d{8,15}$/.test(phone)) return false;
  return !phone.startsWith(HOME_CC);
}

const strip = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

/** The lead's own words that say "I don't live here". Kept narrow on purpose:
 *  a false hit only costs one question, a miss falls back to the model. */
const VISITING_RE =
  /\b(?:de visita|de vacaciones|de paso por|estoy de paso|voy de paso|turista|visitando|no vivo (?:en|aqui|aca|alla)|vivo en (?:otr[oa]|el extranjero)|vengo de (?:fuera|otr[oa])|solo (?:estoy|estare|voy a estar) (?:unos|un par|\d+) (?:dias|semanas)|drop[\s-]?in|visiting|in town|on (?:vacation|holiday|a trip)|travell?ing|tourist|passing through|i(?: am|'m|m)? (?:only |just )?here (?:for|until|till)|i don'?t live)\b/;

/** Pure. True when any of the lead's messages says they are visiting. */
export function saysVisiting(history: readonly Pick<StoredMessage, "direction" | "body">[] | undefined): boolean {
  for (const m of history ?? []) {
    if (m.direction !== "in") continue;
    if (VISITING_RE.test(strip(m.body ?? ""))) return true;
  }
  return false;
}

/** Pure. Why this lead may not live in Mexico City ([] = no reason to ask). */
export function residencySignals(input: {
  phone: string;
  channel?: "wa" | "ig" | "fb";
  lang: Contact["lang"];
  history?: readonly Pick<StoredMessage, "direction" | "body">[];
}): ResidencySignal[] {
  const out: ResidencySignal[] = [];
  if (isForeignNumber(input.phone, input.channel)) out.push("foreign_number");
  if (input.lang === "en") out.push("english");
  if (saysVisiting(input.history)) out.push("said_visiting");
  return out;
}

const SIGNAL_ES: Record<ResidencySignal, string> = {
  foreign_number: "su número no es de México",
  english: "escribe en inglés",
  said_visiting: "mencionó que está de visita / drop-in",
};

/** Pure. A stored or just-reported answer as a Residency, else null. */
export function residencyOf(q: Pick<Qualification, "residency"> | null | undefined, reported?: unknown): Residency | null {
  if (reported === true) return "resident";
  if (reported === false) return "visitor";
  return q?.residency === "resident" || q?.residency === "visitor" ? q.residency : null;
}

/**
 * Pure. The per-turn <context> line, or null when there is nothing to say
 * (no signal and no answer on file — the ordinary local lead).
 */
export function residencyContextLine(residency: Residency | null, signals: readonly ResidencySignal[]): string | null {
  const price = dropInPhrase("es");
  if (residency === "visitor") {
    return `residencia: VISITANTE (no vive en la Ciudad de México) → NO tiene día gratis. Su clase es drop-in de pago: ${price}; se paga en recepción (efectivo o tarjeta). Díselo claro ANTES de agendar, y agenda igual con book_trial (lives_in_cdmx=false) — su confirmación debe traer el precio. Nunca le digas «gratis» ni «free trial».`;
  }
  if (residency === "resident") {
    return "residencia: vive en la Ciudad de México (confirmado) → le corresponde el día gratis. No vuelvas a preguntarlo.";
  }
  if (signals.length === 0) return null;
  return `residencia: SIN CONFIRMAR (${signals.map((s) => SIGNAL_ES[s]).join("; ")}) → el día gratis es SOLO para quienes viven en la Ciudad de México. Antes de agendar, y antes de decirle que su clase es gratis, pregunta en UNA línea amable si vive en la Ciudad de México o está de visita. Vive aquí ⇒ día gratis. De visita ⇒ es bienvenido, drop-in de ${price}. Reporta su respuesta en lives_in_cdmx (send_reply y book_trial); book_trial se rechaza sin ese dato.`;
}

/**
 * Pure. Why book_trial must not run yet, or null:
 *  - a signal is present and nobody knows where the lead lives → ask first;
 *  - the lead is a visitor and the confirmation does not state the drop-in
 *    price → rewrite it (a visitor must never be told only "you're booked").
 */
export function residencyBookingError(input: {
  residency: Residency | null;
  signals: readonly ResidencySignal[];
  followupMessage: string;
}): string | null {
  const p = dropInPrices();
  const price = dropInPhrase("en");
  if (input.residency === null) {
    if (input.signals.length === 0) return null;
    return `the free trial day is only for people who LIVE in Mexico City, and this lead may be a visitor (${input.signals.join(", ")}). Do not book yet: ask in one friendly line whether they live in Mexico City or are visiting, and end this turn with send_reply. When they answer, call book_trial again with lives_in_cdmx (true = lives here, free day; false = visitor, paid drop-in: ${price}).`;
  }
  if (input.residency === "visitor" && p && !new RegExp(`\\b${p.perClass}\\b`).test(input.followupMessage)) {
    return `this lead is a VISITOR: their class is a paid drop-in, not a free trial. Rewrite followup_message so it states the price (${price}, paid at the front desk) and never calls the class free, then call book_trial again with the same class.`;
  }
  return null;
}

/** Pure. The Slack / dashboard line the team reads for a visitor's booking. */
export function visitorChargeLine(): string {
  const p = dropInPrices();
  if (!p) return "🌎 VISITANTE — no es clase gratis: cobrar drop-in.";
  return `🌎 VISITANTE — no es clase gratis: cobrar drop-in $${p.perClass}${p.withReview ? ` ($${p.withReview} con reseña en Google)` : ""}.`;
}
