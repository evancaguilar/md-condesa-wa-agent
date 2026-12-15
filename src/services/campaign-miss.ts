// Ad with no campaign (2026-12-01). Leads from the Black Friday click-to-
// WhatsApp ad matched no campaign and got the generic pitch; nobody knew the ad
// was live until a briefing. Now: when an inbound message carries an ad
// referral and campaign tagging finds no campaign for it, the owner gets ONE
// #evan-alerts note per ad per Mexico City day (no @here), which postAlert
// also records in ops_log. Nothing changes for the lead.
//
// Dedupe: one kv row per ad (`campaign_miss:<ad>` = the CDMX date of the last
// note), claimed with an atomic upsert — a second message from the same ad the
// same day loses the WHERE and posts nothing. Bounded: one row per ad ever.
// Switch: kv `campaign_miss_alert` = "0" turns the note off.

import type { NoteOpts } from "../types.js";
import { kvGet } from "../db/queries.js";
import { cdmxDateStr } from "../cron/time.js";

export const CAMPAIGN_MISS_SWITCH = "campaign_miss_alert";
export const CAMPAIGN_MISS_PREFIX = "campaign_miss:";

export interface MissReferral {
  sourceId?: string | null;
  headline?: string | null;
  body?: string | null;
}

/** Pure. The dedupe key for this ad, or null when the referral names nothing. */
export function campaignMissKey(r: MissReferral): string | null {
  const id = (r.sourceId ?? "").trim();
  if (id) return `${CAMPAIGN_MISS_PREFIX}${id.slice(0, 64)}`;
  const h = (r.headline ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return h ? `${CAMPAIGN_MISS_PREFIX}h:${h.slice(0, 60)}` : null;
}

/** Pure. The owner's note. */
export function campaignMissNote(r: MissReferral): string {
  const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const headline = (r.headline ?? "").replace(/\s+/g, " ").trim();
  const body = (r.body ?? "").replace(/\s+/g, " ").trim();
  const what = headline ? `«${clip(headline, 120)}»` : body ? `«${clip(body, 120)}»` : "(sin titular)";
  const id = r.sourceId ? ` · anuncio ${r.sourceId}` : "";
  return (
    `📣 Llegan leads de un anuncio sin campaña: ${what}${id}.\n` +
    `El bot lo está contestando con el pitch genérico. Crea una campaña para este anuncio o dale instrucciones en el panel (KB).`
  );
}

/**
 * Atomic once-per-day claim for `key` at `today` (YYYY-MM-DD). True only for
 * the first caller of the day.
 */
export async function claimCampaignMiss(db: D1Database, key: string, today: string): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO kv(key, value) VALUES(?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE kv.value <> excluded.value`,
    )
    .bind(key, today)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export interface MissSlack {
  postAlert?(text: string, opts?: Omit<NoteOpts, "level">): Promise<void>;
  postNote(text: string, opts?: NoteOpts): Promise<void>;
}

/**
 * The hook: call when a message carried an ad referral and no campaign
 * matched. Reads: the switch (1 kv row) + the claim (1 upsert). Never throws.
 * Returns true when a note went out.
 */
export async function noteCampaignMiss(
  db: D1Database,
  slack: MissSlack,
  referral: MissReferral,
  nowSec: number,
): Promise<boolean> {
  try {
    const key = campaignMissKey(referral);
    if (!key) return false;
    if ((await kvGet(db, CAMPAIGN_MISS_SWITCH)) === "0") return false;
    if (!(await claimCampaignMiss(db, key, cdmxDateStr(nowSec)))) return false;
    const text = campaignMissNote(referral);
    const opts = { kind: "campaign", meta: { adId: referral.sourceId ?? null, headline: referral.headline ?? null } };
    if (slack.postAlert) await slack.postAlert(text, opts);
    else await slack.postNote(text, { ...opts, level: "warn" });
    return true;
  } catch (err) {
    console.warn("[campaign-miss] note failed", err);
    return false;
  }
}
