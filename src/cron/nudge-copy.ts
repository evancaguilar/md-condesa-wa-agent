// Program classification + per-program nudge copy (R3 of sequences-v2). Pure:
// no DB, no side effects — just (contact, kind, program) → string. Tone mirrors
// the ManyChat flows in docs/manychat-flows.md (warm Mexican Spanish, WhatsApp
// style, light emoji); every message ends with a booking link or a question.
//
// Programs: adults | kids | baby. Adults & baby extended copy is adapted from
// ManyChat; kids extended copy (d2–d5) does not exist there and is AUTHORED here
// following the adults arc (retry → objection-handling → social proof → goodbye).
// The mc.ht links from the transcript are replaced with the real booking URLs.
//
// B (nudge overhaul, 2026-08): every nudge now CLOSES WITH ONE CONCRETE SLOT
// taken from the generated schedule (./next-slot.ts) instead of an open-ended
// "¿hay algo con lo que te pueda ayudar?" or a bare link — proposing a real day
// and hour was the owner's #1 edit pattern. The link stays as the secondary
// option. Kids/baby copy speaks in plural to the parent ("¿les late?") and only
// ever proposes a KID slot; adults stay singular. When the grid yields no slot
// (nextTrialSlot → null) the copy falls back to its pre-B generic form so a send
// never breaks.

import type { Contact, Language, Qualification } from "../types.js";
import { CLIENT } from "../client.gen.js";
import { renderCopy } from "../client-config.js";
import { greetingName } from "./display-name.js";
import { attributionFor, withAttribution } from "../services/booking-link.js";
import type { Slot } from "../brain/slots.gen.js";
import { SLOTS } from "../brain/slots.gen.js";
import {
  nextBandSlot,
  slotPhrase,
  prettyDiscipline,
  type NextSlot,
} from "./next-slot.js";
import { bandFromQualification, type ProgramBand } from "../services/age-band.js";
import { courseForCampaign } from "../services/course.js";

// ---- kinds ----

/**
 * Every day-1 drip kind. This is the CANCELLATION surface (and the set the cron
 * dispatcher handles): nudge_6h is no longer scheduled — see
 * SCHEDULED_NUDGE_KINDS — but rows created before that change must still be
 * cancellable and sendable, so it keeps its copy and its kind.
 */
export const NUDGE_KINDS = ["nudge_1h", "nudge_6h", "nudge_8h"] as const;
export type NudgeKind = (typeof NUDGE_KINDS)[number];

/**
 * The day-1 kinds actually SCHEDULED, in send order (B3, 2026-08). The MIDDLE
 * step (nudge_6h, +6h) was dropped: three same-day touches produced 18 leads
 * with 3+ nudges in a single day and only 3 of them ever replied again. Two
 * touches carry the day — the +1h check-in and the +8h free-trial close — and
 * the extended chain picks up at d2.
 */
export const SCHEDULED_NUDGE_KINDS = ["nudge_1h", "nudge_8h"] as const;

/** Extended (multi-day) drip kinds (in send order) — the base chain, d2–d5. */
export const EXTENDED_NUDGE_KINDS = [
  "nudge_d2",
  "nudge_d3",
  "nudge_d4",
  "nudge_d5",
] as const;

/**
 * The optional closing step (+48h after d5), behind `features.nudgeDay7`. With
 * the flag on, d7 carries the "último mensaje" goodbye and d5 becomes a plain
 * value touch; with it off the chain ends at d5 exactly as before.
 */
export const DAY7_KIND = "nudge_d7" as const;

/** Every extended kind, d7 included — the type and the cancellation surface. */
export const ALL_EXTENDED_KINDS = [...EXTENDED_NUDGE_KINDS, DAY7_KIND] as const;
export type ExtendedKind = (typeof ALL_EXTENDED_KINDS)[number];

/** Every nudge kind (day-1 + extended) — used for kind-scoped cancellation. */
export const ALL_NUDGE_KINDS = [
  ...NUDGE_KINDS,
  ...ALL_EXTENDED_KINDS,
] as const;

/**
 * The lead's program = their AGE BAND (2026-10-11): baby | mini | kids |
 * teens | adults. Was "adults" | "kids" | "baby", decided by campaign name
 * before age — see services/age-band.ts for why that broke.
 */
export type Program = ProgramBand;

/** The three copy/template families that exist today (nudge tables, Meta
 *  template names, airtable rule targets). Mini/teens parents read the kids
 *  copy until their own is written. */
export type LegacyProgram = "adults" | "kids" | "baby";

export function legacyProgram(band: ProgramBand): LegacyProgram {
  if (band === "adults" || band === "baby") return band;
  return "kids"; // mini, kids, teens
}

// ---- links ----

const ADULT_LINK = CLIENT.links.booking;
const KIDS_LINK = CLIENT.links.bookingKids ?? CLIENT.links.booking;
const SITE_ORIGIN = /^https?:\/\/[^/]+/.exec(CLIENT.links.booking)?.[0] ?? "";

/** Booking link for a program (adults → adults page; every minor band → kids page). */
export function programLink(program: Program): string {
  return program === "adults" ? ADULT_LINK : KIDS_LINK;
}

/** "Tu primera clase" info page for a band (sent after booking). Mini Muay
 *  Thai (3–5) reads the KIDS page (Evan, 2026-10-21) — the baby page is Baby
 *  Fight Club only; the cuestionario already maps mini → kids. */
export function firstClassLink(band: ProgramBand): string {
  switch (band) {
    case "baby":
      return `${SITE_ORIGIN}/tu-primera-clase-bebes/`;
    case "mini":
    case "kids":
    case "teens":
      return `${SITE_ORIGIN}/tu-primera-clase-ninos/`;
    default:
      return `${SITE_ORIGIN}/tu-primera-clase/`;
  }
}

// ---- helpers ----

export function parseQualification(contact: Contact | null): Qualification {
  if (!contact?.qualification) return {};
  try {
    return JSON.parse(contact.qualification) as Qualification;
  } catch {
    return {};
  }
}

/**
 * Greeting name: the qualification name (a real name the lead TOLD us) wins;
 * the WhatsApp push name is only used when it passes greetingName's "is this
 * actually a first name?" test — it is user-typed junk as often as not.
 */
function firstName(contact: Contact | null, q: Qualification): string {
  return greetingName(q.name) || greetingName(contact?.name);
}

/** " Nombre" (leading space) or "" — for "¡Hola${sp}!" style greetings. */
function nameSuffix(name: string): string {
  return name ? ` ${name}` : "";
}

/**
 * Program classification (pure), AGE FIRST (owner decision 2026-10-11): the
 * stored qualification (program → child_age_months → legacy discipline /
 * audience, see bandFromQualification) decides; the campaign name is only a
 * fallback when the qualification says nothing — a 4-year-old who came from
 * the Baby Fight Club ad is "mini", never "baby". Campaign fallback: /baby/ →
 * baby, a kids campaign ("Kids", "niños", "peques") → kids, else adults.
 */
export function classifyProgram(
  contact: Contact | null,
  campaignName?: string | null,
): Program {
  const fromQual = bandFromQualification(parseQualification(contact));
  if (fromQual) return fromQual;
  if (campaignName != null && /baby/i.test(campaignName)) return "baby";
  if (isTeensCampaign(campaignName)) return "teens";
  if (isKidsCampaign(campaignName)) return "kids";
  return "adults";
}

/** A campaign aimed only at teens ("Teens", "adolescentes") — not "Kids y Teens".
 *  Teens-ad leads were filed as adults (B68) or Kids (B79, B142) — 2026-11-11. */
const TEENS_CAMPAIGN_RE = /\bteens?\b|adolescent/i;
export function isTeensCampaign(campaignName: string | null | undefined): boolean {
  if (campaignName == null) return false;
  return TEENS_CAMPAIGN_RE.test(campaignName) && !KIDS_CAMPAIGN_RE.test(campaignName);
}

/** Campaign names that mean "this lead is a parent", not an adult student. */
const KIDS_CAMPAIGN_RE = /\bkids?\b|ni[ñn]os?|peques?|infantil/i;
/** …unless the name ALSO speaks to adults ("Jiu-Jitsu niños y adultos"): a
 *  mixed campaign says nothing about who is writing, and the kids copy
 *  ("el día gratuito de tu peque") to an adult student reads as a mistake. */
const ADULT_CAMPAIGN_RE = /\badult(?:o|a)?s?\b|\bmayores\b|\bpara\s+ti\b/i;

/** True for a campaign name aimed only at parents (kids, not mixed). Pure.
 *  A kids COURSE campaign (client.mjs `courses`: «Guerreros de Invierno»)
 *  counts even though its name has no kids word — 2026-12-07, its leads were
 *  filed as adults and offered adult trial hours until they said an age. */
export function isKidsCampaign(campaignName: string | null | undefined): boolean {
  if (campaignName == null) return false;
  if (courseForCampaign(campaignName)) return true;
  return KIDS_CAMPAIGN_RE.test(campaignName) && !ADULT_CAMPAIGN_RE.test(campaignName);
}

/**
 * The bookable discipline a campaign name names ("fw mma" → "mma", "Muay Thai
 * octubre" → "muay"), or null when it names none or more than one ("MMA y
 * Jiu-Jitsu"). Baby is left to the band (it is a program, not a discipline
 * choice). The fallback when the lead never told us a discipline: an MMA ad
 * lead was offered "Jiu-Jitsu 6 pm" by the nudges (audit 2026-10). Pure.
 */
export function disciplineFromCampaign(campaignName: string | null | undefined): string | null {
  const name = (campaignName ?? "").trim().toLowerCase();
  if (!name) return null;
  const hits = CLIENT.services.filter(
    (svc) => svc.key !== "baby" && svc.match && new RegExp(svc.match).test(name),
  );
  return hits.length === 1 ? hits[0]!.key : null;
}

/** The lead's own discipline, else the campaign's (see disciplineFromCampaign). */
export function leadDiscipline(q: Qualification, campaignName: string | null | undefined): string | null {
  const own = (q.discipline ?? "").trim();
  return own ? own : disciplineFromCampaign(campaignName);
}

// ---- concrete-slot proposal ----

/** Audience a program books into. baby/kids leads must never see an adult slot. */
export function programAudience(program: Program): "adult" | "kid" {
  return program === "adults" ? "adult" : "kid";
}

/**
 * The slot a nudge should propose: a row of the lead's age band ONLY (mini →
 * Mini Muay Thai rows, teens → Teens rows, baby → BFC rows), the lead's own
 * discipline first when the band has it, else the soonest class of the band.
 * Days the lead declined are never proposed. With no discipline of their own
 * the campaign's is used (an MMA ad lead gets an MMA hour). Pure over
 * (contact, program, now, schedule, campaignName).
 */
export function nudgeSlot(
  contact: Contact | null,
  program: Program,
  nowEpoch: number,
  schedule: readonly Slot[] = SLOTS,
  campaignName: string | null = null,
): NextSlot | null {
  const q = parseQualification(contact);
  const discipline = program === "baby" ? "baby" : leadDiscipline(q, campaignName);
  const excludeWeekdays = weekdaySet(q.declined_days);
  return nextBandSlot(program, discipline, nowEpoch, {
    schedule,
    ...(excludeWeekdays.size ? { excludeWeekdays } : {}),
  });
}

/** Weekday keys used in qualification.preferred_days / declined_days. */
export const DAY_KEYS = ["lun", "mar", "mie", "jue", "vie", "sab", "dom"] as const;

/** ["sab","dom"] → {5, 6} (0=Mon … 6=Sun). Unknown keys are ignored. */
export function weekdaySet(days: readonly string[] | undefined): Set<number> {
  const out = new Set<number>();
  for (const d of days ?? []) {
    const i = (DAY_KEYS as readonly string[]).indexOf(d);
    if (i >= 0) out.add(i);
  }
  return out;
}

/**
 * The closing call-to-action: a concrete slot first ("Te puedo apartar lugar en
 * Muay Thai mañana viernes 7:00 am — ¿te late?"), the booking link second. With
 * no slot available it degrades to the pre-B link-only CTA. Exported so the
 * no-show rebook copy closes exactly like a nudge does. `writeUs` appends
 * "o escríbenos aquí 🙂" after the link (d5-with-d7 and d7, Evan 2026-11-05).
 */
export function slotCta(
  program: Program,
  lang: Language,
  slot: NextSlot | null,
  link: string,
  nowEpoch: number,
  writeUs: boolean = false,
  mode: CtaMode = "slot",
): string {
  const base =
    mode === "ask_age"
      ? askAgeCta(program, lang, link)
      : mode === "keep_offer"
        ? keepOfferCta(program, lang, link)
        : slotCtaBase(program, lang, mode === "link" ? null : slot, link, nowEpoch);
  if (!writeUs) return base;
  return lang === "en" ? `${base} or message us here 🙂` : `${base} o escríbenos aquí 🙂`;
}

/**
 * How a nudge closes (2026-11-11 quality review):
 *  - slot: one concrete class (the default; falls back to link without one);
 *  - link: booking link only (constraints left no slot that fits the lead);
 *  - ask_age: a minor whose age we don't know — ask it instead of guessing a
 *    class (6–11-month babies are Friday 12 pm, 3–5 is Mini, not Kids);
 *  - keep_offer: our last message already proposed a time — don't contradict it.
 */
export type CtaMode = "slot" | "link" | "ask_age" | "keep_offer";

function askAgeCta(program: Program, lang: Language, link: string): string {
  if (program === "baby") {
    return lang === "en"
      ? `How many months is your baby? I'll tell you which class fits 🙂 Or book here: ${link}`
      : `¿Cuántos meses tiene tu bebé? Así les digo qué clase le toca 🙂 O aparten aquí: ${link}`;
  }
  return lang === "en"
    ? `How old is your kid? I'll tell you which class and time fit 🙂 Or book here: ${link}`
    : `¿Qué edad tiene tu peque? Así les digo qué clase y horario le tocan 🙂 O aparten aquí: ${link}`;
}

function keepOfferCta(program: Program, lang: Language, link: string): string {
  const plural = program !== "adults";
  if (lang === "en") {
    return plural
      ? `If the time I mentioned works for you, just reply here and I'll save their spot 🙂 Prefer another time? ${link}`
      : `If the time I mentioned works for you, just reply here and I'll save your spot 🙂 Prefer another time? ${link}`;
  }
  return plural
    ? `Si les queda el horario que les comenté, respóndanme aquí y les aparto lugar 🙂 Si prefieren otro: ${link}`
    : `Si te queda el horario que te comenté, respóndeme aquí y te aparto lugar 🙂 Si prefieres otro: ${link}`;
}

function slotCtaBase(
  program: Program,
  lang: Language,
  slot: NextSlot | null,
  link: string,
  nowEpoch: number,
): string {
  const plural = program !== "adults";
  if (!slot) {
    if (lang === "en") {
      return plural
        ? `You can book their free class here: ${link}`
        : `You can book your free day here: ${link}`;
    }
    return plural
      ? `Pueden apartar su clase gratis aquí: ${link}`
      : `Puedes agendar tu día gratuito aquí: ${link}`;
  }
  // "Muay Thai hoy a las 4:00 pm (y Jiu-Jitsu a las 5:00 pm)" — a kids
  // two-class day names its second half, never proposes it as the arrival.
  const phrase = slotPhrase(slot, nowEpoch, lang === "en" ? "en" : "es");
  if (lang === "en") {
    return plural
      ? `I can save their spot in ${phrase} — does that work? Or pick another time here: ${link}`
      : `I can save you a spot in ${phrase} — does that work? Or pick another time here: ${link}`;
  }
  return plural
    ? `Les puedo apartar lugar en ${phrase} — ¿les late? Si prefieren otro horario: ${link}`
    : `Te puedo apartar lugar en ${phrase} — ¿te late? Si prefieres otro horario: ${link}`;
}

// ---- no-show rebook copy ----

/**
 * Rebook copy for a lead who booked and never came: the client's reschedule
 * line plus ONE concrete slot from the real grid ({cta}) — the same close every
 * nudge uses, because "¿te apartamos el sábado 9:00 am?" outperforms a bare
 * link. `step` picks the first touch (sent the moment Airtable is marked) or
 * the second one 3 days later, so the lead never reads the same text twice.
 * Pure over (contact, program, now, schedule).
 */
export function noShowCopy(
  contact: Contact | null,
  program: Program,
  step: "first" | "d3",
  who: string,
  link: string,
  nowEpoch: number = Math.floor(Date.now() / 1000),
  schedule: readonly Slot[] = SLOTS,
): string {
  const lang: Language = contact?.lang === "en" ? "en" : "es";
  const cta = slotCta(program, lang, nudgeSlot(contact, program, nowEpoch, schedule), link, nowEpoch);
  const c = CLIENT.copy;
  const template =
    step === "d3"
      ? lang === "en"
        ? c.noShowD3En
        : c.noShowD3Es
      : lang === "en"
        ? c.noShowEn
        : c.noShowEs;
  return renderCopy(template, { who, link, cta });
}

// ---- day-1 copy (nudge_1h / nudge_6h / nudge_8h) ----

/**
 * Program-specific day-1 nudge copy. Every step opens with a short, warm line
 * and closes with ONE concrete slot (+ link as the fallback option). Step 1
 * deliberately keeps the "todavía no has agendado" opener: booking-recon-core's
 * isNudgePhrase() excludes nudge bodies from the "this message claims a booking"
 * sweep by exactly that phrase — do not drop it without updating that module.
 * Pure over (contact, kind, campaignName, now, schedule).
 */
export function nudgeCopy(
  contact: Contact | null,
  kind: NudgeKind,
  campaignName?: string | null,
  nowEpoch: number = Math.floor(Date.now() / 1000),
  schedule: readonly Slot[] = SLOTS,
  /** noSlot: never propose a concrete class (the lead's stated age contradicts
   *  the campaign program) — fall back to the booking link. */
  opts: {
    noSlot?: boolean;
    /** Precomputed by the caller (nudges.ts planNudgeCopy, conversation-aware);
     *  present (even null) ⇒ used as is instead of nudgeSlot. */
    slot?: NextSlot | null;
    cta?: CtaMode;
  } = {},
): string {
  const q = parseQualification(contact);
  // campaignName matters: a lead who clicked the Baby Fight Club ad and never
  // reached the brain has NO qualification, so without it they fell through to
  // the adults copy — and got the adults pitch + adults booking link (live
  // 2026-08-07). The extended drip has always passed it; day-1 now does too.
  const program = classifyProgram(contact, campaignName);
  const lang: Language = contact?.lang === "en" ? "en" : "es";
  const name = firstName(contact, q);
  const sp = nameSuffix(name);
  const disc = prettyDiscipline(leadDiscipline(q, campaignName) ?? "");
  // utm on the link: the site prefills the booking form with the lead's ad.
  const link = withAttribution(programLink(program), attributionFor(contact, campaignName));
  const slot = opts.noSlot
    ? null
    : "slot" in opts
      ? (opts.slot ?? null)
      : nudgeSlot(contact, program, nowEpoch, schedule, campaignName ?? null);
  const cta = slotCta(program, lang, slot, link, nowEpoch, false, opts.noSlot ? "link" : (opts.cta ?? "slot"));

  const copy = legacyProgram(program);
  if (lang === "en") return dayOneEn(copy, kind, sp, disc, cta);
  return dayOneEs(copy, kind, sp, disc, cta);
}

function dayOneEs(
  program: LegacyProgram,
  kind: NudgeKind,
  sp: string,
  disc: string,
  cta: string,
): string {
  return dayOneEsInner(program, kind, sp, disc, cta) ?? `¡Hola${sp}! 🥋\n${cta}`;
}

function dayOneEsInner(
  program: LegacyProgram,
  kind: NudgeKind,
  sp: string,
  disc: string,
  cta: string,
): string | undefined {
  if (program === "kids") {
    switch (kind) {
      case "nudge_1h":
        return `¡Hola${sp}! Veo que todavía no has agendado el día gratuito de tu peque 🙂\n${cta}`;
      case "nudge_6h":
        return `¡Hola${sp}! Uno de los cambios más bonitos que vemos en los niños es cómo ganan confianza poco a poco: no solo aprenden técnicas, también se paran más seguros y creen más en sí mismos 🙌\n${cta}`;
      case "nudge_8h":
        return `¡Hola${sp}! La clase de prueba de tu peque es GRATIS y sin compromiso 🥋\n${cta}`;
    }
  }
  if (program === "baby") {
    switch (kind) {
      case "nudge_1h":
        return `¡Hola${sp}! Veo que todavía no has agendado la clase gratuita de tu bebé 🙂\n${cta}`;
      case "nudge_6h":
        return `¡Hola${sp}! A esta edad cada nueva experiencia cuenta mucho 🙌 Baby Fight Club le da a tu bebé movimiento, convivencia y confianza desde pequeñito, siempre acompañado por ti.\n${cta}`;
      case "nudge_8h":
        return `¡Hola${sp}! La primera clase de Baby Fight Club es GRATIS 🥋\n${cta}`;
    }
  }
  // adults
  switch (kind) {
    case "nudge_1h":
      return disc
        ? `¡Hola${sp}! Veo que todavía no has agendado tu día gratuito — sigo por aquí si te quedó alguna duda sobre ${disc} 🙂\n${cta}`
        : `¡Hola${sp}! Veo que todavía no has agendado tu día gratuito 🙂\n${cta}`;
    case "nudge_6h":
      return `¡Hola${sp}! Muchos de nuestros alumnos nos dicen que entrar a la academia les cambió la vida — por la condición, por bajar de peso o por la confianza de aprender a defenderse 🙌\n${cta}`;
    case "nudge_8h":
      return `¡Hola${sp}! Tu primera clase es una prueba GRATIS 🥋\n${cta}`;
  }
}

function dayOneEn(
  program: LegacyProgram,
  kind: NudgeKind,
  sp: string,
  disc: string,
  cta: string,
): string {
  return dayOneEnInner(program, kind, sp, disc, cta) ?? `Hi${sp}! 🥋\n${cta}`;
}

function dayOneEnInner(
  program: LegacyProgram,
  kind: NudgeKind,
  sp: string,
  disc: string,
  cta: string,
): string | undefined {
  if (program === "kids") {
    switch (kind) {
      case "nudge_1h":
        return `Hi${sp}! Looks like you haven't booked your kid's free trial yet 🙂\n${cta}`;
      case "nudge_6h":
        return `Hi${sp}! One of the loveliest changes we see in kids is how they slowly gain confidence — they don't just learn technique, they stand taller and believe in themselves more 🙌\n${cta}`;
      case "nudge_8h":
        return `Hi${sp}! Your kid's trial class is FREE, no commitment 🥋\n${cta}`;
    }
  }
  if (program === "baby") {
    switch (kind) {
      case "nudge_1h":
        return `Hi${sp}! Looks like you haven't booked your baby's free class yet 🙂\n${cta}`;
      case "nudge_6h":
        return `Hi${sp}! At this age every new experience counts 🙌 Baby Fight Club gives your baby movement, connection and confidence early on — no pressure, and always with you.\n${cta}`;
      case "nudge_8h":
        return `Hi${sp}! Your baby's first Baby Fight Club class is FREE 🥋\n${cta}`;
    }
  }
  // adults
  switch (kind) {
    case "nudge_1h":
      return disc
        ? `Hi${sp}! Looks like you haven't booked your free trial yet — still here if you have any questions about ${disc} 🙂\n${cta}`
        : `Hi${sp}! Looks like you haven't booked your free trial yet 🙂\n${cta}`;
    case "nudge_6h":
      return `Hi${sp}! So many of our students tell us joining changed their life — for the fitness, the weight they lost, or the confidence of learning to defend themselves 🙌\n${cta}`;
    case "nudge_8h":
      return `Hi${sp}! Your first class is a FREE trial 🥋\n${cta}`;
  }
}

// ---- extended copy (nudge_d2 … nudge_d5, nudge_d7) ----

/**
 * Program-specific extended-drip copy. Pure over (contact, kind, program, now).
 * d2–d4 keep their ManyChat-derived value prop and close with the same concrete
 * slot CTA as day-1. The LAST step is the goodbye and keeps the link-only close
 * (no point proposing a class in the message that says we'll stop writing):
 * d5 while `day7` is off, d7 when it is on — d5 then reads as one more value
 * touch with the slot CTA (EXTENDED_D5_VALUE_*).
 *
 * The two steps that only exist with `day7` on (d5 value touch, d7 goodbye) are
 * GENERIC (Evan, 2026-11-05): no name in the greeting ("¡Hola! …") and the CTA
 * ends with "o escríbenos aquí 🙂" — their templates carry zero parameters
 * (see isGenericExtendedStep).
 */
export function extendedCopy(
  contact: Contact | null,
  kind: ExtendedKind,
  program: Program,
  nowEpoch: number = Math.floor(Date.now() / 1000),
  schedule: readonly Slot[] = SLOTS,
  campaignName: string | null = null,
  day7: boolean = false,
  /** Conversation-aware slot / close (nudges.ts planNudgeCopy); see nudgeCopy. */
  opts: { slot?: NextSlot | null; cta?: CtaMode } = {},
): string {
  const q = parseQualification(contact);
  const lang: Language = contact?.lang === "en" ? "en" : "es";
  const generic = isGenericExtendedStep(kind, day7);
  const sp = generic ? "" : nameSuffix(firstName(contact, q));
  const link = withAttribution(programLink(program), attributionFor(contact, campaignName));
  const goodbye = kind === "nudge_d7" || (kind === "nudge_d5" && !day7);
  const slot = goodbye
    ? null
    : "slot" in opts
      ? (opts.slot ?? null)
      : nudgeSlot(contact, program, nowEpoch, schedule, campaignName);
  // The goodbye keeps its link-only close whatever the plan said.
  const cta = slotCta(program, lang, slot, link, nowEpoch, generic, goodbye ? "link" : (opts.cta ?? "slot"));
  const legacy = legacyProgram(program);
  if (kind === "nudge_d5" && day7) {
    return (lang === "en" ? EXTENDED_D5_VALUE_EN : EXTENDED_D5_VALUE_ES)[legacy](sp, cta);
  }
  const table = lang === "en" ? EXTENDED_EN : EXTENDED_ES;
  return table[legacy][kind](sp, cta);
}

type ExtendedLine = (sp: string, cta: string) => string;
// Mapped over the finite Program/ExtendedKind keys so indexing stays total under
// noUncheckedIndexedAccess (no spurious `| undefined`).
type ExtendedTable = { [P in LegacyProgram]: { [K in ExtendedKind]: ExtendedLine } };

const EXTENDED_ES: ExtendedTable = {
  adults: {
    nudge_d2: (sp, cta) =>
      `¡Hola${sp}! 👋 ¿Sigues con ganas de probar una clase en MD Condesa? La primera es gratis, sin experiencia ni equipo, y estamos en Av. México 49, junto al Parque México.\n${cta}`,
    nudge_d3: (sp, cta) =>
      `¡Hola${sp}! Por si te sirve saberlo: no necesitas estar en forma ni tener experiencia para empezar. Justo por eso existe el día gratuito — vienes, pruebas unas clases reales y ves si se siente como algo que sí puedes sostener 💪\n${cta}`,
    nudge_d4: (sp, cta) =>
      `¡Hola${sp}! A veces el cambio no empieza con una decisión enorme… empieza con una clase. Una hora. Un primer paso 🥋\n${cta}`,
    nudge_d5: (sp, cta) =>
      `¡Hola${sp}! Parece que por ahora quizá no es el momento, y está bien 🙂 Este será nuestro último mensaje de seguimiento por ahora. Si algo cambia y te gustaría ponerte en forma, aprender a defenderte y ganar confianza, aquí estamos.\n${cta}`,
    nudge_d7: (sp, cta) =>
      `¡Hola${sp}! Este es nuestro último mensaje, para no llenarte el chat 🙂 Tu primera clase gratis en MD Condesa sigue en pie: cuando te acomode, escríbenos «clase» y te decimos los horarios de esa semana.\n${cta}`,
  },
  kids: {
    nudge_d2: (sp, cta) =>
      `¡Hola${sp}! 👋 ¿Tu peque sigue con ganas de probar una clase en MD Condesa? La primera es gratis, sin experiencia ni equipo, y estamos en Av. México 49, junto al Parque México.\n${cta}`,
    nudge_d3: (sp, cta) =>
      `¡Hola${sp}! Muchos papás nos buscan porque su peque es un poco tímido o ha tenido problemas de bullying. Justo ahí es donde más vemos el cambio: aprenden a defenderse, a poner límites sanos y a creer más en sí mismos 💪\n${cta}`,
    nudge_d4: (sp, cta) =>
      `¡Hola${sp}! Además de moverse y salir un rato de las pantallas, los niños hacen amigos, ganan disciplina y se divierten muchísimo 🙌\n${cta}`,
    nudge_d5: (sp, cta) =>
      `¡Hola${sp}! Parece que quizá no es el momento, y está perfecto 🙂 Este será nuestro último mensaje por ahora. Si más adelante quieren que tu peque pruebe una clase, con gusto les guardamos lugar.\n${cta}`,
    nudge_d7: (sp, cta) =>
      `¡Hola${sp}! Este es nuestro último mensaje, para no llenarles el chat 🙂 La primera clase gratis de tu peque sigue en pie: cuando les acomode, escríbannos «clase» y les decimos los horarios de esa semana.\n${cta}`,
  },
  baby: {
    nudge_d2: (sp, cta) =>
      `¡Hola${sp}! 👋 ¿Siguen con ganas de probar Baby Fight Club con tu bebé? La primera clase es gratis, y estamos en Av. México 49, junto al Parque México.\n${cta}`,
    nudge_d3: (sp, cta) =>
      `¡Hola de nuevo${sp}! Además de la clase, al final tenemos 10 minutos de juego libre. Esa parte ha sido increíble para que los bebés exploren, convivan y socialicen en un espacio seguro 🙌\n${cta}`,
    nudge_d4: (sp, cta) =>
      `¡Hola${sp}! A esta edad, estimular movimiento, equilibrio, coordinación y confianza hace una gran diferencia. En Baby Fight Club tu bebé se mueve, juega y gana seguridad, siempre acompañado por mamá o papá 💪\n${cta}`,
    nudge_d5: (sp, cta) =>
      `¡Hola${sp}! Parece que quizá no es el momento para ustedes, y está bien 🙂 Este será nuestro último mensaje de seguimiento por el momento. Si más adelante quieren que tu bebé pruebe Baby Fight Club, aquí estamos.\n${cta}`,
    nudge_d7: (sp, cta) =>
      `¡Hola${sp}! Este es nuestro último mensaje, para no llenarles el chat 🙂 La primera clase gratis de Baby Fight Club sigue en pie: cuando les acomode, escríbannos «clase» y les decimos los horarios de esa semana.\n${cta}`,
  },
};

const EXTENDED_EN: ExtendedTable = {
  adults: {
    nudge_d2: (sp, cta) =>
      `Hi${sp}! 👋 Still up for trying a class at MD Condesa? The first one is free, no experience or gear needed, and we're at Av. México 49, next to Parque México.\n${cta}`,
    nudge_d3: (sp, cta) =>
      `Hi${sp}! In case it helps: you don't need to be fit or have any experience to start. That's exactly why the free trial exists — you come, try real classes and see if it feels like something you can sustain 💪\n${cta}`,
    nudge_d4: (sp, cta) =>
      `Hi${sp}! Change doesn't always start with a huge decision… it starts with one class. One hour. One first step 🥋\n${cta}`,
    nudge_d5: (sp, cta) =>
      `Hi${sp}! Maybe now isn't the moment, and that's okay 🙂 This'll be our last follow-up for now. If anything changes and you'd like to get fit, learn to defend yourself and build confidence, we're here.\n${cta}`,
    nudge_d7: (sp, cta) =>
      `Hi${sp}! This is our last message, so we don't crowd your chat 🙂 Your free first class at MD Condesa still stands: whenever it suits you, write «class» and we'll send you that week's times.\n${cta}`,
  },
  kids: {
    nudge_d2: (sp, cta) =>
      `Hi${sp}! 👋 Is your kid still up for trying a class at MD Condesa? The first one is free, no experience or gear needed, and we're at Av. México 49, next to Parque México.\n${cta}`,
    nudge_d3: (sp, cta) =>
      `Hi${sp}! A lot of parents come to us because their kid is a bit shy or has dealt with bullying. That's exactly where we see the biggest change: they learn to defend themselves, set healthy boundaries and believe in themselves more 💪\n${cta}`,
    nudge_d4: (sp, cta) =>
      `Hi${sp}! Beyond moving and getting off screens for a while, kids make friends, gain discipline and have a blast 🙌\n${cta}`,
    nudge_d5: (sp, cta) =>
      `Hi${sp}! Looks like maybe now isn't the moment, and that's perfectly fine 🙂 This'll be our last message for now. If later you'd like your kid to try a class, we'd be happy to save them a spot.\n${cta}`,
    nudge_d7: (sp, cta) =>
      `Hi${sp}! This is our last message, so we don't crowd your chat 🙂 Your kid's free first class still stands: whenever it suits you, write «class» and we'll send you that week's times.\n${cta}`,
  },
  baby: {
    nudge_d2: (sp, cta) =>
      `Hi${sp}! 👋 Still up for trying Baby Fight Club with your baby? The first class is free, and we're at Av. México 49, next to Parque México.\n${cta}`,
    nudge_d3: (sp, cta) =>
      `Hi again${sp}! Besides the class, we finish with 10 minutes of free play. That part has been amazing for babies to explore, connect and start socializing in a safe space 🙌\n${cta}`,
    nudge_d4: (sp, cta) =>
      `Hi${sp}! At this age, stimulating movement, balance, coordination and confidence makes a big difference. In Baby Fight Club your baby moves, plays and gains security, always with mom or dad 💪\n${cta}`,
    nudge_d5: (sp, cta) =>
      `Hi${sp}! Looks like maybe now isn't the moment for you, and that's okay 🙂 This'll be our last follow-up for now. If later you'd like your baby to try Baby Fight Club, we're here.\n${cta}`,
    nudge_d7: (sp, cta) =>
      `Hi${sp}! This is our last message, so we don't crowd your chat 🙂 Your free first Baby Fight Club class still stands: whenever it suits you, write «class» and we'll send you that week's times.\n${cta}`,
  },
};

/**
 * d5 while `features.nudgeDay7` is on: no longer the goodbye (that moved to d7),
 * one more light touch with the concrete slot CTA + "o escríbenos aquí". Called
 * with sp = "" (generic, no name). Approved by Evan 2026-11-05 (docs/templates.md,
 * "nudge_d7").
 */
const EXTENDED_D5_VALUE_ES: { [P in LegacyProgram]: ExtendedLine } = {
  adults: (sp, cta) =>
    `¡Hola${sp}! Solo pasaba a recordarte que tu día gratuito en MD Condesa sigue disponible 🙌 Es la forma más fácil de probar sin compromiso y ver si es para ti.\n${cta}`,
  kids: (sp, cta) =>
    `¡Hola${sp}! Solo pasaba a recordarles que la clase de prueba de tu peque sigue disponible 🙌 Es la mejor forma de ver si le late, sin compromiso.\n${cta}`,
  baby: (sp, cta) =>
    `¡Hola${sp}! Solo pasaba a recordarles que la clase de prueba de Baby Fight Club sigue disponible 🙌 Tu bebé se mueve, juega y explora, siempre acompañado por mamá o papá.\n${cta}`,
};

const EXTENDED_D5_VALUE_EN: { [P in LegacyProgram]: ExtendedLine } = {
  adults: (sp, cta) =>
    `Hi${sp}! Just a quick reminder that your free day at MD Condesa is still available 🙌 It's the easiest way to try it with no commitment and see if it's for you.\n${cta}`,
  kids: (sp, cta) =>
    `Hi${sp}! Just a quick reminder that your kid's trial class is still available 🙌 It's the best way to see if they like it, no commitment.\n${cta}`,
  baby: (sp, cta) =>
    `Hi${sp}! Just a quick reminder that the Baby Fight Club trial class is still available 🙌 Your baby moves, plays and explores, always with mom or dad.\n${cta}`,
};

/**
 * True for the steps that only exist with `features.nudgeDay7` on — d7, and d5
 * as the value touch. Their copy greets generically and their templates declare
 * NO {{1}}, so the sender must send zero parameters (a parameter to a
 * placeholder-less template fails at Graph with 132000).
 */
export function isGenericExtendedStep(kind: ExtendedKind, day7: boolean): boolean {
  return kind === "nudge_d7" || (kind === "nudge_d5" && day7);
}

/**
 * Template base name for a program's extended step (e.g. "nudge_d2_adults"). The
 * WA sender appends the language suffix (_es/_en). See docs/templates.md.
 * d5 with `day7` on is the value touch → `nudge_d5v2_<program>` (new templates,
 * so the approved goodbye `nudge_d5_*` keep serving while the flag is off).
 */
export function extendedTemplateName(
  kind: ExtendedKind,
  program: Program,
  day7: boolean = false,
): string {
  const base = kind === "nudge_d5" && day7 ? "nudge_d5v2" : kind;
  return `${base}_${legacyProgram(program)}`;
}

// ---- day-2 / day-7 v2 templates (Evan, 2026-12-21) ----

/** Quick replies of the rewritten nudges. Three buttons at most: WhatsApp folds
 *  a fourth into a list, and the opt-out must stay in sight (docs/templates.md §0). */
export const NUDGE_BOOK_BUTTON: Record<Language, string> = { es: "Quiero agendar", en: "Book a class" };
export const NUDGE_FAR_BUTTON: Record<Language, string> = { es: "Me queda lejos", en: "It's too far" };

/** The steps with a v2 template, tried before the approved v1 (nudges.ts). */
export function extendedTemplateV2Name(kind: ExtendedKind, program: Program): string | null {
  return kind === "nudge_d2" || kind === "nudge_d7" ? `${kind}v2_${legacyProgram(program)}` : null;
}

const V2_CLOSE: Record<Language, string> = {
  es: "Toca una opción y te ayudo con el horario 🥋",
  en: "Tap an option and I'll help you with the times 🥋",
};

/**
 * Pure. Body of a v2 template: the free-form copy with {{1}} for the name (d2)
 * and a fixed close instead of the slot (a template can't carry a time that
 * is still true when it is read). d7 has no parameter, like its v1.
 */
export function extendedV2TemplateBody(kind: "nudge_d2" | "nudge_d7", program: LegacyProgram, lang: Language): string {
  const line = (lang === "en" ? EXTENDED_EN : EXTENDED_ES)[program][kind];
  return kind === "nudge_d2" ? line(" {{1}}", V2_CLOSE[lang]) : line("", "").trim();
}
