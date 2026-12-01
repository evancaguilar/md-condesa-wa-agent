// Lead stage relative to the trial class (2026-12-01): has this lead ATTENDED
// a trial and not enrolled? Used by promo eligibility and by the per-turn
// "already came" line (services/promo-eligibility.ts).
//
// Signal, cheapest reliable one the system already writes:
//   - contact status `student` ⇒ enrolled (set by the result watcher on
//     "Se inscribió", and by the student sync);
//   - the post-trial chain rows (post_trial_d0/d3/d6, legacy d2/d5, the
//     post_trial_card) exist ONLY because the Airtable result watcher saw
//     "Asistió" (cron/followups.ts processResult). Their airtable_record_id is
//     `pt:<YYYY-MM-DD>` (the trial date) and their note names the Airtable
//     record (`rec:<id>;trial:<epoch>`).
//   - a later correction of that record to "No asistió" leaves the rows
//     cancelled; the record's kv marker `resultado:<rec>` then starts with
//     "no_show", which demotes the row. One primary-key kv read.
// Rows survive any status (sent / cancelled / scheduled), so the signal holds
// after the chain ran or was stopped ("Perdido" still attended).
// Known gap: a lead who attended while ALREADY holding a new booking gets no
// chain (processResult skips it as rebooked) and reads as `new` here.
//
// Cost per brain turn: one followups query on the UNIQUE(phone, kind,
// airtable_record_id) index prefix (rows of this phone only, a handful) + at
// most one kv read. Students skip it.

import type { Contact } from "../types.js";
import { kvGet } from "../db/queries.js";
import { listKbSections } from "../db/queries-admin.js";
import { ATTENDED_CHAIN_KINDS, POST_TRIAL_CARD_KIND, decodeChainNote } from "../cron/post-trial.js";
import { isExpired, KB_META_KEY, parseMetaMap } from "./kb-meta-core.js";
import {
  ATTENDED_LINE_SWITCH,
  PROMO_LINES_SWITCH,
  type LeadStageInfo,
  type LivePromo,
  type OfferContext,
} from "./promo-eligibility.js";

/** Kinds whose presence means "the result watcher saw Asistió". */
export const ATTENDED_SIGNAL_KINDS: readonly string[] = [...ATTENDED_CHAIN_KINDS, POST_TRIAL_CARD_KIND];

export interface ChainRow {
  airtable_record_id: string | null;
  note: string | null;
}

/** Pure. "pt:2026-11-28" → "2026-11-28". */
export function chainTrialDate(key: string | null): string | null {
  const m = /^pt:(\d{4}-\d{2}-\d{2})$/.exec(key ?? "");
  return m ? m[1]! : null;
}

/**
 * Pure. The stage from the contact status, the attended-chain rows and the
 * result marker of the newest row's Airtable record (`resultado:<rec>`, null
 * when unknown).
 */
export function decideLeadStage(
  status: Contact["status"] | null | undefined,
  rows: readonly ChainRow[],
  newestMarker: string | null,
): LeadStageInfo {
  if (status === "student") return { stage: "student" };
  if (rows.length === 0) return { stage: "new" };
  if (newestMarker && newestMarker.startsWith("no_show")) return { stage: "new" };
  if (newestMarker && newestMarker.startsWith("enrolled")) return { stage: "student" };
  const dates = rows.map((r) => chainTrialDate(r.airtable_record_id)).filter((d): d is string => !!d).sort();
  return { stage: "attended", trialDate: dates[dates.length - 1] ?? null };
}

/** Pure. The newest chain row (by trial date) — the one whose marker decides. */
export function newestChainRow(rows: readonly ChainRow[]): ChainRow | null {
  let best: ChainRow | null = null;
  for (const r of rows) {
    if (!best || (chainTrialDate(r.airtable_record_id) ?? "") > (chainTrialDate(best.airtable_record_id) ?? "")) best = r;
  }
  return best;
}

/** The lead's stage. Fails soft to `new` (no extra line, promos for new leads). */
export async function loadLeadStage(
  db: D1Database,
  contact: Pick<Contact, "phone" | "status">,
): Promise<LeadStageInfo> {
  if (contact.status === "student") return { stage: "student" };
  try {
    const placeholders = ATTENDED_SIGNAL_KINDS.map((_, i) => `?${i + 2}`).join(", ");
    const { results } = await db
      .prepare(
        `SELECT airtable_record_id, note FROM followups
         WHERE phone = ?1 AND kind IN (${placeholders})
         LIMIT 20`,
      )
      .bind(contact.phone, ...ATTENDED_SIGNAL_KINDS)
      .all<ChainRow>();
    const rows = results ?? [];
    if (rows.length === 0) return { stage: "new" };
    // The card row's note is a name, not a chain note: prefer a row that names its record.
    const newest = newestChainRow(rows.filter((r) => decodeChainNote(r.note).rec)) ?? null;
    const rec = newest ? decodeChainNote(newest.note).rec : null;
    const marker = rec ? await kvGet(db, `resultado:${rec}`) : null;
    return decideLeadStage(contact.status, rows, marker);
  } catch (err) {
    console.warn("[lead-stage] read failed", contact.phone, err);
    return { stage: "new" };
  }
}

/** Pure. Live promos: enabled sections marked as promo whose end date has not passed. */
export function livePromos(
  sections: ReadonlyArray<{ id: number; title: string; enabled: number }>,
  metaRaw: string | null,
  nowSec: number,
): LivePromo[] {
  const meta = parseMetaMap(metaRaw);
  const out: LivePromo[] = [];
  for (const s of sections) {
    const m = meta[String(s.id)];
    if (!m?.promo || s.enabled !== 1 || isExpired(m.endsOn, nowSec)) continue;
    out.push({ id: s.id, title: s.title, audience: m.promo });
  }
  return out;
}

/**
 * Everything the per-turn offer lines need (ConvoContext.offer). Reads: one kv
 * IN-query (meta map + the two switches, ≤3 rows); kb_sections (a dozen rows)
 * ONLY when the map names a promo; the lead-stage lookup above. Fails soft:
 * undefined ⇒ no lines at all (today's behaviour).
 */
export async function loadOfferContext(
  db: D1Database,
  contact: Pick<Contact, "phone" | "status">,
  nowSec: number,
): Promise<OfferContext | undefined> {
  try {
    const { results } = await db
      .prepare(`SELECT key, value FROM kv WHERE key IN (?1, ?2, ?3)`)
      .bind(KB_META_KEY, PROMO_LINES_SWITCH, ATTENDED_LINE_SWITCH)
      .all<{ key: string; value: string }>();
    const kv = new Map((results ?? []).map((r) => [r.key, r.value]));
    const promoLines = kv.get(PROMO_LINES_SWITCH) !== "0";
    const stageLine = kv.get(ATTENDED_LINE_SWITCH) !== "0";
    const metaRaw = kv.get(KB_META_KEY) ?? null;
    const anyPromo = promoLines && Object.values(parseMetaMap(metaRaw)).some((m) => !!m.promo);
    const promos = anyPromo ? livePromos(await listKbSections(db), metaRaw, nowSec) : [];
    if (!stageLine && promos.length === 0 && !promoLines) return undefined;
    const stage = await loadLeadStage(db, contact);
    return { stage, promos, promoLines, stageLine };
  } catch (err) {
    console.warn("[lead-stage] offer context failed", contact.phone, err);
    return undefined;
  }
}
