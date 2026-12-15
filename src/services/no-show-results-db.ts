// D1 loader for the no-show chain report (no-show-results.ts is the pure half).
//
// D1 BUDGET (free plan: 5M rows read/day). Every statement below is indexed,
// time-bounded, LIMITed and run SEQUENTIALLY; per-lead lookups are batched
// `IN (…)` over ≤ CHUNK phones so a 90-day report costs a few dozen queries,
// not thousands. Per-statement index + worst case: see QUERY_BUDGET (also
// returned by the route) and the report in the commit message.

import type { Contact, Env } from "../types.js";
import { bandForContact } from "../cron/nudges.js";
import { chainVariant, decodeChainNote } from "../cron/post-trial.js";
import { cdmxDateStr, cdmxToEpoch, cdmxParts, DAY } from "../cron/time.js";
import {
  CHAIN_KINDS,
  stepOfKind,
  summarizeNoShowChain,
  type LeadChain,
  type LeadMsg,
  type NoShowChainSummary,
  type OpsReason,
  type Step,
  type StepRow,
  type Variant,
} from "./no-show-results.js";

/** Phones per batched statement (D1 allows 100 bound parameters). */
export const CHUNK = 60;
/** Chains analysed per report; over this the newest are kept and `truncated` is set. */
export const MAX_CHAINS = 800;
/** Rows per followups query (per kind). */
export const FOLLOWUP_LIMIT = 3000;
/** Rows per messages chunk query. */
export const MESSAGES_LIMIT = 6000;
export const BOOKING_LIMIT = 1500;
export const OPS_LIMIT = 3000;
const BOOKING_KINDS_SQL = `'trial_confirm','day_before','same_day'`;
const STATUSES_SQL = `'scheduled','sending','sent','cancelled','skipped_optout'`;

export const QUERY_BUDGET = [
  {
    name: "chain rows (×4 kinds)",
    sql: "followups WHERE kind=? AND status IN(…) AND due_at in window ORDER BY due_at LIMIT 3000",
    index: "idx_followups_kind_status_due(kind,status,due_at)",
    worstRows: `${FOLLOWUP_LIMIT} per kind (≈ armed rows in the window; ~40/day for hoy)`,
  },
  {
    name: "ops_log reasons",
    sql: "ops_log WHERE kind='post_trial' AND ts in window ORDER BY ts LIMIT 3000",
    index: "idx_ops_log_kind_ts(kind,ts)",
    worstRows: `${OPS_LIMIT} (30-day retention)`,
  },
  {
    name: "contacts (per 60 phones)",
    sql: "contacts WHERE phone IN(…)",
    index: "PRIMARY KEY(phone)",
    worstRows: `${CHUNK} per statement`,
  },
  {
    name: "messages (per 60 phones)",
    sql: "messages WHERE phone IN(…) AND ts in range ORDER BY phone,ts LIMIT 6000",
    index: "idx_messages_phone_ts(phone,ts)",
    worstRows: `${MESSAGES_LIMIT} per statement`,
  },
  {
    name: "booking rows (per 60 phones)",
    sql: "followups WHERE phone IN(…) AND kind IN(3 booking kinds) AND created_at>? LIMIT 1500",
    index: "UNIQUE autoindex followups(phone,kind,airtable_record_id)",
    worstRows: `${BOOKING_LIMIT} per statement (that phone's booking rows only)`,
  },
  {
    name: "result markers (per 60 keys)",
    sql: "kv WHERE key IN('resultado:…')",
    index: "PRIMARY KEY(key)",
    worstRows: `${CHUNK} per statement`,
  },
] as const;

// ---- pure helpers (exported for tests) ----

/**
 * Pure. An ops_log post_trial row → the skip reason it records, or null.
 * Held-for-no-mark notes carry meta.held=true; the staff-pause note starts
 * "⏸️" and carries {phone, followupKind}.
 */
export function opsReasonOf(
  message: string,
  metaJson: string | null,
): { phone: string; step: Step; reason: OpsReason } | null {
  if (!metaJson) return null;
  let meta: { phone?: unknown; followupKind?: unknown; held?: unknown; skip?: unknown };
  try {
    meta = JSON.parse(metaJson) as typeof meta;
  } catch {
    return null;
  }
  if (typeof meta.phone !== "string" || typeof meta.followupKind !== "string") return null;
  const step = stepOfKind(meta.followupKind);
  if (!step) return null;
  if (meta.held === true) return { phone: meta.phone, step, reason: "held_no_mark" };
  // Recorded by cron/post-trial.ts skipNote since 2026-12-03.
  if (typeof meta.skip === "string" && /^[a-z_]{3,40}$/.test(meta.skip)) return { phone: meta.phone, step, reason: meta.skip };
  if (message.trimStart().startsWith("⏸️")) return { phone: meta.phone, step, reason: "staff_pause" };
  return null;
}

/** Pure. kv `resultado:<rec>` value → the rebooked class's result. */
export function resultOfMarker(v: string | null | undefined): "attended" | "enrolled" | "no_show" | "unmarked" {
  const base = (v ?? "").split("+")[0];
  return base === "attended" || base === "enrolled" || base === "no_show" ? base : "unmarked";
}

interface RawChainRow {
  phone: string;
  kind: string;
  due_at: number;
  status: string;
  note: string | null;
}

/** Offsets (seconds after the trial) bounding each kind's due_at. */
const DUE_OFFSET: Record<string, [number, number]> = {
  no_show_hoy: [0, DAY],
  no_show_d2: [2 * DAY, 3 * DAY],
  no_show_d3: [3 * DAY, 4 * DAY],
  no_show_d7: [7 * DAY, 8 * DAY],
};

/** Pure. Trial epoch of a chain row: the note, else estimated from due_at. */
export function trialOfRow(r: Pick<RawChainRow, "kind" | "due_at" | "note">): number {
  const t = decodeChainNote(r.note).trial;
  if (t !== null) return t;
  const off = DUE_OFFSET[r.kind]?.[0] ?? 0;
  // d2 / d7 fire at 11:00 of the trial date + N days; hoy at class + 2 h.
  return r.kind === "no_show_hoy" ? r.due_at - 2 * 3600 : r.due_at - off;
}

/** Pure. Group raw rows into chains keyed phone + CDMX trial date, newest first. */
export function groupChains(
  rows: RawChainRow[],
  from: number,
  to: number,
): { phone: string; trialAt: number; rows: StepRow[] }[] {
  const by = new Map<string, { phone: string; trialAt: number; rows: StepRow[] }>();
  for (const r of rows) {
    const step = stepOfKind(r.kind);
    if (!step) continue;
    const trialAt = trialOfRow(r);
    if (trialAt < from || trialAt >= to) continue;
    const key = `${r.phone}|${cdmxDateStr(trialAt)}`;
    let c = by.get(key);
    if (!c) by.set(key, (c = { phone: r.phone, trialAt, rows: [] }));
    if (decodeChainNote(r.note).trial !== null) c.trialAt = trialOfRow(r); // exact beats estimated
    c.rows.push({ step, status: r.status, dueAt: r.due_at });
  }
  return [...by.values()].sort((a, b) => b.trialAt - a.trialAt);
}

/** [today 00:00 CDMX − days, today 00:00 CDMX): whole CDMX days, today excluded. */
export function windowForDays(days: number, now: number): { from: number; to: number } {
  const p = cdmxParts(now);
  const to = cdmxToEpoch(p.year, p.month, p.day, 0, 0, 0);
  return { from: to - days * DAY, to };
}

export function clampDays(raw: string | null | undefined, dflt = 30, max = 90): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return dflt;
  return Math.min(max, Math.floor(n));
}

const placeholders = (n: number, start = 1): string => Array.from({ length: n }, (_, i) => `?${start + i}`).join(",");

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

// ---- loader ----

export interface NoShowReport extends NoShowChainSummary {
  days: number;
  truncated: boolean;
  chainsAnalysed: number;
  budget: typeof QUERY_BUDGET;
}

export async function loadNoShowChainSummary(
  env: Env,
  o: { days?: number; now?: number } = {},
): Promise<NoShowReport> {
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const days = o.days ?? 30;
  const { from, to } = windowForDays(days, now);
  const db = env.DB;

  // 1. chain rows, one indexed statement per kind (sequential).
  const raw: RawChainRow[] = [];
  for (const kind of CHAIN_KINDS) {
    const [lo, hi] = DUE_OFFSET[kind] as [number, number];
    const { results } = await db
      .prepare(
        `SELECT phone, kind, due_at, status, note FROM followups
         WHERE kind = ?1 AND status IN (${STATUSES_SQL}) AND due_at >= ?2 AND due_at < ?3
         ORDER BY due_at LIMIT ?4`,
      )
      .bind(kind, from + lo, to + hi, FOLLOWUP_LIMIT)
      .all<RawChainRow>();
    raw.push(...results);
  }
  let chains = groupChains(raw, from, to);
  const truncated = chains.length > MAX_CHAINS;
  if (truncated) chains = chains.slice(0, MAX_CHAINS);
  if (!chains.length) {
    return { ...summarizeNoShowChain([], { from, to, now, resultsAvailable: true }), days, truncated: false, chainsAnalysed: 0, budget: QUERY_BUDGET };
  }

  // 2. ops_log reasons (fails soft: pre-migration / retention).
  const opsRows: { phone: string; step: Step; reason: OpsReason; ts: number }[] = [];
  try {
    const { results } = await db
      .prepare(`SELECT ts, message, meta FROM ops_log WHERE kind = 'post_trial' AND ts >= ?1 AND ts < ?2 ORDER BY ts LIMIT ?3`)
      .bind(from, now + 1, OPS_LIMIT)
      .all<{ ts: number; message: string; meta: string | null }>();
    for (const r of results) {
      const x = opsReasonOf(r.message, r.meta);
      if (x) opsRows.push({ ...x, ts: r.ts });
    }
  } catch (err) {
    console.warn(`[no-show-results] ops_log unavailable: ${String(err)}`);
  }

  const phones = [...new Set(chains.map((c) => c.phone))];
  const minTrial = Math.min(...chains.map((c) => c.trialAt));
  const maxTrial = Math.max(...chains.map((c) => c.trialAt));
  const msgFrom = minTrial - 2 * DAY;
  const msgTo = Math.min(now, maxTrial + 16 * DAY) + 1;

  const variantOf = new Map<string, Variant>();
  const studentOf = new Map<string, boolean>();
  const msgsOf = new Map<string, LeadMsg[]>();
  const bookingsOf = new Map<string, { created_at: number; rec: string }[]>();

  for (const part of chunks(phones, CHUNK)) {
    // 3. contacts (PK)
    const contacts = await db
      .prepare(`SELECT * FROM contacts WHERE phone IN (${placeholders(part.length)})`)
      .bind(...part)
      .all<Contact>();
    for (const c of contacts.results) {
      const program = chainVariant(bandForContact(c, null));
      variantOf.set(c.phone, program === "adults" ? "adult" : program);
      studentOf.set(c.phone, c.status === "student");
    }
    // 4. messages (idx_messages_phone_ts)
    const msgs = await db
      .prepare(
        `SELECT phone, direction, ts, substr(body, 1, 48) AS body FROM messages
         WHERE phone IN (${placeholders(part.length)}) AND ts >= ?${part.length + 1} AND ts < ?${part.length + 2}
         ORDER BY phone, ts LIMIT ?${part.length + 3}`,
      )
      .bind(...part, msgFrom, msgTo, MESSAGES_LIMIT)
      .all<{ phone: string; direction: string; ts: number; body: string | null }>();
    for (const m of msgs.results) {
      const list = msgsOf.get(m.phone) ?? [];
      list.push({ ts: m.ts, direction: m.direction, body: m.body ?? "" });
      msgsOf.set(m.phone, list);
    }
    // 5. booking rows (unique autoindex on phone, kind)
    const bk = await db
      .prepare(
        `SELECT phone, created_at, airtable_record_id AS rec FROM followups
         WHERE phone IN (${placeholders(part.length)}) AND kind IN (${BOOKING_KINDS_SQL}) AND created_at > ?${part.length + 1}
         ORDER BY created_at LIMIT ?${part.length + 2}`,
      )
      .bind(...part, minTrial, BOOKING_LIMIT)
      .all<{ phone: string; created_at: number; rec: string | null }>();
    for (const b of bk.results) {
      const list = bookingsOf.get(b.phone) ?? [];
      list.push({ created_at: b.created_at, rec: (b.rec ?? "").split("#")[0] ?? "" });
      bookingsOf.set(b.phone, list);
    }
  }

  // 6. the rebooked class's result marker (kv PK), only for chains that rebooked.
  type LeadKey = string;
  const rebookOf = new Map<LeadKey, { at: number; rec: string }>();
  const keyOf = (c: { phone: string; trialAt: number }): LeadKey => `${c.phone}|${c.trialAt}`;
  for (const c of chains) {
    const first = (bookingsOf.get(c.phone) ?? []).find((b) => b.created_at > c.trialAt);
    if (first) rebookOf.set(keyOf(c), { at: first.created_at, rec: first.rec });
  }
  const recs = [...new Set([...rebookOf.values()].map((r) => r.rec).filter((r) => /^rec/.test(r)))];
  const markers = new Map<string, string>();
  let resultsAvailable = true;
  try {
    for (const part of chunks(recs, CHUNK)) {
      const { results } = await db
        .prepare(`SELECT key, value FROM kv WHERE key IN (${placeholders(part.length)})`)
        .bind(...part.map((r) => `resultado:${r}`))
        .all<{ key: string; value: string }>();
      for (const r of results) markers.set(r.key.slice("resultado:".length), r.value);
    }
  } catch (err) {
    resultsAvailable = false;
    console.warn(`[no-show-results] result markers unavailable: ${String(err)}`);
  }

  const leads: LeadChain[] = chains.map((c) => {
    const rb = rebookOf.get(keyOf(c)) ?? null;
    const msgs = (msgsOf.get(c.phone) ?? []).filter((m) => m.ts >= c.trialAt - 2 * DAY && m.ts <= c.trialAt + 16 * DAY);
    return {
      trialAt: c.trialAt,
      variant: variantOf.get(c.phone) ?? "adult",
      rows: c.rows,
      ops: opsRows.filter((x) => x.phone === c.phone && x.ts >= c.trialAt && x.ts <= c.trialAt + 9 * DAY).map((x) => ({ step: x.step, reason: x.reason })),
      messages: msgs,
      rebookAt: rb?.at ?? null,
      rebookResult: rb === null ? null : /^rec/.test(rb.rec) ? resultOfMarker(markers.get(rb.rec)) : "unmarked",
      studentNow: studentOf.get(c.phone) ?? false,
    };
  });

  return {
    ...summarizeNoShowChain(leads, { from, to, now, resultsAvailable }),
    days,
    truncated,
    chainsAnalysed: chains.length,
    budget: QUERY_BUDGET,
  };
}
