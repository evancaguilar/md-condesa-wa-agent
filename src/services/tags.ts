// Contact tags — 2026-12-16.
//
// Why: the interest level shipped on 2026-12-15 could be seen on a chat but not
// SEARCHED, and it was one fixed thing per offer. Evan: "instead of interés,
// tags/labels; one person can have multiple; search by individual tags or
// combos". So the user-facing thing is now a plain tag on the contact:
//   - the bot puts them on from what it already grades (services/
//     lead-interest.ts): the OFFER («Curso de Invierno», «Seminario con Yazmin
//     Jauregui», the campaign name) and the LEVEL («Interés alto», «Interés
//     medio», «Pagó»; «bajo» gets no level tag, it would be on everyone);
//   - a person adds or removes any tag in the chat, including new ones;
//   - the Chats list filters by one tag or several (all of them must be on the
//     contact), and the search box matches tag names too.
// Rules between the bot and people (pure, below):
//   - a level tag a person put on stays: the bot does not move the level tags
//     of that contact (only a payment does: «Pagó» replaces them);
//   - a tag a person took off is remembered (a tombstone row) and the bot does
//     not put it back; a person can.
//   - one level tag at a time.
// The I/O is services/tags-db.ts; table `contact_tags` is created by the worker.

import type { InterestLevel } from "./lead-interest.js";

export const MAX_TAG_LENGTH = 40;
/** A filter combines at most this many tags. */
export const MAX_FILTER_TAGS = 6;

/** Pure. A tag as shown: trimmed, single spaces, no commas / quotes, capped. "" = not a tag. */
export function cleanTag(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[,"«»<>\n\r\t]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TAG_LENGTH)
    .trim();
}

/** Pure. The key two spellings of one tag share: lowercase, no accents ("Interés Alto" = "interes alto"). */
export function tagKey(raw: unknown): string {
  return cleanTag(raw)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/** The level tags. «bajo» has none. */
export const LEVEL_TAG: Record<InterestLevel, string | null> = {
  bajo: null,
  medio: "Interés medio",
  alto: "Interés alto",
  pago: "Pagó",
};
const LEVEL_KEYS: ReadonlySet<string> = new Set(
  Object.values(LEVEL_TAG)
    .filter((t): t is string => !!t)
    .map(tagKey),
);
const PAID_KEY = tagKey(LEVEL_TAG.pago);

/** Pure. Is this one of the level tags (one at a time per contact)? */
export function isLevelTag(raw: unknown): boolean {
  return LEVEL_KEYS.has(tagKey(raw));
}

/** A stored tag row. */
export interface TagRow {
  key: string;
  tag: string;
  source: "bot" | "manual";
  setBy: string | null;
  /** A person took it off: kept so the bot does not put it back. */
  removed: boolean;
}

export interface TagPlan {
  /** Tags to put on (label as shown). */
  add: string[];
  /** Keys to delete. */
  remove: string[];
}

/**
 * Pure. What the BOT does to a contact's tags after grading: the offer tag on,
 * and the level tag moved to the graded level — within the rules in the header.
 */
export function botTagPlan(rows: readonly TagRow[], offerLabel: string, level: InterestLevel): TagPlan {
  const by = new Map(rows.map((r) => [r.key, r]));
  const add: string[] = [];
  const remove: string[] = [];
  const offer = cleanTag(offerLabel);
  if (offer && !by.has(tagKey(offer))) add.push(offer);

  const want = LEVEL_TAG[level];
  const wantKey = want ? tagKey(want) : null;
  const pinned = rows.some((r) => LEVEL_KEYS.has(r.key) && r.source === "manual" && !r.removed);
  if (pinned && wantKey !== PAID_KEY) return { add, remove };
  for (const r of rows) {
    // Other level tags come off (a tombstone stays: it is a person's "no").
    if (LEVEL_KEYS.has(r.key) && r.key !== wantKey && !r.removed) remove.push(r.key);
  }
  if (want && wantKey) {
    const cur = by.get(wantKey);
    // «Pagó» is a fact: it goes on even over a tombstone.
    if (!cur || (cur.removed && wantKey === PAID_KEY)) add.push(want);
  }
  return { add, remove };
}

export type ManualTagChange =
  | { ok: true; upsert: string | null; remove: string[]; tombstone: string | null }
  | { ok: false; error: "bad_tag" };

/** Pure. A person puts a tag on: a level tag replaces the other level tags. */
export function manualAdd(rows: readonly TagRow[], raw: unknown): ManualTagChange {
  const tag = cleanTag(raw);
  const key = tagKey(tag);
  if (!key) return { ok: false, error: "bad_tag" };
  const remove = LEVEL_KEYS.has(key) ? rows.filter((r) => LEVEL_KEYS.has(r.key) && r.key !== key).map((r) => r.key) : [];
  return { ok: true, upsert: tag, remove, tombstone: null };
}

/** Pure. A person takes a tag off: the bot's own tag leaves a tombstone, a person's is deleted. */
export function manualRemove(rows: readonly TagRow[], raw: unknown): ManualTagChange {
  const key = tagKey(raw);
  if (!key) return { ok: false, error: "bad_tag" };
  const cur = rows.find((r) => r.key === key);
  if (!cur || cur.removed) return { ok: true, upsert: null, remove: [], tombstone: null };
  return cur.source === "bot"
    ? { ok: true, upsert: null, remove: [], tombstone: key }
    : { ok: true, upsert: null, remove: [key], tombstone: null };
}

/** Pure. "interés alto, Curso de Invierno" → distinct keys, capped. */
export function parseTagFilter(raw: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const k = tagKey(part);
    if (k && !out.includes(k)) out.push(k);
    if (out.length >= MAX_FILTER_TAGS) break;
  }
  return out;
}

/** Pure. The tags shown for a contact: live ones, level tag first, then A–Z. */
export function shownTags(rows: readonly TagRow[]): string[] {
  return rows
    .filter((r) => !r.removed)
    .sort((a, b) => Number(LEVEL_KEYS.has(b.key)) - Number(LEVEL_KEYS.has(a.key)) || a.key.localeCompare(b.key))
    .map((r) => r.tag);
}
