// Typed query layer over D1. This is a shared contract (workstreams B/C/D call
// these); keep signatures stable.

import type {
  ApprovalStatus,
  Confidence,
  Contact,
  Followup,
  FollowupKind,
  Language,
  PendingApproval,
  StoredMessage,
} from "../types.js";
import { claimsBooking } from "../services/booking-claims.js";

const now = (): number => Math.floor(Date.now() / 1000);

// ---- contacts ----

export interface UpsertContactInput {
  phone: string;
  name?: string | null;
  lang?: Language;
}

/** Creates the contact if absent; otherwise fills name/lang only when provided. */
export async function upsertContact(
  db: D1Database,
  input: UpsertContactInput,
): Promise<void> {
  const t = now();
  await db
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, created_at, updated_at)
       VALUES(?1, ?2, COALESCE(?3, 'es'), 'lead', ?4, ?4)
       ON CONFLICT(phone) DO UPDATE SET
         name = COALESCE(?2, contacts.name),
         lang = COALESCE(?3, contacts.lang),
         updated_at = ?4`,
    )
    .bind(input.phone, input.name ?? null, input.lang ?? null, t)
    .run();
}

export async function getContact(
  db: D1Database,
  phone: string,
): Promise<Contact | null> {
  return await db
    .prepare(`SELECT * FROM contacts WHERE phone = ?1`)
    .bind(phone)
    .first<Contact>();
}

/** Records an inbound arrival time (drives the 24h window). */
export async function touchLastInbound(
  db: D1Database,
  phone: string,
  ts: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE contacts SET last_inbound_at = ?2, updated_at = ?3 WHERE phone = ?1`,
    )
    .bind(phone, ts, now())
    .run();
}

export async function setContactStatus(
  db: D1Database,
  phone: string,
  status: Contact["status"],
): Promise<void> {
  await db
    .prepare(`UPDATE contacts SET status = ?2, updated_at = ?3 WHERE phone = ?1`)
    .bind(phone, status, now())
    .run();
}

export async function setQualification(
  db: D1Database,
  phone: string,
  qualificationJson: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE contacts SET qualification = ?2, updated_at = ?3 WHERE phone = ?1`,
    )
    .bind(phone, qualificationJson, now())
    .run();
}

/** Stores the Airtable Leads record id on a contact (once synced). */
export async function setContactAirtableLeadId(
  db: D1Database,
  phone: string,
  leadId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE contacts SET airtable_lead_id = ?2, updated_at = ?3 WHERE phone = ?1`,
    )
    .bind(phone, leadId, now())
    .run();
}

/** Sets human_override_until = now + hours*3600. */
export async function setHumanOverride(
  db: D1Database,
  phone: string,
  hours: number,
): Promise<number> {
  const until = now() + Math.round(hours * 3600);
  await db
    .prepare(
      `UPDATE contacts SET human_override_until = ?2, updated_at = ?3 WHERE phone = ?1`,
    )
    .bind(phone, until, now())
    .run();
  return until;
}

// ---- messages ----

export interface InsertMessageInput {
  wamid: string;
  phone: string;
  direction: StoredMessage["direction"];
  body: string;
  ts: number;
  meta?: string | null;
}

/**
 * The dedupe primitive. INSERT OR IGNORE on the wamid PK; returns true only if
 * a new row was actually inserted (false ⇒ webhook retry / duplicate).
 */
export async function insertMessageIfNew(
  db: D1Database,
  input: InsertMessageInput,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO messages(wamid, phone, direction, body, ts, meta)
       VALUES(?1, ?2, ?3, ?4, ?5, ?6)`,
    )
    .bind(
      input.wamid,
      input.phone,
      input.direction,
      input.body,
      input.ts,
      input.meta ?? null,
    )
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Recent messages for a phone, newest-first from the DB then reversed to oldest→newest. */
export async function recentMessages(
  db: D1Database,
  phone: string,
  limit: number,
  sinceEpoch?: number,
): Promise<StoredMessage[]> {
  const stmt =
    sinceEpoch === undefined
      ? db
          .prepare(
            `SELECT * FROM messages WHERE phone = ?1 ORDER BY ts DESC LIMIT ?2`,
          )
          .bind(phone, limit)
      : db
          .prepare(
            `SELECT * FROM messages WHERE phone = ?1 AND ts >= ?3 ORDER BY ts DESC LIMIT ?2`,
          )
          .bind(phone, limit, sinceEpoch);
  const { results } = await stmt.all<StoredMessage>();
  return results.reverse();
}

/** wamid of the newest inbound message for a phone (debounce re-check). */
export async function newestInboundWamid(
  db: D1Database,
  phone: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT wamid FROM messages WHERE phone = ?1 AND direction = 'in' ORDER BY ts DESC LIMIT 1`,
    )
    .bind(phone)
    .first<{ wamid: string }>();
  return row?.wamid ?? null;
}

/**
 * Sets the contact's name ONLY when none is stored yet. Used for the WhatsApp
 * profile (push) name — a display alias that must never overwrite a real name
 * the bot learned in conversation or a booking.
 */
/**
 * Overwrite the contact's name with one the lead TOLD us (book_trial.name /
 * send_reply.lead_name). Greetings, the inbox and the CRM sync read it from
 * here; setContactNameIfEmpty below is the push-name stopgap it replaces.
 */
export async function setContactName(
  db: D1Database,
  phone: string,
  name: string,
): Promise<void> {
  await db
    .prepare(`UPDATE contacts SET name = ?2, updated_at = ?3 WHERE phone = ?1`)
    .bind(phone, name, now())
    .run();
}

export async function setContactNameIfEmpty(
  db: D1Database,
  phone: string,
  name: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE contacts SET name = ?2, updated_at = ?3
       WHERE phone = ?1 AND (name IS NULL OR name = '')`,
    )
    .bind(phone, name, now())
    .run();
}

/**
 * Body + ts of the newest BOT-sent message for a phone, or null. Feeds the
 * nudge open-question guard (src/cron/nudges.ts): a nudge must not stomp the
 * bot's own question while it's still fresh. Human sends are excluded on
 * purpose — see lastStaffMessageTs for those.
 */
export async function lastBotMessage(
  db: D1Database,
  phone: string,
): Promise<{ body: string; ts: number } | null> {
  const row = await db
    .prepare(
      `SELECT body, ts FROM messages WHERE phone = ?1 AND direction = 'out_bot' ORDER BY ts DESC LIMIT 1`,
    )
    .bind(phone)
    .first<{ body: string; ts: number }>();
  return row ?? null;
}

/**
 * Epoch of the newest STAFF message to a phone — a dashboard reply
 * (`out_human`) or a WhatsApp-app echo (`out_human_echo`) — or null. Feeds the
 * nudge staff-reply guard: the human override can be lifted ("Devolver al
 * bot", override v2) while the human is still mid-conversation, and an
 * automatic "todavía no has agendado" must not talk over them (audit 2026-10).
 * Rides idx_messages_phone_ts.
 */
export async function lastStaffMessageTs(
  db: D1Database,
  phone: string,
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT ts FROM messages WHERE phone = ?1 AND direction IN ('out_human', 'out_human_echo') ORDER BY ts DESC LIMIT 1`,
    )
    .bind(phone)
    .first<{ ts: number }>();
  return typeof row?.ts === "number" ? row.ts : null;
}

/** True if any non-inbound message (bot or human echo) has ever been sent to this phone. */
export async function hasOutboundMessage(
  db: D1Database,
  phone: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS n FROM messages WHERE phone = ?1 AND direction != 'in' LIMIT 1`,
    )
    .bind(phone)
    .first<{ n: number }>();
  return row !== null;
}

// ---- pending approvals ----

export interface CreateApprovalInput {
  phone: string;
  draft: string;
  context?: string | null;
  confidence: Confidence;
  slackTs?: string | null;
}

export async function createApproval(
  db: D1Database,
  input: CreateApprovalInput,
): Promise<number> {
  const res = await db
    .prepare(
      `INSERT INTO pending_approvals(phone, draft, context, confidence, slack_ts, status, created_at)
       VALUES(?1, ?2, ?3, ?4, ?5, 'pending', ?6)`,
    )
    .bind(
      input.phone,
      input.draft,
      input.context ?? null,
      input.confidence,
      input.slackTs ?? null,
      now(),
    )
    .run();
  return res.meta.last_row_id as number;
}

export async function setApprovalSlackTs(
  db: D1Database,
  id: number,
  slackTs: string,
): Promise<void> {
  await db
    .prepare(`UPDATE pending_approvals SET slack_ts = ?2 WHERE id = ?1`)
    .bind(id, slackTs)
    .run();
}

export async function resolveApproval(
  db: D1Database,
  id: number,
  status: ApprovalStatus,
  finalText?: string | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE pending_approvals
       SET status = ?2, resolved_at = ?3, final_text = ?4
       WHERE id = ?1`,
    )
    .bind(id, status, now(), finalText ?? null)
    .run();
}

/** Cancels all still-pending approvals for a phone (e.g. human takeover). */
export async function cancelPendingApprovals(
  db: D1Database,
  phone: string,
  status: ApprovalStatus,
): Promise<void> {
  await db
    .prepare(
      `UPDATE pending_approvals
       SET status = ?2, resolved_at = ?3
       WHERE phone = ?1 AND status = 'pending'`,
    )
    .bind(phone, status, now())
    .run();
}

/**
 * Atomically marks ONE approval superseded; returns false if it was already
 * resolved (e.g. approved in a race) so callers skip the Slack card swap.
 */
export async function supersedeApproval(
  db: D1Database,
  id: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE pending_approvals
       SET status = 'superseded', resolved_at = ?2
       WHERE id = ?1 AND status = 'pending'`,
    )
    .bind(id, now())
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function getPendingApprovals(
  db: D1Database,
  phone?: string,
): Promise<PendingApproval[]> {
  const stmt =
    phone === undefined
      ? db.prepare(`SELECT * FROM pending_approvals WHERE status = 'pending'`)
      : db
          .prepare(
            `SELECT * FROM pending_approvals WHERE status = 'pending' AND phone = ?1`,
          )
          .bind(phone);
  const { results } = await stmt.all<PendingApproval>();
  return results;
}

/**
 * Current status of one approval (null when the row is gone). A point read used
 * right before an irreversible send, to narrow the claim→send race.
 */
export async function getApprovalStatus(
  db: D1Database,
  id: number,
): Promise<ApprovalStatus | null> {
  const row = await db
    .prepare(`SELECT status FROM pending_approvals WHERE id = ?1`)
    .bind(id)
    .first<{ status: ApprovalStatus }>();
  return row?.status ?? null;
}

export async function markHoldingSent(db: D1Database, id: number): Promise<void> {
  await db
    .prepare(`UPDATE pending_approvals SET holding_sent = 1 WHERE id = ?1`)
    .bind(id)
    .run();
}

/**
 * Atomic claim of the holding-line send: flips holding_sent 0→1 in ONE UPDATE
 * guarded by `status='pending'`. Returns true only if THIS call won the race —
 * false when a human approved/edited the draft (or another cron pass claimed
 * it) since the pending snapshot was taken. Claim BEFORE sending so a holding
 * line ("te respondemos pronto") can never land after the real answer.
 */
export async function claimHoldingSend(db: D1Database, id: number): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE pending_approvals SET holding_sent = 1
       WHERE id = ?1 AND status = 'pending' AND holding_sent = 0`,
    )
    .bind(id)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Undoes a claimHoldingSend claim when the send failed for a transient reason,
 * so the next cron pass can retry. Guarded by `status='pending'` so a row that
 * got resolved in the meantime keeps its terminal state untouched.
 */
export async function releaseHoldingClaim(db: D1Database, id: number): Promise<void> {
  await db
    .prepare(
      `UPDATE pending_approvals SET holding_sent = 0
       WHERE id = ?1 AND status = 'pending'`,
    )
    .bind(id)
    .run();
}

// ---- followups ----

export interface ScheduleFollowupInput {
  phone: string;
  kind: FollowupKind;
  dueAt: number;
  airtableRecordId?: string | null;
  note?: string | null;
}

/**
 * Idempotent via UNIQUE(phone, kind, airtable_record_id). NULL record ids are
 * distinct under SQLite UNIQUE, so we coalesce to '' to make dedupe work for
 * bot/custom followups that have no Airtable id.
 */
export async function scheduleFollowup(
  db: D1Database,
  input: ScheduleFollowupInput,
): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at)
       VALUES(?1, ?2, ?3, 'scheduled', ?4, ?5, ?6)`,
    )
    .bind(
      input.phone,
      input.kind,
      input.dueAt,
      input.airtableRecordId ?? "",
      input.note ?? null,
      now(),
    )
    .run();
}

/**
 * Re-arm variant for the lead-nudge drip: inserts the row, or — when the same
 * (phone, kind, record) row exists but was CANCELLED (the re-arm's own clear,
 * an inbound reset) — puts it back on schedule at the new due time. A row that
 * was SENT (or skipped for opt-out) stays as it is, so two arms off the same
 * token still dedupe and never send twice.
 */
export async function scheduleOrReviveFollowup(
  db: D1Database,
  input: ScheduleFollowupInput,
): Promise<void> {
  await scheduleOrReviveFollowupStmt(db, input).run();
}

/** The prepared statement behind scheduleOrReviveFollowup, for `db.batch` callers. */
export function scheduleOrReviveFollowupStmt(
  db: D1Database,
  input: ScheduleFollowupInput,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at)
       VALUES(?1, ?2, ?3, 'scheduled', ?4, ?5, ?6)
       ON CONFLICT(phone, kind, airtable_record_id) DO UPDATE SET
         status = 'scheduled', due_at = excluded.due_at, note = excluded.note
       WHERE followups.status = 'cancelled'`,
    )
    .bind(
      input.phone,
      input.kind,
      input.dueAt,
      input.airtableRecordId ?? "",
      input.note ?? null,
      now(),
    );
}

/**
 * Date-anchored variant for the anti-no-show reminders (day_before/same_day):
 * a re-run for the SAME slot is a no-op (a row already sent stays sent), but a
 * MOVED slot re-arms the row at its new due time whatever its status — the
 * "rebook" case that plain INSERT OR IGNORE silently dropped (the lead kept the
 * old date's reminders and never got the new date's). Opt-out rows stay out.
 */
export async function rescheduleFollowup(
  db: D1Database,
  input: ScheduleFollowupInput,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at)
       VALUES(?1, ?2, ?3, 'scheduled', ?4, ?5, ?6)
       ON CONFLICT(phone, kind, airtable_record_id) DO UPDATE SET
         status = CASE WHEN followups.due_at <> excluded.due_at THEN 'scheduled' ELSE followups.status END,
         created_at = CASE WHEN followups.due_at <> excluded.due_at THEN excluded.created_at ELSE followups.created_at END,
         due_at = excluded.due_at, note = excluded.note
       WHERE followups.status <> 'skipped_optout'
         AND (followups.due_at <> excluded.due_at
              OR (excluded.note IS NOT NULL AND COALESCE(followups.note, '') NOT LIKE excluded.note || '%'))`,
    )
    .bind(
      input.phone,
      input.kind,
      input.dueAt,
      input.airtableRecordId ?? "",
      input.note ?? null,
      now(),
    )
    .run();
}

/**
 * Cancel this phone's scheduled rows of `kinds` that belong to ANOTHER booking
 * record — a rebook that landed on a new Airtable record must retire the old
 * record's reminders. `<recordId>#n` sibling slots (planBookingSequences) are
 * the same booking and are kept.
 */
export async function cancelFollowupsOfOtherRecords(
  db: D1Database,
  phone: string,
  kinds: readonly string[],
  recordId: string,
): Promise<void> {
  if (kinds.length === 0) return;
  const bare = recordId.split("#")[0] ?? recordId;
  const placeholders = kinds.map((_, i) => `?${i + 4}`).join(", ");
  await db
    .prepare(
      `UPDATE followups SET status = 'cancelled'
       WHERE phone = ?1 AND status = 'scheduled'
         AND airtable_record_id <> ?2 AND airtable_record_id NOT LIKE ?3
         AND kind IN (${placeholders})`,
    )
    .bind(phone, bare, `${bare}#%`, ...kinds)
    .run();
}

/**
 * Cancel the scheduled trial reminders (trial_confirm / day_before / same_day)
 * of ONE Airtable record — its group-booking "#n" rows included — and, with
 * `includeNoShow`, the first no-show touch armed from it (keyed per date, so
 * matched through its `rec:<id>` note). syncBookings calls this when a record's
 * date is cleared, past, or sits next to an Asistió / Se inscribió.
 */
export async function cancelReminderRowsForRecord(
  db: D1Database,
  phone: string,
  recordId: string,
  includeNoShow: boolean,
): Promise<void> {
  const bare = recordId.split("#")[0] ?? recordId;
  await db
    .prepare(
      `UPDATE followups SET status = 'cancelled'
       WHERE phone = ?1 AND status = 'scheduled' AND (
         (kind IN ('trial_confirm', 'day_before', 'same_day', 'directions_video', 'reconfirm')
            AND (airtable_record_id = ?2 OR airtable_record_id LIKE ?3))
         OR (?4 = 1 AND kind = 'no_show_hoy' AND note LIKE ?5))`,
    )
    .bind(phone, bare, `${bare}#%`, includeNoShow ? 1 : 0, `rec:${bare}%`)
    .run();
}

/** Cancel one scheduled row (phone, kind, record) — a reminder step this booking no longer has. */
export async function cancelFollowupForRecord(
  db: D1Database,
  phone: string,
  kind: string,
  recordId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE followups SET status = 'cancelled'
       WHERE phone = ?1 AND kind = ?2 AND airtable_record_id = ?3 AND status = 'scheduled'`,
    )
    .bind(phone, kind, recordId)
    .run();
}

/** Scheduled followups due at or before `at` (default now). Blast rows are
 *  drained separately (src/cron/blasts.ts) with their own pacing and cap. */
export async function dueFollowups(
  db: D1Database,
  at: number = now(),
): Promise<Followup[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM followups WHERE status = 'scheduled' AND due_at <= ?1 AND kind <> 'blast' ORDER BY due_at ASC, id ASC`,
    )
    .bind(at)
    .all<Followup>();
  return results;
}

/**
 * Atomically claims a due followup for sending. True only if the row was still
 * 'scheduled' — a second tick overlapping this one gets false and skips it, so a
 * nudge can never go out twice (security review 2026-10-27).
 */
export async function claimFollowupForSend(db: D1Database, id: number): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE followups SET status = 'sending' WHERE id = ?1 AND status = 'scheduled'`)
    .bind(id)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Re-arms a row left in 'sending' (pushed back, or the tick died mid-send). */
export async function releaseFollowupClaim(db: D1Database, id: number): Promise<void> {
  await db
    .prepare(`UPDATE followups SET status = 'scheduled' WHERE id = ?1 AND status = 'sending'`)
    .bind(id)
    .run();
}

/** Rows stuck in 'sending' for over `maxAgeSec` (isolate died) go back to 'scheduled'. */
export async function releaseStaleSendClaims(
  db: D1Database,
  nowSec: number,
  maxAgeSec: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE followups SET status = 'scheduled' WHERE status = 'sending' AND due_at <= ?1`,
    )
    .bind(nowSec - maxAgeSec)
    .run();
}

export async function markFollowup(
  db: D1Database,
  id: number,
  status: Followup["status"],
): Promise<void> {
  await db
    .prepare(`UPDATE followups SET status = ?2 WHERE id = ?1`)
    .bind(id, status)
    .run();
}

/** The phone tied to an Airtable record id (via any followup row for it). */
export async function phoneForRecordId(
  db: D1Database,
  recordId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT phone FROM followups WHERE airtable_record_id = ?1 LIMIT 1`,
    )
    .bind(recordId)
    .first<{ phone: string }>();
  return row?.phone ?? null;
}

/** Cancels every scheduled followup for a phone (opt-out). */
export async function cancelFollowups(
  db: D1Database,
  phone: string,
  status: Followup["status"] = "cancelled",
): Promise<void> {
  await db
    .prepare(
      `UPDATE followups SET status = ?2 WHERE phone = ?1 AND status = 'scheduled'`,
    )
    .bind(phone, status)
    .run();
}

// ---- outbound wamids (echo detection) ----

export async function recordOutboundWamid(
  db: D1Database,
  wamid: string,
): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO outbound_wamids(wamid, ts) VALUES(?1, ?2)`)
    .bind(wamid, now())
    .run();
}

export async function isOwnWamid(
  db: D1Database,
  wamid: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT wamid FROM outbound_wamids WHERE wamid = ?1`)
    .bind(wamid)
    .first<{ wamid: string }>();
  return row !== null;
}

// ---- edits ----

export async function insertEdit(
  db: D1Database,
  phone: string,
  draft: string,
  final: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO edits(phone, draft, final, ts) VALUES(?1, ?2, ?3, ?4)`,
    )
    .bind(phone, draft, final, now())
    .run();
}

// ---- usage log ----

export async function accrueUsage(
  db: D1Database,
  day: string,
  inputTokens: number,
  cachedTokens: number,
  outputTokens: number,
  costUsd: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO usage_log(day, input_tokens, cached_tokens, output_tokens, cost_usd)
       VALUES(?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(day) DO UPDATE SET
         input_tokens = input_tokens + ?2,
         cached_tokens = cached_tokens + ?3,
         output_tokens = output_tokens + ?4,
         cost_usd = cost_usd + ?5`,
    )
    .bind(day, inputTokens, cachedTokens, outputTokens, costUsd)
    .run();
}

// ---- kv ----

export async function kvGet(
  db: D1Database,
  key: string,
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT value FROM kv WHERE key = ?1`)
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function kvSet(
  db: D1Database,
  key: string,
  value: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO kv(key, value) VALUES(?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = ?2`,
    )
    .bind(key, value)
    .run();
}

/**
 * Atomic claim: inserts the key only if absent. Returns true only if THIS call
 * won (a new row was inserted) — the at-most-once primitive for first-reply
 * dedupe (and any other "claim this once" use).
 */
export async function kvSetIfAbsent(
  db: D1Database,
  key: string,
  value: string,
): Promise<boolean> {
  const res = await db
    .prepare(`INSERT OR IGNORE INTO kv(key, value) VALUES(?1, ?2)`)
    .bind(key, value)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Remove a kv row (e.g. releasing a claim so a failed apply can be retried). */
export async function kvDelete(db: D1Database, key: string): Promise<void> {
  await db.prepare(`DELETE FROM kv WHERE key = ?1`).bind(key).run();
}

/**
 * Atomic timestamp claim: wins when the key is absent OR its stored epoch is at
 * least `minAgeSeconds` old (then bumps it to `nowSec`). The cooldown primitive
 * for the campaign first-reply RE-send on an ad re-click — a concurrent second
 * webhook loses the upsert's WHERE and gets false.
 */
export async function kvClaimIfAbsentOrOlder(
  db: D1Database,
  key: string,
  nowSec: number,
  minAgeSeconds: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO kv(key, value) VALUES(?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE CAST(kv.value AS INTEGER) <= CAST(excluded.value AS INTEGER) - ?3`,
    )
    .bind(key, String(nowSec), minAgeSeconds)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Atomic counter claim: bumps `key` by one and returns true ONLY if the stored
 * value was still below `limit`. Two statements, no read-modify-write window —
 * the UPDATE's WHERE is what enforces the cap, so two concurrent claimants can
 * never both squeeze past the last slot. Missing/garbage rows start at 0.
 */
export async function kvIncrementIfBelow(
  db: D1Database,
  key: string,
  limit: number,
): Promise<boolean> {
  await db
    .prepare(`INSERT OR IGNORE INTO kv(key, value) VALUES(?1, '0')`)
    .bind(key)
    .run();
  const res = await db
    .prepare(
      `UPDATE kv SET value = CAST(value AS INTEGER) + 1
       WHERE key = ?1 AND CAST(value AS INTEGER) < ?2`,
    )
    .bind(key, limit)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Atomic: adds `n` to a kv counter (missing / garbage rows start at 0). */
export async function kvAdd(db: D1Database, key: string, n: number): Promise<void> {
  await db.prepare(`INSERT OR IGNORE INTO kv(key, value) VALUES(?1, '0')`).bind(key).run();
  await db.prepare(`UPDATE kv SET value = CAST(value AS INTEGER) + CAST(?2 AS INTEGER) WHERE key = ?1`).bind(key, n).run();
}

/** Gives a kvIncrementIfBelow claim back (never below zero). */
export async function kvDecrement(db: D1Database, key: string): Promise<void> {
  await db
    .prepare(
      `UPDATE kv SET value = CAST(value AS INTEGER) - 1
       WHERE key = ?1 AND CAST(value AS INTEGER) > 0`,
    )
    .bind(key)
    .run();
}

/** bot_enabled defaults to true when the kv row is absent. */
export async function isBotEnabled(db: D1Database): Promise<boolean> {
  const v = await kvGet(db, "bot_enabled");
  return v !== "false";
}

/**
 * Outbound messages since `sinceEpoch` (bot replies, staff replies, and the
 * legacy WA-app echo) that CLAIM a completed booking — used by the nightly
 * booking-reconciliation backstop (booking-recon.ts) to catch any that
 * Airtable has no trial datetime for. The claim check runs in JS (not SQL)
 * so it stays in lockstep with booking-claims.ts's regex.
 */
export async function recentClaimSends(
  db: D1Database,
  sinceEpoch: number,
): Promise<Array<{ phone: string; body: string; ts: number }>> {
  const { results } = await db
    .prepare(
      `SELECT phone, body, ts FROM messages
       WHERE direction IN ('out_bot', 'out_human', 'out_human_echo') AND ts >= ?1`,
    )
    .bind(sinceEpoch)
    .all<{ phone: string; body: string; ts: number }>();
  return results.filter((r) => claimsBooking(r.body ?? ""));
}
