// Contact tags — the I/O around services/tags.ts.
//
// Table `contact_tags` (one row per phone + tag key) is created BY THE WORKER
// the first time it is needed (kv guard + per-isolate memo, like
// db/indexes.ts), and mirrored in src/db/schema.sql. The interest levels
// stored before tags existed are carried over once, from the panel's tag list.
// Every function fails soft: reads return nothing, bot writes are skipped.

import { kvGet, kvSet } from "../db/queries.js";
import type { InterestLevel } from "./lead-interest.js";
import { isInterestLevel } from "./lead-interest.js";
import { botTagPlan, cleanTag, manualAdd, manualRemove, shownTags, tagKey, type TagRow } from "./tags.js";

export const TAGS_MIGRATION_KEY = "migr_contact_tags_2026_12_16";

export const TAGS_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS contact_tags(
     phone TEXT NOT NULL,
     tag_key TEXT NOT NULL,
     tag TEXT NOT NULL,
     source TEXT NOT NULL DEFAULT 'bot',
     set_by TEXT,
     removed INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (phone, tag_key)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_contact_tags_key ON contact_tags(tag_key, removed, phone)`,
];

let ensuredInIsolate = false;
let carriedInIsolate = false;

/** Test hook: forget the per-isolate memos. */
export function resetTagsMemoForTests(): void {
  ensuredInIsolate = false;
  carriedInIsolate = false;
}

/**
 * Creates the table + index unless the kv guard says they exist: at most four
 * statements, so it is safe inside an inbound turn (D1 allows few queries per
 * invocation). Never throws: false = not ready, the next caller retries.
 */
export async function ensureTags(db: D1Database): Promise<boolean> {
  if (ensuredInIsolate) return true;
  try {
    if (!(await kvGet(db, TAGS_MIGRATION_KEY))) {
      for (const sql of TAGS_SQL) await db.prepare(sql).run();
      await kvSet(db, TAGS_MIGRATION_KEY, "1");
    }
    ensuredInIsolate = true;
    return true;
  } catch (err) {
    console.warn("[tags] ensure failed", String(err));
    return false;
  }
}

export const TAGS_CARRY_KEY = "migr_contact_tags_carry_2026_12_16";
/** Rows per INSERT (8 binds each: D1 allows 100 per statement). */
const CARRY_ROWS_PER_INSERT = 12;
const CARRY_MAX_INTEREST_ROWS = 400;

/**
 * One-time: the interest levels stored before tags existed (lead_interest,
 * 2026-12-15) become tags: every row its offer tag, the newest row per phone
 * its level tag. Called from the panel's tag list only (a light request), in
 * a few multi-row inserts; rows that already exist are left as they are.
 * Never throws.
 */
export async function carryInterestIntoTags(db: D1Database): Promise<void> {
  if (carriedInIsolate) return;
  try {
    if (!(await ensureTags(db))) return;
    if (await kvGet(db, TAGS_CARRY_KEY)) {
      carriedInIsolate = true;
      return;
    }
    let rows: Array<{ phone: string; offer_label: string; level: string }> = [];
    try {
      const r = await db
        .prepare(`SELECT phone, offer_label, level FROM lead_interest ORDER BY updated_at DESC LIMIT ${CARRY_MAX_INTEREST_ROWS}`)
        .all<{ phone: string; offer_label: string; level: string }>();
      rows = r.results ?? [];
    } catch {
      rows = []; // no lead_interest table on this install: nothing to carry over
    }
    const now = Math.floor(Date.now() / 1000);
    const seen = new Map<string, TagRow[]>();
    const values: Array<[string, string, string]> = [];
    for (const r of rows) {
      if (!isInterestLevel(r.level)) continue;
      const have = seen.get(r.phone) ?? [];
      // Newest row first: it decides the level tag; older rows only add their offer.
      const plan = botTagPlan(have, r.offer_label, have.length === 0 ? r.level : "bajo");
      for (const tag of plan.add) {
        if (have.some((h) => h.key === tagKey(tag))) continue;
        have.push({ key: tagKey(tag), tag, source: "bot", setBy: null, removed: false });
        values.push([r.phone, tagKey(tag), cleanTag(tag)]);
      }
      seen.set(r.phone, have);
    }
    for (let i = 0; i < values.length; i += CARRY_ROWS_PER_INSERT) {
      const chunk = values.slice(i, i + CARRY_ROWS_PER_INSERT);
      const marks = chunk.map((_, j) => `(?${j * 3 + 1}, ?${j * 3 + 2}, ?${j * 3 + 3}, 'bot', NULL, 0, ${now}, ${now})`).join(", ");
      await db
        .prepare(
          `INSERT OR IGNORE INTO contact_tags(phone, tag_key, tag, source, set_by, removed, created_at, updated_at) VALUES ${marks}`,
        )
        .bind(...chunk.flat())
        .run();
    }
    await kvSet(db, TAGS_CARRY_KEY, "1");
    carriedInIsolate = true;
  } catch (err) {
    console.warn("[tags] carry-over failed", String(err));
  }
}

function insertStmt(db: D1Database, phone: string, tag: string, source: "bot" | "manual", by: string | null, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO contact_tags(phone, tag_key, tag, source, set_by, removed, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)
       ON CONFLICT(phone, tag_key) DO UPDATE SET
         tag = excluded.tag, source = excluded.source, set_by = excluded.set_by, removed = 0, updated_at = excluded.updated_at`,
    )
    .bind(phone, tagKey(tag), cleanTag(tag), source, by, now);
}

interface DbTag {
  phone: string;
  tag_key: string;
  tag: string;
  source: string;
  set_by: string | null;
  removed: number;
}

const toRow = (r: DbTag): TagRow => ({
  key: r.tag_key,
  tag: r.tag,
  source: r.source === "manual" ? "manual" : "bot",
  setBy: r.set_by,
  removed: r.removed === 1,
});

async function rowsFor(db: D1Database, phone: string): Promise<TagRow[]> {
  const { results } = await db
    .prepare(`SELECT phone, tag_key, tag, source, set_by, removed FROM contact_tags WHERE phone = ?1`)
    .bind(phone)
    .all<DbTag>();
  return (results ?? []).map(toRow);
}

/** The tags shown on one chat. Fails soft to []. */
export async function tagsForPhone(db: D1Database, phone: string): Promise<string[]> {
  try {
    return shownTags(await rowsFor(db, phone));
  } catch {
    return [];
  }
}

export const TAGS_PROBE_CHUNK = 90;

/** The tags of a page of chats: one primary-key IN probe per 90 phones. Fails soft to empty. */
export async function tagsForPhones(db: D1Database, phones: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (phones.length === 0) return out;
  try {
    const by = new Map<string, TagRow[]>();
    for (let i = 0; i < phones.length; i += TAGS_PROBE_CHUNK) {
      const chunk = phones.slice(i, i + TAGS_PROBE_CHUNK);
      const marks = chunk.map((_, j) => `?${j + 1}`).join(", ");
      const { results } = await db
        .prepare(`SELECT phone, tag_key, tag, source, set_by, removed FROM contact_tags WHERE phone IN (${marks}) AND removed = 0`)
        .bind(...chunk)
        .all<DbTag>();
      for (const r of results ?? []) by.set(r.phone, [...(by.get(r.phone) ?? []), toRow(r)]);
    }
    for (const [phone, rows] of by) out.set(phone, shownTags(rows));
  } catch {
    /* table not there yet: no chips */
  }
  return out;
}

/** Every tag in use with how many contacts carry it (the filter and the editor's suggestions). */
export async function listTags(db: D1Database): Promise<Array<{ tag: string; n: number }>> {
  try {
    const { results } = await db
      .prepare(`SELECT MAX(tag) AS tag, COUNT(*) AS n FROM contact_tags WHERE removed = 0 GROUP BY tag_key ORDER BY n DESC LIMIT 200`)
      .all<{ tag: string; n: number }>();
    return results ?? [];
  } catch {
    return [];
  }
}

/** The bot's tags after grading (services/lead-interest-db.ts). Never throws. */
export async function syncBotTags(db: D1Database, phone: string, offerLabel: string, level: InterestLevel, now: number): Promise<void> {
  try {
    await ensureTags(db);
    const plan = botTagPlan(await rowsFor(db, phone), offerLabel, level);
    const stmts: D1PreparedStatement[] = [];
    for (const key of plan.remove) stmts.push(db.prepare(`DELETE FROM contact_tags WHERE phone = ?1 AND tag_key = ?2`).bind(phone, key));
    for (const tag of plan.add) stmts.push(insertStmt(db, phone, tag, "bot", null, now));
    for (const stmt of stmts) await stmt.run();
  } catch (err) {
    console.warn("[tags] bot sync failed", phone, String(err));
  }
}

export type TagEditResult = { ok: true; tags: string[] } | { ok: false; error: "bad_tag" };

/** A person adds and / or removes a tag on one chat (panel). */
export async function editTags(
  db: D1Database,
  phone: string,
  input: { add?: unknown; remove?: unknown; by: string },
  now: number,
): Promise<TagEditResult> {
  await ensureTags(db);
  const by = input.by.trim() || "equipo";
  for (const [kind, raw] of [["remove", input.remove], ["add", input.add]] as const) {
    if (raw === undefined || raw === null || raw === "") continue;
    const rows = await rowsFor(db, phone);
    const change = kind === "add" ? manualAdd(rows, raw) : manualRemove(rows, raw);
    if (!change.ok) return { ok: false, error: change.error };
    const stmts: D1PreparedStatement[] = [];
    for (const key of change.remove) stmts.push(db.prepare(`DELETE FROM contact_tags WHERE phone = ?1 AND tag_key = ?2`).bind(phone, key));
    if (change.tombstone) {
      stmts.push(
        db.prepare(`UPDATE contact_tags SET removed = 1, set_by = ?3, updated_at = ?4 WHERE phone = ?1 AND tag_key = ?2`).bind(phone, change.tombstone, by, now),
      );
    }
    if (change.upsert) stmts.push(insertStmt(db, phone, change.upsert, "manual", by, now));
    for (const stmt of stmts) await stmt.run();
  }
  return { ok: true, tags: shownTags(await rowsFor(db, phone)) };
}
