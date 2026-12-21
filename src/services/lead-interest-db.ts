// Lead interest per offer — the I/O around services/lead-interest.ts.
//
//   - refreshLeadInterest: after every inbound, grade the chat and move the
//     stored level: up when the lead showed more interest, down when the lead
//     said no. In a course or an event the lead's Tags in the CRM follow
//     («Interés alto: …» on, off again when the level drops). A level a person
//     set in the panel is left alone. Best-effort, never blocks a reply.
//   - setInterestManual: a person sets the level in the panel (or puts it back
//     on automatic).
//   - markInterestPaid: the page's paid signal raises the offer to «pago».
//   - listInterest / interestForPhone / interestCounts: reads for the panel.
//   - backfillInterest: grade the stored chats of one campaign (owner route),
//     so a campaign that ran before this existed («curso de verano») gets its
//     levels. Dry run by default; never sends anything.
//
// Table `lead_interest` (src/db/schema.sql; Evan pastes it in the D1 console).
// Before that migration every function here fails SOFT: reads return nothing,
// writes are skipped, one console line.
//
// Cost per inbound: one campaign read, ≤ INTEREST_MESSAGES message rows on
// idx_messages_phone_ts, one primary-key read of lead_interest, at most one
// two kv reads and one 3-kind followups lookup; a write only when the level moves.

import { syncBotTags } from "./tags-db.js";
import type { Env } from "../types.js";
import { CLIENT } from "../client.gen.js";
import { getContact, kvGet, recentMessages } from "../db/queries.js";
import { getCampaign } from "../db/queries-admin.js";
import { findLeadByPhone, leadsMap, updateRecord } from "./airtable.js";
import { getDeclineMarker } from "./decline-stop.js";
import { coursePaidKvKey } from "./course.js";
import {
  LEAD_INTEREST_KEY,
  decideInterest,
  interestChange,
  isInterestLevel,
  levelChange,
  manualReason,
  nextTags,
  offerFor,
  offerOptions,
  parseReasons,
  summarizeInterest,
  type InterestChange,
  type InterestLevel,
  type InterestOffer,
  type InterestRow,
} from "./lead-interest.js";

/** How many of the chat's newest messages a live turn grades. */
export const INTEREST_MESSAGES = 40;
/** …and how far back (a chat from two months ago is a different conversation). */
export const INTEREST_WINDOW_SECONDS = 45 * 24 * 3600;
/** A backfill grades up to this many messages per chat, any age. */
export const BACKFILL_MESSAGES = 80;
export const BACKFILL_MAX_PAGE = 50;
/** With CRM tagging on, a backfill page is smaller (2 Airtable calls per tagged lead). */
export const BACKFILL_MAX_PAGE_TAGGING = 20;

interface DbRow {
  phone: string;
  offer_key: string;
  offer_label: string;
  level: string;
  peak_level: string | null;
  manual: number | null;
  set_by: string | null;
  reasons: string | null;
  updated_at: number;
}

const COLS = "phone, offer_key, offer_label, level, peak_level, manual, set_by, reasons, updated_at";

function toRow(r: DbRow): InterestRow | null {
  if (!isInterestLevel(r.level)) return null;
  return {
    phone: r.phone,
    offerKey: r.offer_key,
    offerLabel: r.offer_label,
    level: r.level,
    peak: isInterestLevel(r.peak_level) ? r.peak_level : r.level,
    manual: r.manual === 1,
    setBy: r.set_by,
    reasons: parseReasons(r.reasons),
    updatedAt: r.updated_at,
  };
}

const missingTable = (err: unknown): boolean => /no such table/i.test(String(err));

async function switchOn(db: D1Database): Promise<boolean> {
  return (await kvGet(db, LEAD_INTEREST_KEY)) !== "0";
}

async function readRow(db: D1Database, phone: string, offerKey: string): Promise<InterestRow | null> {
  const r = await db
    .prepare(`SELECT ${COLS} FROM lead_interest WHERE phone = ?1 AND offer_key = ?2`)
    .bind(phone, offerKey)
    .first<DbRow>();
  return r ? toRow(r) : null;
}

async function writeRow(
  db: D1Database,
  phone: string,
  offer: InterestOffer,
  change: Pick<InterestChange, "level" | "peak" | "reasons">,
  by: string | null,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO lead_interest(phone, offer_key, offer_label, level, peak_level, manual, set_by, reasons, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
       ON CONFLICT(phone, offer_key) DO UPDATE SET
         offer_label = excluded.offer_label, level = excluded.level, peak_level = excluded.peak_level,
         manual = excluded.manual, set_by = excluded.set_by,
         reasons = excluded.reasons, updated_at = excluded.updated_at`,
    )
    .bind(phone, offer.key, offer.label, change.level, change.peak, by ? 1 : 0, by, JSON.stringify(change.reasons), now)
    .run();
}

/** When this phone last got a trial / free-day booking chain, or null. (UNIQUE(phone, kind, …) prefix.) */
async function bookedAt(db: D1Database, phone: string): Promise<number | null> {
  const r = await db
    .prepare(`SELECT MAX(created_at) AS at FROM followups WHERE phone = ?1 AND kind IN ('trial_confirm', 'day_before', 'same_day')`)
    .bind(phone)
    .first<{ at: number | null }>();
  return r?.at ?? null;
}

/**
 * Moves the lead's interest tag in the CRM (Tags multi-select): one off, one
 * on. No CRM row yet ⇒ nothing to tag. Never throws.
 */
async function moveCrmTag(env: Env, phone: string, add: string | null, remove: string | null): Promise<void> {
  if (!CLIENT.features.airtableSync || (!add && !remove)) return;
  try {
    const current = await findLeadByPhone(env, phone);
    if (!current) return;
    const field = leadsMap().tags;
    const next = nextTags(current.fields[field], add, remove);
    if (next) await updateRecord(env, env.AIRTABLE_TRIALS_TABLE, current.id, { [field]: next });
  } catch (err) {
    console.warn("[lead-interest] CRM tag failed", phone, String(err));
  }
}

export interface GradeResult {
  offer: InterestOffer;
  level: InterestLevel;
  reasons: string[];
  /** The row was written (new, or the level moved). */
  changed: boolean;
  previous: InterestLevel | null;
  tag: string | null;
}

interface GradeOpts {
  /** Messages to grade. */
  limit: number;
  /** Only messages at or after this epoch (undefined = any age). */
  since?: number;
  /** "Today" for the event's end date; undefined = the chat's last message. */
  now?: number;
  write: boolean;
  /** Add the CRM tag: never, always, or only for paid offers (a course or an event). */
  tagCrm: boolean | "paid_offers";
}

async function gradePhone(env: Env, phone: string, opts: GradeOpts): Promise<GradeResult | null> {
  const contact = await getContact(env.DB, phone);
  if (!contact || contact.status === "opted_out") return null;
  const messages = await recentMessages(env.DB, phone, opts.limit, opts.since);
  if (messages.length === 0) return null;
  let campaignName: string | null = null;
  if (contact.campaign_id !== null) campaignName = (await getCampaign(env.DB, contact.campaign_id))?.name ?? null;
  const lastTs = messages[messages.length - 1]!.ts;
  const now = opts.now ?? lastTs;
  const offer = offerFor({ campaignId: contact.campaign_id, campaignName, messages, now });
  if (!offer) return null;

  const prev = await readRow(env.DB, phone, offer.key);
  let paid = false;
  if (offer.kind === "curso") {
    paid = !!(await kvGet(env.DB, coursePaidKvKey(offer.key.slice("curso:".length), phone)));
  }
  // A person's level stays (only a payment overrides it): skip the other reads.
  if (prev?.manual && !paid) {
    return { offer, level: prev.level, reasons: prev.reasons, changed: false, previous: prev.level, tag: null };
  }
  const booked = paid || offer.kind === "evento" ? null : await bookedAt(env.DB, phone);
  const decline = paid ? null : await getDeclineMarker(env.DB, phone);
  const verdict = decideInterest(messages, {
    paid,
    bookedAt: booked,
    declinedAt: decline?.ts ?? null,
    declinedText: decline?.text ?? null,
  });
  const change = interestChange(prev, offer, verdict);
  // Tags follow the level (services/tags.ts): the offer tag + one level tag.
  if (opts.write) await syncBotTags(env.DB, phone, offer.label, change.level, Math.floor(Date.now() / 1000));
  if (!change.write) {
    return { offer, level: change.level, reasons: prev?.reasons ?? [], changed: false, previous: prev?.level ?? null, tag: null };
  }
  if (opts.write) {
    await writeRow(env.DB, phone, offer, change, null, Math.floor(Date.now() / 1000));
    const tagIt = opts.tagCrm === "paid_offers" ? offer.kind !== "campana" : opts.tagCrm;
    // A tag that is already there is always taken off when the level drops.
    await moveCrmTag(env, phone, tagIt ? change.tagAdd : null, change.tagRemove);
  }
  return { offer, level: change.level, reasons: change.reasons, changed: true, previous: prev?.level ?? null, tag: change.tagAdd };
}

/**
 * Grade this phone's chat after an inbound and store the level when it rose.
 * Fully swallowed: a failure here must never reach the reply path.
 */
export async function refreshLeadInterest(env: Env, phone: string, now: number): Promise<GradeResult | null> {
  try {
    if (!(await switchOn(env.DB))) return null;
    return await gradePhone(env, phone, {
      limit: INTEREST_MESSAGES,
      since: now - INTEREST_WINDOW_SECONDS,
      now,
      write: true,
      // Live turns tag only courses and events: a tag for every booked lead of
      // every regular campaign would bury the CRM's Tags column. A plain
      // campaign gets its tags from the backfill route, when Evan asks.
      tagCrm: "paid_offers",
    });
  } catch (err) {
    if (!missingTable(err)) console.warn("[lead-interest] refresh failed", phone, String(err));
    return null;
  }
}

/** The page's paid signal: this phone paid for this offer. Fails soft. */
export async function markInterestPaid(env: Env, phone: string, offer: InterestOffer, now: number): Promise<void> {
  try {
    if (!(await switchOn(env.DB))) return;
    const prev = await readRow(env.DB, phone, offer.key);
    if (prev?.level === "pago") return;
    const change = levelChange(prev, offer, "pago", ["pagó en la página"]);
    await writeRow(env.DB, phone, offer, change, null, now);
    await syncBotTags(env.DB, phone, offer.label, "pago", now);
    await moveCrmTag(env, phone, change.tagAdd, change.tagRemove);
  } catch (err) {
    if (!missingTable(err)) console.warn("[lead-interest] paid mark failed", phone, String(err));
  }
}

export type ManualInterestResult =
  | { ok: true; interest: InterestRow[]; offers: InterestOffer[] }
  | { ok: false; error: "not_found" | "bad_offer" | "bad_level" | "migration_pending" };

/**
 * A person sets the level of one offer for this lead (panel), or puts it back
 * on automatic (`level: "auto"`: the manual row is dropped and the chat is
 * graded again). A manual level always moves the CRM tag, whatever the offer.
 */
export async function setInterestManual(
  env: Env,
  phone: string,
  input: { offerKey: unknown; level: unknown; by: string },
  now: number,
): Promise<ManualInterestResult> {
  const contact = await getContact(env.DB, phone);
  if (!contact) return { ok: false, error: "not_found" };
  if (input.level !== "auto" && !isInterestLevel(input.level)) return { ok: false, error: "bad_level" };
  try {
    const campaignName = contact.campaign_id !== null ? ((await getCampaign(env.DB, contact.campaign_id))?.name ?? null) : null;
    const rows = await readRows(env.DB, phone);
    const who = { campaignId: contact.campaign_id, campaignName, now };
    const offer = offerOptions(who, rows).find((o) => o.key === input.offerKey);
    if (!offer) return { ok: false, error: "bad_offer" };
    const prev = rows.find((r) => r.offerKey === offer.key) ?? null;
    if (input.level === "auto") {
      if (prev) {
        await env.DB.prepare(`DELETE FROM lead_interest WHERE phone = ?1 AND offer_key = ?2`).bind(phone, offer.key).run();
        await moveCrmTag(env, phone, null, levelChange(prev, offer, "bajo", []).tagRemove);
      }
      await gradePhone(env, phone, { limit: INTEREST_MESSAGES, since: now - INTEREST_WINDOW_SECONDS, now, write: true, tagCrm: "paid_offers" });
    } else {
      const change = levelChange(prev, offer, input.level, [manualReason(input.by)]);
      await writeRow(env.DB, phone, offer, change, input.by.trim() || "equipo", now);
      await moveCrmTag(env, phone, change.tagAdd, change.tagRemove);
    }
    const after = await readRows(env.DB, phone);
    return { ok: true, interest: after, offers: offerOptions(who, after) };
  } catch (err) {
    if (missingTable(err) || /no such column/i.test(String(err))) return { ok: false, error: "migration_pending" };
    throw err;
  }
}

async function readRows(db: D1Database, phone: string): Promise<InterestRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLS} FROM lead_interest WHERE phone = ?1 ORDER BY updated_at DESC`)
    .bind(phone)
    .all<DbRow>();
  return (results ?? []).map(toRow).filter((r): r is InterestRow => !!r);
}

/** Every offer this phone has a level for (chat header chips). Fails soft to []. */
export async function interestForPhone(db: D1Database, phone: string): Promise<InterestRow[]> {
  try {
    return await readRows(db, phone);
  } catch (err) {
    if (!missingTable(err)) console.warn("[lead-interest] read failed", phone, String(err));
    return [];
  }
}

export interface InterestListing {
  /** false ⇒ the table does not exist yet (migration pending). */
  ready: boolean;
  offers: ReturnType<typeof summarizeInterest>;
  leads: Array<InterestRow & { name: string | null; status: string | null }>;
}

/**
 * Counts per offer and level, plus the leads of one offer (optionally one
 * level), newest first. Both queries run on idx_lead_interest_offer.
 */
export async function listInterest(
  db: D1Database,
  filter: { offerKey?: string | null; level?: InterestLevel | null; limit?: number },
): Promise<InterestListing> {
  try {
    const counts = await db
      .prepare(`SELECT offer_key AS offerKey, MAX(offer_label) AS offerLabel, level, COUNT(*) AS n FROM lead_interest GROUP BY offer_key, level`)
      .all<{ offerKey: string; offerLabel: string; level: string; n: number }>();
    const offers = summarizeInterest(counts.results ?? []);
    if (!filter.offerKey) return { ready: true, offers, leads: [] };
    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? 200)), 1000);
    const sql = `SELECT li.phone, li.offer_key, li.offer_label, li.level, li.peak_level, li.manual, li.set_by, li.reasons, li.updated_at, c.name AS name, c.status AS status
       FROM lead_interest li LEFT JOIN contacts c ON c.phone = li.phone
       WHERE li.offer_key = ?1 ${filter.level ? "AND li.level = ?3" : ""}
       ORDER BY li.updated_at DESC LIMIT ?2`;
    const stmt = filter.level ? db.prepare(sql).bind(filter.offerKey, limit, filter.level) : db.prepare(sql).bind(filter.offerKey, limit);
    const { results } = await stmt.all<DbRow & { name: string | null; status: string | null }>();
    const leads = (results ?? []).flatMap((r) => {
      const row = toRow(r);
      return row ? [{ ...row, name: r.name, status: r.status }] : [];
    });
    return { ready: true, offers, leads };
  } catch (err) {
    if (missingTable(err)) return { ready: false, offers: [], leads: [] };
    throw err;
  }
}

export interface BackfillInput {
  campaignId: number;
  /** Phone to continue after (the previous page's `next`). */
  after?: string | null;
  limit?: number;
  /** true (default) ⇒ grade and report, write nothing. */
  dryRun?: boolean;
  /** Also add the «Interés alto / Pagó» tag in the CRM (only when not a dry run). */
  tagCrm?: boolean;
}

export interface BackfillResult {
  ok: boolean;
  error?: "migration_pending" | "campaign_not_found";
  dryRun: boolean;
  campaign?: string;
  graded: number;
  changed: number;
  counts: Record<InterestLevel, number>;
  /** The leads whose level is (or would be) written. */
  leads: Array<{ phone: string; offer: string; level: InterestLevel; previous: InterestLevel | null; reasons: string[] }>;
  /** Pass as `after` for the next page; null = done. */
  next: string | null;
}

/**
 * Grade the stored chats of one campaign's leads, a page at a time, in phone
 * order, one lead after another (never in parallel: D1 throttles a fan-out).
 */
export async function backfillInterest(env: Env, input: BackfillInput): Promise<BackfillResult> {
  const dryRun = input.dryRun !== false;
  const tagCrm = !dryRun && input.tagCrm === true;
  const cap = tagCrm ? BACKFILL_MAX_PAGE_TAGGING : BACKFILL_MAX_PAGE;
  const limit = Math.min(Math.max(1, Math.floor(input.limit ?? cap)), cap);
  const empty = { dryRun, graded: 0, changed: 0, counts: { bajo: 0, medio: 0, alto: 0, pago: 0 }, leads: [], next: null };
  const campaign = await getCampaign(env.DB, input.campaignId);
  if (!campaign) return { ok: false, error: "campaign_not_found", ...empty };
  try {
    await env.DB.prepare(`SELECT 1 FROM lead_interest LIMIT 1`).first();
  } catch (err) {
    if (missingTable(err)) return { ok: false, error: "migration_pending", ...empty };
    throw err;
  }
  const { results } = await env.DB.prepare(
    `SELECT phone FROM contacts WHERE campaign_id = ?1 AND phone > ?2 ORDER BY phone LIMIT ?3`,
  )
    .bind(input.campaignId, input.after ?? "", limit)
    .all<{ phone: string }>();
  const phones = (results ?? []).map((r) => r.phone);
  const out: BackfillResult = { ok: true, ...empty, campaign: campaign.name, counts: { ...empty.counts }, leads: [] };
  for (const phone of phones) {
    const g = await gradePhone(env, phone, { limit: BACKFILL_MESSAGES, write: !dryRun, tagCrm });
    if (!g) continue;
    out.graded++;
    out.counts[g.level]++;
    if (g.changed) {
      out.changed++;
      out.leads.push({ phone, offer: g.offer.label, level: g.level, previous: g.previous, reasons: g.reasons });
    }
  }
  out.next = phones.length === limit ? phones[phones.length - 1]! : null;
  return out;
}
