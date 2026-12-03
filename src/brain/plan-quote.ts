// A reply that assigns ONE daily plan without asking how many classes a day
// (2026-12-03). Pure.
//
// A lead said they wanted to train all week; the bot answered "Entrenar toda
// la semana te deja en el plan Gold ($2,996 cada 4 semanas, 2 clases al día)".
// Training every day is 1 class a day (Silver) OR 2 (Gold) — intake.md
// «Precios y planes», "Mapeo frecuencia → plan" — and nobody asked. The guard
// is narrow on purpose:
//  - the reply names exactly ONE of the daily plans, with a price in the same
//    sentence, phrased as the lead's plan ("te deja en", "tu plan sería",
//    "te conviene el plan …");
//  - the lead never stated classes per day and never named that plan;
//  - the reply does not itself ask how many classes a day.
// Listing two plans with prices, or answering "¿cuánto cuesta el Gold?", pass.
//
// Plan names: the client's daily plans in intake.md (Silver = 1/día, Gold =
// 2/día, Diamond = ilimitadas). No price lives here — the guard only looks for
// "a price is quoted", never for a figure.

/** The daily-training plans whose choice depends on classes per day (intake.md). */
export const DAILY_PLAN_NAMES = ["silver", "gold", "diamond"] as const;

function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** Sentences with their terminator kept ("¿Serían 1 o 2 al día?" stays a question). */
function sentences(t: string): string[] {
  return t.match(/[¿¡]?[^.!?¿¡\n]+[.!?]*/g) ?? [];
}

const PRICE_RE = /\$\s?\d/;

/** Wording that makes the plan THE LEAD'S plan, not one option among others. */
const ASSIGN_RE =
  /\bte\s+(?:deja|dejaria|queda|quedaria|cae|caeria|pone|pondria|lleva|llevaria|toca|tocaria|conviene|convendria|corresponde|corresponderia|recomiendo|sugiero)\b|\b(?:caes|caerias|entras|entrarias|quedas|quedarias|irias|vas)\s+(?:en|con|al?)\s+(?:el\s+)?(?:plan\s+)?(?:silver|gold|diamond)\b|\btu\s+plan\b|\b(?:seria|es)\s+(?:el\s+)?(?:plan\s+)?(?:silver|gold|diamond)\b|\b(?:entras|entrarias|quedas|quedarias|aplicas|aplicarias)\s+(?:en|al)\b|\blo\s+(?:ideal|tuyo)\s+(?:es|seria)\b|\bpara\s+ti\s+(?:es|seria)\b|\bnecesitas\s+el\s+plan\b|\bel\s+plan\s+(?:ideal|indicado|adecuado)\b/;

/** The lead said how many classes a day ("1 clase al día", "dos diarias", "mañana y tarde"). */
const FREQ_RE =
  /\b(?:1|una|un|2|dos|3|tres)\s+(?:sola\s+)?(?:clases?|veces|vez|sesion(?:es)?|entrenamientos?)\s+(?:al|por|cada)\s+dia\b|\b(?:1|una|2|dos)\s+(?:clases?\s+)?diarias?\b|\b(?:1|una|2|dos)\s+al\s+dia\b|\bclases?\s+(?:al|por)\s+dia\b|\bdoble\s+(?:clase|sesion|turno|entrenamiento)\b|\bdos\s+(?:clases|disciplinas)\s+(?:diario|diarias|seguidas)\b|\bmanana\s+y\s+(?:tarde|noche)\b/;

/** The reply asks the frequency itself. */
const ASKS_FREQ_RE = /\b(?:al|por)\s+dia\b|\bdiari[oa]s?\b|\b(?:1|una)\s+o\s+(?:2|dos)\b|\bcuantas\s+(?:clases|veces)\b/;

function planNamesIn(t: string): string[] {
  return DAILY_PLAN_NAMES.filter((p) => new RegExp(`\\b${p}\\b`).test(t));
}

/**
 * Pure. The approver note when `reply` assigns one daily plan with its price
 * without knowing the lead's classes per day, else null. `leadTexts` = every
 * message the lead wrote in the visible history.
 */
export function planQuoteIssue(reply: string, leadTexts: readonly string[]): string | null {
  const t = fold(reply);
  const names = planNamesIn(t);
  if (names.length !== 1) return null;
  const plan = names[0]!;
  const lead = fold(leadTexts.join("\n"));
  if (new RegExp(`\\b${plan}\\b`).test(lead)) return null; // they asked about that plan
  if (FREQ_RE.test(lead)) return null;
  const all = sentences(t);
  if (all.some((s) => /\?/.test(s) && ASKS_FREQ_RE.test(s))) return null;
  const hit = all.find((s) => new RegExp(`\\b${plan}\\b`).test(s) && PRICE_RE.test(s) && ASSIGN_RE.test(s));
  if (!hit) return null;
  const label = plan[0]!.toUpperCase() + plan.slice(1);
  return `⚠️ Plan sin preguntar: el mensaje le asigna el plan ${label} con precio («${hit.trim().slice(0, 120)}»), pero el lead no ha dicho cuántas clases al día tomaría. Pregunta primero si serían 1 o 2 clases al día, o presenta las dos opciones con su precio. Verifica antes de aprobar.`;
}

/** Messages shape the pipeline stores (subset). */
export interface PlanQuoteMessage {
  direction: string;
  body: string;
}

/** Pure. Every inbound body of the visible history. */
export function leadTextsOf(history: readonly PlanQuoteMessage[] | undefined): string[] {
  return (history ?? []).filter((m) => m.direction === "in").map((m) => m.body ?? "");
}
