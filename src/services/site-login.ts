// Calls the site for a login over WhatsApp: Reto courses and Red MD Condesa (see
// src/pipeline/site-login.ts for the contract). Never throws: any failure becomes
// that login's fallback text so the member always gets an answer.

import { RED_LOGIN_FALLBACK } from "../pipeline/red-login.js";
import { RETO_LOGIN_FALLBACK } from "../pipeline/reto-login.js";
import { parseSiteLoginResponse, type SiteLoginResult } from "../pipeline/site-login.js";

export interface SiteLoginEnv {
  RETO_LOGIN_URL?: string;
  RED_LOGIN_URL?: string;
  /** One secret for both endpoints. */
  RETO_BOT_SECRET?: string;
}

export type SiteLoginOutcome = SiteLoginResult & { error?: string };

const TIMED_OUT = Symbol("timeout");

async function requestSiteLogin(
  target: { url: string; secret: string; fallback: string },
  phone: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<SiteLoginOutcome> {
  const { url, secret, fallback } = target;
  // Never rejects (errors become a fallback outcome), so losing the race below
  // leaves no unhandled rejection behind.
  const call = async (): Promise<SiteLoginOutcome> => {
    try {
      const r = await fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ phone }),
      });
      let body: unknown = null;
      try {
        body = await r.json();
      } catch {
        body = null;
      }
      const res = parseSiteLoginResponse(body, fallback);
      // The site sends a usable reply even on 502 (Airtable down): relay it, but
      // still report the status so ops sees it.
      return r.ok ? res : { ...res, error: `HTTP ${r.status}` };
    } catch (err) {
      return { reply: fallback, member: null, ok: false, error: String(err) };
    }
  };
  const timer = new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), timeoutMs));
  const out = await Promise.race([call(), timer]);
  if (out === TIMED_OUT) {
    return { reply: fallback, member: null, ok: false, error: `timeout ${timeoutMs} ms` };
  }
  return out;
}

/** Reto online courses (gate 3a). */
export function requestRetoLogin(
  env: SiteLoginEnv,
  phone: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 8000,
): Promise<SiteLoginOutcome> {
  const target = { url: env.RETO_LOGIN_URL!, secret: env.RETO_BOT_SECRET!, fallback: RETO_LOGIN_FALLBACK };
  return requestSiteLogin(target, phone, fetchFn, timeoutMs);
}

/** Red MD Condesa (right after gate 3a). */
export function requestRedLogin(
  env: SiteLoginEnv,
  phone: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 8000,
): Promise<SiteLoginOutcome> {
  const target = { url: env.RED_LOGIN_URL!, secret: env.RETO_BOT_SECRET!, fallback: RED_LOGIN_FALLBACK };
  return requestSiteLogin(target, phone, fetchFn, timeoutMs);
}
