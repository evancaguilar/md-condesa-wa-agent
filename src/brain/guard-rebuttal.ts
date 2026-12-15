// A copy-guard rewrite that argues with the guard's note (2026-12-03). Pure.
//
// A correct Box offer was held by a false alarm ("jueves 9:00 pm no existe");
// the one self-correction (claude.ts retryGuardedCopy) then wrote "Box sí
// existe hoy jueves a las 9 pm 🥊 ¿Te late venir a esa hora?" and it went out:
// an answer to the INTERNAL note — the lead never saw the first draft — that
// also dropped the lead's real questions (schedule and prices). A rewrite that
// reads as a rebuttal of the note, or that talks about the correction, is
// treated as tripped: the ORIGINAL draft goes to a person.
//
// The lead's last message decides the affirmations: "Sí hay Box los jueves" is
// a plain answer to "¿hay box los jueves?", a rebuttal to "info de box".

/** Lowercase, accents kept (sí ≠ si). */
function lower(s: string): string {
  return s.toLowerCase();
}

/** Lowercase, accents stripped. */
function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** Talk about the correction itself — never right in a rewrite the lead reads fresh (folded text). */
const CORRECTION_TALK: RegExp[] = [
  /\bcomo\s+te\s+(?:decia|comente|mencione|dije)\b/,
  /\bcomo\s+(?:te\s+)?(?:lo\s+)?(?:habia\s+)?(?:dicho|mencionado|comentado)\b/,
  /\b(?:me\s+)?corrijo\b/,
  /\bcorreccion\s*:/,
  /\b(?:perdon|disculpa|una\s+disculpa|lo\s+siento)\b[^.!?\n]{0,30}\b(?:me\s+equivoque|error|confusion|equivocacion)\b/,
  /\bme\s+equivoque\b/,
  /\berror\s+mio\b/,
  /\b(?:el\s+revisor|la\s+nota\s+(?:interna|del\s+sistema)|revision\s+automatica|el\s+sistema\s+(?:dice|marca|marco))\b/,
  /\b(?:efectivamente|en\s+efecto)\b/,
  /\b(?:lo\s+que\s+te\s+dije|el\s+horario\s+que\s+te\s+di)\s+(?:es|era|esta)\s+(?:correcto|bien)\b/,
];

/** The lead complained about something we said: an apology is an answer, not a rebuttal. */
const LEAD_COMPLAINT_RE =
  /\b(?:te\s+equivocaste|esta\s+mal|no\s+es\s+(?:cierto|asi|correcto)|eso\s+no\s+existe|no\s+existe|me\s+dijiste|dijiste\s+que|no\s+coincide|error)\b/;

/**
 * "sí existe / sí hay / sí tenemos / sí es": an affirmation answering the note.
 * Group 1 = the verb, matched against the lead's last message.
 */
const AFFIRM_RE =
  /(?:^|[\s¡¿(,.])sí\s*,?\s+(existe|existen|hay|tenemos|manejamos|damos|tienen|es\s+correcto|es\s+real|est[aá]\s+en\s+(?:el\s+)?horario|aplica)(?![a-záéíóúñ])/;

/** Verb families: the lead asking with one of these makes a "sí <verb>" a plain answer. */
const VERB_FAMILY: Record<string, RegExp> = {
  existe: /\bexist/,
  existen: /\bexist/,
  hay: /\b(?:hay|tienen|tienes|manejan|dan|existe|habra|habria)\b/,
  tenemos: /\b(?:hay|tienen|tienes|manejan|dan|existe)\b/,
  manejamos: /\b(?:hay|tienen|tienes|manejan|dan|existe)\b/,
  damos: /\b(?:hay|tienen|tienes|manejan|dan|existe)\b/,
  tienen: /\b(?:hay|tienen|tienes|manejan|dan|existe)\b/,
};

/** Messages shape the pipeline stores (subset). */
export interface RebuttalMessage {
  direction: string;
  body: string;
}

/** Pure. The lead's trailing run (after our last outbound), joined. */
export function leadLastText(history: readonly RebuttalMessage[] | undefined): string {
  const h = history ?? [];
  const run: string[] = [];
  for (let i = h.length - 1; i >= 0 && h[i]!.direction === "in"; i--) run.unshift(h[i]!.body ?? "");
  return run.join("\n");
}

/**
 * Pure. The phrase that makes `rewrite` a rebuttal of the guard's note (or
 * talk about the correction), or null. `leadText` = the lead's last message(s).
 */
export function guardRebuttal(rewrite: string, leadText: string): string | null {
  const r = lower(rewrite);
  const rf = fold(rewrite);
  const lead = fold(leadText);
  const complained = LEAD_COMPLAINT_RE.test(lead);
  for (const re of CORRECTION_TALK) {
    const m = re.exec(rf);
    if (!m) continue;
    // "Perdón, me equivoqué" / "como te dije" after the lead pointed at a mistake is an answer.
    if (complained) continue;
    return m[0].trim();
  }
  const a = AFFIRM_RE.exec(r);
  if (a) {
    const verb = fold(a[1]!).replace(/\s+/g, " ");
    const fam = VERB_FAMILY[verb];
    // Answered a yes/no the lead asked ("¿hay box los jueves?" → "Sí hay Box…").
    const answered = fam ? fam.test(lead) : new RegExp(`\\b${verb.split(" ")[0]}`).test(lead);
    if (!answered && !complained) return a[0].replace(/^[\s¡¿(,.]/, "").trim();
  }
  return null;
}
