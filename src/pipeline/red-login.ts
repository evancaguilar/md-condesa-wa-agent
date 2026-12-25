// Pure. Login to the Red MD Condesa, the members-only section of the site
// (md-condesa-site, /red/).
//
// A member taps "Entrar con WhatsApp" on mdcondesa.com/red/, which opens this
// number with the prefill "Hola, quiero entrar a la Red MD Condesa [RED]".
// The site (/api/red/wa-login, RED_LOGIN_URL) checks the sender's number. It
// accepts the same RETO_BOT_SECRET as the Reto login. Shared relay rules and
// contract: site-login.ts.

import { matchesSiteLogin, siteLoginConfigured } from "./site-login.js";

/** The marker the site's prefill carries. */
export const RED_LOGIN_MARKER = "[RED]";

const MARKER_RE = /\[\s*red\s*\]/i;
const PHRASE = "entrar a la red md condesa";

/**
 * True when an inbound text is a Red MD Condesa login request: the "[RED]"
 * marker, or the prefill phrase typed by hand. Deliberately narrow — a lead who
 * merely writes "red" must keep reaching the sales brain.
 */
export function isRedLoginRequest(body: string): boolean {
  return matchesSiteLogin(body, MARKER_RE, PHRASE);
}

/** Both settings present; without them the message takes the normal pipeline. */
export function redLoginConfigured(env: { RED_LOGIN_URL?: string; RETO_BOT_SECRET?: string }): boolean {
  return siteLoginConfigured(env.RED_LOGIN_URL, env.RETO_BOT_SECRET);
}

/** Sent when the site can't be reached or answers without a reply. */
export const RED_LOGIN_FALLBACK =
  "Tuvimos un problema para revisar tu acceso a la Red MD Condesa. Inténtalo otra vez en unos minutos " +
  "o escríbenos a recepción (wa.me/525534260813).";
