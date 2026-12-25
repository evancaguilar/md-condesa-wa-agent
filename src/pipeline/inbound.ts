// Inbound pipeline. Gate order is EXACTLY as architecture.md §Inbound pipeline:
// dedupe → kill switch → opt-out → reto login → gift → campaign tagging → promo button → student → arrival help
// → human override → crisis → campaign first-reply → 8s debounce → acknowledgement gate → brain → route reply.
// Brain/Slack/Airtable arrive as injected ports.

import type {
  AdRef,
  BrainResult,
  Campaign,
  ConvoContext,
  FollowupWrite,
  Env,
  Ports,
  StoredMessage,
} from "../types.js";
import {
  cancelFollowups,
  cancelPendingApprovals,
  createApproval,
  getContact,
  getPendingApprovals,
  supersedeApproval,
  hasOutboundMessage,
  insertMessageIfNew,
  isBotEnabled,
  kvGet,
  kvSet,
  kvSetIfAbsent,
  kvClaimIfAbsentOrOlder,
  kvDelete,
  newestInboundWamid,
  recentMessages,
  scheduleFollowup,
  setApprovalSlackTs,
  setContactName,
  setContactNameIfEmpty,
  setContactStatus,
  setHumanOverride,
  touchLastInbound,
  upsertContact,
} from "../db/queries.js";
import { withTemplateText } from "../services/template-text.js";
import { flagOptOutInAirtable, syncLead, syncWebSource } from "../services/lead-sync.js";
import { refreshLeadInterest } from "../services/lead-interest-db.js";
import {
  appendCampaignAdId,
  cancelFollowupsByKinds,
  getActiveCampaigns,
  getCampaign,
  getTrainingWheels,
  hasScheduledFollowupOfKind,
  setContactAdRef,
  setContactCampaign,
  liveTrialRows,
  trialReminderRows,
} from "../db/queries-admin.js";
import { upcomingTrialDateFromReminders } from "../services/booking-guard.js";
import { claimsBooking } from "../services/booking-claims.js";
import {
  FIRST_REPLY_RESEND_COOLDOWN_SECONDS,
  adIdToLearn,
  adTextForMatch,
  firstReplyDecision,
  firstReplyFor,
  firstReplyKey,
  hasRealQuestion,
  matchCampaignTiered,
  normalizeText,
  shouldSkipCannedWelcome,
  slotQueryForCampaign,
  SLOT_PLACEHOLDER,
} from "./campaigns.js";
import { nextTrialSlot } from "../cron/next-slot.js";
import { greetingName } from "../cron/display-name.js";
import { handleReminderReply } from "../services/trial-confirm.js";
import { typedAffirmativeConfirms } from "./reminder-reply.js";
import { reconfirmWithTrialQr, sendTextWithTrialQr, trialQrEnabled } from "../services/trial-qr.js";
import { firstTimeQrCaption, reminderRecordId, trialQrReconfirmCaption, trialQrSentKey } from "../services/trial-qr-core.js";
import {
  detectLeadCancel,
  isCancelledTrial,
  recentCancelIntent,
  trialCancelledKey,
  type LeadCancelIntent,
} from "./lead-cancel.js";
import { applyLeadCancellation } from "../services/trial-cancel.js";
import { captureOriginAnswer, readOriginState } from "../services/origin-question.js";
import { recentOriginAnswer } from "../services/origin-question-core.js";
import { offloadTurn } from "./turn-offload.js";
import {
  OVERRIDE_CHECK_PREFIX,
  armOverrideCheck,
  decideOverrideCheck,
  overrideCheckKey,
  overrideFromStaffReply,
  overrideRouting,
  parseOverrideCheck,
} from "./override-check.js";
import { isOptOut, isOptOutBurst, OPT_OUT_BURST_SECONDS } from "./opt-out.js";
import { autoResponderNote, autoResponderResumeNote, autoResponderSignal } from "./auto-responder.js";
import {
  RETURNING_COOLDOWN_SECONDS,
  isReturningRequest,
  returningOptOutTask,
  studentAckText,
} from "./returning-contact.js";
import { detectDecline, isOutOfTown, routeDeclineSource, shouldClearDecline } from "./decline.js";
import { armComebackFromInbound, comebackDueAt } from "../cron/comeback.js";
import { applyDecline, clearDecline, getDeclineMarker } from "../services/decline-stop.js";
import { isRetoLoginRequest, retoLoginConfigured } from "./reto-login.js";
import { isRedLoginRequest, redLoginConfigured } from "./red-login.js";
import { requestRedLogin, requestRetoLogin, type SiteLoginOutcome } from "../services/site-login.js";
import { giftRequest } from "./gift.js";
import { handleGift } from "../services/gift-reply.js";
import { hasBuyIntent } from "../cron/nudge-signals.js";
import { skipAcknowledgementTurn } from "./ack-gate.js";
import { compileSafetyPatterns, matchesSafety } from "./safety.js";
import { sendText, WindowClosedError } from "../services/send.js";
import { afterBookingConfirmed, personalizeBookingConfirmation } from "../services/cuestionario.js";
import { isSameDayConfirm, sendDirectionsVideo } from "../services/directions-video.js";
import {
  bookingSlot,
  burstHasQuestion,
  claimBookingConfirmation,
  duplicateSuppressedNote,
  isStaleBookingRestatement,
  lastConfirmationAt,
  releaseBookingConfirmation,
} from "../services/confirm-once.js";
import { channelOf, displayContact } from "../services/channel.js";
import {
  bookingApprovalKey,
  awaitingReplyKey,
  guardedApprovalKey,
  surenessKey,
  escalationKey,
  reasonKindKey,
} from "../services/approvals.js";
import {
  classifyEscalation,
  escalationAlertsOwner,
  escalationNeedsTask,
  privateClassAlertText,
} from "../services/slack-timeouts.js";
import {
  evaluateAutoSendLane,
  getAutoSendCount,
  releaseAutoSendSlot,
  surenessOf,
  tryClaimAutoSendSlot,
} from "../services/auto-send.js";
import { CLIENT } from "../client.gen.js";
import { decideAutoConfirm } from "../services/auto-confirm.js";
import { isNoReplySentinel } from "../brain/prompt.js";
import { dashboardChatUrl } from "../services/dashboard-link.js";
import { alertNote, taskNote } from "../cron/deps.js";
import {
  handoffAckText,
  handoffButtonFor,
  handoffNoteText,
  humansOnlyPromo,
  isOptOutButton,
  isOptOutButtonLabel,
} from "./promo-button.js";
import {
  fetchMediaBytes,
  fetchMediaBytesFromUrl,
  transcribe,
} from "../services/media.js";
import { lookupAdMeta } from "../services/ad-meta.js";
import { noteCampaignMiss } from "../services/campaign-miss.js";
import { loadOfferContext } from "../services/lead-stage.js";
import { attributionFor, decorateBookingLinks } from "../services/booking-link.js";
import {
  googleClickKey,
  googleRefKey,
  parseGoogleClickCode,
  parseGoogleClickRef,
  parseStoredGoogleClick,
  parseStoredWebSource,
  webSourceKey,
  type GoogleClick,
} from "../services/google-click.js";
import {
  bookingMarkerLive,
  bookingRecordedKey,
  finalizeBooking,
  parseBookingRecordedMarker,
  planBookingSequences,
  type FinalizeBookingInput,
} from "../services/booking-core.js";
import { armNudges, BOOKING_KINDS, cancelNudges } from "../cron/nudges.js";
import { loadCoursePaid } from "../cron/course-followups.js";
import { asksPrivateClass, promiseOwnerAlertText, promisesHumanContact, routeHandoffSource } from "./handoff.js";
import { applyHandoff } from "../services/handoff-hold.js";
import { classifyProgram, parseQualification } from "../cron/nudge-copy.js";
import { BOOKING_LEAD_KIND, bookingLeadMessage, bookingLeadMeta } from "../services/booking-lead-time.js";
import { writeOpsLog } from "../services/ops-log.js";
import { mergeQualUpdate, programSignalUpdate } from "../services/program-signal.js";
import { leadRunBodies, loadChatTruthSwitches, profileUpdateForTurn, reviveAskedDaysFor } from "../services/chat-truth.js";
import { loadReplySwitches } from "../services/reply-switches.js";
import { ARRIVAL_HELP_SWITCH, BLAST_TAP_CONFIRM_SWITCH, loadBookingQualitySwitches } from "../services/booking-quality.js";
import {
  ARRIVAL_COOLDOWN_SECONDS,
  arrivalHelpKey,
  arrivalHelpText,
  arrivalTaskNote,
  isArrivalQuestion,
  trialToday,
} from "./arrival-help.js";
import { blastBookingKey, blastBookingMarker, isSoftExcuse, releasesBlastBooking } from "./blast-reply.js";
import { bookingVersions } from "../services/cuestionario-core.js";
import {
  attachScheduleFor,
  scheduleImageOnFor,
  scheduleImageApprovalKey,
  sendScheduleImageAfterText,
  withScheduleMarker,
} from "../services/schedule-image.js";
import { RESIDENCY_GATE_KEY, dropInPrices } from "../services/residency.js";
import {
  COURSE_FOLLOWUPS_KEY,
  COURSE_FREE_DAY_KEY,
  COURSE_PRESALE_KEY,
  COURSE_TRIAL_FIRST_KEY,
  activeCourseFor,
  coursePresaleSoldKey,
  isCourseLead,
  parsePresaleSold,
} from "../services/course.js";
import { isEventLead } from "../services/event.js";
import { detectLanguage } from "../services/lang-detect.js";
import { setQualification } from "../db/queries.js";
import type { InboundReferral } from "../routes/webhook-parse.js";

// Crisis patterns compiled once per isolate (empty when the feature is off).
const SAFETY_PATTERNS =
  CLIENT.features.safety && CLIENT.safety
    ? compileSafetyPatterns(CLIENT.safety)
    : [];
const DEBOUNCE_MS = 8000;
const HISTORY_LIMIT = 20;
// 7 days (was 48h, 2026-10-11): the brain trims to 48h itself unless the lead
// has a child qualification or a live booking (claude.ts trimHistory).
const HISTORY_WINDOW_SECONDS = 7 * 24 * 3600;
const PROMO_HANDOFF_PAUSE_HOURS = 12;
const WINDOW_SECONDS = 24 * 3600;

export interface InboundMessage {
  wamid: string;
  phone: string;
  body: string;
  ts: number;
  /** Message kind from the parser ("text"|"audio"|"image"|...). Absent = text-ish. */
  kind?: string;
  /** WhatsApp profile (push) name from the webhook, if present. */
  profileName?: string;
  /** Click-to-WhatsApp ad referral rider (parsed from the webhook), if present. */
  referral?: InboundReferral;
  /** Media rider (audio/image/video/document/sticker), if present. WA media
   *  carries a Graph mediaId; IG/FB attachments carry a direct CDN mediaUrl. */
  media?: {
    mediaId?: string;
    mediaUrl?: string;
    mimeType: string | null;
    filename?: string | null;
  };
}

/** Failure body stored when a voice note can't be transcribed. */
const VOICE_FAIL_BODY = "[nota de voz — no se pudo transcribir]";

/** Placeholder bodies for visual media (shown in transcripts + brain history). */
const MEDIA_PLACEHOLDER: Record<string, string> = {
  image: "[imagen]",
  video: "[video]",
  document: "[documento]",
  sticker: "[sticker]",
};

export async function processInbound(
  env: Env,
  ctx: ExecutionContext,
  ports: Ports,
  msg: InboundMessage,
): Promise<void> {
  // 0. Media pre-processing BEFORE dedupe so the stored row is complete.
  // Voice notes: fetch + transcribe (failures degrade to a marker body — the
  // brain then goes low-confidence / asks them to write it; never throws).
  // Visual media (image/video/document/sticker): keep caption as body (or a
  // placeholder) and stash the media id in meta so the dashboard can render it.
  let body = msg.body;
  let meta: Record<string, unknown> | null = null;
  const isAudio = msg.media && (msg.kind === "audio" || msg.kind === undefined);
  if (msg.media && isAudio) {
    const bytes = msg.media.mediaId
      ? await fetchMediaBytes(env, msg.media.mediaId)
      : msg.media.mediaUrl
        ? await fetchMediaBytesFromUrl(msg.media.mediaUrl)
        : null;
    const transcript = bytes ? await transcribe(env, bytes) : null;
    const mediaRef = msg.media.mediaId
      ? { mediaId: msg.media.mediaId }
      : { mediaUrl: msg.media.mediaUrl };
    if (transcript) {
      body = transcript;
      meta = { voice: true, ...mediaRef, mimeType: msg.media.mimeType };
    } else {
      body = VOICE_FAIL_BODY;
      meta = { voice: true, failed: true, ...mediaRef, mimeType: msg.media.mimeType };
    }
  } else if (msg.media && msg.kind && MEDIA_PLACEHOLDER[msg.kind]) {
    if (!body.trim()) body = MEDIA_PLACEHOLDER[msg.kind]!;
    meta = {
      type: msg.kind,
      mimeType: msg.media.mimeType,
    };
    if (msg.media.mediaId) meta.mediaId = msg.media.mediaId;
    if (msg.media.mediaUrl) meta.mediaUrl = msg.media.mediaUrl;
    if (msg.media.filename) meta.filename = msg.media.filename;
  }
  // Google Ads click ref the site appends to its WhatsApp prefill
  // ("… [ref gclid:<id>:<ts>]"): stripped from the body BEFORE it is stored, so
  // the brain/Slack/dashboard never see it; kept on the bubble's meta and, in
  // 1a below, in kv for the Leads gclid / gclid_time columns.
  // Since attribution.js v8 the prefill carries only a short code
  // ("… [K7M2QX]"); the click itself was POSTed to /g at page load and waits in
  // kv. The long ref above is still parsed for pages cached before v8.
  const gRef = parseGoogleClickRef(body);
  let googleClick: GoogleClick | null = null;
  // Where the visitor first reached the site (attribution.js v13: every
  // visitor's prefill carries a code, ad or not) → Leads «Fuente web».
  let webSource: string | null = null;
  if (gRef.click) {
    googleClick = gRef.click;
    body = gRef.body;
    meta = meta ?? {};
    meta.googleClick = googleClick;
  } else {
    const gCode = parseGoogleClickCode(body);
    if (gCode.code) {
      body = gCode.body;
      meta = meta ?? {};
      meta.googleCode = gCode.code;
      try {
        const stored = await kvGet(env.DB, googleRefKey(gCode.code));
        googleClick = parseStoredGoogleClick(stored);
        webSource = parseStoredWebSource(stored);
      } catch (err) {
        console.warn("[inbound] google code lookup failed", msg.phone, err);
      }
      if (googleClick) meta.googleClick = googleClick;
      if (webSource) meta.webSource = webSource;
    }
  }
  // Per-message ad context: lets the dashboard show "respondió a un anuncio"
  // on THIS bubble (contact.ad_ref below keeps only the first attribution).
  if (msg.referral && (msg.referral.headline || msg.referral.sourceId)) {
    meta = meta ?? {};
    meta.adRef = {
      headline: msg.referral.headline,
      body: msg.referral.body,
      thumbnailUrl: msg.referral.thumbnailUrl ?? null,
      sourceId: msg.referral.sourceId,
    };
  }

  // 1. Dedupe: INSERT OR IGNORE; existing row ⇒ drop the event entirely.
  const inserted = await insertMessageIfNew(env.DB, {
    wamid: msg.wamid,
    phone: msg.phone,
    direction: "in",
    body,
    ts: msg.ts,
    meta: meta ? JSON.stringify(meta) : null,
  });
  if (!inserted) return;

  // Reactions (👍/❤️ on one of our messages): stored above so the dashboard
  // shows "[reaccionó ❤️]", but they end here — no brain/approval (a reaction
  // needs no reply), and no touchLastInbound (a reaction does NOT reopen the
  // 24h service window, so counting it would fake an open window).
  if (msg.kind === "reaction") {
    await upsertContact(env.DB, { phone: msg.phone });
    return;
  }

  await upsertContact(env.DB, { phone: msg.phone });
  // WhatsApp push name → contact.name, fill-if-empty only (never overwrite a
  // real name learned in conversation). Gives Airtable a name from message #1,
  // like ManyChat did.
  if (msg.profileName) {
    await setContactNameIfEmpty(env.DB, msg.phone, msg.profileName);
  }
  await touchLastInbound(env.DB, msg.phone, msg.ts);

  // 1a. Ad attribution: on the first inbound carrying a click-to-WhatsApp
  // referral, persist it (only when the contact has none yet — keep the
  // original attribution). Best-effort; failure must not block the reply path.
  if (msg.referral) {
    const contactForAd = await getContact(env.DB, msg.phone);
    if (contactForAd && contactForAd.ad_ref === null) {
      const adRef: AdRef = {
        sourceId: msg.referral.sourceId,
        headline: msg.referral.headline,
        body: msg.referral.body,
        sourceUrl: msg.referral.sourceUrl,
        ctwaClid: msg.referral.ctwaClid,
        thumbnailUrl: msg.referral.thumbnailUrl ?? null,
      };
      await setContactAdRef(env.DB, msg.phone, JSON.stringify(adRef));
    }
  }
  // Google click: first one wins, like ad_ref. Written before the Airtable
  // sync below so this very message's lead_created/campaign_matched carries it.
  if (googleClick) {
    try {
      await kvSetIfAbsent(env.DB, googleClickKey(msg.phone), JSON.stringify(googleClick));
    } catch (err) {
      console.warn("[inbound] google click store failed", msg.phone, err);
    }
  }
  if (webSource) {
    try {
      await kvSetIfAbsent(env.DB, webSourceKey(msg.phone), webSource);
    } catch (err) {
      console.warn("[inbound] web source store failed", msg.phone, err);
    }
  }

  // 1b. Cancel any pending lead-nudge drip: every new inbound resets it. The
  // drip re-arms after the next bot reply (auto-send or approved). Runs before
  // the gates so the drip is cleared even for kill-switch/override/opt-out paths.
  await cancelNudges(env, msg.phone);
  // Same reset for a staff "send later": the lead spoke first, so the queued
  // text must not go out. This clears the dashboard card immediately; the
  // fire-time last_inbound_at check in cron/followups is the race-proof twin.
  await cancelFollowupsByKinds(env.DB, msg.phone, ["staff_later"]);

  // 1c. The lead calls off a booked trial ("ya no voy a poder ir", "lo
  // dejamos para otro día"; audit 2026-10-14/21: reminders and the no-show
  // touch kept going out). Not a gate — like 1b it runs before them, so the
  // reminders stop even under kill switch / override, and the turn continues
  // to the brain, which gets a <cancelacion> hint to offer a new date. Only a
  // detector hit costs a query; no armed trial ⇒ nothing happens. Fail-soft.
  let leadCancel: LeadCancelIntent | null = null;
  const cancelIntent = detectLeadCancel(body);
  if (cancelIntent) {
    try {
      const res = await applyLeadCancellation(env, msg.phone, body, cancelIntent, {
        postTaskNote: (t) => taskNote(ports.slack, t),
      });
      if (res) leadCancel = cancelIntent;
    } catch (err) {
      console.warn("[inbound] lead cancellation failed", msg.phone, err);
    }
  }

  // 1c'. A soft "can't" ("es que trabajo", "no puedo", "me equivoqué") within
  // 48 h of a booking that followed a template button tap releases that class
  // (pipeline/blast-reply.ts, kv `blast_tap_confirm`; deep dive 2026-12-15: a
  // tapped «Domingo» stayed booked after the lead said they work that day).
  // Same path and same hint as 1c. A kv read only on a detector hit. Fail-soft.
  if (!leadCancel && isSoftExcuse(body)) {
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      if (
        releasesBlastBooking(await kvGet(env.DB, blastBookingKey(msg.phone)), body, nowSec) &&
        (await kvGet(env.DB, BLAST_TAP_CONFIRM_SWITCH)) !== "0"
      ) {
        const res = await applyLeadCancellation(env, msg.phone, body, "reschedule", {
          postTaskNote: (t) => taskNote(ports.slack, t),
        });
        if (res) {
          leadCancel = "reschedule";
          await kvDelete(env.DB, blastBookingKey(msg.phone));
        }
      }
    } catch (err) {
      console.warn("[inbound] blast booking release failed", msg.phone, err);
    }
  }

  // 1d. "¿Cómo nos encontraste?" answer (services/origin-question.ts). Not a
  // gate: only reads a message while the question is open (one kv read), writes
  // the answer to Leads.Canal, and the turn continues — the brain gets an
  // <origen> hint so it just says thanks. Fail-soft (never throws).
  let originAnswer = await captureOriginAnswer(env, msg.phone, body, Math.floor(Date.now() / 1000));

  // 2. Global kill switch.
  if (!(await isBotEnabled(env.DB))) {
    await taskNote(ports.slack, 
      `Bot en pausa (kill switch). Mensaje de ${msg.phone}: ${body}`,
    );
    return;
  }

  // 3. Opt-out. CRM flag + ops_log note go out BEFORE the confirmation send so
  // the baja is visible to the team even if that send fails.
  // v2: the last ≤3 inbound messages within 2 min count as ONE text (2026-10-10
  // …4595: "No me interesa…" / "Gracias" / "Ya no me manden mensaje.").
  let optOut = isOptOut(body);
  // One-tap opt-out quick reply on ANY template (promo-button.ts): no D1 read.
  if (!optOut) optOut = isOptOutButtonLabel(msg.kind, body);
  if (!optOut && msg.kind === "button") {
    try {
      const recent = await recentMessages(env.DB, msg.phone, 20, Math.floor(Date.now() / 1000) - HISTORY_WINDOW_SECONDS);
      optOut = isOptOutButton(msg.kind, body, recent);
    } catch (err) {
      console.warn("[inbound] opt-out button read failed", msg.phone, err);
    }
  }
  if (!optOut) {
    try {
      const recent = await recentMessages(env.DB, msg.phone, 6, msg.ts - OPT_OUT_BURST_SECONDS);
      optOut = isOptOutBurst(recent.map((m) => ({ body: m.body, ts: m.ts, direction: m.direction })));
    } catch (err) {
      console.warn("[inbound] opt-out burst read failed", msg.phone, err);
    }
  }
  if (optOut) {
    await applyOptOut(env, ports, msg.phone, {
      note: `🚫 ${msg.phone} se dio de baja (opt-out). Seguimientos cancelados.`,
      waitUntil: (p) => ctx.waitUntil(p),
    });
    try {
      await sendText(
        env,
        msg.phone,
        "Listo, no te enviaremos más mensajes. Si cambias de opinión, escríbenos cuando quieras. 🙌",
        { force: true }, // the one legitimate text to an opted-out contact
      );
    } catch (err) {
      if (!(err instanceof WindowClosedError)) throw err;
    }
    return;
  }

  // 3-dec. Declined stop (pipeline/decline.ts). Not a gate — the turn goes on
  // and the bot still answers (its reply is the one re-invite / the close);
  // this only stops the chase: pending nudges/drips/chains/blast rows are
  // cancelled and nothing re-arms. Only a detector hit costs D1 reads.
  const declineHit = detectDecline(body);
  if (declineHit) {
    try {
      const c = await getContact(env.DB, msg.phone);
      // "Me encuentro en Tamaulipas" from someone walking to their class is a
      // street, not a state: with a class on the books an out-of-town reading
      // alone never stops anything.
      const onTheirWay =
        declineHit === "objection" && isOutOfTown(body) && (await hasScheduledFollowupOfKind(env.DB, msg.phone, BOOKING_KINDS));
      if (c?.status !== "student" && !onTheirWay) {
        await applyDecline(env.DB, msg.phone, declineHit, {
          text: body,
          postNote: (t, meta) => ports.slack.postNote(t, { kind: "decline", meta }),
        });
      }
    } catch (err) {
      console.warn("[inbound] decline stop failed", msg.phone, err);
    }
  } else if (comebackDueAt(body, Math.floor(Date.now() / 1000)) !== null) {
    // 3-dec'. A dated deferral ("hasta enero", "la próxima semana") arms ONE
    // comeback on that date (cron/comeback.ts). Not a gate: the turn goes on.
    // Detector first; reads only on a hit; a failure never costs the turn.
    try {
      await armComebackFromInbound(env, await getContact(env.DB, msg.phone), body, Math.floor(Date.now() / 1000));
    } catch (err) {
      console.warn("[inbound] comeback arm failed", msg.phone, err);
    }
  }

  // 3a. Reto course login (md-condesa-site /reto/entrar/ → "…entrar a mis cursos
  // del Reto [CURSOS]"). Deterministic: the site checks the Airtable `fundamentos` tag
  // and returns the exact reply (one-time login link, or "not found"); we relay
  // it. Runs BEFORE campaign tagging / lead sync / brain, so a member logging in
  // is never filed as a lead (no Leads row, no drip, no approval). Inert until
  // RETO_LOGIN_URL + RETO_BOT_SECRET are set. WhatsApp only (the site matches
  // on the phone number).
  if (channelOf(msg.phone) === "wa" && retoLoginConfigured(env) && isRetoLoginRequest(body)) {
    await handleRetoLogin(env, ports, msg.phone);
    return;
  }

  // 3a-red. Red MD Condesa login (md-condesa-site /red/ → "…entrar a la Red MD
  // Condesa [RED]"). Same relay, same reasons and same RETO_BOT_SECRET as 3a;
  // inert until RED_LOGIN_URL is set too. After 3a, so [CURSOS] wins if a
  // message carries both markers.
  if (channelOf(msg.phone) === "wa" && redLoginConfigured(env) && isRedLoginRequest(body)) {
    await handleRedLogin(env, ports, msg.phone);
    return;
  }

  // 3a'. Gift memberships (md-condesa-site /regalo/, pipeline/gift.ts): the buyer
  // saving the link, or the recipient of an activated gift. Deterministic: the
  // row in Airtable «Regalos» is checked by reference and by the sender's number.
  // Before campaign tagging and the human-override pause on purpose: these people
  // already paid, and a paused chat must still answer them. kv `gift_whatsapp` "0" = off.
  const giftReq = channelOf(msg.phone) === "wa" && CLIENT.gifts ? giftRequest(body) : null;
  if (giftReq && (await handleGift(env, ports.slack, msg.phone, body, giftReq))) return;

  // 3b. Campaign tagging. Precedence: trigger phrase (designed prefill — one
  // ad's several ice-breaker prefills can route to DIFFERENT campaigns) →
  // exact ad-id → ad keywords vs creative text + Ads-Manager ad name / Meta
  // campaign name (Graph API lookup, kv-cached, fail-soft). The keyword tier
  // covers brand-new ads whose ids nobody registered AND prefills Meta
  // rewrote/localized; a keyword/trigger match on a referral AUTO-LEARNS the
  // new ad id into the campaign — Evan mints new ads ~daily, manual id
  // registration doesn't scale. Only active campaigns.
  const activeCampaigns = await getActiveCampaigns(env.DB);
  let matchedCampaign: Campaign | null = null;
  if (activeCampaigns.length > 0) {
    let adMetaNorm = "";
    if (msg.referral?.sourceId) {
      const adMeta = await lookupAdMeta(env, msg.referral.sourceId);
      if (adMeta) {
        adMetaNorm = normalizeText(
          `${adMeta.name ?? ""} ${adMeta.campaignName ?? ""}`,
        );
      }
    }
    const adTextNorm = [adTextForMatch(msg.referral), adMetaNorm].filter(Boolean).join(" ");
    const match = matchCampaignTiered({
      sourceId: msg.referral?.sourceId,
      adTextNorm,
      bodyNorm: normalizeText(body),
      campaigns: activeCampaigns,
    });
    // A fresh ad click that matches NOTHING must also CLEAR any stale campaign
    // tag — otherwise the brain answers with the old campaign's info (seen
    // live: a mananas-999 click still branded as Reto from a July attribution).
    if (match === null && msg.referral) {
      await setContactCampaign(env.DB, msg.phone, null);
    }
    if (match !== null) {
      matchedCampaign = activeCampaigns.find((c) => c.id === match.id) ?? null;
      await setContactCampaign(env.DB, msg.phone, match.id);
      // Auto-learn: best-effort, off the reply path; the ops_log note fires only
      // on a real append (once per new ad, not per message).
      const learnId = adIdToLearn(match, msg.referral?.sourceId, { campaigns: activeCampaigns, adTextNorm });
      if (learnId !== null && matchedCampaign) {
        const campaignName = matchedCampaign.name;
        ctx.waitUntil(
          appendCampaignAdId(env.DB, match.id, learnId)
            .then((learned) =>
              learned
                ? ports.slack.postNote(
                    `🔗 Anuncio ${learnId} vinculado automáticamente a la campaña «${campaignName}» (coincidió por el texto del anuncio).`,
                    { kind: "campaign" },
                  )
                : undefined,
            )
            .catch((err) =>
              console.error(
                `[inbound] ad-id auto-learn failed (campaign ${match.id}):`,
                err,
              ),
            ),
        );
      }
    }
  }
  // 3b'. An ad the bot has no campaign for: one owner note per ad per CDMX day
  // (services/campaign-miss.ts). Off the reply path; nothing changes for the lead.
  if (msg.referral && matchedCampaign === null) {
    const referral = msg.referral;
    ctx.waitUntil(noteCampaignMiss(env.DB, ports.slack, referral, Math.floor(Date.now() / 1000)));
  }

  let contact = await getContact(env.DB, msg.phone);
  if (!contact) return;

  // Program signal (2026-09-30): "2 años", "mi hija", "18 meses" → store
  // audience/discipline now, not only at booking, so nudges and blast
  // audiences stop filing unbooked parents as adults. Side effect only — not
  // a gate; fail-soft. 2026-10-11: also the child's AGE (a bare "5" counts
  // when our previous message asked for it) → child_age_months + program, and
  // the discipline of the ad they tapped when none is stored yet.
  try {
    const prior = await recentMessages(env.DB, msg.phone, 6);
    const lastOut = [...prior].reverse().find((m) => m.direction !== "in");
    let adText = matchedCampaign?.ad_keywords ?? "";
    if (contact.ad_ref) {
      try {
        const r = JSON.parse(contact.ad_ref) as { headline?: string | null; body?: string | null };
        adText = `${r.headline ?? ""} ${r.body ?? ""} ${adText}`;
      } catch {
        // malformed ad_ref: campaign keywords only
      }
    }
    const merged = programSignalUpdate(parseQualification(contact), {
      body,
      lastOutboundBody: lastOut?.body ?? null,
      adText,
    });
    if (merged) {
      const q = JSON.stringify(merged);
      await setQualification(env.DB, msg.phone, q);
      contact = { ...contact, qualification: q };
    }
  } catch (err) {
    console.warn("[inbound] program signal failed", msg.phone, err);
  }

  // Language of what the lead just wrote (2026-10-24): contacts.lang was never
  // updated, so every lead stayed "es" and the brain answered English in
  // Spanish. Unclear messages keep the stored language. Fail-soft.
  try {
    const lang = detectLanguage(body);
    if (lang && lang !== contact.lang) {
      await upsertContact(env.DB, { phone: msg.phone, lang });
      contact = { ...contact, lang };
    }
  } catch (err) {
    console.warn("[inbound] language update failed", msg.phone, err);
  }

  // Airtable sync — ONE sequential chain, never parallel calls: a first ad
  // message needs both lead_created and campaign_matched, and firing them
  // concurrently made both see "no row yet" and create DUPLICATE Leads rows.
  // Best-effort, never blocks the reply.
  {
    const needsLeadCreate = contact.airtable_lead_id === null;
    const campaignJustMatched = matchedCampaign !== null;
    ctx.waitUntil(
      (async () => {
        if (needsLeadCreate) await syncLead(env, msg.phone, "lead_created");
        if (campaignJustMatched) {
          await syncLead(env, msg.phone, "campaign_matched");
        }
        // syncLead already writes the web source; this is a known lead whose
        // message triggered no sync.
        if (webSource && !needsLeadCreate && !campaignJustMatched) await syncWebSource(env, msg.phone);
        // Interest level per offer (services/lead-interest.ts, kv switch
        // `lead_interest`): graded from the lead's own messages by fixed
        // rules, stored when it rises. In the SAME chain, after the sync, so
        // its Tags write never races the rules engine's. Never throws.
        await refreshLeadInterest(env, msg.phone, Math.floor(Date.now() / 1000));
      })(),
    );
  }

  // 3z. Promo button a human answers (promo-button.ts): no auto-reply, alert
  // Evan with the chat link, and pause the bot so a follow-up text doesn't get
  // an answer about promos it knows nothing about.
  if (msg.kind === "button") {
    const recent = await recentMessages(env.DB, msg.phone, 20, Math.floor(Date.now() / 1000) - HISTORY_WINDOW_SECONDS);
    const row = handoffButtonFor(msg.kind, body, recent);
    if (row) {
      const template = row.template;
      const pauseHours = row.pauseHours ?? PROMO_HANDOFF_PAUSE_HOURS;
      await setHumanOverride(env.DB, msg.phone, pauseHours);
      // ONE fixed acknowledgement when the row has one (Buen Fin); the
      // Halloween row sends nothing. The tap itself opened the window.
      let acked = false;
      const ack = handoffAckText(row, contact.lang);
      if (ack) {
        try {
          await sendText(env, msg.phone, ack);
          acked = true;
        } catch (err) {
          console.warn("[inbound] promo button ack failed", msg.phone, err);
        }
      }
      const url = dashboardChatUrl(env, msg.phone);
      const text = handoffNoteText(row, { name: contact.name, phone: msg.phone, body, url, acked, pauseHours });
      let teamDone = false;
      if (row.teamTask) {
        try {
          await taskNote(ports.slack, text);
          teamDone = true;
        } catch (err) {
          console.error("[inbound] promo button task failed", msg.phone, err);
        }
      }
      try {
        await alertNote(ports.slack, text, { kind: "approvals", meta: { phone: msg.phone, template } });
      } catch (err) {
        // A lost alert means a lead nobody answers: fall back to the team channel.
        console.error("[inbound] promo button alert failed", msg.phone, err);
        if (!teamDone) await taskNote(ports.slack, text);
      }
      return;
    }
  }

  // 4. Student on the lead line: no brain, ping Slack — plus ONE fixed,
  // owner-editable acknowledgement (copy.studentAckEs/En) per 12 h so the
  // student is not left on read (2026-11 grading, B1: 30 h of silence).
  if (contact.status === "student") {
    await taskNote(ports.slack, 
      `Alumno conocido escribió en la línea de leads (${msg.phone}): ${body}`,
    );
    const ack = studentAckText(CLIENT.copy, contact.lang);
    if (ack) {
      try {
        if (await kvClaimIfAbsentOrOlder(env.DB, `student_ack:${msg.phone}`, msg.ts, RETURNING_COOLDOWN_SECONDS)) {
          await sendText(env, msg.phone, ack);
        }
      } catch (err) {
        if (!(err instanceof WindowClosedError)) console.warn("[inbound] student ack failed", msg.phone, err);
      }
    }
    return;
  }

  // 4b. Arrival help (pipeline/arrival-help.ts, kv `arrival_help`). A lead with
  // a trial TODAY who asks where the door is / says it is closed gets the fixed,
  // owner-approved directions at once — BEFORE the human-override pause and the
  // approval queue, because that is where those messages were lost (deep dive
  // 2026-12-15). Narrow: text only, lead only, arrival/access wording only,
  // once per 20 min. A detector miss costs nothing; a hit costs three small
  // reads. Sends, posts a task so someone goes to the door, and ENDS the turn.
  // Anything that does not qualify falls through untouched. Fail-soft.
  const nowSec = Math.floor(Date.now() / 1000);
  if ((msg.kind ?? "text") === "text" && contact.status === "lead" && isArrivalQuestion(body)) {
    try {
      const help = arrivalHelpText(CLIENT.copy, contact.lang);
      if (help && (await kvGet(env.DB, ARRIVAL_HELP_SWITCH)) !== "0") {
        const cancelledRaw = await kvGet(env.DB, trialCancelledKey(msg.phone));
        const trial = trialToday(
          await liveTrialRows(env.DB, msg.phone),
          parseBookingRecordedMarker(await kvGet(env.DB, bookingRecordedKey(msg.phone))),
          nowSec,
          (t) => isCancelledTrial(cancelledRaw, t),
        );
        if (trial && (await kvClaimIfAbsentOrOlder(env.DB, arrivalHelpKey(msg.phone), nowSec, ARRIVAL_COOLDOWN_SECONDS))) {
          await sendText(env, msg.phone, help);
          const name = greetingName(contact.name);
          await taskNote(
            ports.slack,
            arrivalTaskNote({
              who: name ? `${name} (${displayContact(msg.phone)})` : displayContact(msg.phone),
              body,
              start: trial.start,
              held: !!(contact.human_override_until && contact.human_override_until > nowSec),
            }),
          );
          return;
        }
      }
    } catch (err) {
      // Window closed, kv or Slack down: the ordinary gates below still run.
      console.warn("[inbound] arrival help failed", msg.phone, err);
    }
  }

  // 5. Human override active.
  if (contact.human_override_until && contact.human_override_until > nowSec) {
    // Override v2: after a STAFF REPLY, a lead who writes again is not left
    // for the whole 8 h pause (…1521, …5625 waited a day). Arm a 60-min
    // check; the cron (runOverrideChecks) runs the brain if no human answers.
    let armed = false;
    try {
      const recent = await recentMessages(env.DB, msg.phone, 10, nowSec - HISTORY_WINDOW_SECONDS);
      // Humans-only promo hand-off (Buen Fin «Quiero inscribirme»): package
      // prices are staff's, so the IA never takes this chat back on a timer.
      if (overrideFromStaffReply(recent) && !humansOnlyPromo(recent)) {
        const key = overrideCheckKey(msg.phone);
        const prev = parseOverrideCheck(await kvGet(env.DB, key));
        await kvSet(
          env.DB,
          key,
          JSON.stringify(armOverrideCheck(prev, { wamid: msg.wamid, ts: msg.ts, body }, nowSec)),
        );
        armed = true;
      }
    } catch (err) {
      console.warn("[inbound] override check arm failed", msg.phone, err);
    }
    await ports.slack.postNote(
      `(bot en pausa por override) ${msg.phone}: ${body}` +
        (armed ? "\n_Si nadie le contesta en 60 min, la IA responde (directo si ≥70 % segura, si no borrador)._" : ""),
      { kind: "approvals", meta: { phone: msg.phone } },
    );
    return;
  }

  // 5b. Crisis-safety gate (features.safety). Deterministic, pre-brain, no
  // debounce: reply ONLY with the containment message + real resources, pause
  // the bot for this conversation, kill all followups, and escalate urgently.
  if (SAFETY_PATTERNS.length > 0 && matchesSafety(body, SAFETY_PATTERNS)) {
    const safety = CLIENT.safety!;
    const reply = contact.lang === "en" ? safety.responseEn : safety.responseEs;
    await setHumanOverride(env.DB, msg.phone, safety.pauseHours);
    await cancelFollowups(env.DB, msg.phone);
    try {
      // force: a person in crisis gets the containment message even after a
      // baja (sendText refuses opted-out contacts otherwise, and the throw
      // would also swallow the urgent task note below).
      await sendText(env, msg.phone, reply, { force: true });
    } catch (err) {
      if (!(err instanceof WindowClosedError)) throw err;
    }
    await taskNote(ports.slack,
      `🚨 SEÑAL DE CRISIS (${msg.phone}). Bot pausado ${safety.pauseHours}h; se envió el mensaje de contención con recursos. ATENCIÓN HUMANA URGENTE.\nMensaje: ${body}`,
    );
    return;
  }

  // 5b-ret. Opted-out contact writing again (2026-11 grading, A93: asked to
  // book twice, nobody saw it). The bot never reopens messaging on its own —
  // no brain turn (its drafts could not be sent anyway); a clear new request
  // opens a #wa-leads task, at most once per 12 h. After the crisis gate on
  // purpose: a person in crisis gets the containment message even after a baja.
  if (contact.status === "opted_out") {
    if (isReturningRequest(body)) {
      try {
        if (await kvClaimIfAbsentOrOlder(env.DB, `optout_return:${msg.phone}`, msg.ts, RETURNING_COOLDOWN_SECONDS)) {
          await taskNote(ports.slack, returningOptOutTask(msg.phone, contact.name, body));
        }
      } catch (err) {
        console.warn("[inbound] opted-out return task failed", msg.phone, err);
      }
    }
    return;
  }

  // 5b-auto. Auto-responders (2026-11 grading, A108: ~50 bot-to-bot replies to
  // a vet school's WhatsApp bot; A237/A247/A250). While the inbound looks
  // automated (pipeline/auto-responder.ts) there is no brain turn, and the
  // declined stop (source autoresponder) cancels every chase; ONE ops note.
  // The first message that does not look automated lifts the stop and goes on.
  // Newest outbound ts from the same read (features.trialQr, gate 5b'): a typed
  // "sí" only confirms when the reminder is the last thing we sent.
  let lastOutboundTs: number | null = null;
  try {
    const marker = await getDeclineMarker(env.DB, msg.phone);
    const recentAuto = await recentMessages(env.DB, msg.phone, 20, nowSec - 3 * 24 * 3600);
    for (const m of recentAuto) if (m.direction !== "in") lastOutboundTs = Math.max(lastOutboundTs ?? 0, m.ts);
    const signal = msg.kind === "button" ? null : autoResponderSignal(body, recentAuto);
    if (signal) {
      // A stop already set for another reason (objection, complaint…) is kept
      // as is: only an autoresponder stop is lifted automatically below.
      if (!marker) {
        await applyDecline(env.DB, msg.phone, "autoresponder", {
          text: body,
          postNote: (_t, meta) =>
            ports.slack.postNote(autoResponderNote(msg.phone, signal, body), { kind: "decline", meta }),
        });
      }
      console.log(`[inbound] auto-responder (${signal}) from ${msg.phone}; no brain turn`);
      return;
    }
    if (marker?.source === "autoresponder" && (await clearDecline(env.DB, msg.phone))) {
      await ports.slack.postNote(autoResponderResumeNote(msg.phone), { kind: "decline", meta: { phone: msg.phone } });
    }
  } catch (err) {
    console.warn("[inbound] auto-responder check failed", msg.phone, err);
  }

  // 5b'. Replies to a class reminder (owner decision 2026-10-11; …2139 got
  // "te esperamos hoy a las 9 am" 6.5 h late, after the class). «Ahí estaré»
  // or a bare yes in words while the reminder is the last thing we said → no
  // brain turn: a fixed acknowledgement (CLIENT.copy.reminderAckEs/En for the
  // button, reminderConfirmAckEs/En for words) or silence when the copy is not
  // set. «Necesito reagendar» → brain turn with a <reschedule> hint. The
  // confirmation is recorded in kv + Airtable (services/trial-confirm.ts);
  // step 1c already cancelled the old class's reminders on a reschedule, and
  // the NEW booking's sequence re-arms them for the new slot.
  // features.trialQr: a confirm (or a typed "sí"/"ok" right after the reminder)
  // is answered with the lead's QR instead of the fixed text, once per Leads
  // record; when the QR does not go, everything above applies unchanged.
  let reschedule = false;
  try {
    const reminderRows = await trialReminderRows(env.DB, msg.phone);
    const reminderReply = await handleReminderReply(env, {
      phone: msg.phone,
      body,
      kind: msg.kind,
      lang: contact.lang,
      name: contact.name,
      now: nowSec,
    });
    const qrOn = trialQrEnabled();
    const affirmative =
      qrOn &&
      reminderReply.reply === null &&
      typedAffirmativeConfirms({ enabled: qrOn, body, kind: msg.kind, reminders: reminderRows, lastOutboundTs, now: nowSec });
    if (qrOn && (reminderReply.reply === "confirm" || affirmative)) {
      const recordId = reminderRecordId(reminderRows, nowSec);
      const caption = trialQrReconfirmCaption(contact.lang, greetingName(contact.name), CLIENT.copy);
      const hadQr = recordId !== null && (await kvGet(env.DB, trialQrSentKey(recordId))) !== null;
      if (await reconfirmWithTrialQr(env, msg.phone, { recordId, caption: hadQr ? caption : firstTimeQrCaption(caption), nowSec })) {
        // Same as the plain confirm below: a day-of «Ahí estaré» also gets the
        // entrance clip (once per lead, never throws), right after the QR.
        if (reminderReply.reply === "confirm" && isSameDayConfirm(reminderRows, nowSec)) {
          await sendDirectionsVideo(env, msg.phone, "confirm");
        }
        console.log(`[inbound] reminder confirm from ${msg.phone}; QR sent, no brain turn`);
        return;
      }
    }
    if (reminderReply.reply === "confirm") {
      if (reminderReply.ack) {
        try {
          await sendText(env, msg.phone, reminderReply.ack);
        } catch (err) {
          if (!(err instanceof WindowClosedError)) throw err;
        }
      }
      // Day-of confirmation → the entrance clip, once per lead (the tap
      // opened the 24h window; never throws).
      if (isSameDayConfirm(reminderRows, nowSec)) await sendDirectionsVideo(env, msg.phone, "confirm");
      console.log(`[inbound] reminder confirm from ${msg.phone}; no brain turn`);
      return;
    }
    reschedule = reminderReply.reply === "reschedule";
  } catch (err) {
    console.warn("[inbound] reminder reply check failed", msg.phone, err);
  }

  // 5c. Campaign first-reply: a campaign-matched lead gets the pre-written
  // welcome INSTANTLY — no debounce, no brain, no approval (ManyChat parity);
  // the AI takes over from the lead's NEXT message. Two ways in:
  //  - "first": brand-new lead (no outbound ever); at-most-once via kv claim.
  //  - "resend": a known lead CLICKED AN AD AGAIN (referral present) and has
  //    no trial booked — same welcome again, at most once per cooldown window
  //    (atomic kv timestamp claim). Typing trigger-like text mid-chat never
  //    re-welcomes. A failed send falls through to the brain path.
  // Set when the canned welcome went out AND we fell through to the brain — the
  // brain is then told what the lead is already reading (see buildContextBlock's
  // <bienvenida_ya_enviada>) so this turn adds only what the welcome left out.
  let justSentWelcome: string | undefined;
  if (matchedCampaign && contact.status === "lead" && !reschedule && !leadCancel) {
    // {{slot}} in the welcome → the concrete next bookable slot for the
    // campaign's grid (docs/welcomes-draft.md). No slot ⇒ no canned text.
    let slotLabel: string | null = null;
    if ((matchedCampaign.first_reply ?? "").includes(SLOT_PLACEHOLDER)) {
      const q = slotQueryForCampaign(matchedCampaign.name);
      slotLabel = nextTrialSlot(q.discipline, q.audience, nowSec)?.label ?? null;
    }
    const rawCanned = firstReplyFor(matchedCampaign, false, slotLabel);
    // The lead's own words beyond the ad's prefill (campaign vocabulary is
    // never the lead's — 2026-10-07 double reply).
    const realQuestion = hasRealQuestion(body, matchedCampaign.trigger_phrase, [
      matchedCampaign.name,
      matchedCampaign.ad_keywords ?? null,
      msg.referral?.headline ?? null,
    ]);
    // Age / day / hour / uncovered discipline already in the text ⇒ the brain
    // answers alone (joss_bfc_mini: "niña de 4 años" got the 12–36-month pitch;
    // welcome_resend: "Jueves 7:00am" got the Reto welcome again).
    // One message only (Evan 2026-12-03): a first message that asks its own
    // question gets the AI reply alone — never the canned welcome plus a
    // second message. The bare prefill keeps the instant welcome.
    const skipCanned = shouldSkipCannedWelcome(body, matchedCampaign) || realQuestion;
    // Booking links inside the welcome carry the lead's ad as utm params so
    // the site's form prefill credits it (see services/booking-link.ts).
    const canned =
      rawCanned === null
        ? null
        : decorateBookingLinks(
            rawCanned,
            attributionFor(contact, matchedCampaign.name, msg.referral?.sourceId),
          );
    if (canned !== null) {
      const hasPriorOutbound = await hasOutboundMessage(env.DB, msg.phone);
      const hasActiveBooking =
        hasPriorOutbound && msg.referral
          ? await hasScheduledFollowupOfKind(env.DB, msg.phone, BOOKING_KINDS)
          : false;
      const decision = firstReplyDecision({
        hasPriorOutbound,
        hasReferral: Boolean(msg.referral),
        hasActiveBooking,
        buyIntent: hasBuyIntent([body]),
        realQuestion,
        skipCanned,
      });
      const key = firstReplyKey(msg.phone);
      // Skipped first welcome still burns the at-most-once claim, so the
      // lead's NEXT message (while the brain's reply waits for approval)
      // doesn't get the canned text after all.
      if (skipCanned && !hasPriorOutbound) {
        await kvSetIfAbsent(env.DB, key, String(nowSec));
      }
      const claimed =
        decision === "first"
          ? await kvSetIfAbsent(env.DB, key, String(nowSec))
          : decision === "resend"
            ? await kvClaimIfAbsentOrOlder(
                env.DB,
                key,
                nowSec,
                FIRST_REPLY_RESEND_COOLDOWN_SECONDS,
              )
            : false;
      if (claimed) {
        try {
          await sendText(env, msg.phone, canned);
          await armNudges(env, msg.phone);
          const note =
            decision === "first"
              ? `⚡ Nuevo lead — campaña «${matchedCampaign.name}» (${msg.phone}). Respuesta automática enviada; la IA contesta a partir de su próximo mensaje.`
              : `🔁 Lead volvió a llegar por la campaña «${matchedCampaign.name}» (${msg.phone}). Bienvenida reenviada.`;
          ctx.waitUntil(ports.slack.postNote(note, { kind: "campaign" }).catch(() => {}));
          // The canned welcome answers the AD, not the lead. Audit 2026-08:
          // 4/20 conversations in chunk 00 had their opening question
          // swallowed right here ("¿Es apto para niños?", "¿costo?") — the
          // lead got the welcome and never an answer. When the first message
          // carries a real question, fall through so they get BOTH: the
          // instant welcome now, plus a real reply through the normal
          // debounce → brain → approval path.
          // The campaign's own vocabulary (name, ad keywords, the ad's
          // headline) is never the lead's question — a prefill that names
          // the program must not read as one (2026-10-07 double reply).
          if (!realQuestion) return;
          justSentWelcome = canned;
        } catch (err) {
          // WindowClosed can't happen here (last_inbound was just touched); any
          // other send failure degrades to a normal AI reply this turn.
          console.error(
            `[inbound] first-reply send failed for ${msg.phone}:`,
            err,
          );
        }
      }
    }
  }

  // 6. Debounce: wait ~8s, then only the newest inbound proceeds so we consume
  // all unanswered messages in one brain call. With the turn runner on
  // (docs/turn-runner.md) the per-phone Durable Object does the wait + newest
  // check + brain in an alarm, outside this webhook's 30 s waitUntil; off, or
  // if the hand-off fails, the same steps run inline right here.
  const turn: PendingTurn = {
    msg,
    nowSec,
    ...(justSentWelcome !== undefined ? { justSentWelcome } : {}),
    ...(reschedule ? { reschedule: true } : {}),
    ...(leadCancel ? { leadCancel } : {}),
    ...(originAnswer ? { originAnswer } : {}),
  };
  if (await offloadTurn(env, turn)) return;
  await new Promise((r) => setTimeout(r, DEBOUNCE_MS));
  const newest = await newestInboundWamid(env.DB, msg.phone);
  if (newest !== msg.wamid) return;
  await runPendingTurn(env, ports, turn);
}

/**
 * A turn that passed every gate of processInbound, waiting out the debounce.
 * JSON-serializable: the turn runner stores it in its Durable Object.
 */
export interface PendingTurn {
  msg: InboundMessage;
  /** processInbound's clock at the gates (history window, 24 h window). */
  nowSec: number;
  justSentWelcome?: string;
  reschedule?: boolean;
  leadCancel?: LeadCancelIntent;
  originAnswer?: ConvoContext["originAnswer"];
}

/**
 * Step 6's tail, after the debounce and the newest-inbound check: re-read the
 * burst's markers, then the brain turn. Called inline by processInbound or
 * from the turn runner's alarm.
 */
export async function runPendingTurn(env: Env, ports: Ports, turn: PendingTurn): Promise<void> {
  const { msg, nowSec, justSentWelcome, reschedule = false } = turn;
  let { leadCancel = null, originAnswer = null } = turn;
  // A normal turn now owns this lead's reply: any armed override check is moot.
  await kvDelete(env.DB, overrideCheckKey(msg.phone)).catch(() => {});
  // 1c's cancellation may have landed on an EARLIER message of this burst
  // (debounce): a fresh marker still steers this turn. One kv read, fail-soft.
  if (!leadCancel) {
    try {
      leadCancel = recentCancelIntent(await kvGet(env.DB, trialCancelledKey(msg.phone)), nowSec);
    } catch {
      leadCancel = null;
    }
  }
  // Same for an origin answer sent in an EARLIER message of this burst.
  if (!originAnswer) originAnswer = recentOriginAnswer(await readOriginState(env, msg.phone), nowSec);
  const turnOpts: BrainTurnOptions = {
    ...(reschedule ? { reschedule: true } : {}),
    ...(leadCancel ? { leadCancel } : {}),
    ...(originAnswer ? { originAnswer } : {}),
  };
  await runBrainTurn(
    env,
    ports,
    msg,
    nowSec,
    justSentWelcome,
    reschedule || leadCancel || originAnswer ? turnOpts : undefined,
  );
}

/**
 * Options for a brain turn that did not come straight from the webhook.
 * `forceReview` (outage redrive, src/cron/redrive.ts): the reply ALWAYS lands
 * in Aprobar — no auto-send lane, no 1h best-bet (no sureness key), no 10-min
 * holding line (awaitingReply=false) — Evan reviews and sends each one.
 * `stale` rides into the prompt as <respuesta_tardia>.
 */
export interface BrainTurnOptions {
  forceReview?: boolean;
  stale?: ConvoContext["staleReply"];
  /** "Necesito reagendar" reminder reply → <reschedule> hint in the context. */
  reschedule?: boolean;
  /** The lead called off a booked trial (step 1c) → <cancelacion> hint. */
  leadCancel?: "cancel" | "reschedule";
  /** Override v2 turn (runOverrideChecks): direct send only at sureness ≥ 70. */
  overrideCheck?: boolean;
  /** The lead just answered "¿cómo nos encontraste?" → <origen> hint. */
  originAnswer?: ConvoContext["originAnswer"];
}

/**
 * Cron step (every tick): human override v2. For each armed
 * `override_check:<phone>` older than 60 min whose lead message is still
 * unanswered, run one brain turn (routeResult then sends only at ≥ 70 %
 * sureness with wheels off, else drafts). Returns how many turns ran.
 */
export async function runOverrideChecks(
  env: Env,
  ports: Ports,
  nowSec: number,
): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT key, value FROM kv WHERE key LIKE ?1 LIMIT 50`,
  )
    .bind(`${OVERRIDE_CHECK_PREFIX}%`)
    .all<{ key: string; value: string }>();
  let ran = 0;
  for (const row of results ?? []) {
    const phone = row.key.slice(OVERRIDE_CHECK_PREFIX.length);
    const state = parseOverrideCheck(row.value);
    if (!state) {
      await kvDelete(env.DB, row.key);
      continue;
    }
    try {
      const answered = await env.DB.prepare(
        `SELECT 1 AS x FROM messages WHERE phone = ?1 AND direction <> 'in' AND ts > ?2 LIMIT 1`,
      )
        .bind(phone, state.ts)
        .first<{ x: number }>();
      const contact = await getContact(env.DB, phone);
      const decision = decideOverrideCheck({
        state,
        now: nowSec,
        answeredAfter: answered !== null,
        contactStatus: contact?.status ?? null,
      });
      if (decision === "wait") continue;
      await kvDelete(env.DB, row.key); // claim before the (slow) brain turn
      if (decision === "drop") continue;
      ran++;
      await runBrainTurn(
        env,
        ports,
        { wamid: state.wamid, phone, body: state.body, ts: state.ts },
        nowSec,
        undefined,
        { overrideCheck: true },
      );
    } catch (err) {
      console.error("[override-check] failed", phone, err);
    }
  }
  return ran;
}

/**
 * The brain context for `phone` right now — the exact assembly a live turn
 * uses (history with template text, window, training wheels, campaign, ad,
 * recorded booking, the per-turn hints). Shared by runBrainTurn and the
 * AI-written day-1 follow-up (src/cron/ai-followup.ts, wired in index.ts), so
 * both see the same lead the same way. null ⇒ no contact row.
 */
export async function buildBrainContext(
  env: Env,
  phone: string,
  nowSec: number,
  o: { referral?: InboundMessage["referral"]; justSentWelcome?: string | undefined; turn?: BrainTurnOptions } = {},
): Promise<{ ctx: ConvoContext; history: StoredMessage[] } | null> {
  let fresh = await getContact(env.DB, phone);
  if (!fresh) return null;
  const history = await withTemplateText(
    env,
    await recentMessages(env.DB, phone, HISTORY_LIMIT, nowSec - HISTORY_WINDOW_SECONDS),
    fresh.name,
  );
  // The stored profile follows the chat (services/chat-truth.ts): a declined
  // day the lead now asks about stops being declined before the context is built.
  const chatTruth = await loadChatTruthSwitches(env.DB);
  if (chatTruth.profile) fresh = await reviveAskedDaysFor(env.DB, fresh, history);
  // Residency gate kill switch (services/residency.ts): missing / unreadable = ON.
  const residencyGate = ((await kvGet(env.DB, RESIDENCY_GATE_KEY).catch(() => null)) ?? "").trim() !== "0";
  // Paid-course block kill switch (services/course.ts): missing / unreadable = ON.
  const courseGate = ((await kvGet(env.DB, COURSE_FOLLOWUPS_KEY).catch(() => null)) ?? "").trim() !== "0";
  // Free day for course leads (services/course.ts): missing / unreadable = ON.
  const courseFreeDay = ((await kvGet(env.DB, COURSE_FREE_DAY_KEY).catch(() => null)) ?? "").trim() !== "0";
  // Trial first for course leads (services/course.ts): missing / unreadable = ON (needs the free day on).
  const courseTrialFirst = ((await kvGet(env.DB, COURSE_TRIAL_FIRST_KEY).catch(() => null)) ?? "").trim() !== "0";
  // Presale for course leads (services/course.ts): missing / unreadable = ON.
  const coursePresale = ((await kvGet(env.DB, COURSE_PRESALE_KEY).catch(() => null)) ?? "").trim() !== "0";
  // The course page's paid signal (cron/course-followups.ts): [] when off / none / unreadable.
  const coursePaid = await loadCoursePaid(env, phone, nowSec);
  const windowOpen =
    (fresh.last_inbound_at ?? 0) > nowSec - WINDOW_SECONDS;
  const trainingWheels = await getTrainingWheels(env);

  // If the lead is tagged with a campaign, load its extra knowledge for the brain.
  let campaign: ConvoContext["campaign"];
  if (fresh.campaign_id !== null) {
    const camp = await getCampaign(env.DB, fresh.campaign_id);
    if (camp) campaign = { name: camp.name, info: camp.info };
  }
  // Presale places: children paid on the course page since it started (0 when none / unreadable).
  const presaleCourse = coursePresale ? activeCourseFor(campaign?.name, nowSec) : null;
  const coursePresaleSold = presaleCourse?.presale
    ? parsePresaleSold(await kvGet(env.DB, coursePresaleSoldKey(presaleCourse.key)).catch(() => null))
    : 0;

  // The clicked ad's own text rides along even when it isn't mapped to any
  // campaign, so the brain can still infer program/audience from the creative.
  // Prefer THIS message's referral (the ad the lead just clicked) over the
  // stored contact.ad_ref, which keeps the FIRST-ever attribution for the CRM:
  // a returning lead clicking a NEW ad must not be briefed with the old one.
  let adRef: ConvoContext["adRef"];
  if (o.referral && (o.referral.headline || o.referral.body)) {
    adRef = {
      headline: o.referral.headline ?? null,
      body: o.referral.body ?? null,
      sourceId: o.referral.sourceId ?? null,
    };
  } else if (fresh.ad_ref) {
    try {
      const r = JSON.parse(fresh.ad_ref) as AdRef;
      adRef = {
        headline: r.headline ?? null,
        body: r.body ?? null,
        sourceId: r.sourceId ?? null,
      };
    } catch {
      // malformed ad_ref must never block the reply path
    }
  }

  // A recent real booking backs this phone's booking-claim language — without
  // it, guardUnbackedBookingClaim demotes every post-booking "nos vemos
  // mañana" ack to a low draft (~15 of 61 queued approvals on 2026-08-26).
  let recordedBooking: ConvoContext["recordedBooking"];
  try {
    const marker = parseBookingRecordedMarker(
      await kvGet(env.DB, bookingRecordedKey(phone)),
    );
    if (marker && bookingMarkerLive(marker, nowSec)) {
      recordedBooking = marker;
    } else {
      // No chat-path marker: a website-form booking only shows up as its
      // anti-no-show sequence (armed by syncBookings from the real Airtable
      // record). An upcoming trial date there backs the claim just the same.
      const trialDate = upcomingTrialDateFromReminders(
        await trialReminderRows(env.DB, phone),
        nowSec,
      );
      if (trialDate) recordedBooking = { ts: nowSec, trialDate };
    }
  } catch (err) {
    console.error("[inbound] recordedBooking read failed", phone, err);
  }

  // Lead stage + live promos for the per-turn offer lines (services/lead-stage.ts).
  const offer = await loadOfferContext(env.DB, fresh, nowSec);
  // Slot-offer switches (services/reply-switches.ts): one kv read, two rows.
  const replySwitches = await loadReplySwitches(env.DB);
  // Booking-quality switches (services/booking-quality.ts): one kv read, five rows.
  const bookingQuality = await loadBookingQualitySwitches(env.DB);

  const cdmx = cdmxNow();
  const brainCtx: ConvoContext = {
    phone,
    channel: channelOf(phone),
    contact: fresh,
    history,
    nowCdmx: cdmx.iso,
    weekday: cdmx.weekday,
    windowOpen,
    trainingWheels,
    campaign,
    adRef,
    justSentWelcome: o.justSentWelcome,
    recordedBooking,
    ...(o.turn?.stale ? { staleReply: o.turn.stale } : {}),
    ...(o.turn?.reschedule ? { reschedule: true } : {}),
    ...(o.turn?.leadCancel ? { leadCancel: o.turn.leadCancel } : {}),
    ...(o.turn?.originAnswer ? { originAnswer: o.turn.originAnswer } : {}),
    ...(offer ? { offer } : {}),
    chatTruth,
    replySwitches,
    bookingQuality,
    residencyGate,
    courseGate,
    courseFreeDay,
    courseTrialFirst,
    coursePresale,
    ...(coursePresaleSold ? { coursePresaleSold } : {}),
    ...(coursePaid.length ? { coursePaid } : {}),
  };

  return { ctx: brainCtx, history };
}

/**
 * The AI follow-up writer (src/cron/ai-followup.ts): the lead's normal brain
 * context + the <seguimiento> block, ONE brain call, text only. Every failure
 * is a reason the caller turns into the fixed copy. Used by the cron (index.ts)
 * and the no-send preview route.
 */
export function followupWriter(
  ports: Pick<Ports, "brain">,
): (env: Env, phone: string, instruction: string) => Promise<FollowupWrite> {
  return async (env, phone, instruction) => {
    if (!ports.brain.writeFollowup) return { ok: false, reason: "no_writer" };
    const built = await buildBrainContext(env, phone, Math.floor(Date.now() / 1000));
    if (!built) return { ok: false, reason: "no_contact" };
    return ports.brain.writeFollowup({ ...built.ctx, followupInstruction: instruction });
  };
}

/**
 * Step 7 of the pipeline: build the brain context for `msg` (the newest
 * inbound of its phone), call the brain, route the result. Exported for the
 * outage redrive; processInbound calls it after the debounce.
 */
export async function runBrainTurn(
  env: Env,
  ports: Ports,
  msg: InboundMessage,
  nowSec: number,
  justSentWelcome: string | undefined,
  opts?: BrainTurnOptions,
): Promise<void> {
  // 7. Brain → route.
  // When this turn starts reading state: a confirmation a PARALLEL turn
  // claims after this moment is not in the history the model sees.
  const turnStartedAt = Math.floor(Date.now() / 1000);
  const built = await buildBrainContext(env, msg.phone, nowSec, {
    ...(msg.referral ? { referral: msg.referral } : {}),
    justSentWelcome,
    ...(opts ? { turn: opts } : {}),
  });
  if (!built) return;
  const { ctx: brainCtx, history } = built;

  // 6b. Acknowledgement gate (pipeline/ack-gate.ts): a burst of pure "ok /
  // gracias / Amén / 👍" after we already said goodbye once gets no brain turn
  // and no reply. Not on welcome / hint / override-check turns. Uses the
  // history just read (kill switch kv ack_gate_enabled read only on a skip).
  if (
    await skipAcknowledgementTurn(env.DB, { history, msg, nowSec, turn: { justSentWelcome, ...(opts ?? {}) } }, (p) =>
      armNudges(env, p),
    )
  ) {
    return;
  }

  const result = await ports.brain.respond(brainCtx);
  // The 8s debounce is check-then-act: two inbound messages a few seconds
  // apart can BOTH pass the newest-wamid check and run overlapping brain turns
  // (2026-08-28, Axel: three replies in 40 seconds). If a newer inbound landed
  // while THIS turn was thinking, the newer turn — which sees the fuller
  // history — owns the reply. Booking turns are exempt: their Airtable record
  // already exists, so the confirmation must still reach the lead.
  if (result.action !== "book") {
    const newestAfter = await newestInboundWamid(env.DB, msg.phone);
    if (newestAfter !== null && newestAfter !== msg.wamid) {
      console.log(`[inbound] turn superseded mid-brain for ${msg.phone}`);
      return;
    }
  }
  // The newest turn is not always the best-informed one: if a parallel book
  // turn confirmed the class AFTER this one read its history, a reply that
  // restates the booking ("Ya tienes tu lugar… nos vemos el viernes") is a
  // second confirmation the lead doesn't need (…2064, 2026-10-20: three in
  // 35 s). Escalation-flavored drafts are never dropped.
  if (
    (result.action === "send" || result.action === "draft") &&
    !(result.action === "draft" && classifyEscalation(result.reason)) &&
    isStaleBookingRestatement({
      text: result.message,
      turnStartedAt,
      lastConfirmAt: await lastConfirmationAt(env.DB, msg.phone),
    })
  ) {
    console.log(`[inbound] booking restatement suppressed for ${msg.phone}: a parallel turn just confirmed`);
    await suppressDuplicateReply(env, ports, brainCtx, result.message, history, "repetición de la confirmación");
    return;
  }
  // The welcome already said everything: the model asked us to stay quiet.
  // Only honored on a welcome turn, and never for a booking/escalation (those
  // carry side effects a human must see).
  // Also honored on a redrive turn: a lead who only confirmed ("ahí estaré",
  // "gracias") or whose class already happened needs no late reply.
  if (
    (justSentWelcome || opts?.forceReview) &&
    (result.action === "send" || result.action === "draft") &&
    isNoReplySentinel(result.message)
  ) {
    console.log(`[inbound] welcome covered it; no reply for ${msg.phone}`);
    return;
  }
  await routeResult(env, ports, brainCtx, result, history, opts);
}

async function routeResult(
  env: Env,
  ports: Ports,
  ctx: ConvoContext,
  result: BrainResult,
  history: StoredMessage[],
  opts?: BrainTurnOptions,
): Promise<void> {
  // Belt-and-braces sentinel stop (2026-08-27: a lead RECEIVED a literal
  // "<sin_respuesta>"). The welcome-turn early return upstream is the normal
  // path; if a sentinel reaches here through any other route — a retried
  // webhook, a turn where justSentWelcome was lost — silence is what the
  // model asked for, and the literal token must never hit WhatsApp.
  if (
    (result.action === "send" || result.action === "draft") &&
    isNoReplySentinel(result.message)
  ) {
    console.log(`[routeResult] no-reply sentinel suppressed for ${ctx.phone}`);
    return;
  }
  const phone = ctx.phone;

  // Brain-flagged opt-out (escalation_reason / escalate reason "opt_out"): the
  // lead asked us to stop in words the gate-3 patterns missed. Same routine as
  // the gate — status, followups, pending drafts, Airtable «Baja» — and NO
  // reply or draft at all; staff get a one-click undo path.
  const escReason =
    result.action === "escalate" ? result.reason : result.action === "draft" ? result.reason : undefined;
  const escKind = classifyEscalation(escReason);
  if (escKind === "opt_out" && result.action !== "book") {
    await applyOptOut(env, ports, phone, {
      note:
        `🚫 ${phone} pidió no recibir más mensajes (detectado por la IA). Baja aplicada: seguimientos y borradores cancelados, sin respuesta.\n` +
        `¿Fue un error? Deshacer: panel → Chats → ${phone} → Estado «Lead».`,
    });
    return;
  }

  // Declined stop (pipeline/decline.ts): set it BEFORE any delivery path so
  // the armNudges that follows a send (here or on approval) sees it. The
  // reply itself still goes out normally. A reply that promises "no te
  // mandamos más" sets it too, and so does every complaint-class escalation
  // (owner, 2026-11-10: an angry lead is never chased; the human task below
  // still goes out). Renewed interest in answer to our re-invite lifts it
  // (shouldClearDecline).
  const declineSource = routeDeclineSource({
    action: result.action,
    escalationKind: escKind,
    ...(result.action === "send" || result.action === "draft"
      ? { leadDeclined: result.leadDeclined, message: result.message }
      : {}),
  });
  if (declineSource) {
    if (ctx.contact.status !== "student") {
      const lastIn = [...history].reverse().find((m) => m.direction === "in");
      await applyDecline(env.DB, phone, declineSource, {
        text:
          declineSource === "promise" && (result.action === "send" || result.action === "draft")
            ? result.message
            : (lastIn?.body ?? ""),
        postNote: (t, meta) => ports.slack.postNote(t, { kind: "decline", meta }),
      });
      // The stop the brain just set lowers the interest level now, not on the
      // lead's next message (services/lead-interest.ts). Never throws.
      await refreshLeadInterest(env, phone, Math.floor(Date.now() / 1000));
    }
  } else if ((result.action === "send" || result.action === "draft") && result.leadInterested) {
    const marker = await getDeclineMarker(env.DB, phone);
    if (shouldClearDecline(marker, { interested: true, declinedThisTurn: false, history }) && (await clearDecline(env.DB, phone))) {
      await ports.slack
        .postNote(`🔓 ${phone} volvió a mostrar interés tras declinar: seguimiento automático reactivado.`, {
          kind: "decline",
          meta: { phone, cleared: true },
        })
        .catch(() => {});
    }
  }

  // Hand-off hold (pipeline/handoff.ts): the turn hands the lead to a human —
  // escalate_to_human, a task-kind draft, or a reply whose TEXT promises that
  // a person will contact them. Set BEFORE any delivery path (like the
  // declined stop) so the armNudges that follows the send, here or on
  // approval, arms nothing: no "todavía no has agendado" an hour after "te
  // contacta nuestro equipo" (2026-11-30). A promise that came with no
  // task-kind escalation (the model left escalation_reason empty) also gets
  // its #wa-leads task here — once per hand-off — so it is never hollow.
  const handoffSource = routeHandoffSource({
    action: result.action,
    escalationKind: escKind,
    needsTask: escalationNeedsTask(escKind),
    ...(result.action === "send" || result.action === "draft" ? { message: result.message } : {}),
  });
  if (handoffSource && ctx.contact.status !== "student") {
    const promised = result.action === "send" || result.action === "draft" ? result.message : "";
    const held = await applyHandoff(env.DB, phone, handoffSource, {
      text: handoffSource === "promise" ? promised : (escReason ?? ""),
      postNote: (t, meta) => ports.slack.postNote(t, { kind: "followup", meta }),
    });
    // The #wa-leads 🤝 task is NOT posted here any more (2026-12-21): a draft
    // can still be discarded or replaced, and «El bot le va a decir…
    // (borrador en Aprobar)» read as a note about a draft. It goes out when
    // the promise actually reaches the lead: deliverOrDraft below, or
    // runPostSendEffects (approve / edit / auto-send).
    if (handoffSource === "promise" && held.fresh) {
      try {
        // Private classes also alert the owner (owner rule, 2026-11-10).
        if (history.slice(-8).some((m) => m.direction === "in" && asksPrivateClass(m.body))) {
          await alertNote(ports.slack, promiseOwnerAlertText(phone), {
            kind: "approvals",
            meta: { phone, escalation: "private_class", detected: "text" },
          });
        }
      } catch (err) {
        console.error("[routeResult] hand-off task failed", phone, err);
      }
    }
  }

  if (result.action === "escalate") {
    // A draft-less row in pending_approvals so the lead is listed in the
    // Aprobar tab with everything else waiting on a human (Evan, 2026-09-28:
    // one place to work through, not Aprobar + "No leídos").
    let escalationId: number | null = null;
    try {
      escalationId = await queueEscalation(env, ports, ctx, history, result.reason, result.summary);
    } catch (err) {
      console.error("[routeResult] queueEscalation failed", phone, err);
    }
    // <!here> — an escalation is action-required (often the HOTTEST leads:
    // "quiero pagar/inscribirme"). Without the ping it drowns in a channel
    // muted to Mentions-only (2026-08-07: enrollment-ready lead dropped 6 h).
    // One open task per phone: a second escalation edits it (no new @here);
    // the timeout cron re-pings at 45 min and DMs the owner after that.
    await escalationTask(
      ports,
      phone,
      escalationId,
      `<!here> ⚠️ Escalar (${phone}): ${result.reason}\n${result.summary}\n_El bot NO respondió nada — este lead espera respuesta humana._`,
    );
    if (escalationAlertsOwner(escKind)) await ownerEscalationAlert(ports, phone, result.reason, false);
    return;
  }

  // Complaint / Nivel 0 / special needs / visitor package: the draft goes to
  // review (never auto-sent, never best-bet for a complaint) AND a human task
  // is opened — the bot must never leave these on "te aviso".
  if (result.action === "draft" && escalationNeedsTask(escKind)) {
    const id = await queueApproval(
      env,
      ports,
      ctx,
      result.message,
      history,
      result.reason,
      false,
      result.awaitingReply ?? true,
      result.confidence,
      escKind === "complaint" ? undefined : result.sureness,
    );
    const label: Record<string, string> = {
      complaint: "Queja / inconformidad",
      private_class: "🥋 Clase privada (urgente — gerente de ventas)",
      nivel0: "Bebé menor de 12 meses (Nivel 0)",
      special_needs: "Necesidades especiales (TDAH/autismo/condición)",
      visitor: "Visitante / paquete por clase",
    };
    await escalationTask(
      ports,
      phone,
      id,
      `<!here> ⚠️ ${label[escKind!] ?? escKind} (${phone}): ${result.reason ?? ""}\nBorrador adjunto en la tarjeta #${id} — revísalo y respóndele tú.`,
    );
    if (escalationAlertsOwner(escKind)) await ownerEscalationAlert(ports, phone, result.reason ?? "", true);
    if (result.followup) await scheduleCustomFollowup(env, phone, result.followup);
    return;
  }

  if (result.action === "book") {
    // A booking makes every still-pending approval card stale: those drafts
    // were written BEFORE the booking existed, and approving one later
    // contradicts it (2026-08-25: Mariana was booked for jueves 8 am, then a
    // pre-booking draft went out 43 min later asking her to pick a slot
    // again). queueApproval supersedes its own; this path must too.
    await supersedeStalePending(env, ports, phone);

    // The brain already created the Airtable record(s) (inside its tool loop)
    // and handed us the recordId(s). finalizeBooking does the shared
    // post-booking work — Slack FYI card, anti-no-show sequence keyed to that
    // record, qualification + lead sync — and is the SAME routine the human
    // registration path (services/booking-core.registerBooking) runs. We then
    // deliver the booking confirmation to the lead; a confirmation is still a
    // reply, so under TRAINING_WHEELS it routes through draft-approval instead.
    //
    // Slice 5: a turn can carry SEVERAL bookings (one book_trial call per
    // person — mamá + hijo, two friends). Everyone gets their own FYI card;
    // planBookingSequences decides which of them arm an anti-no-show sequence
    // and under what key (one per distinct slot, `#n`-suffixed after the
    // first — see its doc comment, including the result-watcher trade-off).
    // Older results without `bookings` fall back to the flat fields.
    const list: FinalizeBookingInput[] = result.bookings?.length
      ? result.bookings.map((b) => ({ ...b, phone }))
      : [
          {
            name: result.name,
            discipline: result.discipline,
            audience: result.audience,
            trialDate: result.trialDate,
            trialTime: result.trialTime,
            phone,
            recordId: result.recordId,
          },
        ];
    const sequenceKeys = new Map<FinalizeBookingInput, string>();
    for (const plan of planBookingSequences(list)) {
      sequenceKeys.set(plan.booking, plan.sequenceKey);
    }
    for (const [i, booking] of list.entries()) {
      await finalizeBooking(env, ports.slack, booking, undefined, {
        // null ⇒ an earlier person already armed this exact slot's sequence.
        sequenceKey: sequenceKeys.get(booking) ?? null,
        // Qualification + lead sync are per-PHONE: only the first booking runs
        // them, so a family member never overwrites the lead's qualification.
        skipLeadSync: i > 0,
      });
    }
    // Booking lead time (services/booking-lead-time.ts): one ops_log row per
    // booked person, read by /admin/api/metrics/booking-lead-time. Fail-soft.
    {
      const bookedAt = Math.floor(Date.now() / 1000);
      const band = classifyProgram(ctx.contact, ctx.campaign?.name ?? null);
      for (const booking of list) {
        const meta = bookingLeadMeta({ ...booking, band }, history, bookedAt);
        await writeOpsLog(env.DB, { level: "info", kind: BOOKING_LEAD_KIND, message: bookingLeadMessage(meta), meta: { ...meta } }, bookedAt);
      }
    }
    // A booking in a chat where a template button was tapped: remembered 48 h
    // so a soft "can't" releases it (step 1c', pipeline/blast-reply.ts).
    if (ctx.bookingQuality?.blastTapConfirm === true) {
      try {
        const marker = blastBookingMarker(ctx.history, Math.floor(Date.now() / 1000));
        if (marker) await kvSet(env.DB, blastBookingKey(phone), JSON.stringify(marker));
      } catch (err) {
        console.warn("[inbound] blast booking marker failed", phone, err);
      }
    }
    // ONE confirmation message (owner, 2026-10-16): the brain's text carries
    // the lead's signed /tu-primera-clase/?t= link (its generic link swapped,
    // or added) and the closing paragraph. Done BEFORE queueing, so the
    // approval draft, an edit and the best-bet timeout all send the link.
    // Signing failures keep the generic link — never blocks the confirmation.
    const confirmation = await personalizeBookingConfirmation(env, phone, result.followupMessage, {
      recordId: result.recordId ?? list[0]?.recordId,
      lang: ctx.contact.lang,
      // Each program booked this turn gets its own page (a 3-year-old's link
      // is never the baby's), and the questionnaire step + how to get in ride
      // on the confirmation (kv `confirm_extras`).
      versions: bookingVersions(list),
      extras: ctx.bookingQuality?.confirmExtras === true,
    });
    // Auto-confirm (owner, 2026-11-10): with training wheels ON, a booking
    // that book_trial validated and wrote sends its confirmation at once —
    // unless services/auto-confirm.ts keeps it on the human path. Wheels OFF
    // is unchanged (it always sent directly).
    const autoConfirm =
      ctx.trainingWheels && !opts?.forceReview
        ? await autoConfirmFor(env, ctx, result, confirmation, opts)
        : null;
    if (autoConfirm && !autoConfirm.auto) {
      console.log(`[routeResult] booking confirmation for ${phone} → Aprobar (${autoConfirm.blockedBy})`);
    }
    if ((ctx.trainingWheels || opts?.forceReview) && !autoConfirm?.auto) {
      // Booking confirmation routes through approval; mark it booking-origin so
      // approve/edit fires the booking video after sending (R4). Confidence
      // "high": without wheels this send happens unconditionally, so the audit
      // view must count it as a would-have-auto-sent reply.
      // Sureness mirrors the enum fallback (surenessOf: high ⇒ 85): the booking
      // is already in Airtable, and without wheels this exact text sends
      // unconditionally — so if nobody reviews it within the hour, the best-bet
      // timeout delivers the confirmation instead of leaving the lead hanging.
      await queueApproval(
        env,
        ports,
        ctx,
        confirmation,
        history,
        // The closing send_reply's escalation reason (complaint, medical, …)
        // reaches the card, and such a card is never best-betted at 1h.
        result.replyReason,
        true,
        !opts?.forceReview,
        "high",
        opts?.forceReview || result.replyReason ? undefined : surenessOf(undefined, "high"),
      );
    } else {
      // ONE confirmation per phone + slot (services/confirm-once.ts): a
      // parallel turn over the same burst of messages (debounce race) already
      // confirmed this class seconds ago → this one sends nothing, no video.
      const slot = bookingSlot(list[0]?.trialDate, list[0]?.trialTime);
      const claimed = await claimBookingConfirmation(env.DB, phone, slot, Math.floor(Date.now() / 1000));
      if (!claimed) {
        console.log(`[routeResult] duplicate booking confirmation suppressed for ${phone} (${slot})`);
        await suppressDuplicateReply(env, ports, ctx, confirmation, history, "confirmación");
        return;
      }
      let delivered = false;
      try {
        delivered = await deliverOrDraft(
          env,
          ports,
          ctx,
          confirmation,
          "high",
          history,
          true,
          false,
          result.recordId,
        );
      } finally {
        // Not delivered (send threw / window closed → a draft): give the claim
        // back so the approval — or a retry — can still confirm.
        if (!delivered) await releaseBookingConfirmation(env.DB, phone, slot);
      }
      // Confirmation landed → booking video (R4); the link it carried is
      // stamped on the record (services/cuestionario.afterBookingConfirmed —
      // the separate invite only when the text had no signed link).
      if (delivered) {
        await afterBookingConfirmed(env, phone, {
          recordId: result.recordId,
          sentText: confirmation,
          postNote: (t, o) => ports.slack.postNote(t, { kind: "cuestionario", ...o }),
        });
      }
    }
    return;
  }

  // Persist any custom follow-up the model requested (set_followup).
  if (result.action === "send" || result.action === "draft") {
    if (result.followup) {
      await scheduleCustomFollowup(env, phone, result.followup);
    }
    // The lead told us their real name without booking: replace the push name
    // on the contact and in the CRM (the booking path does the same through
    // book_trial.name). Best-effort — never blocks the reply.
    if (result.leadName && !sameContactName(ctx.contact.name, result.leadName)) {
      try {
        await setContactName(env.DB, phone, result.leadName);
        await syncLead(env, phone, "name_updated", { replaceName: ctx.contact.name });
      } catch (err) {
        console.error("[routeResult] lead name update failed", phone, err);
      }
    }
    // send_reply class_for / child_name / child_age_years / preferred / declined
    // days → qualification (merge; a missing age never erases a stated one),
    // plus the adult backstop on the lead's own words (services/chat-truth.ts).
    const qualUpdate = profileUpdateForTurn(result.qualUpdate, leadRunBodies(history), ctx.chatTruth?.profile !== false);
    if (qualUpdate) {
      try {
        const fresh = await getContact(env.DB, phone);
        const before = parseQualification(fresh ?? ctx.contact);
        const merged = mergeQualUpdate(before, qualUpdate);
        if (merged) await setQualification(env.DB, phone, JSON.stringify(merged));
        // The child's name told after a booking made without it (2026-12-15):
        // onto the CRM row too (fill-if-empty, services/lead-sync.ts). syncLead
        // never throws.
        if (merged && qualUpdate.child_name && qualUpdate.child_name !== before.child_name) {
          await syncLead(env, phone, "child_name_updated");
        }
      } catch (err) {
        console.error("[routeResult] qualification update failed", phone, err);
      }
    }
  }

  // send_reply.attach_schedule (services/schedule-image.ts): the schedule
  // image follows the text on every delivery path below — directly after a
  // send, or via the approval's kv flag when a person (or the best-bet
  // timeout) sends the draft. Not when the switch is off or the image already
  // went out in the last 24 h (the send-time kv claim enforces that too).
  const attachSchedule = attachScheduleFor(
    result,
    scheduleImageOnFor(
      // The image is the regular class grid: never for a paid-course lead (services/course.ts).
      ctx.replySwitches?.scheduleImage !== false &&
        !isCourseLead(ctx.campaign?.name, Math.floor(Date.now() / 1000)) &&
        !isEventLead(ctx.history, Math.floor(Date.now() / 1000)),
      classifyProgram(ctx.contact, ctx.campaign?.name ?? null),
      result.message,
    ),
    history,
    Math.floor(Date.now() / 1000),
  );

  // Override v2 turn: a staff reply paused the bot and nobody answered the
  // lead's next message for an hour. Direct send only when the model is ≥ 70 %
  // sure (wheels off, no correctness guard), else a draft for review.
  if (opts?.overrideCheck && (result.action === "send" || result.action === "draft")) {
    const route = overrideRouting({
      sureness: result.sureness ?? surenessOf(undefined, result.confidence),
      trainingWheels: ctx.trainingWheels,
      guarded: result.action === "draft" && (result.reason?.includes("⚠️") ?? false),
    });
    if (route === "send") {
      const delivered = await deliverOrDraft(env, ports, ctx, result.message, "high", history, false, attachSchedule);
      if (delivered) await supersedeStalePending(env, ports, phone);
      return;
    }
    await queueApproval(
      env,
      ports,
      ctx,
      result.message,
      history,
      result.action === "draft" ? result.reason : undefined,
      false,
      result.awaitingReply ?? true,
      result.confidence,
      result.sureness,
      attachSchedule,
    );
    return;
  }

  // forceReview (outage redrive): NEVER the direct path, whatever the mode.
  // 2026-10-06 15:03–15:11: the first version only gated the training-wheels
  // paths; the bot was in auto mode and six stale replies went straight out.
  const autoSend =
    result.action === "send" &&
    result.confidence === "high" &&
    !ctx.trainingWheels &&
    !opts?.forceReview;

  if (autoSend) {
    const delivered = await deliverOrDraft(env, ports, ctx, result.message, "high", history, false, attachSchedule);
    // Same staleness rule as the book branch: a reply built from the full
    // conversation just went out, so any older pending card is obsolete.
    // (deliverOrDraft === false means it queued an approval itself, and
    // queueApproval already superseded the older ones.)
    if (delivered) await supersedeStalePending(env, ports, phone);
    return;
  }

  // Gated auto-send lane: with training wheels ON, a reply the model is at least
  // 75% sure of goes straight to the lead instead of waiting for an approval
  // (threshold + remaining gates in services/auto-send.ts). Dead unless the kv
  // switch `auto_send_enabled` is "1". Anything it refuses falls through to the
  // normal approval queue below, where the 1h best-bet timeout can still send
  // it (services/slack-timeouts.ts).
  if (ctx.trainingWheels && !opts?.forceReview) {
    const lane = await evaluateAutoSendLane(env.DB, {
      phone,
      action: result.action,
      confidence: result.confidence,
      sureness: result.sureness,
      message: result.message,
    });
    if (lane.auto) {
      // The cap is claimed ATOMICALLY here — after every other gate passed and
      // immediately before delivery — so two concurrent webhooks can never both
      // take the last slot of the day. Losing the claim falls through to the
      // approval queue exactly like the pure gate's `cap` block would.
      if (await tryClaimAutoSendSlot(env.DB, lane.day, lane.cap)) {
        // Same delivery path as the wheels-off send: stores the outbound row and
        // arms the nudge drip. A closed window returns false — deliverOrDraft
        // already queued the approval, so we give the slot back and announce
        // nothing.
        const delivered = await deliverOrDraft(
          env,
          ports,
          ctx,
          result.message,
          "high",
          history,
          false,
          attachSchedule,
        );
        if (!delivered) {
          await releaseAutoSendSlot(env.DB, lane.day);
          return;
        }
        await supersedeStalePending(env, ports, phone);
        const dailyCount = await getAutoSendCount(env.DB, lane.day);
        // FYI only — never blocks the reply that already landed.
        try {
          await ports.slack.postAutoSentFyi({
            phone,
            name: ctx.contact.name,
            text: result.message,
            dailyCount,
            ...(result.sureness !== undefined ? { sureness: result.sureness } : {}),
          });
        } catch (err) {
          console.error("[inbound] auto-send FYI failed", phone, err);
        }
        return;
      }
    }
  }

  // Draft / low confidence / training wheels ⇒ Slack approval. The brain's
  // REAL confidence is stored (was hardcoded "low"): 'high' rows are the
  // would-have-auto-sent replies the audit view reviews before loosening
  // training wheels.
  const reason = result.action === "draft" ? result.reason : undefined;
  // Brain outage alarm: the holding-line draft is what staff see, but the
  // cause (balance, key, Anthropic 5xx) only Evan can fix. level=critical ⇒
  // ops_log + one #evan-alerts line, at most once per 30 min (atomic kv claim
  // so parallel turns don't all shout).
  if (reason?.startsWith("api_error")) {
    const claimed = await kvClaimIfAbsentOrOlder(env.DB, "brain_outage_alert", Math.floor(Date.now() / 1000), 30 * 60).catch(() => false);
    if (claimed) {
      // Awaited (no ExecutionContext here) — one Slack call every 30 min at most.
      await (
        ports.slack
          .postNote(
            `<!here> 🧠⚠️ El cerebro (Anthropic) está fallando — cada respuesta sale como línea de espera. Causa: ${reason.slice(0, 200)}\n` +
              `Revisa saldo/auto-reload en console.anthropic.com o la API key en Cloudflare. Los leads afectados esperan respuesta humana.`,
            { kind: "brain", level: "critical" },
          )
          .catch(() => {})
      );
    }
  }
  await queueApproval(
    env,
    ports,
    ctx,
    result.message,
    history,
    reason,
    false,
    opts?.forceReview ? false : (result.awaitingReply ?? true),
    result.confidence,
    opts?.forceReview ? undefined : result.sureness,
    attachSchedule,
  );
}

/** Persists a set_followup request as a kind:'custom' followup row. */
async function scheduleCustomFollowup(
  env: Env,
  phone: string,
  followup: { hoursFromNow: number; note: string },
): Promise<void> {
  const dueAt = Math.floor(Date.now() / 1000) + Math.round(followup.hoursFromNow * 3600);
  await scheduleFollowup(env.DB, {
    phone,
    kind: "custom",
    dueAt,
    note: followup.note || null,
  });
}

async function deliverOrDraft(
  env: Env,
  ports: Ports,
  ctx: ConvoContext,
  message: string,
  confidence: "high" | "low",
  history: StoredMessage[],
  bookingOrigin = false,
  /** send_reply.attach_schedule: the schedule image right after the text. */
  attachSchedule = false,
  /** Booking's Leads record (features.trialQr: the QR it carries). */
  qrRecordId?: string | null,
): Promise<boolean> {
  try {
    // THE booking confirmation rides on the lead's QR image (features.trialQr;
    // flag off ⇒ exactly sendText(env, phone, message)).
    if (bookingOrigin) await sendTextWithTrialQr(env, ctx.phone, message, { recordId: qrRecordId ?? null });
    else await sendText(env, ctx.phone, message);
  } catch (err) {
    if (err instanceof WindowClosedError) {
      // Window closed: can't free-form. Surface as an approval so a human can
      // decide on a template (template sending belongs to workstreams C/D). Carry
      // the booking-origin marker so approve/edit still fires the video (R4).
      await queueApproval(
        env,
        ports,
        ctx,
        message,
        history,
        "24h window closed",
        bookingOrigin,
        true,
        confidence,
        undefined,
        attachSchedule,
      );
      return false;
    }
    throw err;
  }
  // The text landed: the schedule image goes right after it (never throws;
  // switch, 24 h limit and window are checked at send time).
  if (attachSchedule) await sendScheduleImageAfterText(env, ctx.phone);
  // Bot reply landed with the lead. Arm (or re-arm) the nudge drip. armNudges is
  // internally conditional: it only arms status='lead' with no active booking,
  // no override, and under the rolling cap — so booking-confirmation sends and
  // student/opted-out contacts are no-ops.
  await armNudges(env, ctx.phone);
  // The reply told the lead a person will write: that is a task for the team
  // now, not when it was drafted (pipeline/handoff.ts, 2026-12-21). Never throws.
  if (ports.slack.postPromiseTask && ctx.contact.status !== "student" && promisesHumanContact(message)) {
    const lastIn = [...history].reverse().find((m) => m.direction === "in");
    await ports.slack.postPromiseTask(ctx.phone, message, lastIn?.body ?? "").catch(() => {});
  }
  return true;
}


/**
 * The auto-confirm decision for a 'book' result (services/auto-confirm.ts),
 * plus a re-read right before the send of what the pipeline gates checked
 * before the brain ran: kill switch, opt-out and human override ("Tomar
 * control") — the turn may have taken seconds.
 */
async function autoConfirmFor(
  env: Env,
  ctx: ConvoContext,
  result: Extract<BrainResult, { action: "book" }>,
  confirmation: string,
  opts?: BrainTurnOptions,
): Promise<{ auto: boolean; blockedBy?: string }> {
  // A visitor's paid drop-in names its price on purpose (services/residency.ts).
  const turnBookings = result.bookings?.length ? result.bookings : [result];
  const dropIn = dropInPrices();
  const dropInFigures =
    dropIn && turnBookings.every((b) => b.visitor === true)
      ? [dropIn.perClass, ...(dropIn.withReview ? [dropIn.withReview] : [])]
      : null;
  const decision = decideAutoConfirm({
    featureOn: CLIENT.features.autoConfirmBookings === true,
    forceReview: !!opts?.forceReview,
    overrideCheck: !!opts?.overrideCheck,
    reschedule: !!(ctx.reschedule || ctx.leadCancel),
    hadRecordedBooking: !!ctx.recordedBooking,
    replyMissing: result.replyMissing === true,
    replyReason: result.replyReason ?? null,
    ...(result.replySureness !== undefined ? { replySureness: result.replySureness } : {}),
    slotWarning: result.confirmationWarning ?? null,
    confirmation,
    bookings: (result.bookings?.length ? result.bookings : [result]).map((b) => ({
      audience: b.audience,
      ...(b.childName ? { childName: b.childName } : {}),
      ...(b.program ? { program: b.program } : {}),
      ...(typeof b.childAgeMonths === "number" ? { childAgeMonths: b.childAgeMonths } : {}),
    })),
    storedAgeMonths: parseQualification(ctx.contact).child_age_months ?? null,
    ...(dropInFigures ? { dropInFigures } : {}),
  });
  if (!decision.auto) return decision;
  try {
    if (!(await isBotEnabled(env.DB))) return { auto: false, blockedBy: "kill_switch" };
    const fresh = await getContact(env.DB, ctx.phone);
    const now = Math.floor(Date.now() / 1000);
    if (fresh?.status === "opted_out") return { auto: false, blockedBy: "opted_out" };
    if (fresh?.human_override_until && fresh.human_override_until > now) {
      return { auto: false, blockedBy: "human_override" };
    }
  } catch (err) {
    console.error("[routeResult] auto-confirm re-check failed", ctx.phone, err);
    return { auto: false, blockedBy: "recheck_failed" };
  }
  return decision;
}

/**
 * Marks every still-pending approval for `phone` superseded (best-effort).
 * Used by the paths that send WITHOUT queueing — booking confirmations and
 * direct high-sureness sends — where the freshly delivered reply makes any
 * older pending card stale. queueApproval has its own inline version (it
 * additionally links the replacement card id).
 */
async function supersedeStalePending(
  env: Env,
  ports: Ports,
  phone: string,
): Promise<void> {
  try {
    const stale = await getPendingApprovals(env.DB, phone);
    for (const s of stale) {
      try {
        if (await supersedeApproval(env.DB, s.id)) {
          await ports.slack.markSuperseded(s, null);
        }
      } catch (err) {
        console.error("supersede stale approval failed", s.id, err);
      }
    }
  } catch (err) {
    console.error("supersede stale sweep failed", phone, err);
  }
}

/** The last 6 turns as the emoji transcript the approval cards render. */
function approvalContextText(history: StoredMessage[]): string {
  return history
    .slice(-6)
    .map((m) => {
      const who =
        m.direction === "in"
          ? "👤"
          : m.direction === "out_human" || m.direction === "out_human_echo"
            ? "🧑"
            : "🤖";
      const mic = isVoiceMeta(m.meta) ? "🎤 " : "";
      return `${who} ${mic}${m.body}`;
    })
    .join("\n");
}

/**
 * Creates the pending_approvals row and supersedes this phone's older pending
 * cards: they are strictly stale — the new row was built from the FULL
 * conversation. Returns the new row id.
 */
async function createSupersedingApproval(
  env: Env,
  ports: Ports,
  phone: string,
  draft: string,
  contextText: string,
  confidence: "high" | "low",
): Promise<number> {
  const stale = await getPendingApprovals(env.DB, phone);
  const id = await createApproval(env.DB, { phone, draft, context: contextText, confidence });
  for (const s of stale) {
    try {
      // Atomic guard: skip the card swap if Evan approved it in a race.
      if (await supersedeApproval(env.DB, s.id)) {
        await ports.slack.markSuperseded(s, id);
      }
    } catch (err) {
      console.error("supersede approval failed", s.id, err);
    }
  }
  return id;
}

/**
 * An escalation as a draft-less approval row: the Aprobar tab (and the chat's
 * pending card) shows "necesita respuesta humana · <reason>" with Responder /
 * Descartar. No Slack draft card — the <!here> note already went out, and a
 * card with an Aprobar button on an empty draft would be a trap. No sureness
 * key ⇒ the timeout cron never best-bets it; the 10-min holding line still
 * applies (the lead IS waiting), and it expires like any other card.
 */
async function queueEscalation(
  env: Env,
  ports: Ports,
  ctx: ConvoContext,
  history: StoredMessage[],
  reason: string,
  summary: string,
): Promise<number> {
  const id = await createSupersedingApproval(
    env,
    ports,
    ctx.phone,
    "",
    approvalContextText(history),
    "low",
  );
  const label = summary ? `${reason} — ${summary}` : reason;
  await kvSet(env.DB, escalationKey(id), label.slice(0, 500));
  const kind = classifyEscalation(reason);
  if (kind) await kvSet(env.DB, reasonKindKey(id), kind);
  return id;
}

/**
 * Card hint for a guarded draft that promises a booking nothing backs
 * ("Les apunto el sábado 2 pm" with no book_trial — …6601): approving it
 * opens the «Registrar en Airtable» capture card (booking-guard), which is
 * where the class gets recorded.
 */
function registrarHint(reason: string, draft: string): string {
  if (!reason.includes("⚠️") || !claimsBooking(draft)) return "";
  return "\n👉 Si la clase sí va: aprueba/edita y usa «Registrar en Airtable» en la tarjeta que aparece después (o regístrala desde el panel).";
}

/**
 * The owner's copy of an urgent escalation (private classes, owner 2026-11-10):
 * #evan-alerts, on top of the #wa-leads task. Never throws — the task already
 * went out, and a failed alert must not lose the turn.
 */
async function ownerEscalationAlert(ports: Ports, phone: string, reason: string, drafted: boolean): Promise<void> {
  try {
    await alertNote(ports.slack, privateClassAlertText(phone, reason, drafted), {
      kind: "approvals",
      meta: { phone, escalation: "private_class" },
    });
  } catch (err) {
    console.error("[routeResult] owner alert failed", phone, err);
  }
}

/** Opens/updates the phone's single escalation task (fallback: plain task note). */
async function escalationTask(
  ports: Ports,
  phone: string,
  approvalId: number | null,
  text: string,
): Promise<void> {
  try {
    if (approvalId !== null && ports.slack.postEscalationTask) {
      await ports.slack.postEscalationTask(phone, approvalId, text);
      return;
    }
  } catch (err) {
    console.error("[routeResult] escalation task failed; plain note", phone, err);
  }
  await taskNote(ports.slack, text);
}

/**
 * A parallel turn already confirmed this class, so this turn's reply is not
 * sent. If the lead's burst asked something else, the draft goes to Aprobar
 * (no holding line, no auto-send) so a human answers it; otherwise it is
 * dropped. Either way ops_log gets one line. Never throws.
 */
async function suppressDuplicateReply(
  env: Env,
  ports: Ports,
  ctx: ConvoContext,
  draft: string,
  history: StoredMessage[],
  what: "confirmación" | "repetición de la confirmación",
): Promise<void> {
  const toApproval = burstHasQuestion(history);
  try {
    if (toApproval) {
      await queueApproval(
        env,
        ports,
        ctx,
        draft,
        history,
        "⚠️ Ya se le envió la confirmación — responde solo la pregunta extra",
        false,
        false,
      );
    }
  } catch (err) {
    console.error("[inbound] duplicate draft to Aprobar failed", ctx.phone, err);
  }
  try {
    await ports.slack.postNote(duplicateSuppressedNote(ctx.phone, what, toApproval), {
      kind: "booking",
      meta: { phone: ctx.phone },
    });
  } catch (err) {
    console.error("[inbound] duplicate note failed", err);
  }
}

async function queueApproval(
  env: Env,
  ports: Ports,
  ctx: ConvoContext,
  draft: string,
  history: StoredMessage[],
  reason?: string,
  bookingOrigin = false,
  awaitingReply = true,
  confidence: "high" | "low" = "low",
  /** Model's 0–100 self-report; drives the card chip + the 1h best-bet timeout. */
  sureness?: number,
  /** send_reply.attach_schedule: kv flag + a marker line the approver sees. */
  attachSchedule = false,
): Promise<number> {
  const transcript = approvalContextText(history);
  const contextText = attachSchedule ? withScheduleMarker(transcript) : transcript;
  const id = await createSupersedingApproval(
    env,
    ports,
    ctx.phone,
    draft,
    contextText,
    confidence,
  );
  // Booking-origin marker (kv, keyed by approval id) so the video fires when this
  // draft is approved/edited later. Kept off the stored context column, which is
  // rendered verbatim in Slack + the dashboard.
  if (bookingOrigin) await kvSet(env.DB, bookingApprovalKey(id), "1");
  // Schedule-image marker (same side-channel): approve / edit / best-bet send
  // the image after the text (services/approvals.ts runPostSendEffects).
  if (attachSchedule) await kvSet(env.DB, scheduleImageApprovalKey(id), "1");
  // Not-waiting marker (kv, like bookingOrigin): timeout cron skips the holding
  // line for closings. Only written when false — missing key = waiting.
  if (!awaitingReply) await kvSet(env.DB, awaitingReplyKey(id), "0");
  // Sureness marker (kv, same side-channel): the Slack card renders it and the
  // timeout cron best-bets on it after an hour. Missing key = unknown ⇒ the
  // draft can only be resolved by a human.
  if (typeof sureness === "number" && Number.isFinite(sureness)) {
    await kvSet(env.DB, surenessKey(id), String(Math.round(sureness)));
  }
  // Guarded marker: the brain's correctness guards prefix their reason with
  // "⚠️" (unbacked booking claim / slot that isn't on the grid). `includes`, not
  // `startsWith`: guardUnverifiedSlotClaim appends its warning to an existing
  // escalation reason. Such a draft NEVER best-bets — a human fixes it or it
  // expires.
  if (reason?.includes("⚠️")) await kvSet(env.DB, guardedApprovalKey(id), "1");
  // Reason bucket (complaint / opt_out / price / …): the timeout cron never
  // best-bets a complaint, opt-out or price negotiation, and never sends the
  // holding line on a complaint/opt-out.
  const kind = classifyEscalation(reason);
  if (kind) await kvSet(env.DB, reasonKindKey(id), kind);
  const slackTs = await ports.slack.postDraft({
    id,
    phone: ctx.phone,
    ...(typeof sureness === "number" && Number.isFinite(sureness)
      ? { sureness: Math.round(sureness) }
      : {}),
    draft,
    context: contextText,
    confidence,
    slack_ts: null,
    status: "pending",
    holding_sent: 0,
    created_at: Math.floor(Date.now() / 1000),
    resolved_at: null,
    final_text: null,
    contextText:
      // features.trialQr: say on the card that the confirmation goes with the QR.
      (bookingOrigin && trialQrEnabled() ? "📷 Se enviará con su QR de check-in\n\n" : "") +
      (reason ? `${reason}${registrarHint(reason, draft)}\n\n${contextText}` : contextText),
  });
  await setApprovalSlackTs(env.DB, id, slackTs);
  return id;
}

/** Gate 3a: Reto course login. */
async function handleRetoLogin(env: Env, ports: Ports, phone: string): Promise<void> {
  await relaySiteLogin(env, ports, phone, await requestRetoLogin(env, phone), {
    label: "🎓 Login de cursos del Reto",
    kind: "reto",
    notFound: `🎓 ${phone} pidió entrar a los cursos del Reto pero su número no tiene la etiqueta \`fundamentos\` en Airtable (Alumnos). Si ya pagó el Reto, agrégala.`,
  });
}

/** Gate 3a-red: Red MD Condesa login. */
async function handleRedLogin(env: Env, ports: Ports, phone: string): Promise<void> {
  await relaySiteLogin(env, ports, phone, await requestRedLogin(env, phone), {
    label: "🔴 Login de la Red MD Condesa",
    kind: "red_login",
    notFound: `🔴 ${phone} pidió entrar a la Red MD Condesa pero el sitio no encontró una membresía activa con su número. Si es miembro, revisa su teléfono en Airtable (Alumnos).`,
  });
}

/**
 * Relays the site's answer to a login request. The member just wrote, so the
 * window is open. What the team must fix (no reply went out, number without
 * access) → #wa-leads; a site failure that the fallback message covered →
 * ops_log (`kind`).
 */
async function relaySiteLogin(
  env: Env,
  ports: Ports,
  phone: string,
  res: SiteLoginOutcome,
  note: { label: string; kind: string; notFound: string },
): Promise<void> {
  try {
    await sendText(env, phone, res.reply);
  } catch (err) {
    if (!(err instanceof WindowClosedError)) {
      console.error(`[inbound] site login reply failed (${note.kind})`, phone, err);
      await taskNote(ports.slack, `${note.label}: no pude responderle a ${phone} (${String(err)}).`);
      return;
    }
  }
  if (res.error || !res.ok) {
    await ports.slack.postNote(
      `${note.label}: el sitio falló para ${phone} (${res.error ?? "respuesta sin texto"}). Le mandé el mensaje de respaldo.`,
      { kind: note.kind, level: "warn" },
    );
  } else if (res.member === false) {
    await taskNote(ports.slack, note.notFound);
  }
}

/**
 * The one opt-out routine (gate 3 and the brain's `opt_out` escalation):
 * status opted_out, followups + pending drafts cancelled, Airtable «Baja» tag,
 * ops_log note. CRM flag + note go out BEFORE any confirmation send so the baja
 * is visible to the team even if that send fails.
 */
async function applyOptOut(
  env: Env,
  ports: Ports,
  phone: string,
  opts: { note: string; waitUntil?: (p: Promise<unknown>) => void },
): Promise<void> {
  await setContactStatus(env.DB, phone, "opted_out");
  await cancelFollowups(env.DB, phone, "skipped_optout");
  // A draft queued before the baja must not stay approvable in Slack/panel.
  await cancelPendingApprovals(env.DB, phone, "discarded");
  const flag = flagOptOutInAirtable(env, phone).catch((err) =>
    console.error("[inbound] Airtable opt-out flag failed", phone, err),
  );
  if (opts.waitUntil) opts.waitUntil(flag);
  else await flag;
  await ports.slack.postNote(opts.note, { kind: "optout", meta: { phone } });
}

/** True when a stored message's meta JSON marks it as a voice transcription. */
function isVoiceMeta(meta: string | null): boolean {
  if (!meta) return false;
  try {
    return (JSON.parse(meta) as { voice?: boolean }).voice === true;
  } catch {
    return false;
  }
}

interface CdmxNow {
  iso: string;
  weekday: string;
}

function cdmxNow(): CdmxNow {
  const d = new Date();
  const parts = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City",
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string): string =>
    parts.find((p) => p.type === t)?.value ?? "";
  const iso = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  return { iso, weekday: get("weekday") };
}

/** Case/space-insensitive: is the stated name already the contact's name? */
function sameContactName(current: string | null, stated: string): boolean {
  const norm = (v: string | null): string =>
    (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return norm(current) === norm(stated);
}
