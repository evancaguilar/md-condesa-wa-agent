// Pure. What the site logins over WhatsApp share (reto-login.ts, red-login.ts).
//
// A member taps "Entrar con WhatsApp" on mdcondesa.com, which opens this number
// with a prefill carrying a marker. The site owns everything else: it checks the
// sender's number in Airtable and answers with the exact text to send back (a
// one-time login link, or "not found"). The bot only relays it.
//
// Because the member wrote first, the reply is a free-form message inside the
// 24 h service window — no authentication template.
//
// Contract with the site (same for every login endpoint):
//   POST <login URL>  Authorization: Bearer RETO_BOT_SECRET  {"phone": "<wa_id>"}
//   → {"ok": bool, "member": true|false|null, "reply": "<text>"}

import { normalizeText } from "./campaigns.js";

export interface SiteLoginResult {
  /** Text to send back to the member (never empty). */
  reply: string;
  /** true = has access, false = not found, null = unknown (error / rate limit). */
  member: boolean | null;
  /** The site answered with a usable reply. */
  ok: boolean;
}

/** The marker, or the prefill phrase (already normalized) typed by hand. */
export function matchesSiteLogin(body: string, marker: RegExp, phrase: string): boolean {
  if (!body || body.length > 300) return false;
  return marker.test(body) || normalizeText(body).includes(phrase);
}

/** An https URL and the shared secret are both set. */
export function siteLoginConfigured(url: string | undefined, secret: string | undefined): boolean {
  return !!(url && /^https:\/\//.test(url) && secret);
}

/** Reads the site's response body; anything off becomes `fallback`. */
export function parseSiteLoginResponse(body: unknown, fallback: string): SiteLoginResult {
  const v = (body && typeof body === "object" ? body : {}) as { reply?: unknown; member?: unknown };
  const reply = typeof v.reply === "string" ? v.reply.trim() : "";
  if (!reply || reply.length > 1500) return { reply: fallback, member: null, ok: false };
  const member = v.member === true ? true : v.member === false ? false : null;
  return { reply, member, ok: true };
}
