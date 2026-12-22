// I/O half of «💬 Esperando respuesta» (rules: services/unanswered.ts).
//
// D1 rows-read budget (free plan, 5M/day, three past outages): a computation
// is at most SIX set-based statements, each riding an existing index — never
// a scan of messages or contacts, and no per-row query fan-out:
//   1. contacts touched in the look-back (idx_contacts_updated: every inbound
//      bumps updated_at via touchLastInbound) whose last_inbound_at is in the
//      look-back, joined to their messages SINCE that inbound
//      (idx_messages_phone_ts) — usually the inbound plus our reply;
//   1b. the hand-off marker + «Ya lo atendí» stamp of each candidate (kv
//      primary-key IN query, ≤ 2 rows each): a live marker re-reads a chat the
//      bot answered last, because a promise is settled only by a person;
//   2. for chats not answered in (1), or with an unpaid promise: the last UNANSWERED_TAIL_LIMIT messages
//      (idx_messages_phone_ts, json_each of the phones);
//   3. newest approval + "any pending" per waiting phone (idx_pending_approvals_phone);
//   4. «Ya lo atendí» / «Sin responder» done markers + the priority facts
//      (decline stop, the approval's reason kind) — one kv primary-key IN
//      query, ≤ 3 rows per waiting chat;
//   5. bot_enabled (one kv row).
// The panel shares ONE kv-cached result for UNANSWERED_CACHE_TTL_SEC across
// every open browser; the cron reuses it when fresh and otherwise computes the
// same 7-day list and writes it back to the shared cache (2026-12-01: urgent
// chats repeat past 24 h and the twice-daily digest covers the whole list).

import type { Env } from "../types.js";
import { isBotEnabled, kvGet, kvSet, kvSetIfAbsent } from "../db/queries.js";
import { CLIENT } from "../client.gen.js";
import { handoffAckTexts } from "../pipeline/promo-button.js";
import { cdmxDateStr } from "../cron/time.js";
import { handoffKey, handoffLive, parseHandoffMarker, promiseDoneKey, type HandoffMarker } from "../pipeline/handoff.js";
import { declinedKey, parseDeclineMarker } from "../pipeline/decline.js";
import { reasonKindKey } from "./approvals.js";
import { classifyPriority } from "./unanswered-priority.js";
import {
  isInOwedList,
  digestItems,
  digestSlotAt,
  digestText,
  dueForReminder,
  holdingTexts,
  inReminderWindow,
  judgeTail,
  owedPromise,
  ownerAlertBatch,
  ownerAlertText,
  parseCache,
  reminderText,
  selectUnanswered,
  teamReminderBatch,
  unansweredAlertKey,
  unansweredDigestKey,
  unansweredDoneKey,
  unansweredPingKey,
  UNANSWERED_CACHE_KEY,
  UNANSWERED_CACHE_TTL_SEC,
  UNANSWERED_CANDIDATE_LIMIT,
  UNANSWERED_CRON_CACHE_TTL_SEC,
  UNANSWERED_MAX_AGE_SEC,
  UNANSWERED_TAIL_LIMIT,
  type CandidateFacts,
  type TailMsg,
  type UnansweredCache,
  type UnansweredItem,
  withOwedPromise,
} from "./unanswered.js";

interface ContactRow {
  phone: string;
  name: string | null;
  status: string | null;
  override_until: number | null;
  last_inbound_at: number;
  wamid: string | null;
  direction: string | null;
  body: string | null;
  ts: number | null;
  meta: string | null;
}

/** Promo hand-off acks: "en un momento te escribe alguien del equipo" = a promise. */
function promoAckSet(): Set<string> {
  return new Set(handoffAckTexts().map((t) => t.trim()));
}

function holdingSet(): Set<string> {
  const copy = (CLIENT as unknown as { copy?: Record<string, string | undefined> }).copy ?? {};
  // The student acknowledgement is a "someone will answer you" placeholder too.
  // So is a promo hand-off ack ("en un momento te escribe alguien del equipo").
  return holdingTexts([copy.studentAckEs, copy.studentAckEn, ...handoffAckTexts()]);
}

/** Pure grouping helper: rows (already newest first per phone) → phone → tail. */
function groupTails(rows: ReadonlyArray<{ phone: string } & Partial<TailMsg>>): Map<string, TailMsg[]> {
  const out = new Map<string, TailMsg[]>();
  for (const r of rows) {
    let list = out.get(r.phone);
    if (!list) {
      list = [];
      out.set(r.phone, list);
    }
    if (r.wamid && r.direction && typeof r.ts === "number") {
      list.push({ wamid: r.wamid, direction: r.direction, body: r.body ?? null, ts: r.ts, meta: r.meta ?? null });
    }
  }
  return out;
}

/** Computes the list from D1 (≤ 5 statements). `maxAgeSec` = look-back. */
export async function computeUnanswered(
  db: D1Database,
  now: number,
  maxAgeSec: number = UNANSWERED_MAX_AGE_SEC,
): Promise<UnansweredItem[]> {
  const since = now - maxAgeSec;
  const holding = holdingSet();

  // (1) candidates + their messages since the last inbound.
  const { results: rows } = await db
    .prepare(
      `SELECT c.phone AS phone, c.name AS name, c.status AS status,
              c.human_override_until AS override_until, c.last_inbound_at AS last_inbound_at,
              m.wamid AS wamid, m.direction AS direction, m.body AS body, m.ts AS ts, m.meta AS meta
       FROM (SELECT phone, name, status, human_override_until, last_inbound_at
             FROM contacts INDEXED BY idx_contacts_updated
             WHERE updated_at >= ?1 AND last_inbound_at >= ?1
               AND COALESCE(status, 'lead') <> 'opted_out'
             ORDER BY last_inbound_at DESC
             LIMIT ?2) c
       LEFT JOIN messages m INDEXED BY idx_messages_phone_ts
         ON m.phone = c.phone AND m.ts >= c.last_inbound_at
       ORDER BY c.last_inbound_at DESC, c.phone, m.ts DESC, m.rowid DESC`,
    )
    .bind(since, UNANSWERED_CANDIDATE_LIMIT)
    .all<ContactRow>();

  const contacts = new Map<string, ContactRow>();
  for (const r of rows ?? []) if (!contacts.has(r.phone)) contacts.set(r.phone, r);
  const firstTails = groupTails((rows ?? []) as Array<{ phone: string } & Partial<TailMsg>>);

  // (1b) unpaid promises (2026-12-21): the hand-off marker and the «Ya lo
  // atendí» stamp of every candidate — one kv primary-key IN query. A chat the
  // walk calls "answered" (the bot spoke after the lead) is re-read when its
  // marker is live: the bot's own goodbye must not settle a promise a person owes.
  const candidatePhones = [...firstTails.keys()];
  const promiseKv = new Map<string, string>();
  if (candidatePhones.length) {
    const { results: pk } = await db
      .prepare(`SELECT key, value FROM kv WHERE key IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(candidatePhones.flatMap((p) => [handoffKey(p), promiseDoneKey(p)])))
      .all<{ key: string; value: string }>();
    for (const r of pk ?? []) promiseKv.set(r.key, r.value);
  }
  const markerOf = (phone: string): HandoffMarker | null => parseHandoffMarker(promiseKv.get(handoffKey(phone)));
  const doneOf = (phone: string): number | null => {
    const raw = promiseKv.get(promiseDoneKey(phone));
    const n = raw ? Number(raw.split(":").pop()) : NaN;
    return Number.isFinite(n) ? n : null;
  };

  const unsure: string[] = [];
  for (const [phone, tail] of firstTails) {
    if (judgeTail(tail, holding).kind !== "answered") {
      unsure.push(phone);
      continue;
    }
    const mk = markerOf(phone);
    if (handoffLive(mk, now) && mk!.ts > (doneOf(phone) ?? 0)) unsure.push(phone);
  }
  if (!unsure.length) return [];

  // (2) longer tail for the chats (1) could not settle.
  const { results: tailRows } = await db
    .prepare(
      `SELECT m.phone AS phone, m.wamid AS wamid, m.direction AS direction, m.body AS body,
              m.ts AS ts, m.meta AS meta
       FROM json_each(?1) j
       JOIN messages m ON m.rowid IN (
         SELECT m2.rowid FROM messages m2 INDEXED BY idx_messages_phone_ts
         WHERE m2.phone = j.value
         ORDER BY m2.ts DESC, m2.rowid DESC
         LIMIT ?2)
       ORDER BY m.phone, m.ts DESC, m.rowid DESC`,
    )
    .bind(JSON.stringify(unsure), UNANSWERED_TAIL_LIMIT)
    .all<{ phone: string } & TailMsg>();
  const tails = groupTails(tailRows ?? []);

  const waiting = unsure
    .map((phone) => {
      const tail = tails.get(phone) ?? [];
      const promise = owedPromise({ tail, marker: markerOf(phone), doneTs: doneOf(phone), promoAcks: promoAckSet(), now });
      return { phone, verdict: withOwedPromise(judgeTail(tail, holding), tail, promise) };
    })
    .filter((w) => w.verdict.kind === "waiting");
  if (!waiting.length) return [];
  const phones = waiting.map((w) => w.phone);

  // (3) newest approval + pending flag per waiting phone.
  const { results: apprRows } = await db
    .prepare(
      `SELECT j.value AS phone, pa.id AS id, pa.status AS status, pa.created_at AS created_at,
              EXISTS(SELECT 1 FROM pending_approvals p3 INDEXED BY idx_pending_approvals_phone
                     WHERE p3.phone = j.value AND p3.status = 'pending') AS has_pending
       FROM json_each(?1) j
       LEFT JOIN pending_approvals pa ON pa.id = (
         SELECT MAX(p2.id) FROM pending_approvals p2 INDEXED BY idx_pending_approvals_phone
         WHERE p2.phone = j.value)`,
    )
    .bind(JSON.stringify(phones))
    .all<{ phone: string; id: number | null; status: string | null; created_at: number | null; has_pending: number }>();
  const appr = new Map((apprRows ?? []).map((a) => [a.phone, a]));

  // (4) «Ya lo atendí» markers for these inbounds + the priority facts.
  const keys: string[] = [];
  for (const w of waiting) {
    if (w.verdict.kind !== "waiting") continue;
    keys.push(unansweredDoneKey(w.phone, w.verdict.promise?.wamid ?? w.verdict.last.wamid), declinedKey(w.phone));
    const a = appr.get(w.phone);
    if (a && a.id !== null) keys.push(reasonKindKey(a.id));
  }
  const { results: kvRows } = await db
    .prepare(`SELECT key, value FROM kv WHERE key IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(keys))
    .all<{ key: string; value: string }>();
  const kvMap = new Map((kvRows ?? []).map((k) => [k.key, k.value]));
  const set = new Set(kvMap.keys());
  const promoAcks = promoAckSet();

  // (5)
  const botEnabled = await isBotEnabled(db);

  const facts: CandidateFacts[] = [];
  for (const w of waiting) {
    if (w.verdict.kind !== "waiting") continue;
    const c = contacts.get(w.phone)!;
    const a = appr.get(w.phone);
    const latest =
      a && a.id !== null && a.status !== null
        ? { id: a.id, status: a.status, createdAt: a.created_at ?? 0 }
        : null;
    // Dedupe vs «⏱ Sin responder» (owed-approvals.ts): the newest approval
    // for THIS silence expired ⇒ the chat is listed there (or someone already
    // tapped its «Ya lo atendí») — never twice.
    const inOwed = isInOwedList(latest, w.verdict.since, now);
    // Priority (unanswered-priority.ts): the walk's streak and placeholders,
    // the newest human message in the tail, the markers read in (4).
    const tail = tails.get(w.phone) ?? [];
    const human = tail.find((m) => m.direction === "out_human" || m.direction === "out_human_echo");
    const decl = parseDeclineMarker(kvMap.get(declinedKey(w.phone)));
    const complaintOnRecord =
      (decl?.source === "complaint" && now - decl.ts <= UNANSWERED_MAX_AGE_SEC) ||
      (!!latest && latest.createdAt >= w.verdict.since - 60 && kvMap.get(reasonKindKey(latest.id)) === "complaint");
    const priority = classifyPriority({
      inbound: w.verdict.streak ?? [w.verdict.last],
      placeholders: w.verdict.placeholders ?? [],
      lastHumanTs: human ? human.ts : null,
      status: c.status,
      handoff: markerOf(w.phone),
      complaintOnRecord,
      promoAcks,
      now,
    });
    facts.push({
      priority,
      phone: w.phone,
      name: c.name,
      status: c.status,
      overrideUntil: c.override_until,
      verdict: w.verdict,
      latestApproval: latest,
      hasPending: !!a?.has_pending,
      handled: set.has(unansweredDoneKey(w.phone, w.verdict.promise?.wamid ?? w.verdict.last.wamid)) || inOwed,
    });
  }
  return selectUnanswered(facts, { now, botEnabled, maxAgeSec });
}

/** The panel's list: shared kv cache (≤ UNANSWERED_CACHE_TTL_SEC old) or a fresh computation. */
export async function getUnansweredForPanel(db: D1Database, now: number): Promise<UnansweredCache> {
  const cached = parseCache(await kvGet(db, UNANSWERED_CACHE_KEY), now, UNANSWERED_CACHE_TTL_SEC, UNANSWERED_MAX_AGE_SEC);
  if (cached) return cached;
  const items = await computeUnanswered(db, now, UNANSWERED_MAX_AGE_SEC);
  const fresh: UnansweredCache = { at: now, maxAgeSec: UNANSWERED_MAX_AGE_SEC, items };
  await kvSet(db, UNANSWERED_CACHE_KEY, JSON.stringify(fresh));
  return fresh;
}

/** Count for the nav badge from the cache only (one kv row; null = unknown/stale). */
export async function cachedUnansweredCount(db: D1Database, now: number): Promise<number | null> {
  const c = parseCache(await kvGet(db, UNANSWERED_CACHE_KEY), now, 15 * 60, UNANSWERED_MAX_AGE_SEC);
  return c ? c.items.length : null;
}

/** «Ya lo atendí»: marker + drop the row from the shared cache right away. */
export async function markUnansweredDone(
  db: D1Database,
  phone: string,
  wamid: string,
  by: string,
  now: number,
): Promise<void> {
  await kvSet(db, unansweredDoneKey(phone, wamid), `${by}:${now}`);
  // Every promise made before this tap is settled too (services/unanswered.ts
  // owedPromise): a bot goodbye afterwards must not bring the row back.
  await kvSet(db, promiseDoneKey(phone), `${by}:${now}`);
  const raw = await kvGet(db, UNANSWERED_CACHE_KEY);
  if (!raw) return;
  try {
    const c = JSON.parse(raw) as UnansweredCache;
    if (!Array.isArray(c.items)) return;
    c.items = c.items.filter((it) => !(it.phone === phone && it.wamid === wamid));
    await kvSet(db, UNANSWERED_CACHE_KEY, JSON.stringify(c));
  } catch {
    /* garbled cache: the next read recomputes */
  }
}

export interface ReminderDeps {
  postTask(text: string): Promise<void>;
  /** #evan-alerts (owner). Absent ⇒ no owner alerts / digest copy there. */
  postAlert?(text: string): Promise<void>;
  panelUrl: string;
  chatUrl(phone: string): string | null;
}

/** The cron's list: the shared cache when fresh enough, else the 7-day computation written back to it. */
async function listForCron(db: D1Database, now: number): Promise<UnansweredItem[]> {
  const cached = parseCache(await kvGet(db, UNANSWERED_CACHE_KEY), now, UNANSWERED_CRON_CACHE_TTL_SEC, UNANSWERED_MAX_AGE_SEC);
  if (cached) return cached.items;
  const items = await computeUnanswered(db, now, UNANSWERED_MAX_AGE_SEC);
  const fresh: UnansweredCache = { at: now, maxAgeSec: UNANSWERED_MAX_AGE_SEC, items };
  await kvSet(db, UNANSWERED_CACHE_KEY, JSON.stringify(fresh));
  return items;
}

async function readMarkers(db: D1Database, keys: string[]): Promise<Map<string, number>> {
  if (!keys.length) return new Map();
  const { results } = await db
    .prepare(`SELECT key, value FROM kv WHERE key IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(keys))
    .all<{ key: string; value: string }>();
  const out = new Map<string, number>();
  for (const r of results ?? []) {
    const n = Number(r.value);
    // Pre-2026-12-01 ping markers hold the epoch too; garbage = "long ago".
    out.set(r.key, Number.isFinite(n) ? n : 0);
  }
  return out;
}

async function writeMarkers(db: D1Database, keys: string[], now: number): Promise<void> {
  if (!keys.length) return;
  await db
    .prepare(`INSERT OR REPLACE INTO kv(key, value) SELECT value, ?2 FROM json_each(?1)`)
    .bind(JSON.stringify(keys), String(now))
    .run();
}

/**
 * Cron, inside 08:00–21:30 CDMX, one pass over the shared list:
 *  1. #wa-leads: ONE aggregated message listing chats that crossed 60 min —
 *     normal chats once per message (kv unansweredPingKey), dinero / queja /
 *     promesa again every 2 h until answered or «Ya lo atendí»;
 *  2. #evan-alerts: ONE line listing the dinero / queja / promesa chats that
 *     waited ≥ 30 min, repeated every 2 h (kv unansweredAlertKey per silence);
 *  3. twice a day (slot opening 08:05 and 15:00), ONE digest of every chat
 *     that waited > 4 staffed hours, to #evan-alerts AND #wa-leads (owner
 *     request 2026-12-01); kv unansweredDigestKey per day + slot is claimed
 *     before posting so no tick can double-post; nothing when the list is empty.
 * Markers are written AFTER a post (a failed post retries next tick), except
 * the digest's claim. No @here anywhere. Returns how many chats #wa-leads listed.
 */
export async function runUnansweredReminder(env: Env, deps: ReminderDeps, now: number): Promise<number> {
  if (!inReminderWindow(now)) return 0;
  const db = env.DB;
  const items = await listForCron(db, now);
  const links = { panel: deps.panelUrl, chat: deps.chatUrl };

  const due = dueForReminder(items, now);
  const urgent = items.filter((it) => it.priority === "dinero" || it.priority === "queja" || it.priority === "promesa");
  const pingKeys = due.map((it) => unansweredPingKey(it.phone, it.wamid));
  const alertKeys = deps.postAlert ? urgent.map((it) => unansweredAlertKey(it.phone, it.since)) : [];
  const slot = digestSlotAt(now);
  const digestKey = slot ? unansweredDigestKey(cdmxDateStr(now), slot) : null;
  const markers = await readMarkers(db, [...pingKeys, ...alertKeys, ...(digestKey ? [digestKey] : [])]);

  let listed = 0;
  const team = teamReminderBatch(items, now, markers);
  if (team.length) {
    await deps.postTask(reminderText(team, now, links));
    await writeMarkers(db, team.map((it) => unansweredPingKey(it.phone, it.wamid)), now);
    listed = team.length;
  }

  if (deps.postAlert) {
    const owner = ownerAlertBatch(items, now, markers);
    if (owner.length) {
      await deps.postAlert(ownerAlertText(owner, now, links));
      await writeMarkers(db, owner.map((it) => unansweredAlertKey(it.phone, it.since)), now);
    }
  }

  if (digestKey && !markers.has(digestKey) && (await kvSetIfAbsent(db, digestKey, String(now)))) {
    const digest = digestItems(items, now);
    if (digest.length) {
      const text = digestText(digest, now, links);
      if (deps.postAlert) await deps.postAlert(text);
      await deps.postTask(text);
    }
  }
  return listed;
}
