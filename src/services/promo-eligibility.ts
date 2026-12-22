// Promo eligibility + lead stage, decided by CODE (2026-12-01). Pure module.
//
// Why: the Black Friday overlay note said "$999 first month ONLY for people who
// already came to a trial and did not enrol; never to anyone else". On the
// same day the model offered it to two brand-new leads AND told a lead who
// came from the Black Friday ad "por ahora no tenemos promos activas". A lead
// who had attended her trial was invited to "tu clase de prueba gratis".
//
// The promo TEXT stays in its overlay section (a cached system block shared by
// every lead, never varied per lead). What varies per lead is decided here and
// rides in the per-turn <context> (brain/prompt.ts offerLines):
//   - one line per live promo: this lead qualifies / does not / the team owns it;
//   - a lead whose ad or message mentions a promo that no live promo covers:
//     never say "there are no promos", hand off to a human;
//   - a lead who already attended a trial and did not enrol: no second free
//     trial pitch, the next step is enrolment.
//
// `promoVerdict` is the single eligibility function — a later step (outgoing
// text checks) reuses it.

import { CLIENT } from "../client.gen.js";
import type { PromoAudience } from "./kb-meta-core.js";

export type { PromoAudience } from "./kb-meta-core.js";

/**
 * Where the lead is relative to the trial class.
 *  - new: has not attended a trial yet (includes booked-not-yet-come and no-shows)
 *  - attended: attended a trial and has not enrolled
 *  - student: enrolled (contact status `student`)
 */
export type LeadStage = "new" | "attended" | "student";

export interface LeadStageInfo {
  stage: LeadStage;
  /** YYYY-MM-DD (CDMX) of the attended trial, when known. */
  trialDate?: string | null;
}

/** offer: may offer it as written · withhold: do not offer / quote it · handoff: the team handles it. */
export type PromoVerdict = "offer" | "withhold" | "handoff";

/**
 * Pure. THE eligibility table.
 *   all      → offer to every stage
 *   attended → offer only to `attended`
 *   new      → offer only to `new`
 *   team     → always handoff (the bot does not know the terms)
 */
export function promoVerdict(audience: PromoAudience, stage: LeadStage): PromoVerdict {
  if (audience === "team") return "handoff";
  if (audience === "all") return "offer";
  return audience === stage ? "offer" : "withhold";
}

export interface LivePromo {
  id: number;
  title: string;
  audience: PromoAudience;
}

/** What buildBrainContext loads for the per-turn offer lines (ConvoContext.offer). */
export interface OfferContext {
  stage: LeadStageInfo;
  /** Enabled, unexpired promo sections. */
  promos: LivePromo[];
  /** kv `ctx_promo_lines` != "0": promo + promo-mention lines. */
  promoLines: boolean;
  /** kv `ctx_attended_line` != "0": the attended-not-enrolled line. */
  stageLine: boolean;
}

/** kv kill switches (missing = ON, "0" = off). */
export const PROMO_LINES_SWITCH = "ctx_promo_lines";
export const ATTENDED_LINE_SWITCH = "ctx_attended_line";

const PROMO_WORD_RE =
  /\b(?:promo(?:s|cion|ciones)?|descuentos?|ofertas?|rebajas?|black\s*friday|buen\s*fin|cyber\s*monday|hot\s*sale|discounts?|deals?)\b/;

/** Pure. Does this text talk about a promo / discount / offer / Black Friday? */
export function mentionsPromo(text: string | null | undefined): boolean {
  const n = (text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
  return PROMO_WORD_RE.test(n);
}

const HANDOFF_HOW = 'dile que el equipo le escribe con los detalles y llama escalate_to_human (reason "promo")';

const MONTHS_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function dateEs(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  return m ? `${Number(m[3])} de ${MONTHS_ES[Number(m[2]) - 1]}` : ymd;
}

/** One-line, bracket-free title (the owner typed it; keep the <context> clean). */
function cleanTitle(t: string): string {
  return t.replace(/[\r\n\t]+/g, " ").replace(/[<>{}\[\]`«»]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Pure. The per-promo line for this lead. */
export function promoLine(p: LivePromo, stage: LeadStage): string {
  const name = `promo «${cleanTitle(p.title)}»`;
  const v = promoVerdict(p.audience, stage);
  if (v === "offer") return `${name}: este lead SÍ califica — puedes ofrecerla tal como está escrita.`;
  if (v === "handoff") {
    return `${name}: sus términos los maneja el equipo — no des detalles ni precio; si el lead pregunta por ella o por promos, ${HANDOFF_HOW}.`;
  }
  return `${name}: este lead NO califica — no la ofrezcas, no la menciones ni des su precio; si pregunta por promos, ${HANDOFF_HOW}.`;
}

/** Pure. The one sign-up link that is right for someone who already came ("" = none configured). */
function enrolHint(): string {
  const url = CLIENT.links.enrol;
  if (!url) return "";
  return `. Si le gustó o pregunta cómo inscribirse, mándale ESTE link y ningún otro: ${url} (en inglés: ${url}?lang=en) — ahí elige su plan y la página calcula sola su inscripción, así que no le prometas cuánto será. Los links de buy.stripe.com son solo para quien todavía no ha venido`;
}

/**
 * Pure. The per-turn lines (in order): the attended line, one line per live
 * promo, then the promo-mention line. [] when there is nothing to say — no
 * live promo, no promo mention, not an attended lead.
 *  - `leadText`: the lead's latest inbound message(s).
 *  - `adText`: the clicked ad's headline + body.
 *  - `hasBooking`: a real booking is recorded (a second visit already set).
 */
export function offerContextLines(
  offer: OfferContext | undefined,
  o: { leadText: string; adText: string; hasBooking?: boolean },
): string[] {
  if (!offer) return [];
  const out: string[] = [];
  const stage = offer.stage.stage;

  if (offer.stageLine && stage === "attended") {
    const when = offer.stage.trialDate ? ` el ${dateEs(offer.stage.trialDate)}` : "";
    out.push(
      `etapa del lead: YA vino a su clase de prueba${when} y no se ha inscrito. NO le ofrezcas otra clase de prueba gratis ni le hables como si no hubiera venido; el siguiente paso es inscribirse: resuelve sus dudas y da planes según el KB (ojo: la inscripción gratis en línea es solo para quien aún no ha venido — sigue la regla «Inscripción» del KB)${enrolHint()}. Una segunda visita solo si él/ella la pide${o.hasBooking ? " (ya tiene una agendada: respétala)" : ""}.`,
    );
  }

  if (!offer.promoLines) return out;
  for (const p of offer.promos) out.push(promoLine(p, stage));

  const covered = offer.promos.some((p) => promoVerdict(p.audience, stage) === "offer");
  if (!covered) {
    const leadAsks = mentionsPromo(o.leadText);
    const adPromo = mentionsPromo(o.adText);
    if (leadAsks && (adPromo || offer.promos.length > 0)) {
      // A promo exists that this lead does not get, or their ad advertised
      // one: a person answers.
      out.push(
        `el lead pregunta por promociones/descuentos y no hay una promo vigente que le aplique: NUNCA digas que no hay promociones ni inventes una; si el KB no responde exactamente lo que pide, ${HANDOFF_HOW}.`,
      );
    } else if (leadAsks) {
      // An ordinary day, no promo loaded, no promo ad: a hand-off would pause
      // the bot and park the lead with the team for a routine question.
      out.push(
        "el lead pregunta por promociones/descuentos y no tienes ninguna promo cargada: no afirmes que no hay promociones ni inventes una. Responde con la respuesta de precios/planes del KB (planes y promos se platican en su día de prueba) y sigue agendando. Pásalo a humano solo si pide una promo CONCRETA (la nombra, dice que la vio en un anuncio o manda captura).",
      );
    } else if (adPromo) {
      out.push(
        `el anuncio que tocó el lead habla de una promoción que no tienes vigente para él: si pregunta por esa promo o por promociones, NUNCA digas que no hay; ${HANDOFF_HOW}.`,
      );
    }
  }
  return out;
}
