// The follow-up gate (2026-12-01). ONE pure function answers "may this
// automatic follow-up go to this chat right now, and for which program /
// person?" — followupGate(). Every lead-nudge send path calls it at SEND time:
// the day-1 nudges and the AI-written day-1 follow-ups (processNudge →
// draftDayOne), the extended d2–d7 steps and the catch-up rows they carry
// (processExtendedNudge), and the no-send AI preview (draftDayOne).
//
// Why: the drip picked its copy from the ad campaign and a stored
// qualification that goes stale, and its stops were added one incident at a
// time across nudges.ts, followups.ts and pipeline/handoff.ts. A week of real
// chats (2026-11-24…30) still showed: a lead from the Baby Fight Club ad who
// said "mi interés es para el de adultos" got "¿Cuántos meses tiene tu bebé?";
// a 1-month-old (no class under 6 months) got "todavía no has agendado la clase
// de tu bebé" right after the bot said "te contacto más adelante"; "yo confirmo"
// got "todavía no has agendado"; a chat the owner had taken by hand got two
// nudges; and a lead who attended the trial is never a "you have not booked".
//
// Verdicts:
//   go   — send, and the copy speaks to `band` (age months when known);
//   stop — close the row, reason from FOLLOWUP_STOP_REASONS (one aggregated
//          ops_log line per cron tick counts them, followupSkipNote);
//   wait — reschedule to `retryAt` (a draft waits in Aprobar; a dated or soft
//          deferral holds the chain's goodbye).
//
// Pure: no D1, clock passed in. Inputs are only what the nudge path already
// loads (contact, campaign name, the last 7 days of messages, the hand-off
// marker, and a few indexed / kv-PK probes). What stays OUTSIDE on purpose —
// cadence, not chat state: quiet hours, the open-question / staff-reply timing
// guards and the send ceiling (followups.ts), the day-1 2 h gap claim, the
// one-extended-step-per-day claim, the engagement policy and the d7 flag.

import { SECOND_ASK_STOP_LABEL } from "./second-ask.js";
import type { Contact, ProgramBand, Qualification } from "../types.js";
import { SLOTS, type Slot } from "../brain/slots.gen.js";
import { saysAdult } from "../brain/prompt.js";
import { normalizeText } from "../pipeline/campaigns.js";
import { DEFERRAL_HOLD_SECONDS } from "../pipeline/decline.js";
import { chatStop, isBookingOffer, type ChatStop, type HandoffMarker } from "../pipeline/handoff.js";
import { bandFromAgeMonths, bandFromQualification, childAgeMonthsFromText, slotOpenToBand } from "../services/age-band.js";
import { botAskedAge, programSignalFromText } from "../services/program-signal.js";
import {
  adultInText,
  conversationFacts,
  isOwnNudge,
  leadDeferralInThread,
  statementText,
  type ConvoFacts,
  type ConvoMessage,
} from "./nudge-context.js";
import { classifyProgram, parseQualification } from "./nudge-copy.js";
import { courseTrack } from "../services/course.js";
import { isEventLead } from "../services/event.js";
import { hasBuyIntent, isDuplicateSend } from "./nudge-signals.js";
import { shiftOutOfQuiet } from "./quiet.js";
import { DAY } from "./time.js";

const HOUR = 3600;

// ---- reasons (closed lists) -------------------------------------------------

export const FOLLOWUP_STOP_REASONS = [
  // contact state
  "no_contact",
  "opted_out",
  "not_lead",
  "human_override",
  // the site said this family paid the course (services/course.ts paid signal)
  "course_paid",
  "declined",
  "visitor",
  // booking history
  "booking_live",
  "attended_trial",
  "booked_before",
  // cadence the gate owns (day-1 rolling cap)
  "over_cap",
  // what the chat says
  "buy_intent",
  "handoff",
  "contact_promised",
  "asked_private",
  "bot_deferred",
  "audience_unclear",
  "no_eligible_class",
  "lead_deferred",
  "schedule_declined",
  // a paid-course lead gets the course's own follow-ups (services/course.ts)
  "course_lead",
  // a chat about a ticketed event (seminar) is not a free-trial lead (services/event.ts)
  "event_lead",
  // the copy itself (checked after it is written)
  "duplicate",
] as const;
export type FollowupStopReason = (typeof FOLLOWUP_STOP_REASONS)[number];

export const FOLLOWUP_WAIT_REASONS = ["pending_approval", "deferral"] as const;
export type FollowupWaitReason = (typeof FOLLOWUP_WAIT_REASONS)[number];

/** Spanish labels for the aggregated ops_log line. */
export const STOP_LABEL: Readonly<Record<FollowupStopReason, string>> = {
  no_contact: "sin contacto",
  opted_out: "baja",
  not_lead: "ya no es lead",
  human_override: "control humano",
  course_paid: "curso: la familia ya pagó en la página",
  declined: "dijo que no",
  visitor: "visitante (sin día gratis)",
  booking_live: "clase agendada",
  attended_trial: "ya vino a su clase",
  booked_before: "ya agendó antes",
  over_cap: "tope de recordatorios",
  buy_intent: "quiere pagar/inscribirse",
  handoff: "en manos del equipo",
  contact_promised: "le prometimos contacto",
  asked_private: "pidió clases privadas",
  bot_deferred: "le dijimos que lo contactamos después",
  audience_unclear: "no queda claro para quién es",
  no_eligible_class: "no hay clase para esa edad",
  lead_deferred: "dijo que él confirma / después",
  schedule_declined: "los horarios no le quedan",
  course_lead: "lead del curso (lleva sus propios seguimientos)",
  event_lead: "escribió por un evento con boleto (seminario)",
  duplicate: "texto repetido",
};

/** Labels for the paid-course follow-ups' own stops (cron/course-followups.ts). */
export const COURSE_STOP_LABEL: Readonly<Record<string, string>> = {
  course_off_track: "curso: ya no aplica (pidió prueba/adultos, menor de 3 o curso terminado)",
  course_deferred: "curso: pidió que le escriban en una fecha más adelante",
  course_soft_deferred: "curso: dijo que lo consulta / avisa (el paso del mismo día no va; los demás esperan 20 h)",
  course_past_deadline: "curso: ya pasó el pronto pago",
  course_started: "curso: ya empezó (último aviso tarde)",
  course_too_soon: "curso: otro seguimiento hace menos de 18 h",
  course_already_said: "curso: ya se le dijo el pronto pago hoy",
  course_link_sent: "curso: ya tiene la página en el chat",
  course_no_copy: "curso: sin texto configurado",
  course_window_closed: "curso: ventana de WhatsApp cerrada (sin plantilla para este paso)",
  course_template_cap: "curso: ventana cerrada y ya recibió sus plantillas (máx. 2, sin repetir)",
  course_template_pending: "curso: ventana cerrada y la plantilla aún no está aprobada en Meta",
  course_template_unavailable: "curso: ventana cerrada y no se pudo leer el catálogo de plantillas",
  course_free_day_booked: "curso: tiene su clase gratis agendada y aún no llega (hablan los recordatorios; nada de «aparta tu lugar» antes de venir)",
  course_free_day_offered: "curso: ya le ofrecimos el día gratis en este chat (no se repite la invitación)",
};

/** Labels for the comeback's own stops (cron/comeback.ts). */
export const COMEBACK_STOP_LABEL: Readonly<Record<string, string>> = {
  recent_chat: "retomar: el lead escribió hace menos de 3 días",
  stale: "retomar: pasaron más de 10 días de la fecha que dio",
  covered: "retomar: otro seguimiento ya le habla estos días",
  switch_off: "retomar: interruptor apagado",
  channel: "retomar: solo WhatsApp",
  no_copy: "retomar: sin texto configurado",
};

// ---- verdict ------------------------------------------------------------------

export interface FollowupGo {
  verdict: "go";
  /** The program band the copy must speak to. */
  band: ProgramBand;
  /** The child's age in months when known (stored or stated), else null. */
  ageMonths: number | null;
  /** "conversation" ⇒ the band/age come from what the lead SAID and override
   *  the stored qualification / campaign; "stored" ⇒ unchanged behaviour. */
  audienceFrom: "conversation" | "stored";
  /** Conversation facts with the hand-off soft stop and the lead's standing deferral merged in. */
  facts: ConvoFacts;
  chat: ChatStop | null;
}
export interface FollowupStop {
  verdict: "stop";
  reason: FollowupStopReason;
}
export interface FollowupWait {
  verdict: "wait";
  reason: FollowupWaitReason;
  retryAt: number;
}
export type FollowupVerdict = FollowupGo | FollowupStop | FollowupWait;

// ---- inputs -------------------------------------------------------------------

/** Contact-level state: one contact row + a few indexed / kv-PK probes. */
export interface FollowupState {
  contact: Contact | null;
  now: number;
  /** kv `declined:<phone>` (pipeline/decline.ts). */
  declined: boolean;
  /** A scheduled trial_confirm / day_before / same_day row. */
  bookingLive: boolean;
  /** A post-trial (attended) row, ever. */
  attended: boolean;
  /** Booking marker or booking-kind row in the last 60 days (nudges.hasBookingHistory). */
  bookedBefore: boolean;
  /** The site's paid signal for a running course (kv `course_paid:<key>:<phone>`, switch on). */
  coursePaid?: boolean;
}

export interface FollowupGateInput extends FollowupState {
  step: { day1: boolean; isFinal: boolean };
  /** A draft for this phone waits in Aprobar. */
  pendingApproval: boolean;
  /** Day-1 rolling cap: true = room left; null = not capped (extended steps). */
  underCap: boolean | null;
  campaignName: string | null;
  /** The lead's last 7 days, any order. */
  recent: readonly ConvoMessage[];
  handoffMarker: HandoffMarker | null;
  /** The grid (tests). */
  schedule?: readonly Slot[];
  /** kv `course_followups` (missing = on): a paid-course lead stops the free-trial drip. */
  courseFollowups?: boolean;
  /** kv `course_free_day` (missing kv = on; absent here = off): a course lead who asks for a trial stays on the course track. */
  courseFreeDay?: boolean;
}

/** Every probe clear: the no-send preview and arm-time callers. */
export const CLEAR_STATE: Omit<FollowupState, "contact" | "now"> = Object.freeze({
  declined: false,
  bookingLive: false,
  attended: false,
  bookedBefore: false,
});

/** When a nudge held back by a pending Aprobar draft comes back. */
export const PENDING_APPROVAL_DEFER_SECONDS = 1 * HOUR;

/** A deferral further out than this is not waited for: the chase just stops. */
export const MAX_DEFER_WAIT_SECONDS = 21 * DAY;

// ---- stage 1: contact state (no conversation needed) ---------------------------

/**
 * Pure. The stops decidable from the contact row and the probes alone, in the
 * order processNudge / processExtendedNudge always applied them. null ⇒ go on.
 * Callers run this BEFORE loading the conversation (no reads wasted on a lead
 * who is booked, overridden or gone).
 */
export function gateState(s: FollowupState): FollowupStop | null {
  const stop = (reason: FollowupStopReason): FollowupStop => ({ verdict: "stop", reason });
  const c = s.contact;
  if (!c) return stop("no_contact");
  if (c.status === "opted_out") return stop("opted_out");
  if (c.status !== "lead") return stop("not_lead");
  if (c.human_override_until && c.human_override_until > s.now) return stop("human_override");
  // Paid the course on the site: nothing chases this family (no course step, no drip).
  if (s.coursePaid) return stop("course_paid");
  if (s.declined) return stop("declined");
  // The drip invites to a FREE trial; a visitor has none (services/residency.ts).
  if (parseQualification(c).residency === "visitor") return stop("visitor");
  if (s.bookingLive) return stop("booking_live");
  if (s.attended) return stop("attended_trial");
  if (s.bookedBefore) return stop("booked_before");
  return null;
}

// ---- the gate ---------------------------------------------------------------------

/**
 * Pure. THE answer for one due follow-up. Order (each existing stop kept where
 * it was relative to the others): contact state → a draft in Aprobar (wait) →
 * day-1 cap → buy intent → hand-off (pipeline/handoff.ts chatStop) → our own
 * deferral → who the follow-up is for (audience, eligible class) → the lead's
 * deferral (cancel, or wait for the goodbye). The duplicate-text check runs
 * after the copy is written (duplicateStop).
 */
export function followupGate(input: FollowupGateInput): FollowupVerdict {
  const early = gateState(input);
  if (early) return early;
  const now = input.now;
  if (input.pendingApproval) {
    return { verdict: "wait", reason: "pending_approval", retryAt: shiftOutOfQuiet(now + PENDING_APPROVAL_DEFER_SECONDS) };
  }
  if (input.underCap === false) return { verdict: "stop", reason: "over_cap" };
  return conversationGate({
    contact: input.contact,
    campaignName: input.campaignName,
    recent: input.recent,
    handoffMarker: input.handoffMarker,
    step: input.step,
    now,
    ...(input.schedule ? { schedule: input.schedule } : {}),
    ...(input.courseFollowups !== undefined ? { courseFollowups: input.courseFollowups } : {}),
    ...(input.courseFreeDay !== undefined ? { courseFreeDay: input.courseFreeDay } : {}),
  });
}

/** The conversation half of the gate (also the no-send preview's whole gate). Pure. */
export function conversationGate(input: {
  contact: Contact | null;
  campaignName: string | null;
  recent: readonly ConvoMessage[];
  handoffMarker: HandoffMarker | null;
  step: { day1: boolean; isFinal: boolean };
  now: number;
  schedule?: readonly Slot[];
  courseFollowups?: boolean;
  courseFreeDay?: boolean;
}): FollowupVerdict {
  const { recent, now } = input;
  const stop = (reason: FollowupStopReason): FollowupStop => ({ verdict: "stop", reason });
  const inbound = recent.filter((m) => m.direction === "in").map((m) => m.body ?? "");
  // Wants to pay / enrol: a class push is the wrong message (the caller hands it to a human).
  if (hasBuyIntent(inbound)) return stop("buy_intent");
  // Handed to a human / a person was promised / asked for private classes.
  const chat = chatStop({ marker: input.handoffMarker, recent, now });
  if (chat?.level === "hard") return stop(chat.reason);
  // We told the lead WE would get back to them later.
  if (botDeferredContact(recent)) return stop("bot_deferred");
  // A parent from a paid-course campaign (Curso de Invierno) is never sent a
  // free-trial / adult nudge: the course has its own follow-ups. Off the track
  // once the parent asks for a trial or an adult class, or the child is under
  // the course's age (services/course.ts courseTrack).
  if (
    courseTrack({
      contact: input.contact,
      campaignName: input.campaignName,
      recent,
      now,
      ...(input.courseFollowups !== undefined ? { enabled: input.courseFollowups } : {}),
      // With the free day live a trial ask keeps the lead on the course track.
      ...(input.courseFreeDay !== undefined ? { freeDayOn: input.courseFreeDay } : {}),
    })
  ) {
    return stop("course_lead");
  }
  // Someone who wrote to buy a seminar ticket never asked for a trial class.
  if (isEventLead(recent, now)) return stop("event_lead");
  const facts = withLeadDeferral(withChatStop(conversationFacts(recent, now), chat), recent);
  // Who the follow-up is for.
  const who = resolveAudience(input.contact, input.campaignName, recent, facts, input.schedule ?? SLOTS);
  if (!who.ok) return stop(who.reason);
  // The lead's deferral ("la próxima semana", "les aviso", "yo confirmo", a schedule that does not fit).
  const dv = deferralVerdict(facts, input.step, now);
  if (dv.act === "cancel") {
    const fromSchedule = chat?.level === "soft" && facts.softDeferral?.ts === chat.ts;
    return stop(fromSchedule ? "schedule_declined" : "lead_deferred");
  }
  if (dv.act === "defer") return { verdict: "wait", reason: "deferral", retryAt: dv.until };
  return { verdict: "go", band: who.band, ageMonths: who.ageMonths, audienceFrom: who.from, facts, chat };
}

/** Pure. The copy repeats something we sent in the last 24 h. */
export function duplicateStop(
  body: string,
  outbound: readonly { body: string; ts: number }[],
  now: number,
): FollowupStop | null {
  return isDuplicateSend(body, outbound, now) ? { verdict: "stop", reason: "duplicate" } : null;
}

// ---- deferrals (moved here from nudges.ts, unchanged) ---------------------------

/** What a due nudge does about a deferral in the conversation. */
export type DeferralVerdict = { act: "send" } | { act: "cancel" } | { act: "defer"; until: number };

/**
 * Pure. Day-1 nudges never go out over a deferral ("la próxima semana",
 * "estoy de viaje", "les aviso"). Extended steps: after a SOFT deferral only
 * the chain's last step (the goodbye) is left, no sooner than
 * DEFERRAL_HOLD_SECONDS after it; after a dated deferral the step waits until
 * that date (10:00 CDMX), or is dropped when the date is > 21 days out.
 */
export function deferralVerdict(
  facts: ConvoFacts,
  step: { day1: boolean; isFinal: boolean },
  now: number,
): DeferralVerdict {
  const soft = facts.softDeferral;
  const until = facts.deferUntil;
  if (!soft && until === null) return { act: "send" };
  if (step.day1) return { act: "cancel" };
  if (soft) {
    if (!step.isFinal) return { act: "cancel" };
    const at = soft.ts + DEFERRAL_HOLD_SECONDS;
    if (now < at) return { act: "defer", until: shiftOutOfQuiet(at) };
  }
  if (until !== null && until > now) {
    if (until - now > MAX_DEFER_WAIT_SECONDS) return { act: "cancel" };
    return { act: "defer", until: shiftOutOfQuiet(until + 10 * HOUR) };
  }
  return { act: "send" };
}

/**
 * Pure. A SOFT chat stop (pipeline/handoff.ts: the lead said the schedule as a
 * whole does not fit) rides the deferral rules: no day-1 nudge, only the
 * chain's goodbye, ≥ 7 days later. A real deferral in the facts wins. Hard
 * stops never reach here — the callers cancel on them.
 */
export function withChatStop(facts: ConvoFacts, stop: ChatStop | null): ConvoFacts {
  if (stop?.level !== "soft" || facts.softDeferral) return facts;
  return { ...facts, softDeferral: { ts: stop.ts, text: stop.text } };
}

/**
 * Pure. The lead's standing deferral from anywhere in the thread
 * (nudge-context leadDeferralInThread: "yo confirmo", "luego te aviso" — not
 * superseded by "No sería hoy" / "ok gracias") becomes the soft deferral when
 * the last burst carried none. 2026-12-01.
 */
export function withLeadDeferral(facts: ConvoFacts, recent: readonly ConvoMessage[]): ConvoFacts {
  if (facts.softDeferral) return facts;
  const d = leadDeferralInThread(recent);
  return d ? { ...facts, softDeferral: d } : facts;
}

// ---- our own deferral --------------------------------------------------------------

const CONTACT_VERBS =
  "(?:contacto|contactamos|contactare|contactaremos|escribo|escribimos|escribire|escribiremos|busco|buscamos|buscare|aviso|avisamos|avisare|avisaremos|marco|marcamos|mando mensaje|mandamos mensaje)";
const BOT_DEFER_PATTERNS: RegExp[] = [
  // "te contacto más adelante", "¿te parece si te escribo cuando se acerque la fecha?"
  new RegExp(`\\b(?:te|les|le|los|las) ${CONTACT_VERBS} (?:mas adelante|mas cerca|mas pronto|cuando|en cuanto|despues|luego|el proximo|la proxima|en unos|en unas|en un par)\\b`),
  // "más adelante te escribo"
  new RegExp(`\\b(?:mas adelante|mas cerca de la fecha|cuando se acerque la fecha|cuando cumpla[n]?|cuando tenga la edad) (?:\\w+ ){0,3}?(?:te|les|le) ${CONTACT_VERBS}\\b`),
  // "cuando cumpla los 6 meses …", "cuando se acerque la fecha", "cuando tenga la edad"
  /\bcuando (?:cumpla|cumplan|tenga la edad|tenga (?:\w+ )?meses|ya tenga (?:la edad|\w+ meses)|este mas grande|se acerque la fecha)\b/,
];

/** Pure. One of OUR messages says we will get back to the lead later (questions count: it is our offer). */
export function defersContact(body: string | null | undefined): boolean {
  const n = normalizeText(body ?? "");
  return n !== "" && BOT_DEFER_PATTERNS.some((re) => re.test(n));
}

/**
 * Pure. Our latest word on the matter is "we'll contact you later": one of our
 * messages (bot or staff; never the drip's own copy or a template) defers
 * contact, and no booking offer of ours came after it.
 */
export function botDeferredContact(recent: readonly ConvoMessage[]): boolean {
  const sorted = [...recent].sort((a, b) => a.ts - b.ts);
  let deferred = false;
  for (const m of sorted) {
    if (m.direction === "in") continue;
    const body = m.body ?? "";
    if (!body.trim() || /^\[template:/.test(body) || isOwnNudge(body)) continue;
    if (defersContact(body)) deferred = true;
    else if (isBookingOffer(body)) deferred = false;
  }
  return deferred;
}

// ---- who the follow-up is for --------------------------------------------------------

/**
 * The lead's band with the conversation in it — the pre-gate rule, unchanged
 * (moved from nudges.ts). A stored child age wins; without one, "Adultos" /
 * "para mí" (after any child signal) is an adult, a teenager is Teens, then the
 * stored qualification, then the campaign. Pure.
 */
export function bandForConversation(
  contact: Contact | null,
  campaignName: string | null,
  facts: ConvoFacts,
): ProgramBand {
  const q = parseQualification(contact);
  if (typeof q.child_age_months === "number" && Number.isFinite(q.child_age_months)) {
    return bandFromAgeMonths(q.child_age_months);
  }
  if (facts.adultSelf) return "adults";
  const fromQ = bandFromQualification(q);
  if (facts.teen && (fromQ === null || fromQ === "kids")) return "teens";
  return fromQ ?? classifyProgram(contact, campaignName);
}

interface AudienceSignal {
  ts: number;
  adult: boolean;
  child: "baby" | "kids" | null;
  ageMonths: number | null;
}

/** Pure. What one inbound message says about who trains (statements only for the adult words). */
function audienceSignal(m: ConvoMessage, prevOut: string | null): AudienceSignal {
  const body = m.body ?? "";
  const stated = statementText(body);
  // The child signal reads the whole body (as conversationFacts does); the
  // adult words and the age only count in STATEMENTS — "Es para mi hijo de 8.
  // ¿Y para adultos tienen?" is a parent asking, not an adult (conversationFacts
  // reads it as adultSelf, so the baseline says adults and this corrects it).
  const signal = programSignalFromText(body);
  const askedAge = botAskedAge(prevOut);
  // An age counts only about a child ("tiene 1 mes", "mi hija de 4 años") or as
  // the answer to our age question — "practiqué box 2 años" is not a toddler.
  const ageMonths = signal || askedAge ? childAgeMonthsFromText(stated, { expectingAge: askedAge }) : null;
  const child = signal ?? (ageMonths !== null ? (ageMonths < 36 ? "baby" : "kids") : null);
  const adult = adultInText(stated) || saysAdult(stated);
  return { ts: m.ts, adult, child, ageMonths };
}

export type Audience =
  | { ok: true; band: ProgramBand; ageMonths: number | null; from: "conversation" | "stored" }
  | { ok: false; reason: "audience_unclear" | "no_eligible_class" };

/** Pure. Is there any trial class this band (and age) may take? */
export function hasEligibleClass(band: ProgramBand, ageMonths: number | null, schedule: readonly Slot[] = SLOTS): boolean {
  if (band === "adults") return true;
  return schedule.some((s) => s.trial !== false && slotOpenToBand(s, band, ageMonths));
}

/**
 * Pure. Who the follow-up is for. Baseline = bandForConversation (stored age,
 * qualification, campaign — the pre-gate rule). The LAST thing the lead said
 * about who trains overrides it when it contradicts: "el de adultos" after a
 * Baby Fight Club ad ⇒ adults; "tiene 4 años" ⇒ Mini by age. A message that
 * names an adult AND a child, when the baseline is neither, is not knowable ⇒
 * audience_unclear (stop rather than guess). A known age no class takes
 * (under 6 months) ⇒ no_eligible_class.
 */
export function resolveAudience(
  contact: Contact | null,
  campaignName: string | null,
  recent: readonly ConvoMessage[],
  facts: ConvoFacts,
  schedule: readonly Slot[] = SLOTS,
): Audience {
  const q = parseQualification(contact);
  const storedAge = typeof q.child_age_months === "number" && Number.isFinite(q.child_age_months) ? q.child_age_months : null;
  const baseline = bandForConversation(contact, campaignName, facts);

  const sorted = [...recent].sort((a, b) => a.ts - b.ts);
  let latest: AudienceSignal | null = null;
  let lastAge: number | null = null;
  let prevOut: string | null = null;
  for (const m of sorted) {
    if (m.direction !== "in") {
      prevOut = m.body ?? null;
      continue;
    }
    if (!(m.body ?? "").trim()) continue;
    const s = audienceSignal(m, prevOut);
    if (s.ageMonths !== null) lastAge = s.ageMonths;
    if (s.adult || s.child) latest = s;
  }

  let band = baseline;
  let ageMonths: number | null = baseline === "adults" ? null : storedAge;
  let from: "conversation" | "stored" = "stored";
  if (latest) {
    const childBand = (s: AudienceSignal): ProgramBand => {
      const age = s.ageMonths ?? lastAge;
      if (age !== null) return bandFromAgeMonths(age);
      if (baseline !== "adults") return baseline;
      return s.child === "baby" ? "baby" : "kids";
    };
    const childAge = latest.ageMonths ?? lastAge ?? (baseline !== "adults" ? storedAge : null);
    if (latest.adult && latest.child) {
      // Both in one breath ("yo y mi hijo de 6"): fine when the baseline is one of them.
      const kid = childBand(latest);
      if (baseline !== "adults" && baseline !== kid) return { ok: false, reason: "audience_unclear" };
      if (baseline !== "adults") {
        ageMonths = childAge;
        from = childAge !== storedAge ? "conversation" : "stored";
      }
    } else if (latest.adult) {
      if (baseline !== "adults") {
        band = "adults";
        ageMonths = null;
        from = "conversation";
      }
    } else {
      const kid = childBand(latest);
      if (kid !== baseline || childAge !== ageMonths) {
        band = kid;
        ageMonths = kid === "adults" ? null : childAge;
        from = "conversation";
      }
    }
  }
  if (band !== "adults" && !hasEligibleClass(band, ageMonths, schedule)) return { ok: false, reason: "no_eligible_class" };
  return { ok: true, band, ageMonths, from };
}

/**
 * Pure. The contact the copy is planned from: when the band came from the
 * conversation, a copy of the contact whose qualification says exactly that
 * band (and age) — so the copy, the slot grid and the AI brief all follow what
 * the lead said. Unchanged otherwise (bit-for-bit the pre-gate behaviour).
 */
export function contactForVerdict(contact: Contact, go: Pick<FollowupGo, "band" | "ageMonths" | "audienceFrom">): Contact {
  if (go.audienceFrom !== "conversation") return contact;
  const q: Qualification = { ...parseQualification(contact) };
  q.program = go.band;
  if (go.band === "adults") {
    q.audience = "adult";
    delete q.child_age_months;
    if ((q.discipline ?? "").toLowerCase().includes("baby")) delete q.discipline;
  } else {
    q.audience = "kid";
    if (go.ageMonths !== null) q.child_age_months = go.ageMonths;
    if (go.band === "baby") q.discipline = "baby";
    else if ((q.discipline ?? "").toLowerCase().includes("baby")) delete q.discipline;
  }
  return { ...contact, qualification: JSON.stringify(q) };
}

// ---- reporting ---------------------------------------------------------------------

/** Per-tick counter key for a stop. */
export function gateStopKey(reason: FollowupStopReason, kind: string): string {
  return `${reason} ${kind}`;
}

/** Pure. The gate half of the aggregated per-tick ops_log line (null when none). */
export function gateStopNoteText(counts: ReadonlyMap<string, number>): string | null {
  let total = 0;
  const parts: string[] = [];
  for (const [key, n] of [...counts.entries()].sort()) {
    total += n;
    const [reason, kind] = key.split(" ") as [FollowupStopReason, string];
    const label =
      (kind === "comeback" ? COMEBACK_STOP_LABEL[reason] : undefined) ??
      STOP_LABEL[reason] ??
      COURSE_STOP_LABEL[reason] ??
      (SECOND_ASK_STOP_LABEL as Record<string, string>)[reason] ??
      reason;
    parts.push(`${label} (${kind}) ${n}`);
  }
  if (total === 0) return null;
  return `🛑 Seguimientos frenados por el estado del chat: ${total} — ${parts.join(", ")}.`;
}
