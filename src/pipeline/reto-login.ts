// Pure. Login to the Reto online courses (md-condesa-site, /reto/cursos/).
//
// A member taps "Entrar con WhatsApp" on mdcondesa.com/reto/entrar/, which opens
// this number with the prefill "Hola, quiero entrar a mis cursos del Reto [CURSOS]".
// The site (functions/api/reto/wa-login.js, RETO_LOGIN_URL) checks the Airtable
// tag for the sender's number. Shared relay rules and contract: site-login.ts.

import {
  matchesSiteLogin,
  parseSiteLoginResponse,
  siteLoginConfigured,
  type SiteLoginResult,
} from "./site-login.js";

/** The marker the site's prefill carries (tools/templates/curso.js WA_LOGIN_TEXT). */
export const RETO_LOGIN_MARKER = "[CURSOS]";

const MARKER_RE = /\[\s*cursos\s*\]/i;
const PHRASE = "entrar a mis cursos del reto";

/**
 * True when an inbound text is a course-login request: the site's "[CURSOS]"
 * marker, or the prefill phrase typed by hand. Deliberately narrow — a lead
 * asking about "cursos" in general must keep reaching the sales brain.
 */
export function isRetoLoginRequest(body: string): boolean {
  return matchesSiteLogin(body, MARKER_RE, PHRASE);
}

/** Both settings present (the hook is inert until Evan sets them). */
export function retoLoginConfigured(env: { RETO_LOGIN_URL?: string; RETO_BOT_SECRET?: string }): boolean {
  return siteLoginConfigured(env.RETO_LOGIN_URL, env.RETO_BOT_SECRET);
}

/** Sent when the site can't be reached or answers without a reply. */
export const RETO_LOGIN_FALLBACK =
  "Tuvimos un problema para revisar tu acceso a los cursos. Inténtalo otra vez en unos minutos, " +
  "o entra con tu correo en mdcondesa.com/reto/entrar/";

/** Reads the site's response body; anything off falls back to RETO_LOGIN_FALLBACK. */
export function parseRetoLoginResponse(body: unknown): SiteLoginResult {
  return parseSiteLoginResponse(body, RETO_LOGIN_FALLBACK);
}
