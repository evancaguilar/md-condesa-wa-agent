// Hand-off hold (2026-11-30). Pure module (no I/O); the D1 side lives in
// src/services/handoff-hold.ts.
//
// Why: a lead from the MMA ad (2026-11-30) said the Kids schedule did not work and
// asked for private classes for her son. The bot answered "Nuestro gerente de
// ventas te va a contactar", she said "Perfecto, muchas gracias!", the bot
// answered "En breve te contacta nuestro equipo…" — and one hour later the
// drip sent "Veo que todavía no has agendado el día gratuito de tu peque".
// Nothing recorded that the chat had been handed to a human: every delivered
// bot reply re-arms the "you haven't booked" drip (armNudges), and the send-
// time check only knew about bookings, overrides, declines and deferrals.
// Worse, the model had left `escalation_reason` empty, so no #wa-leads task
// and no owner alert went out either: the promise had nothing behind it.
//
// Rule: a "you haven't booked your free class" nudge never goes to a lead
// whose chat moved past that point. Three deterministic signals, checked when
// the drip is armed AND again when a row comes due (chatStop):
//   1. the hand-off marker (kv `handoff:<phone>`), set by routeResult when the
//      turn hands the lead to a human — escalate_to_human, a task-kind draft
//      (private class, Nivel 0, special needs, visitor), or a reply whose TEXT
//      promises that a person will contact the lead (promisesHumanContact —
//      the promise is made true: marker + a #wa-leads task, never left hollow);
//   2. the conversation itself: one of our messages in the last 7 days promises
//      human contact (covers rows queued before this shipped and staff sends);
//   3. what the lead wrote since our last booking offer: asked for private /
//      one-on-one classes (hard stop), or said the schedule as a whole does not
//      work (soft: only the chain's goodbye is left, like a deferral).
// A later booking offer of ours (a clock time, the booking page) ends 1–3: the
// chat is about booking a class again, so the nudge's copy is true again.
// Not a baja and not a decline: the lead can write, the bot answers, blasts
// and a booked class's reminders are untouched. The hold ends when we offer a
// class again, on its own after HANDOFF_HOLD_SECONDS, or when staff press
// «Reactivar seguimiento».

import { normalizeText } from "./campaigns.js";
import { isOwnNudge, namesClockTime } from "../cron/nudge-context.js";

export const HANDOFF_KEY_PREFIX = "handoff:";

/** kv key of the marker. */
export function handoffKey(phone: string): string {
  return `${HANDOFF_KEY_PREFIX}${phone}`;
}

/** How long a hand-off keeps the "you haven't booked" drip off (the drip's own span). */
export const HANDOFF_HOLD_SECONDS = 7 * 86400;

/**
 * Who set the hold.
 *  - escalation: escalate_to_human (the bot said nothing; a human owes the answer)
 *  - task: a draft whose escalation kind opens a human task (private class, …)
 *  - promise: the bot's reply text promised that a person will contact the lead
 */
export type HandoffSource = "escalation" | "task" | "promise";

export interface HandoffMarker {
  /** When the hold was (last) set — or lifted, when `cleared`. Epoch seconds. */
  ts: number;
  source: HandoffSource;
  /** The bot's promise / the escalation reason, clipped — for the panel / audit. */
  text?: string;
  /** Staff lifted the hold at `ts` («Reactivar seguimiento»): nothing before it counts. */
  cleared?: true;
}

const SOURCES: readonly HandoffSource[] = ["escalation", "task", "promise"];

export function encodeHandoffMarker(m: HandoffMarker): string {
  const out: HandoffMarker = { ts: m.ts, source: m.source };
  if (m.text) out.text = m.text.slice(0, 160);
  if (m.cleared) out.cleared = true;
  return JSON.stringify(out);
}

/** Pure. Garbage is no marker (the conversation rules in chatStop still apply). */
export function parseHandoffMarker(raw: string | null | undefined): HandoffMarker | null {
  if (raw == null) return null;
  try {
    const p = JSON.parse(raw) as Partial<HandoffMarker>;
    const ts = Number(p.ts);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    const m: HandoffMarker = { ts, source: SOURCES.includes(p.source as HandoffSource) ? (p.source as HandoffSource) : "promise" };
    if (typeof p.text === "string" && p.text) m.text = p.text;
    if (p.cleared === true) m.cleared = true;
    return m;
  } catch {
    return null;
  }
}

/** Pure. Is the hold in force at `now`? */
export function handoffLive(m: HandoffMarker | null, now: number): boolean {
  return !!m && !m.cleared && now - m.ts < HANDOFF_HOLD_SECONDS;
}

// ---- follow-up kinds -------------------------------------------------------

/**
 * Rows a hand-off cancels and keeps from being armed: the day-1 nudges and the
 * extended drip — every message whose point is "you haven't booked yet".
 * Everything else is left alone: a booked class's reminders, the no-show and
 * post-trial chains (they follow a class, not this chat), a set_followup the
 * brain promised, staff "send later", blasts.
 */
export const HANDOFF_HOLD_KINDS = [
  "nudge_1h",
  "nudge_6h",
  "nudge_8h",
  "nudge_d2",
  "nudge_d3",
  "nudge_d4",
  "nudge_d5",
  "nudge_d7",
  "course_same_day",
  "course_next_day",
  "course_early_price",
  "course_last_call",
] as const;

const HOLD_SET = new Set<string>(HANDOFF_HOLD_KINDS);

/** Pure. Is this followup kind stopped by a hand-off? */
export function isHandoffHoldKind(kind: string): boolean {
  return HOLD_SET.has(kind);
}

// ---- deterministic detection -----------------------------------------------

/** Who would do the contacting (sales / front desk — not the coach of a class). */
const PEOPLE =
  "(?:gerente(?: de ventas)?|asesor(?:a|es)?(?: de ventas)?|equipo(?: de ventas)?|alguien(?: del equipo| de nuestro equipo)?|una? persona(?: del equipo)?|una? companer[oa]|encargad[oa]|recepcion|humano)";
const CONTACT_INF = "(?:contactar|escribir|llamar|marcar|buscar)";
const CONTACT_3P =
  "(?:contacta|contactara|contactan|contactaran|escribe|escribira|escriben|escribiran|llama|llamara|llaman|llamaran|marca|marcara|marcan|marcaran|busca|buscara)";
const TO_YOU = "(?:te|le|les|los|las)";

const PROMISE_PATTERNS: RegExp[] = [
  // "nuestro gerente de ventas te va a contactar", "un asesor les va a escribir"
  new RegExp(`\\b${PEOPLE}\\b(?: \\w+){0,3}? ${TO_YOU} (?:va|van) a ${CONTACT_INF}\\b`),
  // "un asesor te contacta", "el equipo te escribe en breve"
  new RegExp(`\\b${PEOPLE}\\b(?: \\w+){0,3}? ${TO_YOU} ${CONTACT_3P}\\b`),
  // "en breve te contacta nuestro equipo", "en un momento te escribe alguien del equipo"
  new RegExp(`\\b${TO_YOU} ${CONTACT_3P} (?:\\w+ ){0,2}?${PEOPLE}\\b`),
  // "te va a contactar nuestro gerente"
  new RegExp(`\\b${TO_YOU} (?:va|van) a ${CONTACT_INF} (?:\\w+ ){0,2}?${PEOPLE}\\b`),
  // "nuestro equipo se va a comunicar contigo", "un asesor se pondrá en contacto"
  new RegExp(
    `\\b${PEOPLE}\\b(?: \\w+){0,3}? se (?:va a comunicar|van a comunicar|comunica|comunicara|comunican|comunicaran|pone en contacto|pondra en contacto|ponen en contacto|pondran en contacto|va a poner en contacto)\\b`,
  ),
  // "te paso con un asesor", "te comunico con el gerente"
  new RegExp(`\\b${TO_YOU} (?:paso|pasamos|comunico|comunicamos|canalizo|canalizamos|transfiero|pongo en contacto|ponemos en contacto) con\\b`),
  // "ya le pasé tus datos al gerente", "le paso tu mensaje al equipo"
  new RegExp(
    `\\b(?:paso|pase|pasamos|pasare|comparto|comparti) (?:tu|tus|su|sus) (?:datos|mensaje|caso|duda|solicitud|numero|pregunta|informacion|contacto)\\b(?: \\w+){0,3}? ${PEOPLE}\\b`,
  ),
  // the team speaking for itself: "nos pondremos en contacto", "te contactamos", "te marcamos"
  /\bnos (?:pondremos|ponemos|vamos a poner) en contacto\b/,
  /\bnos (?:comunicaremos|vamos a comunicar|comunicamos) (?:contigo|con usted|con ustedes)\b/,
  /\b(?:te|le|les|los|las) (?:contactaremos|contactamos|vamos a contactar|llamaremos|llamamos|vamos a llamar|marcaremos|marcamos|vamos a marcar)\b/,
  // English
  /\b(?:our|the|a|an) (?:sales manager|manager|sales team|team|team member|advisor|staff member)\b(?: \w+){0,3}? will (?:contact|reach out|get in touch|message|text|call|write)\b/,
  /\bsomeone (?:from|on) (?:our|the) team will\b/,
  /\bwe(?: will| ll) (?:contact you|reach out|get in touch|call you|be in touch)\b/,
];

/**
 * Pure. One of OUR messages promises that a person will contact the lead
 * ("Nuestro gerente de ventas te va a contactar", "en breve te contacta
 * nuestro equipo", "te paso con un asesor"). Statements only: an offer phrased
 * as a question ("¿Quieres que te contacte un asesor?") is not a promise, and
 * neither is the holding line ("en un momento te respondemos").
 */
export function promisesHumanContact(text: string | null | undefined): boolean {
  return clauses(text ?? "").some((c) => {
    const n = normalizeText(c);
    return n !== "" && PROMISE_PATTERNS.some((re) => re.test(n));
  });
}

/**
 * Pure. The sentence of OUR message that makes the promise (what the card
 * quotes: a long reply keeps its promise at the end, past any clip). The whole
 * message when no single sentence matches.
 */
export function promiseSentence(text: string | null | undefined): string {
  const hit = clauses(text ?? "").find((c) => {
    const n = normalizeText(c);
    return n !== "" && PROMISE_PATTERNS.some((re) => re.test(n));
  });
  return (hit ?? text ?? "").replace(/\s+/g, " ").trim();
}

/** Sentence-level clauses that are not questions. */
function clauses(body: string): string[] {
  return body
    .split(/(?<=[.!?…\n])|(?=¿)/)
    .map((c) => c.trim())
    .filter((c) => c && !/[?¿]/.test(c));
}

const PRIVATE_NEGATED =
  /\bno (?:quiero|queremos|busco|buscamos|necesito|me interesan?|nos interesan?)(?: las?| unas?| una| tomar| de)? (?:clases?|entrenamientos?|sesion(?:es)?) (?:privad[oa]s?|particular(?:es)?|individual(?:es)?)\b/g;
const PRIVATE_PATTERNS: RegExp[] = [
  /\b(?:clases?|entrenamientos?|sesion(?:es)?|lecciones?) (?:\w+ )?(?:privad[oa]s?|particular(?:es)?|individual(?:es)?|uno a uno|1 a 1)\b/,
  /\b(?:profesor|profesora|profe|maestro|maestra|coach|instructor|instructora|entrenador|entrenadora) (?:particular|privad[oa]|personal)\b/,
  /\bentrenamiento personal(?:izado)?\b/,
  /\bprivate (?:class|classes|lesson|lessons|session|sessions|training|coaching)\b/,
  /\bone on one\b|\b1 on 1\b/,
  /\bpersonal train(?:er|ing)\b/,
];

/**
 * Pure. The LEAD asks for private / one-on-one classes — a product the trial
 * nudge does not answer (sold by the sales manager, persona «Clases privadas»).
 */
export function asksPrivateClass(body: string | null | undefined): boolean {
  const n = normalizeText(body ?? "").replace(PRIVATE_NEGATED, " ");
  return n !== "" && PRIVATE_PATTERNS.some((re) => re.test(n));
}

const FIT = "(?:acomoda|acomodan|queda|quedan|sirve|sirven|funciona|funcionan|conviene|convienen|ajusta|ajustan|viene bien|vienen bien)";
const SCHEDULE_PATTERNS: RegExp[] = [
  // "tengo horarios complicados", "manejo un horario muy variable"
  /\b(?:tengo|tenemos|manejo|traigo) (?:un |unos )?horarios? (?:de trabajo )?(?:muy |bastante |super |algo |medio |un poco )?(?:complicad|dificil|pesad|apretad|variable|rotativ|cambiant)/,
  // "mi horario es complicado"
  /\b(?:mi|mis|nuestro|nuestros) horarios? (?:de trabajo )?(?:es|son|esta|estan) (?:muy |bastante |super |algo |medio |un poco )?(?:complicad|dificil|pesad|apretad|variable|rotativ|cambiant)/,
  // "no me acomodan los horarios", "no nos queda ninguno de sus horarios"
  new RegExp(`\\bno (?:me|nos|le|les) ${FIT} (?:bien )?(?:ese |esos |sus |los |el |ninguno de (?:los|sus|esos) |ningun )?horarios?\\b`),
  // "los horarios no me quedan"
  new RegExp(`\\b(?:los|sus|esos|ese|el) horarios? no (?:me|nos|le|les) ${FIT}\\b`),
  // "ningún horario me queda", "ninguno de los horarios me acomoda"
  new RegExp(`\\bningun(?:o de (?:los|sus|esos))? horarios? (?:me|nos|le|les) ${FIT}\\b`),
  // "no puedo en esos horarios", "no puedo en ninguno de sus horarios"
  /\bno (?:puedo|podemos|puede) (?:en|a) (?:esos|esas|ese|esa|ninguno de (?:esos|los|sus)|ninguna de (?:esas|las|sus)|sus|los|las) (?:horarios?|horas?)\b/,
  // English
  /\b(?:those|your|the|these) (?:times|hours|schedule|schedules|class times) (?:don t|do not|doesn t|does not|won t|wont) work\b/,
  /\bmy schedule is (?:very |really |pretty |too )?(?:complicated|tricky|crazy|hard|tight|unpredictable)\b/,
];

/**
 * Pure. The LEAD says the schedule AS A WHOLE does not work ("tengo horarios
 * complicados", "no me acomodan los horarios"). One hour or one day that does
 * not work ("hoy no puedo", "salgo a las 5") is NOT this: nudge-context.ts
 * turns those into slot constraints and the nudge proposes another time.
 */
export function scheduleDoesNotFit(body: string | null | undefined): boolean {
  return clauses(body ?? "").some((c) => {
    const n = normalizeText(c);
    return n !== "" && SCHEDULE_PATTERNS.some((re) => re.test(n));
  });
}

// ---- decisions --------------------------------------------------------------

/**
 * Pure. The hold a routed brain result sets (routeResult), or null.
 * `needsTask` = escalationNeedsTask(kind) (slack-timeouts.ts). A booking never
 * sets it, and a complaint is the decline stop's business (pipeline/decline.ts),
 * which already cancels more than this does.
 */
export function routeHandoffSource(input: {
  action: string;
  escalationKind: string | null;
  needsTask: boolean;
  message?: string;
}): HandoffSource | null {
  if (input.escalationKind === "opt_out" || input.escalationKind === "complaint") return null;
  if (input.action === "escalate") return "escalation";
  if (input.action !== "send" && input.action !== "draft") return null;
  if (input.action === "draft" && input.needsTask) return "task";
  return promisesHumanContact(input.message) ? "promise" : null;
}

export interface ChatMessage {
  direction: string;
  body: string | null;
  ts: number;
}

/**
 * Why a "you haven't booked" nudge must not go.
 *  - hard: never while the hold lasts (the row is cancelled, nothing is armed).
 *  - soft: the lead said the schedule does not fit — no slot-pushing nudges;
 *    only the chain's goodbye is left, ≥ 7 days later (the deferral rules).
 */
export type ChatStop =
  | { level: "hard"; reason: "handoff" | "contact_promised" | "asked_private"; ts: number; text: string }
  | { level: "soft"; reason: "schedule_declined"; ts: number; text: string };

/**
 * Our message puts a trial on the table (a clock time or a booking page) — not
 * our own drip, not a template. It counts even next to a promise: "nuestro
 * gerente te contacta para lo de las privadas. Mientras tanto, ¿te late venir
 * hoy a las 6 pm?" keeps the booking flow open (seen 2026-11-24).
 */
export function isBookingOffer(body: string | null | undefined): boolean {
  const b = body ?? "";
  if (!b.trim() || /^\[template:/.test(b) || isOwnNudge(b)) return false;
  return namesClockTime(b) || /clase-prueba|primera-clase|trial-class/i.test(b);
}

/**
 * Pure. May a "you haven't booked your free class" nudge go to this chat?
 * null ⇒ yes. `recent` is the lead's recent thread (any order; the drip already
 * loads the last 7 days). Checked when the drip is armed and when a row is due.
 *
 * The thread is read as a timeline:
 *  1. A hand-off starts a hold: the marker (at its ts), or one of OUR messages
 *     (bot or staff) that promises a person will contact the lead and offers
 *     no class. The second needs no marker at all — rows queued before this
 *     shipped, a marker write that failed, a staff "nos comunicamos contigo".
 *  2. A later booking offer of ours (a clock time / the booking page; never the
 *     drip's own copy) ends the hold: the chat is about booking a class again.
 *     EXCEPT once a person has written to the lead by hand during the hold
 *     (panel `out_human` / WhatsApp-app echo `out_human_echo`): the hand-off
 *     was taken, so only a STAFF booking offer ends it — the bot's own offer
 *     does not (2026-12-01: the owner answered the lead by hand, the bot then
 *     offered a Kids slot, and two "todavía no has agendado" nudges followed
 *     while the lead wrote "Estoy esperando el mensaje").
 *     A hold still open at the end ⇒ hard stop.
 *  3. Otherwise the lead's messages SINCE our last booking offer: asked for
 *     private classes ⇒ hard stop; said the schedule as a whole does not fit
 *     ⇒ soft.
 * Only the last HANDOFF_HOLD_SECONDS count. A marker with `cleared` (staff
 * pressed «Reactivar seguimiento») makes everything at or before its ts not
 * count.
 */
export function chatStop(input: { marker: HandoffMarker | null; recent: readonly ChatMessage[]; now: number }): ChatStop | null {
  const { marker, now } = input;
  const floor = Math.max(now - HANDOFF_HOLD_SECONDS, marker?.cleared ? marker.ts : 0);
  const sorted = [...input.recent].filter((m) => m.ts > floor && m.ts <= now).sort((a, b) => a.ts - b.ts);

  type Hold = Extract<ChatStop, { level: "hard" }>;
  const fromMarker: Hold | null = handoffLive(marker, now)
    ? { level: "hard", reason: "handoff", ts: marker!.ts, text: marker!.text ?? marker!.source }
    : null;
  let markerPending = fromMarker !== null;
  let hold: Hold | null = null;
  let lastOffer = -1;
  // A person wrote to the lead by hand while the hold was in force.
  let humanTook = false;
  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i]!;
    // >= : a reply sent in the same second the router set the marker comes AFTER it.
    if (markerPending && m.ts >= fromMarker!.ts) {
      hold = fromMarker;
      markerPending = false;
    }
    if (m.direction === "in") continue;
    const staff = m.direction === "out_human" || m.direction === "out_human_echo";
    if (isBookingOffer(m.body)) {
      // The bot's own offer does not undo a hand-off a person already took.
      if (hold && humanTook && !staff) continue;
      lastOffer = i;
      hold = null;
      humanTook = false;
    } else if (promisesHumanContact(m.body)) {
      hold = { level: "hard", reason: "contact_promised", ts: m.ts, text: clip(m.body) };
    }
    if (hold && staff) humanTook = true;
  }
  if (markerPending) hold = fromMarker;
  if (hold) return hold;

  let schedule: ChatMessage | null = null;
  for (const m of sorted.slice(lastOffer + 1)) {
    if (m.direction !== "in") continue;
    if (asksPrivateClass(m.body)) return { level: "hard", reason: "asked_private", ts: m.ts, text: clip(m.body) };
    if (scheduleDoesNotFit(m.body)) schedule = m;
  }
  if (schedule) return { level: "soft", reason: "schedule_declined", ts: schedule.ts, text: clip(schedule.body) };
  return null;
}

function clip(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
}

const SOURCE_LABEL: Record<HandoffSource, string> = {
  escalation: "el bot lo escaló a un humano",
  task: "se abrió una tarea para el equipo",
  promise: "el bot le prometió que alguien lo contacta",
};

/** Pure. The ONE ops_log line per hold. */
export function handoffNote(phone: string, source: HandoffSource, cancelled: number): string {
  return (
    `🤝 ${phone} quedó en manos del equipo (${SOURCE_LABEL[source]}): sin recordatorios de «no has agendado» por 7 días` +
    `${cancelled > 0 ? `, ${cancelled} envío(s) pendientes cancelados` : ""}. ` +
    `El bot sigue contestando si escribe. Reanudar: panel → Chats → «Reactivar seguimiento».`
  );
}

// ---- the #wa-leads promise task (2026-12-21) --------------------------------
//
// Why: Yazmin (2026-12-21) was told twice "la persona del equipo que te va a
// escribir…" and nobody wrote. The old task went out when the DRAFT was made
// («El bot le va a decir… (borrador en Aprobar)»): it read as a note about a
// draft, it also went out for drafts that were later discarded or replaced
// (so people learned to skip it), and the auto-send of the real promise 15 min
// later only posted «Enviada automáticamente». Now the task goes out when a
// promise actually reaches the lead (deliverOrDraft, or runPostSendEffects
// for approve / edit / auto-send), names the lead, carries «🙋 Yo le escribo»,
// and a second promise within PROMISE_TASK_REUSE_SEC edits the same card. The
// chat itself stays in «Esperando respuesta» (🤝 PROMESA, reminded every 2 h)
// until a person writes to the lead (services/unanswered.ts owedPromise).

/** Slack action verb of «🙋 Yo le escribo» on the promise task. */
export const PROMISE_CLAIM_VERB = "promise_claim";

/** kv key of the open promise task (Slack ts + when + who claimed it). */
export function promiseTaskKey(phone: string): string {
  return `promise_task:${phone}`;
}

/** kv key: «Ya lo atendí» on any «Esperando respuesta» row — every promise before it is settled. */
export function promiseDoneKey(phone: string): string {
  return `promise_done:${phone}`;
}

/** A new promise within this long edits the open card instead of a new <!here>. */
export const PROMISE_TASK_REUSE_SEC = 24 * 3600;

export interface PromiseTaskState {
  /** Slack message ts of the card. */
  ts: string;
  /** When the card was (last) posted or updated for a promise. Epoch s. */
  at: number;
  /** Who tapped «🙋 Yo le escribo», if anyone. */
  claimedBy?: string;
  claimedAt?: number;
}

export function parsePromiseTask(raw: string | null | undefined): PromiseTaskState | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<PromiseTaskState>;
    if (typeof p.ts !== "string" || !p.ts || !Number.isFinite(Number(p.at))) return null;
    const out: PromiseTaskState = { ts: p.ts, at: Number(p.at) };
    if (typeof p.claimedBy === "string" && p.claimedBy) out.claimedBy = p.claimedBy;
    if (Number.isFinite(Number(p.claimedAt)) && p.claimedAt) out.claimedAt = Number(p.claimedAt);
    return out;
  } catch {
    return null;
  }
}

/** Pure. Edit the open card (no new @here) or post a fresh one. */
export function promiseTaskPlan(open: PromiseTaskState | null, now: number): "update" | "post" {
  return open && now - open.at >= 0 && now - open.at < PROMISE_TASK_REUSE_SEC ? "update" : "post";
}

/** Pure. "Yazmin · 5215565189175" or just the number. */
export function promiseWho(name: string | null | undefined, phone: string): string {
  const n = (name ?? "").replace(/\s+/g, " ").trim();
  return n ? `${n} · ${phone}` : phone;
}

/**
 * Pure. The card's text. `again` = a second promise edits the card: no
 * <!here> (the first one already pinged). `claimedBy` = someone already took it.
 */
export function promiseTaskText(a: {
  who: string;
  promise: string;
  leadSaid: string;
  chatUrl: string | null;
  again?: boolean;
  claimedBy?: string;
}): string {
  const said = clip(a.leadSaid);
  const head = a.claimedBy
    ? `🙋 *${a.claimedBy} le escribe a ${a.who}*`
    : `${a.again ? "" : "<!here> "}🤝 *Hay que escribirle a ${a.who}*`;
  return (
    `${head} — el bot ${a.again ? "le volvió a decir" : "le dijo"} que alguien del equipo le escribe:\n` +
    `> ${clip(promiseSentence(a.promise))}` +
    `${said ? `\nLo último que escribió: «${said}»` : ""}` +
    `${a.chatUrl ? `\n<${a.chatUrl}|💬 Abrir chat>` : ""}` +
    ` · Sigue en Aprobar → «Esperando respuesta» (🤝 PROMESA, recordatorio cada 2 h) hasta que alguien le escriba por WhatsApp o marque «Ya lo atendí».`
  );
}

/** Pure. The #evan-alerts line when that hollow promise was about private classes. */
export function promiseOwnerAlertText(phone: string): string {
  return (
    `🥋 Clase privada — ${phone} pregunta por clases privadas y el bot le prometió que el equipo lo contacta ` +
    `(sin motivo de escalación: detectado por el texto). Tarea en #wa-leads.`
  );
}
