// Shared approval flows: the single implementation of approve / edit / discard /
// takeover / mark-student, called BOTH by the Slack route (thin wrappers) and by
// the /admin API. Concurrency-safe via claimApproval (atomic conditional UPDATE)
// so a Slack tap and a dashboard tap on the same approval can't double-send.
//
// Card updates go through the existing services/slack.ts helpers, which no-op
// when slack_ts is null (dashboard-created approvals have no Slack card).

import { greetingForNow } from "./greeting-time.js";
import type { ApprovalStatus, Env, PendingApproval } from "../types.js";
import {
  claimApproval,
  claimApprovalFrom,
  clearHumanOverride,
} from "../db/queries-admin.js";
import {
  getContact,
  insertEdit,
  kvDelete,
  kvGet,
  kvSet,
  resolveApproval,
  setContactStatus,
  setHumanOverride,
} from "../db/queries.js";
import { sendText, WindowClosedError } from "../services/send.js";
import { afterBookingConfirmed } from "./cuestionario.js";
import { sendTextWithTrialQr, trialQrEnabled } from "./trial-qr.js";
import { sendScheduleImageForApproval } from "./schedule-image.js";
import { bookingSlot, claimBookingConfirmation } from "./confirm-once.js";
import { bookingRecordedKey, parseBookingRecordedMarker } from "./booking-core.js";
import { armNudges } from "../cron/nudges.js";
import { auditHumanSend } from "./booking-guard.js";
import { auditHumanSlotClaims } from "./slot-audit.js";
import type { HumanSendSource } from "./booking-claims.js";
import {
  markApprovedCard,
  markDiscardedCard,
  markEditedCard,
  markStudentCard,
  markTakenOverCard,
  markWindowClosedCard,
  postApprovalThreadNote,
  postStaleApproveWarning,
  postPromiseTask,
} from "../services/slack.js";
import { promisesHumanContact } from "../pipeline/handoff.js";
import { DEFAULT_APPROVALS, timeoutPolicy } from "./slack-timeouts.js";
import { editedSendIssue, lateSendIssue, staleDateLabel } from "./stale-dates.js";
import { CLIENT } from "../client.gen.js";
import {
  decodeLastEdit,
  encodeLastEdit,
  isRepeatWithinTtl,
  presendGate,
  slackAttemptKey,
  slackLastEditKey,
  slackPresendNote,
  type PresendChecker,
  type PresendRequest,
} from "./presend-check.js";

/**
 * Panel-only option: also accept an `expired` row (the «Sin responder» section,
 * services/owed-approvals.ts). Slack never passes it — an expired Slack card
 * has no Aprobar button. Sending still needs the 24 h window; a closed window
 * leaves the row `expired` and returns window_closed.
 */
export interface SendOpts {
  allowExpired?: boolean;
  /**
   * Pre-send check of the person's text (services/presend-check.ts). Passed by
   * the panel and Slack routes; absent ⇒ no check (the cron's best-bet sends,
   * tests that predate it). Runs AFTER the stale-date refusal.
   */
  presend?: PresendRequest;
}

/** Result of an approval flow. `ok:false` carries a machine-readable reason. */
export type ApprovalResult =
  | { ok: true }
  | { ok: false; reason: "not_pending" | "window_closed" | "opted_out" | "empty_draft" | "stale_date" }
  /** The pre-send check raised notes: nothing was sent, the row stays as it was. */
  | { ok: false; reason: "review_needed"; notes: string[] };

const NOT_PENDING: ApprovalResult = { ok: false, reason: "not_pending" };
const EMPTY_DRAFT: ApprovalResult = { ok: false, reason: "empty_draft" };
const WINDOW_CLOSED: ApprovalResult = { ok: false, reason: "window_closed" };
const OPTED_OUT: ApprovalResult = { ok: false, reason: "opted_out" };
const STALE_DATE: ApprovalResult = { ok: false, reason: "stale_date" };

/**
 * Pure. The stale-date label for a draft sent `now`, or null when it still
 * reads right (stale-dates.ts lateSendIssue: a day change, a weekday that does
 * not match "hoy"/"mañana", or a clock time already past are checked however
 * young the draft; "less than 30 min away" only after approvals.staleCheckAfterMin).
 */
export function lateDraftStaleLabel(draft: string, createdAt: number, now: number): string | null {
  const policy = timeoutPolicy(CLIENT.approvals ?? DEFAULT_APPROVALS);
  const issue = lateSendIssue(draft, createdAt, now, policy.staleCheckAfterSec);
  return issue ? staleDateLabel(issue) : null;
}

/**
 * Pure. Same check for a staff edit (stale-dates.ts editedSendIssue): the
 * sentences the edit kept from the draft are judged as the draft's, and the
 * whole text gets the weekday check. Null = send it.
 */
export function editedStaleLabel(
  edit: string,
  draft: string | null | undefined,
  createdAt: number,
  now: number,
): string | null {
  const policy = timeoutPolicy(CLIENT.approvals ?? DEFAULT_APPROVALS);
  const issue = editedSendIssue(edit, draft, createdAt, now, policy.staleCheckAfterSec);
  return issue ? staleDateLabel(issue) : null;
}

/**
 * kv key marking an approval as a booking-confirmation draft. The pipeline sets
 * it when queuing a book-result draft; approve/edit read it to fire the booking
 * video after the confirmation text is sent (R4). Keyed by approval id so it
 * survives cron re-posts and works for both Slack and dashboard resolution.
 */
export function bookingApprovalKey(id: number): string {
  return `booking_approval:${id}`;
}

/**
 * kv key marking an approval whose lead is NOT waiting on an answer (the brain
 * flagged the exchange as a closing pleasantry). The timeout cron skips the
 * holding line for these — going silent is the natural behavior. Missing key
 * (legacy approvals, synthesized fallback drafts) = waiting, the safe default.
 */
export function awaitingReplyKey(id: number): string {
  return `awaiting_reply:${id}`;
}

/**
 * kv key holding the model's 0–100 sureness for one approval. Same side-channel
 * trick as bookingApprovalKey: pending_approvals has no sureness column and D1
 * migrations need Evan at a console, so the number rides in kv. Read by the
 * Slack card ("seguridad NN%") and by the 1h best-bet timeout. Missing key =
 * unknown ⇒ never best-bet.
 */
export function surenessKey(id: number): string {
  return `sureness:${id}`;
}

/**
 * kv key marking an approval whose draft tripped a correctness guard
 * (guardUnbackedBookingClaim / guardUnverifiedSlotClaim — their `reason` starts
 * with "⚠️"). The best-bet timeout NEVER sends one of these: we already know the
 * text claims something the system can't back, so it dies as `expired` unless a
 * human fixes it. Missing key = not guarded.
 */
export function guardedApprovalKey(id: number): string {
  return `guarded:${id}`;
}

/**
 * kv key holding the brain's escalation reason for an approval row that carries
 * NO draft: the bot decided a human must answer (escalate_to_human). The row
 * exists so the lead shows up in the Aprobar tab next to every other reply
 * Evan owes (2026-09-28: escalations only lived as a Slack note + an unread
 * chat, so "I answered everything in Aprobar" still left leads waiting).
 * Approve is refused on such a row (nothing to send); Editar/Responder sends
 * the human's text; Descartar closes it. No sureness key ⇒ never best-bets.
 */
export function escalationKey(id: number): string {
  return `escalation:${id}`;
}

/**
 * kv key holding classifyEscalation() of the draft's reason ("complaint",
 * "opt_out", "price", "nivel0", …). Read by the timeout cron: complaint /
 * opt-out / price drafts never best-bet, complaint / opt-out never get the
 * holding line. Missing key = ordinary draft.
 */
export function reasonKindKey(id: number): string {
  return `reason_kind:${id}`;
}

/** The escalation reason behind an approval row, or null for a normal draft. */
export async function escalationReason(env: Env, id: number): Promise<string | null> {
  return await kvGet(env.DB, escalationKey(id));
}

export async function isBookingApproval(env: Env, id: number): Promise<boolean> {
  return (await kvGet(env.DB, bookingApprovalKey(id))) === "1";
}

/**
 * features.trialQr: the sender for an approval's draft. A booking-origin
 * draft is THE confirmation → it goes as the caption of the lead's QR image
 * (record id from the text's signed link; services/trial-qr.ts). Flag off ⇒
 * `plain` itself, with NO extra read (identical to before).
 */
export async function approvalSender(
  env: Env,
  id: number,
  plain: (env: Env, phone: string, body: string) => Promise<string>,
  deps: { enabled?: boolean; isBooking?: (env: Env, id: number) => Promise<boolean> } = {},
): Promise<(env: Env, phone: string, body: string) => Promise<string>> {
  if (!(deps.enabled ?? trialQrEnabled())) return plain;
  let booking = false;
  try {
    booking = await (deps.isBooking ?? isBookingApproval)(env, id);
  } catch (err) {
    console.warn(`[approvals] booking marker read failed for #${id}: ${String(err)}`);
  }
  if (!booking) return plain;
  return (e, p, body) => sendTextWithTrialQr(e, p, body, { deps: { sendText: (e2, p2, b2) => plain(e2, p2, b2) } });
}

/** The slot of the phone's booking_recorded marker (finalizeBooking writes it), or null. */
async function recordedSlot(env: Env, phone: string): Promise<string | null> {
  try {
    const m = parseBookingRecordedMarker(await kvGet(env.DB, bookingRecordedKey(phone)));
    return m ? bookingSlot(m.trialDate, m.trialTime) : null;
  } catch {
    return null;
  }
}

/** Loads any approval row by id (pending or resolved) for card rendering. */
async function loadApproval(
  env: Env,
  id: number,
): Promise<PendingApproval | null> {
  return await env.DB.prepare(`SELECT * FROM pending_approvals WHERE id = ?1`)
    .bind(id)
    .first<PendingApproval>();
}

/**
 * Shared "claim, then send" core for approve/edit. Claims the row atomically to
 * `claimedStatus` (with `finalText`), then sends. On WindowClosedError the row
 * is downgraded to `expired` and the card swapped to offer the template button.
 * On any OTHER send error the claim is reverted to `pending` and the error is
 * rethrown so the caller surfaces it.
 *
 * Defensive baja check first: the inbound gate already discards pending drafts
 * on opt-out, so reaching here means a race (or a manual baja) — the draft dies
 * as `discarded` rather than being sent.
 */
async function claimAndSend(
  env: Env,
  id: number,
  claimedStatus: Extract<ApprovalStatus, "approved" | "edited">,
  bodyToSend: string,
  finalText: string,
  opts: SendOpts = {},
): Promise<ApprovalResult> {
  const a = await loadApproval(env, id);
  if (!a) return NOT_PENDING;
  // Which status we claim FROM: an expired row only when the caller (panel)
  // opted in. Anything else resolved is not ours to send.
  const from: "pending" | "expired" =
    opts.allowExpired && a.status === "expired" ? "expired" : "pending";

  const contact = await getContact(env.DB, a.phone);
  if (contact?.status === "opted_out") {
    const claimed = await claimApprovalFrom(env.DB, id, from, "discarded");
    if (!claimed) return NOT_PENDING;
    await markDiscardedCard(env, a);
    return OPTED_OUT;
  }

  const won = await claimApprovalFrom(env.DB, id, from, claimedStatus, finalText);
  if (!won) return NOT_PENDING; // lost the race (already resolved elsewhere)

  try {
    // features.trialQr: a booking-origin draft rides on the lead's QR image.
    const send = await approvalSender(env, id, sendText);
    await send(env, a.phone, bodyToSend);
  } catch (err) {
    if (err instanceof WindowClosedError) {
      await resolveApproval(env.DB, id, "expired");
      await markWindowClosedCard(env, a);
      return WINDOW_CLOSED;
    }
    // Transient / unexpected send failure: undo the claim so a retry can win
    // (back to wherever it came from — an expired row stays in «Sin responder»).
    await resolveApproval(env.DB, id, from);
    throw err;
  }
  return { ok: true };
}

/** The lead's newest message (for the 🤝 card). "" when unknown. Never throws. */
async function lastInboundBody(env: Env, phone: string): Promise<string> {
  try {
    const r = await env.DB.prepare(
      `SELECT body FROM messages INDEXED BY idx_messages_phone_ts
       WHERE phone = ?1 AND direction = 'in' ORDER BY ts DESC LIMIT 1`,
    )
      .bind(phone)
      .first<{ body: string | null }>();
    return r?.body ?? "";
  } catch {
    return "";
  }
}

/**
 * Everything that must happen after an approval's draft actually reached the
 * lead, whoever pushed it out: booking video for a booking-origin draft, nudge
 * re-arm, and the booking-claim audit for anything else.
 *
 * Shared so the Slack best-bet timeout (services/slack.ts, `auto_sent`) can't
 * drift from approve/edit — the last time these steps were duplicated, one copy
 * quietly stopped arming nudges. `source` only drives the audit card's copy.
 */
export async function runPostSendEffects(
  env: Env,
  id: number,
  phone: string,
  sentText: string,
  source: HumanSendSource,
): Promise<void> {
  // The draft asked for the schedule image (send_reply.attach_schedule): it
  // goes right after the text, whoever sent it — Aprobar / Editar in Slack or
  // the panel, or the best-bet timeout day and night. Never throws; the 24 h
  // limit and the kill switch are checked at send time (services/schedule-image.ts).
  await sendScheduleImageForApproval(env, id, phone);
  // Booking-confirmation draft → booking video right after (R4). The draft
  // already carries the signed first-class link (pipeline/inbound personalizes
  // it before queueing) → stamped on the record; a text without one (a human
  // rewrote it, a draft from before 2026-10-16) → the separate invite
  // (services/cuestionario.afterBookingConfirmed).
  const bookingOrigin = await isBookingApproval(env, id);
  if (bookingOrigin) {
    // A human chose to send this text, so it went regardless — but if this
    // slot's confirmation (+ video) already reached the lead inside the
    // window (a web-form trial_confirm that raced the brain, a parallel turn),
    // the clip is not sent twice (services/confirm-once.ts).
    const video = await claimBookingConfirmation(
      env.DB,
      phone,
      await recordedSlot(env, phone),
      Math.floor(Date.now() / 1000),
    );
    await afterBookingConfirmed(env, phone, { sentText, video });
  }
  // Bot reply landed → arm/re-arm the lead-nudge drip (no-op unless the contact
  // is a lead with no active booking/override, under the cap).
  await armNudges(env, phone);
  // The text that went out tells the lead a person will write → the 🤝 task
  // in #wa-leads now, whoever pushed it out (pipeline/handoff.ts, 2026-12-21).
  // A staff edit that drops the promise posts nothing. Never throws.
  if (promisesHumanContact(sentText)) await postPromiseTask(env, phone, sentText, await lastInboundBody(env, phone));
  // Slice 4: a booking-origin draft already wrote Airtable inside the brain's
  // tool loop; anything else that CLAIMS a booking did not, so audit it.
  // Never throws, always awaited (Workers kill floating promises).
  if (!bookingOrigin) await auditHumanSend(env, phone, sentText, source);
  // A human EDIT is unchecked text (the brain guard only saw the draft):
  // non-blocking schedule check → #wa-leads note if it names a slot that
  // doesn't exist / takes no trial (2026-10-20, #2067: edit offered Wed 8 pm
  // MMA sparring). No-op for any other source.
  await auditHumanSlotClaims(env, phone, sentText, source);
}

/**
 * The pre-send check of an approval path, or null to go ahead. `always`:
 * check whatever the draft's flag (an edited text); otherwise only a draft
 * marked guarded (kv `guarded:<id>`, one primary-key read, and only when the
 * route opted in with opts.presend).
 */
async function presendHold(
  env: Env,
  a: PendingApproval,
  text: string,
  opts: SendOpts,
  always = false,
): Promise<ApprovalResult | null> {
  const req = opts.presend;
  if (!req) return null;
  if (!always && !req.force) {
    const guarded = await kvGet(env.DB, guardedApprovalKey(a.id)).catch(() => null);
    if (guarded !== "1") return null;
  }
  const out = await presendGate(env, a.phone, text, { ...req, approvalId: a.id });
  return out.ok ? null : { ok: false, reason: "review_needed", notes: out.notes };
}

/** Approve the drafted reply as-is and send it. */
export async function approveAndSend(
  env: Env,
  id: number,
  opts: SendOpts = {},
): Promise<ApprovalResult> {
  const a = await loadApproval(env, id);
  if (!a) return NOT_PENDING;
  // An escalation row has nothing to send — a human writes the reply (Editar).
  if (!a.draft || !a.draft.trim()) return EMPTY_DRAFT;
  // Late approval (2026-11-11): "mañana sábado 10 am" written at 19:00 and
  // approved at 08:00 would invite the lead to SUNDAY. Refuse as-is; the card
  // stays pending and Editar fixes the day/time.
  const stale = lateDraftStaleLabel(a.draft, a.created_at, Math.floor(Date.now() / 1000));
  if (stale) {
    await postStaleApproveWarning(env, a, stale).catch((err) =>
      console.error("[approvals] stale warning failed", id, err),
    );
    return STALE_DATE;
  }
  // A person approving a draft the bot itself flagged (⚠️ guard / a claims
  // check it could not clear) answers for that text: same pre-send check as
  // an edit. A clean bot draft already passed the claims check when written.
  const held = await presendHold(env, a, a.draft, opts);
  if (held) return held;
  // «¡Buenas noches!» written at 23:18 and approved at 07:15 (2026-12-14): the
  // opening greeting follows the hour the text goes out (services/greeting-time.ts).
  const text = greetingForNow(a.draft, Math.floor(Date.now() / 1000));
  const res = await claimAndSend(env, id, "approved", text, text, opts);
  if (res.ok) {
    await markApprovedCard(env, a, text);
    await runPostSendEffects(env, id, a.phone, text, "approved");
  }
  return res;
}

/** Pure. The text of a staff edit as it is sent and stored (whitespace-trimmed). */
export function cleanEditedText(raw: string | null | undefined): string {
  return (raw ?? "").trim();
}

/**
 * Pure. True when a staff "edit" left a non-empty draft unchanged (whitespace
 * aside). Week of 2026-11-10: 4 of 43 "edited" approvals were this — Editar
 * opened, nothing changed, Enviar — which inflated the edit rate and logged
 * identical draft→final pairs into the edits log the KB editor learns from.
 */
export function isNoopEdit(draft: string | null | undefined, finalText: string): boolean {
  const norm = (s: string): string => s.replace(/\s+/g, " ").trim();
  const d = norm(draft ?? "");
  return d !== "" && d === norm(finalText);
}

/** Send an edited version of the reply, logging the draft→final edit. */
export async function editAndSend(
  env: Env,
  id: number,
  rawText: string,
  opts: SendOpts = {},
): Promise<ApprovalResult> {
  // Staff edits arrive with stray leading/trailing spaces or newlines from the
  // Slack modal / panel textarea: trim before sending AND storing.
  const finalText = cleanEditedText(rawText);
  if (!finalText) return EMPTY_DRAFT;
  const a = await loadApproval(env, id);
  if (!a) return NOT_PENDING;
  // An unchanged "edit" is an approval: record it as one and keep it out of the
  // edits log. 2026-12-01: Editar is no longer a way around the stale-date
  // refusal (two of the week's three «mañana sábado»-on-Saturday sends were
  // edited drafts). Sentences the edit kept from the draft are judged as the
  // draft's; a line the person rewrote is theirs (editedSendIssue).
  const noop = isNoopEdit(a.draft, finalText);
  const stale = editedStaleLabel(finalText, a.draft, a.created_at, Math.floor(Date.now() / 1000));
  if (stale) {
    await postStaleApproveWarning(env, a, stale).catch((err) =>
      console.error("[approvals] stale warning failed", id, err),
    );
    return STALE_DATE;
  }
  // Pre-send check: an edited text always; an unchanged "edit" only when the
  // draft was flagged (same rule as approve).
  const held = await presendHold(env, a, finalText, opts, !noop);
  if (held) return held;
  const res = await claimAndSend(env, id, noop ? "approved" : "edited", finalText, finalText, opts);
  if (res.ok) {
    if (noop) {
      await markApprovedCard(env, a, finalText);
    } else {
      await insertEdit(env.DB, a.phone, a.draft, finalText);
      await markEditedCard(env, a, finalText);
    }
    // Audits the SENT text (a human may have edited a plain answer into a
    // booking confirmation that nothing wrote to Airtable).
    await runPostSendEffects(env, id, a.phone, finalText, "edited");
  }
  return res;
}

// ---- Slack: the pre-send check as a "submit the same text twice" speed bump ----
// A Slack modal cannot wait ~2 s for the check before its 3 s ack, so the
// first submission that raises notes is held: notes go to the card's thread
// and the attempt is remembered in kv (approval id + text hash, epoch value,
// 30 min TTL). Submitting the IDENTICAL text again sends it as is (`force`);
// a changed text is checked again. ✏️ Editar reopens with the held text.

export interface SlackPresendDeps {
  checker?: PresendChecker;
  now?: () => number;
  postThread?: (env: Env, a: PendingApproval, text: string) => Promise<void>;
}

async function slackPresendSend(
  env: Env,
  id: number,
  text: string,
  kind: "edit" | "approve",
  by: string,
  send: (presend: PresendRequest) => Promise<ApprovalResult>,
  deps: SlackPresendDeps,
): Promise<ApprovalResult> {
  const now = deps.now ? deps.now() : Math.floor(Date.now() / 1000);
  const key = slackAttemptKey(id, text);
  const repeat = text ? isRepeatWithinTtl(await kvGet(env.DB, key).catch(() => null), now) : false;
  const res = await send({
    by,
    path: kind === "edit" ? "slack_edit" : "slack_approve",
    ...(repeat ? { force: true } : {}),
    ...(deps.checker ? { checker: deps.checker } : {}),
    nowSec: now,
  });
  if (!res.ok && res.reason === "review_needed") {
    await kvSet(env.DB, key, String(now));
    if (kind === "edit") await kvSet(env.DB, slackLastEditKey(id), encodeLastEdit(text, now));
    const a = await loadApproval(env, id);
    if (a) {
      await (deps.postThread ?? postApprovalThreadNote)(env, a, slackPresendNote(kind, res.notes)).catch((err) =>
        console.error("[approvals] presend thread note failed", id, err),
      );
    }
  } else if (repeat) {
    // The held attempt was used (sent, or the row resolved some other way).
    await kvDelete(env.DB, key).catch(() => {});
    if (kind === "edit") await kvDelete(env.DB, slackLastEditKey(id)).catch(() => {});
  }
  return res;
}

/** Slack ✏️ Editar submit: editAndSend behind the pre-send check. */
export async function slackEditAndSend(
  env: Env,
  id: number,
  rawText: string,
  by: string,
  deps: SlackPresendDeps = {},
): Promise<ApprovalResult> {
  const text = cleanEditedText(rawText);
  return slackPresendSend(env, id, text, "edit", by, (presend) => editAndSend(env, id, rawText, { presend }), deps);
}

/** Slack ✅ Aprobar: approveAndSend behind the pre-send check (flagged drafts only). */
export async function slackApproveAndSend(
  env: Env,
  id: number,
  by: string,
  deps: SlackPresendDeps = {},
): Promise<ApprovalResult> {
  const a = await loadApproval(env, id);
  if (!a) return NOT_PENDING;
  return slackPresendSend(env, id, (a.draft ?? "").trim(), "approve", by, (presend) => approveAndSend(env, id, { presend }), deps);
}

/** The held Slack edit text for ✏️ Editar's prefill, when still fresh. */
export async function heldSlackEditText(env: Env, id: number, now: number = Math.floor(Date.now() / 1000)): Promise<string | null> {
  try {
    return decodeLastEdit(await kvGet(env.DB, slackLastEditKey(id)), now);
  } catch {
    return null;
  }
}

/** Discard the draft without sending anything. */
export async function discardApproval(
  env: Env,
  id: number,
): Promise<ApprovalResult> {
  const a = await loadApproval(env, id);
  if (!a) return NOT_PENDING;
  const won = await claimApproval(env.DB, id, "discarded");
  if (!won) return NOT_PENDING;
  await markDiscardedCard(env, a);
  return { ok: true };
}

/** Human takes over: pause the bot for HUMAN_SNOOZE_HOURS and expire the draft. */
export async function takeoverApproval(
  env: Env,
  id: number,
): Promise<ApprovalResult> {
  const a = await loadApproval(env, id);
  if (!a) return NOT_PENDING;
  const won = await claimApproval(env.DB, id, "taken_over");
  if (!won) return NOT_PENDING;
  const hours = Number(env.HUMAN_SNOOZE_HOURS) || 8;
  await setHumanOverride(env.DB, a.phone, hours);
  await markTakenOverCard(env, a);
  return { ok: true };
}

/** Mark the contact as a student and discard the draft (no send). */
export async function markStudentFromApproval(
  env: Env,
  id: number,
): Promise<ApprovalResult> {
  const a = await loadApproval(env, id);
  if (!a) return NOT_PENDING;
  const won = await claimApproval(env.DB, id, "discarded");
  if (!won) return NOT_PENDING;
  await setContactStatus(env.DB, a.phone, "student");
  await markStudentCard(env, a);
  return { ok: true };
}

// Re-export so the /admin resume flow (W3) has a single approvals surface.
export { clearHumanOverride };
