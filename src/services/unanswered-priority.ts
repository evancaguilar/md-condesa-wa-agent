// Priority of a chat in «💬 Esperando respuesta» (2026-12-01). Pure.
//
// Week of 2026-11-24 (434 chats): a student asking for a refund («se renovó mi
// plan… quiero un rrembolso») got only the "alguien del equipo te contesta"
// line and waited > 24 h in the same list as everyone else; 22 «Quiero ver las
// promos» taps got "en un momento te escribe alguien del equipo" and no human
// ever wrote; a lead told "nuestro gerente de ventas te va a contactar" wrote
// hours later "Estoy esperando el mensaje". The list was sorted by recency, so
// none of them stood out.
//
// Classes, first match wins:
//   dinero  — refund / charge / billing / cancel the plan / invoice, typo- and
//             accent-tolerant ("rrembolso", "reembolzo", "factura");
//   queja   — the complaint bucket the escalation classifier uses
//             (slack-timeouts.ts COMPLAINT_RE) over the lead's words, plus a few
//             lead-side phrasings ("pésimo servicio", "nadie me contesta"), or a
//             complaint already recorded (the approval's reason kind, the
//             decline stop's source);
//   promesa — we told them a person would contact them: one of our
//             placeholders since their message is a promise (a promo hand-off
//             ack, a bot reply promisesHumanContact), or the hand-off marker is
//             live and no human wrote after it;
//   alumno  — a student wrote (the bot does not answer students);
//   normal  — everything else.
// Sorted by class, then by how long they have waited (longest first).

import { normalizeText } from "../pipeline/campaigns.js";
import { handoffLive, promisesHumanContact, type HandoffMarker } from "../pipeline/handoff.js";
import { COMPLAINT_RE } from "./slack-timeouts.js";

export type UnansweredPriority = "dinero" | "queja" | "promesa" | "alumno" | "normal";

export const PRIORITY_ORDER: readonly UnansweredPriority[] = ["dinero", "queja", "promesa", "alumno", "normal"];

/** Classes whose owner alert repeats until a human answers. */
export const URGENT_PRIORITIES: ReadonlySet<UnansweredPriority> = new Set(["dinero", "queja", "promesa"]);

export function priorityRank(p: UnansweredPriority | undefined): number {
  const i = PRIORITY_ORDER.indexOf(p ?? "normal");
  return i < 0 ? PRIORITY_ORDER.length - 1 : i;
}

// ---- dinero -----------------------------------------------------------------

// Over normalizeText (lowercase, no accents, punctuation → space).
const MONEY_PATTERNS: RegExp[] = [
  // reembolso / rembolso / rrembolso / reembolzo / rembolzo / reenbolso
  /\br+e+[mn]?b+o+l+[sz]+o+s?\b/,
  /\bre+m+b+o+l+[sz]+/,
  /\breembols|\breembolz|\brembols|\brembolz/,
  /\bdevolucion(?:es)?\b|\bdevuelv[ae]n?(?:me|nos)?\b|\bdevolver(?:me|nos)?\b(?: \w+){0,3} (?:dinero|pago|cobro|mensualidad)/,
  /\bme (?:cobraron|cobro|cobran|estan cobrando|hicieron (?:un |el )?cargo|cargaron|descontaron|quitaron)\b/,
  /\b(?:doble|dos veces)\b(?: \w+){0,2} (?:cobro|cargo|cobrado|cobraron)|\b(?:cobro|cargo) (?:doble|duplicado|indebido|no reconocido|de mas|que no)\b/,
  /\bcargo (?:a|en) (?:mi|la) (?:tarjeta|cuenta)\b/,
  /\bfactur(?:a|as|ar|arme|acion|en)\b/,
  /\b(?:cancelar|cancelen|cancela|cancele|cancelacion de|dar de baja|darme de baja|quitar|suspender|congelar)\b(?: \w+){0,3} (?:plan|membresia|suscripcion|mensualidad|domiciliacion|domiciliado|pago automatico|cargo automatico|cobro automatico|renovacion|inscripcion|trimestre|paquete)\b/,
  /\b(?:se|me) (?:renovo|renovaron|renueva|cobro) (?:solo|sola|automaticamente|en automatico)\b|\brenovacion automatica\b|\b(?:se )?renovo automaticamente\b/,
  /\bdomiciliaci|\bdomiciliad/,
  /\bestado de cuenta\b|\bcomprobante de pago\b/,
  // English
  /\brefund|\bcharged (?:me|twice|again)\b|\bdouble charge|\binvoice\b|\bbilling\b|\bcancel (?:my )?(?:membership|subscription|plan)\b|\bauto ?renew/,
];

/** Pure. The lead's text is about money we took / owe / bill (not a price question). */
export function mentionsMoneyIssue(body: string | null | undefined): boolean {
  const n = normalizeText(body ?? "");
  return n !== "" && MONEY_PATTERNS.some((re) => re.test(n));
}

// ---- queja ------------------------------------------------------------------

const LEAD_COMPLAINT_PATTERNS: RegExp[] = [
  COMPLAINT_RE,
  /\bpesim[oa]s?\b|\bmal(?:isim[oa])? servicio\b|\bmala atencion\b|\bpesima atencion\b/,
  /\bnadie me (?:contesta|responde|ha contestado|ha respondido|hace caso|atiende)\b/,
  /\bno me han (?:contestado|respondido|regresado|devuelto la llamada|llamado|escrito)\b/,
  /\bsigo esperando\b|\bllevo (?:\w+ )?(?:horas|dias|semanas) esperando\b/,
  /\bfraude\b|\bestafa\b|\bdecepcionad[oa]\b|\bque falta de\b|\bfalta de respeto\b|\bno es posible que\b/,
  /\bprofeco\b/,
  /\bterrible service\b|\bnobody (?:answers|replies)\b|\bunacceptable\b|\bscam\b/,
];

/** Pure. The lead's text reads as a complaint. */
export function soundsLikeComplaint(body: string | null | undefined): boolean {
  const n = normalizeText(body ?? "");
  return n !== "" && LEAD_COMPLAINT_PATTERNS.some((re) => re.test(n));
}

// ---- classifier -------------------------------------------------------------

export interface PriorityMsg {
  direction: string;
  body: string | null;
  ts: number;
}

export interface PriorityInput {
  /** The lead's unanswered messages (the streak), any order. */
  inbound: readonly PriorityMsg[];
  /** Our placeholder messages since the streak began (holding lines, acks, promises). */
  placeholders: readonly PriorityMsg[];
  /** Newest human message (out_human / echo) in the tail read, if any. */
  lastHumanTs: number | null;
  status: string | null;
  /** Hand-off marker (kv handoff:<phone>), already parsed. */
  handoff: HandoffMarker | null;
  /** A complaint is already on record (approval reason kind / decline source). */
  complaintOnRecord: boolean;
  /** Promo hand-off ack texts (promo-button.ts handoffAckTexts). */
  promoAcks: ReadonlySet<string>;
  now: number;
}

export interface PriorityVerdict {
  priority: UnansweredPriority;
  /** Short Spanish reason for the panel / Slack. Empty for normal. */
  why: string;
}

function clip(s: string | null | undefined, max = 120): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Pure. One of OUR messages that promises a person will write ("te escribe alguien del equipo"). */
export function isPromisePlaceholder(m: PriorityMsg, promoAcks: ReadonlySet<string>): boolean {
  if (m.direction === "in") return false;
  const b = (m.body ?? "").trim();
  return promoAcks.has(b) || promisesHumanContact(b);
}

export function classifyPriority(f: PriorityInput): PriorityVerdict {
  const leadTexts = f.inbound.filter((m) => m.direction === "in");
  const money = leadTexts.find((m) => mentionsMoneyIssue(m.body));
  if (money) return { priority: "dinero", why: `💸 cobro / reembolso: «${clip(money.body)}»` };
  const complaint = leadTexts.find((m) => soundsLikeComplaint(m.body));
  if (complaint) return { priority: "queja", why: `😠 queja: «${clip(complaint.body)}»` };
  if (f.complaintOnRecord) return { priority: "queja", why: "😠 queja registrada por el bot" };
  const promise = f.placeholders.find((m) => isPromisePlaceholder(m, f.promoAcks));
  if (promise) return { priority: "promesa", why: `🤝 le dijimos que alguien le escribe: «${clip(promise.body)}»` };
  if (
    handoffLive(f.handoff, f.now) &&
    (f.lastHumanTs === null || f.lastHumanTs < f.handoff!.ts)
  ) {
    return { priority: "promesa", why: "🤝 el bot lo pasó a una persona y nadie ha escrito" };
  }
  if (f.status === "student") return { priority: "alumno", why: "🎓 alumno: solo recibió el mensaje automático" };
  return { priority: "normal", why: "" };
}

/** Pure. Priority class, then longest wait first (oldest `since`), then phone. */
export function comparePriority(
  a: { priority?: UnansweredPriority; since: number; phone: string },
  b: { priority?: UnansweredPriority; since: number; phone: string },
): number {
  return priorityRank(a.priority) - priorityRank(b.priority) || a.since - b.since || (a.phone < b.phone ? -1 : a.phone > b.phone ? 1 : 0);
}

/** Spanish badge for a class (Slack). */
export function priorityBadge(p: UnansweredPriority | undefined): string {
  switch (p) {
    case "dinero":
      return "💸 DINERO";
    case "queja":
      return "😠 QUEJA";
    case "promesa":
      return "🤝 PROMESA";
    case "alumno":
      return "🎓 ALUMNO";
    default:
      return "";
  }
}
