// One-off ticketed events (seminars) — 2026-12-08.
//
// Why: the Yazmin Jauregui seminar page (mdcondesa.com/jauregui/) went live
// and its WhatsApp buttons prefill «Hola, quiero mi lugar para el seminario con
// Yazmin Jáuregui (JAUREGUI)». Those chats arrive with no campaign, so the
// brain knew nothing about the seminar and treated the person as a free-trial
// lead: trial pitch, class-grid schedule image, free-trial drip.
//
// What this module decides (pure; config from client.mjs `events`):
//   - whether a chat is about a live event: the PERSON named it in one of their
//     own messages (the page's prefill tag, the fighter's name, "seminario");
//   - the <evento> block the brain gets: the owner's facts, today's price stage
//     and how the sale closes (on the event page);
//   - that such a chat gets no free-trial drip (cron/followup-gate.ts stop
//     `event_lead`), no class-grid image, and no class-grid claims check on a
//     reply that quotes the event's own hours.
// Unlike a course there is no campaign and no follow-up of its own: the bot
// only answers. Rollback: remove the event from client.mjs `events`.

import type { EventConfig } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import { cdmxDateStr } from "../cron/time.js";

/** Minimal message shape (same as cron/nudge-context ConvoMessage). */
export interface EventMessage {
  direction: string;
  body: string | null;
  ts?: number;
}

function shippedEvents(): readonly EventConfig[] {
  return CLIENT.events ?? [];
}

/** Lowercased, diacritics stripped ("Jáuregui" → "jauregui"). */
function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/**
 * Pure. The live event this chat is about, or null: one of the person's OWN
 * messages matches the event's `match`, and today (CDMX) is not past `endsOn`.
 */
export function eventFor(
  recent: readonly EventMessage[] | undefined,
  now: number,
  events: readonly EventConfig[] = shippedEvents(),
): EventConfig | null {
  if (!recent?.length || !events.length) return null;
  const today = cdmxDateStr(now);
  const inbound = recent.filter((m) => m.direction === "in").map((m) => fold(m.body ?? ""));
  if (!inbound.length) return null;
  for (const ev of events) {
    if (today > ev.endsOn) continue;
    const re = new RegExp(ev.match, "i");
    if (inbound.some((b) => re.test(b))) return ev;
  }
  return null;
}

/** Pure. A chat about a live event (no class-grid image, no trial-first blocks, no drip). */
export function isEventLead(
  recent: readonly EventMessage[] | undefined,
  now: number,
  events: readonly EventConfig[] = shippedEvents(),
): boolean {
  return eventFor(recent, now, events) !== null;
}

/** A reply that is about the regular free trial, not the event. */
const TRIAL_TALK_RE = /\bclases?\s+(?:de\s+)?(?:prueba|muestra|gratis|gratuitas?)\b|\bd[ií]a\s+(?:gratis|gratuito)\b/i;

/**
 * Pure. Skip the class-grid claims check for this outgoing text? Yes in an
 * event chat (the seminar's hours are not on the grid), unless the text itself
 * talks about a trial class / free day (then the grid is the truth again).
 */
export function skipClaimsForEvent(
  recent: readonly EventMessage[] | undefined,
  text: string,
  now: number,
  events: readonly EventConfig[] = shippedEvents(),
): boolean {
  return eventFor(recent, now, events) !== null && !TRIAL_TALK_RE.test(text ?? "");
}

/** The event page with the bot's utm tags. */
export function eventLink(ev: EventConfig): string {
  return `${ev.landingUrl}?utm_source=whatsapp&utm_medium=bot&utm_campaign=evento-${ev.key}`;
}

const money = (n: number): string => `$${n.toLocaleString("en-US")}`;

/** Pure. The price stage on a CDMX date ("YYYY-MM-DD"), or null after the last one. */
export function eventStageOn(ev: EventConfig, ymd: string): EventConfig["stages"][number] | null {
  return ev.stages.find((s) => ymd <= s.until) ?? null;
}

/**
 * Pure. The <evento> block: what the brain may say about the event and how the
 * sale closes. Every fact is the owner's (client.mjs `events`).
 */
export function eventContextLines(ev: EventConfig, now: number): string[] {
  const today = cdmxDateStr(now);
  const stage = eventStageOn(ev, today);
  const link = eventLink(ev);
  const lines = [
    "<evento>",
    `Esta persona escribió por el ${ev.name}, un evento PAGADO con boleto. No es un lead de clase de prueba. Tu meta es que compre su lugar en la página del evento.`,
    "- NO ofrezcas clase de prueba, día gratis, horarios de clases ni planes. Solo si la persona pregunta por las clases regulares, contéstale sobre eso.",
    `- Página del evento (fotos, horarios, precios y pago): ${link} — mándala tal cual, completa. Mándala en tu primera respuesta y cuando quiera apartar, comprar o pagar. No la repitas en cada mensaje.`,
    "- Cierre: el lugar se aparta al pagar. Se paga en esa página con tarjeta de crédito o débito y la confirmación llega al momento. Tú no apartas lugares, no cobras y no mandas links de pago distintos a la página.",
    ...ev.facts.map((f) => `- ${f}`),
  ];
  if (stage) {
    lines.push(
      `- Precio de HOY (${stage.label}, ${stage.dates}): ${ev.fullLabel} ${money(stage.full)}; ${ev.halfLabel} ${money(stage.half)}.`,
    );
    const later = ev.stages.filter((s) => s.until > stage.until);
    if (later.length) {
      lines.push(
        `- Después sube: ${later.map((s) => `${s.label} (${s.dates}) ${money(s.full)} completo y ${money(s.half)} media sesión`).join("; ")}.`,
      );
    }
  }
  lines.push(
    "- Usa SOLO los datos de este bloque. No inventes precios, descuentos, horarios, cupos ni detalles. Nunca digas cuántos lugares quedan.",
    `- Si pregunta algo del evento que no está aquí, o pide lista de espera, factura, cambio, cancelación o devolución, o dice que ya pagó y algo falló: dile que una persona del equipo le escribe en unos minutos (esa frase le pasa el chat al equipo; pon escalation_reason "${ev.name}").`,
    "</evento>",
  );
  return lines;
}
