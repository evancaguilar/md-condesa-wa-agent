// Trial-class QR check-in — the IO half (docs/trial-checkin-qr-plan.md §4/§6).
// Pure decisions live in trial-qr-core.ts.
//
//  - sendTextWithTrialQr : drop-in for sendText on THE booking confirmation.
//    Flag on + WhatsApp + a Leads record id + text ≤ 1,024 → ONE image message
//    (the lead's `?Lead=` QR) with the text as its caption; anything else →
//    exactly the plain sendText the caller made before.
//  - sendTrialQrWithCaption : "the QR with THIS caption" (attendance-confirm
//    reply, reusable by the student kit). Shares the same internals.
//
// Guarantees (both functions):
//  - sendText semantics: WindowClosedError when the 24 h window is closed,
//    OptedOutError for an opted-out contact unless `force` — checked BEFORE
//    the PNG is drawn (wa.sendMedia has no opt-out check, so it is not used).
//  - never blocks: a PNG/upload failure or a failed Graph image POST (nothing
//    delivered) → sendTextWithTrialQr sends the plain text instead.
//  - never double-sends: once the image POST returned a wamid nothing after it
//    throws (outbound row + kv marker are best-effort), so no caller retries.

import type { Contact, Env, Language } from "../types.js";
import { CLIENT } from "../client.gen.js";
import { channelOf } from "./channel.js";
import { getContact as dbGetContact, kvDelete, kvSet as dbKvSet, kvSetIfAbsent } from "../db/queries.js";
import {
  OptedOutError,
  WindowClosedError,
  postImageWithCaption,
  uploadMedia,
  type SendTextOpts,
} from "./wa.js";
import { sendText as facadeSendText } from "./send.js";
import { qrPng, trialCheckinUrl } from "./qr-png.js";
import { firstClassTokenIn } from "./cuestionario-core.js";
import { verifyToken } from "./cuestionario-token.js";
import {
  bareLeadRecordId,
  planTrialQrSend,
  trialQrBookKey,
  trialQrLine,
  trialQrReconfirmKey,
  trialQrSentKey,
} from "./trial-qr-core.js";

const WINDOW_SECONDS = 24 * 3600;

/** Is the feature on for this client? (One place so tests can override via deps.) */
export function trialQrEnabled(): boolean {
  return CLIENT.features.trialQr === true;
}

/** Test seams; every one defaults to the real implementation. */
export interface TrialQrDeps {
  /** Overrides CLIENT.features.trialQr. */
  enabled?: boolean;
  /** The plain path — exactly what the caller used before (send facade). */
  sendText?: (env: Env, phone: string, body: string, opts?: SendTextOpts) => Promise<string>;
  getContact?: (db: D1Database, phone: string) => Promise<Contact | null>;
  /** PNG of `url` uploaded to Graph → media id. */
  qrMediaId?: (env: Env, url: string) => Promise<string>;
  postImage?: typeof postImageWithCaption;
  kvSet?: (db: D1Database, key: string, value: string) => Promise<void>;
  /** Leads record id inside the text's signed first-class link, or null. */
  tokenRecordId?: (env: Env, text: string) => Promise<string | null>;
  now?: () => number;
  /** Atomic kv claim (kvSetIfAbsent): false when the key already exists. */
  claim?: (db: D1Database, key: string, value: string) => Promise<boolean>;
  /** Gives a claim back when nothing was delivered. */
  release?: (db: D1Database, key: string) => Promise<void>;
}

async function realQrMediaId(env: Env, url: string): Promise<string> {
  const png = await qrPng(url);
  return uploadMedia(env, new Blob([png], { type: "image/png" }), "qr-mdcondesa.png", "image/png");
}

/** The record id the text's own signed link was issued for (same check as afterBookingConfirmed). */
export async function tokenRecordIdIn(env: Env, text: string, nowSec?: number): Promise<string | null> {
  const token = firstClassTokenIn(text);
  if (!token || !env.CUESTIONARIO_SECRET) return null;
  const claims = await verifyToken(env.CUESTIONARIO_SECRET, token, nowSec ?? Math.floor(Date.now() / 1000));
  return "error" in claims ? null : claims.recordId;
}

export interface TrialQrSendOpts {
  /** Leads record id (a `#n` suffix is stripped). Absent ⇒ the text's signed link. */
  recordId?: string | null;
  /** The caller's existing sendText options (direction, metaExtra, force). */
  sendOpts?: SendTextOpts;
  deps?: TrialQrDeps;
}

/**
 * THE booking confirmation, with the lead's QR when possible. Returns the
 * wamid like sendText. With the flag off this is literally
 * `sendText(env, phone, text, sendOpts)` — nothing is read or written first.
 */
export async function sendTextWithTrialQr(
  env: Env,
  phone: string,
  text: string,
  opts: TrialQrSendOpts = {},
): Promise<string> {
  const deps = opts.deps ?? {};
  const plainSend = deps.sendText ?? facadeSendText;
  const plain = (): Promise<string> =>
    opts.sendOpts === undefined ? plainSend(env, phone, text) : plainSend(env, phone, text, opts.sendOpts);
  const enabled = deps.enabled ?? trialQrEnabled();
  if (!enabled) return plain();

  let tokenRecordId: string | null = null;
  const explicit = opts.recordId ?? null;
  // Only look into the token when no explicit id was given (the plan prefers it).
  if (!explicit && channelOf(phone) === "wa" && text.length <= 1024) {
    try {
      tokenRecordId = await (deps.tokenRecordId ?? tokenRecordIdIn)(env, text);
    } catch (err) {
      console.warn(`[trial_qr] token check failed for ${phone}: ${String(err)}`);
    }
  }
  // One contact read serves the language AND the window/opt-out guards.
  let contact: Contact | null;
  try {
    contact = await (deps.getContact ?? dbGetContact)(env.DB, phone);
  } catch (err) {
    console.warn(`[trial_qr] ${phone}: contact read failed (${String(err)}); plain confirmation`);
    return plain();
  }
  const lang: Language = contact?.lang === "en" ? "en" : "es";
  const plan = planTrialQrSend({
    enabled,
    channel: channelOf(phone),
    text,
    recordId: explicit,
    tokenRecordId,
    line: trialQrLine(lang, CLIENT.copy),
  });
  if (plan.send === "plain") {
    if (plan.why !== "flag_off") console.log(`[trial_qr] ${phone}: plain confirmation (${plan.why})`);
    return plain();
  }
  // Once per Leads record (trialQrBookKey): a rebook or a second
  // confirmation path for the same record goes as today's plain text.
  const bookKey = trialQrBookKey(plan.recordId);
  const nowSec = deps.now ? deps.now() : Math.floor(Date.now() / 1000);
  let claimed: boolean;
  try {
    claimed = await (deps.claim ?? kvSetIfAbsent)(env.DB, bookKey, String(nowSec));
  } catch (err) {
    console.warn(`[trial_qr] ${phone}: book claim failed (${String(err)}); plain confirmation`);
    return plain();
  }
  if (!claimed) {
    console.log(`[trial_qr] ${phone}: plain confirmation (QR already sent with a booking of ${plan.recordId})`);
    return plain();
  }
  const giveBack = (): Promise<void> => (deps.release ?? kvDelete)(env.DB, bookKey).catch(() => {});
  let res: QrOutcome;
  try {
    res = await trySendQr(env, phone, plan.recordId, plan.caption, opts.sendOpts, deps, contact);
  } catch (err) {
    // Window closed / opted out: nothing delivered — the claim goes back, the
    // caller gets sendText's own error exactly as before.
    await giveBack();
    throw err;
  }
  if (res.ok) return res.wamid;
  // Nothing was delivered (PNG / upload / Graph POST failed) → today's text.
  await giveBack();
  console.warn(`[trial_qr] ${phone}: QR not sent (${res.error}); plain confirmation instead`);
  return plain();
}

/**
 * The QR for `recordId` with THIS caption. Throws WindowClosedError /
 * OptedOutError like sendText, and any error that left NOTHING delivered (so
 * the caller can fall back). Once delivered it never throws.
 */
export async function sendTrialQrWithCaption(
  env: Env,
  phone: string,
  recordId: string,
  caption: string,
  opts: { sendOpts?: SendTextOpts; deps?: TrialQrDeps } = {},
): Promise<string> {
  const deps = opts.deps ?? {};
  const res = await trySendQr(env, phone, recordId, caption, opts.sendOpts, deps);
  if (res.ok) return res.wamid;
  throw res.cause;
}

type QrOutcome = { ok: true; wamid: string } | { ok: false; error: string; cause: unknown };

/**
 * Shared core. Guard errors (window / opt-out) are THROWN — same contract as
 * sendText. Every other failure before delivery comes back as {ok:false}.
 */
async function trySendQr(
  env: Env,
  phone: string,
  recordId: string,
  caption: string,
  sendOpts: SendTextOpts | undefined,
  deps: TrialQrDeps,
  preRead?: Contact | null,
): Promise<QrOutcome> {
  if (channelOf(phone) !== "wa") {
    return { ok: false, error: "not WhatsApp", cause: new Error("trial QR: WhatsApp only") };
  }
  // 1. sendText's guards, before any work.
  let contact: Contact | null;
  if (preRead !== undefined) {
    contact = preRead;
  } else {
    try {
      contact = await (deps.getContact ?? dbGetContact)(env.DB, phone);
    } catch (err) {
      return { ok: false, error: `contact read: ${String(err)}`, cause: err };
    }
  }
  if (sendOpts?.force !== true && contact?.status === "opted_out") throw new OptedOutError(phone);
  const nowSec = deps.now ? deps.now() : Math.floor(Date.now() / 1000);
  if (nowSec - (contact?.last_inbound_at ?? 0) >= WINDOW_SECONDS) throw new WindowClosedError(phone);

  // 2. Draw + upload. Failure ⇒ nothing delivered.
  let mediaId: string;
  try {
    mediaId = await (deps.qrMediaId ?? realQrMediaId)(env, trialCheckinUrl(recordId));
  } catch (err) {
    return { ok: false, error: `qr/upload: ${String(err)}`, cause: err };
  }

  // 3. The Graph POST. A throw here ⇒ nothing delivered.
  let wamid: string;
  try {
    const r = await (deps.postImage ?? postImageWithCaption)(env, phone, mediaId, caption, {
      ...(sendOpts?.direction ? { direction: sendOpts.direction } : {}),
      metaExtra: { ...(sendOpts?.metaExtra ?? {}), trialQr: recordId },
    });
    wamid = r.wamid;
  } catch (err) {
    return { ok: false, error: `image send: ${String(err)}`, cause: err };
  }

  // 4. Delivered. Bookkeeping is best-effort and can never throw out of here.
  try {
    await (deps.kvSet ?? dbKvSet)(env.DB, trialQrSentKey(recordId), String(nowSec));
  } catch (err) {
    console.error(`[trial_qr] ${phone}: QR delivered (${wamid}) but kv marker failed: ${String(err)}`);
  }
  return { ok: true, wamid };
}

// Re-exported so callers that catch need a single import.
export { WindowClosedError, OptedOutError };

/** Test seams for reconfirmWithTrialQr (claim / release live on TrialQrDeps). */
export type ReconfirmDeps = TrialQrDeps;

/**
 * Gate 5b' (features.trialQr): the lead confirmed attendance after a reminder
 * → reply with their QR (caption trialQrReconfirm*). Once per Leads record,
 * ever (kv claim trialQrReconfirmKey; with the booking QR that is two in all).
 * true ⇒ the QR went out (no brain turn). false ⇒ nothing was sent and the
 * gate keeps today's behaviour: no record id on the reminder rows, no copy,
 * not WhatsApp, already sent for this record, or the send failed (any failure
 * gives the claim back: nothing was delivered). Never throws.
 */
export async function reconfirmWithTrialQr(
  env: Env,
  phone: string,
  a: { recordId: string | null; caption: string | null; nowSec: number },
  deps: ReconfirmDeps = {},
): Promise<boolean> {
  const recordId = bareLeadRecordId(a.recordId);
  if (!recordId || !a.caption || channelOf(phone) !== "wa") return false;
  const key = trialQrReconfirmKey(recordId);
  let claimed = false;
  try {
    claimed = await (deps.claim ?? kvSetIfAbsent)(env.DB, key, String(a.nowSec));
  } catch (err) {
    console.warn(`[trial_qr] reconfirm claim failed for ${phone}: ${String(err)}`);
    return false;
  }
  if (!claimed) return false;
  try {
    await sendTrialQrWithCaption(env, phone, recordId, a.caption, { deps });
    return true;
  } catch (err) {
    await (deps.release ?? kvDelete)(env.DB, key).catch(() => {});
    console.warn(`[trial_qr] reconfirm QR not sent to ${phone}: ${String(err)}`);
    return false;
  }
}
