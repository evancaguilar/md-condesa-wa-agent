// /admin/api/* — JSON API for the dashboard (login/logout/me, overview, bot +
// training-wheels toggles, conversations, approvals, KB overlay CRUD + chat,
// campaigns, edits, sandbox). All signed-cookie authed except login + UI.
//
// Spec: docs/dashboard-plan.md §5. Zero runtime deps, Web APIs only. It receives
// the Ports bundle so the sandbox route can build a per-request brain that reuses
// the same overlay loader + real usage accrual as production.

import { copySchema, copyStep, startCursor, tableCounts, type CopyCursor } from "../services/d1-copy.js";
import { buildBrainContext, followupWriter, runBrainTurn } from "../pipeline/inbound.js";
import { handleAiDraft } from "./ai-draft.js";
import { writeStaffDraft } from "../brain/staff-draft.js";
import { parsePreviewBody, runAiFollowupPreview } from "../services/ai-followup-preview.js";
import { backfillComebacks } from "../cron/comeback.js";
import { staleReplyFor } from "../cron/redrive.js";
import {
  upsertContact as upsertContactRow,
  insertMessageIfNew as insertMessageRow,
  touchLastInbound as touchLastInboundRow,
  setContactNameIfEmpty as setNameIfEmptyRow,
} from "../db/queries.js";
import { scheduleTrialSequence } from "../cron/followups.js";
import { applyStaffCancellation } from "../services/trial-cancel.js";
import { decodeChainNote } from "../cron/post-trial.js";
import { taskNote } from "../cron/deps.js";
import { clampExportWindow, exportWindow } from "../db/export.js";
import { mergeProgramSignal, programSignalFromText } from "../services/program-signal.js";
import { setQualification } from "../db/queries.js";
import type { Qualification } from "../types.js";
import type {
  BookTrialInput,
  BrainResult,
  ConvoContext,
  Env,
  KbSection,
  Ports,
  StoredMessage,
} from "../types.js";
import { CLIENT } from "../client.gen.js";
import { priceExperimentReport } from "../services/price-experiment.js";
import { recordIdForPhone, sendCuestionario } from "../services/cuestionario.js";
import { sendTrialReminderNow } from "../cron/followups.js";
import { buildAgenda, invalidateAgendaCache, markAttendance } from "../services/agenda.js";
import { isAgendaView, isMarkResult, reminderKindFor } from "../services/agenda-core.js";
import { isCuestionarioVersion } from "../services/cuestionario-token.js";
import { cdmxDateStr, DAY } from "../cron/time.js";
import { probeMetaAds } from "../services/meta-insights.js";
import { MetricsSchemaError, relinkDuplicateStudents } from "../services/metrics-airtable.js";
import {
  KV_BACKFILL_CURSOR,
  KV_BACKFILL_DONE,
  KV_SPEND_CURRENCY,
  KV_SPEND_LAST_ERROR,
  KV_SPEND_LAST_OK,
  KV_SPEND_MARK,
  addDays,
  pullAdSpend,
} from "../cron/ad-spend.js";
import {
  KV_LINK_ERROR,
  KV_LINK_LAST_OK,
  metricsSinceIso,
  runLeadLinkSweep,
  runStudentLinkSweep,
  runTwinAttributionSweep,
} from "../cron/metrics-link.js";
import { runMetricsBrief } from "../cron/metrics-brief.js";
import {
  CAPI_EVENT_NAMES,
  buildMessagingEvent,
  capiConfig,
  capiEventId,
  capiProbe,
  ctwaClidFromAdRef,
  ensureDataset,
  lookupDataset,
  sendMessagingEvents,
  type CapiEventKind,
} from "../services/meta-capi.js";
import { backfillCtwaClids } from "../services/capi-airtable.js";
import { runCapiFunnelSweep } from "../cron/capi-sweep.js";
import { audienceProbe, runAudienceSync } from "../cron/audiences.js";
import {
  authenticateLogin,
  buildSetCookie,
  decideLoginRateLimit,
  hashPassword,
  isValidUsername,
  newSaltHex,
  recordFailedLogin,
  signAdminCookie,
  newSessionId,
  sessionKey,
  timingSafeEqual,
  verifyAdminCookie,
  type AdminUserRow,
} from "./admin-auth.js";
import {
  isBotEnabled,
  cancelFollowups,
  cancelPendingApprovals,
  kvGet,
  kvSet,
  kvDelete,
  getContact,
  recentMessages,
  getPendingApprovals,
  newestInboundWamid,
  scheduleFollowup,
  setContactStatus,
  setHumanOverride,
  accrueUsage,
} from "../db/queries.js";
import {
  listKbSections,
  getKbSection,
  createKbSection,
  updateKbSection,
  deleteKbSection,
  insertKbRevision,
  listKbRevisions,
  getKbRevision,
  listCampaigns,
  createCampaign,
  updateCampaign,
  getCampaign,
  listConversations,
  conversationsEtag,
  listEdits,
  editsAfter,
  statsOverview,
  getTrainingWheels,
  clearHumanOverride,
  resetConversation,
  getActiveCampaigns,
  listAirtableRules,
  getAirtableRule,
  updateAirtableRule,
  deleteAirtableRule,
  getAdminUserSoft,
  listAdminUsersSoft,
  createAdminUser,
  updateAdminUser,
  setAssignedToSoft,
  setReadAtSoft,
  listStaffLater,
  cancelStaffLater,
  listApprovalHistory,
  namesForPhones,
  listExpiredApprovalsSince,
  latestApprovalIdForPhone,
  humanReplyAfter,
  resolveContactPhone,
} from "../db/queries-admin.js";
import { parseApprovalHistoryParams } from "../db/approvals-history.js";
import { ensureIndexes } from "../db/indexes.js";
import { clampDays, loadNoShowChainSummary } from "../services/no-show-results-db.js";
import { parseCatchupBody, parseCatchupCancelBody } from "../services/nudge-catchup.js";
import { cancelNudgeCatchup, runNudgeCatchup } from "../services/nudge-catchup-db.js";
import { parseBackfillBody, runDeclineBackfill } from "../services/decline-backfill.js";
import { clearDecline, declinedPhones, getDeclineMarker, getDeclineMarkers } from "../services/decline-stop.js";
import { chatStop } from "../pipeline/handoff.js";
import { clearHandoff, getHandoffMarker } from "../services/handoff-hold.js";
import { migrationState, runMigrationStep, type MigrationInput } from "../services/wa-migrate.js";
import {
  displayTemplateSend,
  loadTemplateTexts,
  paramsFor,
  previewTemplateSend,
  templateNameOf,
  withTemplateText,
} from "../services/template-text.js";
import {
  sendStaffMedia,
  sendStaffText,
  parseStaffLaterNote,
  staffLaterNote,
  STAFF_LATER_MAX_HORIZON_SECONDS,
  STAFF_LATER_TOKEN_RE,
  STAFF_TEXT_MAX,
} from "../services/staff-send.js";
import { shiftOutOfQuiet } from "../cron/quiet.js";
import {
  BLAST_HOUR_END,
  BLAST_HOUR_START,
  BLAST_PER_TICK,
  BLAST_PER_TICK_MAX,
  DEFAULT_DAILY_CAP,
  DEFAULT_EXCLUDE_BLASTED_DAYS,
  blastWindowOpen,
  buildListAudience,
  classifySendError,
  contactsByPhone,
  getRunMeta,
  listRunFailures,
  listRunMetas,
  loadBlastAudience,
  loadMonthCostCounters,
  loadRunCounts,
  parseContactList,
  queueBlast,
  recentlyBlastedPhones,
  refreshActiveFlag,
  renderParams,
  saveRunMeta,
  setRunRowsStatus,
  summarizeRuns,
  templateComponents,
  type BlastCandidate,
  type BlastHeader,
  type BlastPayload,
} from "../services/blast.js";
import {
  checkTemplateForRun,
  createTemplate,
  fetchTemplateCatalog,
  findTemplate,
  type CreateTemplateInput,
  updateTemplate,
  type UpdateTemplateInput,
} from "../services/blast-templates.js";
import { monthCost, runCost } from "../services/blast-cost.js";
import { cdmxHm, defaultExpiresAt, resolveExpiresAt } from "../services/blast-expiry.js";
import { KV_PER_TICK, sentTodayCount } from "../cron/blasts.js";
import { normalizeMxPhone } from "../services/airtable.js";
import { cdmxParts } from "../cron/time.js";
import type { Program } from "../cron/nudge-copy.js";
import { sendTemplate } from "../services/send.js";
import {
  markRead,
  sendMedia,
  sendText,
  sendVideo,
  uploadMedia,
  WindowClosedError,
  type OutboundMediaKind,
} from "../services/send.js";
import {
  findSavedVideo,
  publicSavedVideos,
  savedVideoStatus,
  sendSavedVideo,
} from "../services/saved-videos.js";
import { channelOf } from "../services/channel.js";
import { fetchMediaResponse } from "../services/media.js";
import { flagOptOutInAirtable } from "../services/lead-sync.js";
import { parseRule, ruleSummaryEs } from "../services/airtable-rules.js";
import { assembleOverlay, estimateTokens } from "../brain/overlay.js";
import { readKbMeta, setSectionMeta } from "../services/kb-meta.js";
import { applyMetaInput, decorateSections } from "../services/kb-meta-core.js";
import {
  adTextForMatch,
  firstReplyFor,
  matchCampaignTiered,
  normalizeText,
} from "../pipeline/campaigns.js";
import {
  approveAndSend,
  editAndSend,
  discardApproval,
  type ApprovalResult,
  surenessKey,
  guardedApprovalKey,
  escalationReason,
} from "../services/approvals.js";
import {
  dedupeCandidates,
  OWED_MAX_AGE_SEC,
  OWED_SCAN_LIMIT,
  owedDoneKey,
  selectOwed,
  waMeLink,
} from "../services/owed-approvals.js";
import {
  cachedUnansweredCount,
  getUnansweredForPanel,
  markUnansweredDone,
} from "../services/unanswered-db.js";
import {
  addPins,
  mergePinned,
  parsePins,
  removePin,
  UNANSWERED_PINS_KEY,
  type PinFacts,
} from "../services/unanswered-pins.js";
import { runKbChat, applyProposal, accrueChatUsage } from "../services/kb-editor.js";
import { parseBookingFromText } from "../services/booking-guard.js";
import { auditStaffSend } from "../services/slot-audit.js";
import { presendGate } from "../services/presend-check.js";
import { registerBooking } from "../services/booking-core.js";
import { callAnthropic, unescapeNewlines } from "../brain/claude.js";
import { buildSystem } from "../brain/prompt.js";
import { runEditAnalysis } from "../services/edit-tuner.js";
import { createBrainWithKb, makeOverlayLoader } from "../brain/index.js";
import { updateControlPanel } from "../services/slack.js";
import {
  AUTO_SEND_DAILY_CAP,
  getAutoSendCount,
  isAutoSendEnabled,
  setAutoSendEnabled,
} from "../services/auto-send.js";
import { KB } from "../kb.js";
import { listOpsLog, OPS_KINDS, OPS_LEVELS, OPS_LOG_RETENTION_DAYS, parseOpsLogParams } from "../services/ops-log.js";
import { bookingLeadTimeReport } from "../services/booking-lead-report.js";
import { parseLeadDays } from "../services/booking-lead-time.js";
import { isReleaseSwitch, loadSwitchStates, RELEASE_SWITCHES, switchNote } from "../services/switches.js";
import { backfillInterest, interestForPhone, listInterest, setInterestManual } from "../services/lead-interest-db.js";
import { isInterestLevel, offerOptions } from "../services/lead-interest.js";
import { carryInterestIntoTags, editTags, ensureTags, listTags, tagsForPhone, tagsForPhones } from "../services/tags-db.js";
import { parseTagFilter, tagKey } from "../services/tags.js";

// Overlay hard cap (estimated tokens). A resulting overlay above this is rejected
// so the second cached system block stays small.
const OVERLAY_TOKEN_CAP = 2000;

// ---- response helpers ----

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

function jsonWithCookie(body: unknown, setCookie: string, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "set-cookie": setCookie,
    },
  });
}

async function readJson<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

const nowSec = (): number => Math.floor(Date.now() / 1000);
const THIRTY_DAYS = 30 * 24 * 3600;

// ---- SHA-256 hex (login password compare) ----

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const bytes = new Uint8Array(buf);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

// ---- KB base version (parsed from the compiled KB header comment) ----

/** Extracts `version: <x>` from the compiled KB header comment in src/kb.ts's KB. */
function kbBaseVersion(): string {
  const m = KB.match(/version:\s*([^\s]+)/);
  return m ? m[1]! : "unknown";
}

// ---- overlay token accounting ----

async function overlayTokens(env: Env): Promise<number> {
  const sections = await listKbSections(env.DB);
  return estimateTokens(assembleOverlay(sections));
}

/**
 * Estimated overlay token count if `next` replaced (or was added to) the current
 * sections. `next` overrides the section with a matching id; a null-id entry is
 * treated as a brand-new section. Used to enforce the cap before we commit a write.
 */
function overlayTokensWith(sections: KbSection[], next: KbSection): number {
  const merged = sections.filter((s) => s.id !== next.id);
  merged.push(next);
  return estimateTokens(assembleOverlay(merged));
}

// ---- approval result → JSON ----

function approvalJson(r: ApprovalResult): Response {
  if (r.ok) return json({ ok: true });
  // review_needed: the pre-send check's notes ride along for the panel's
  // «Corregir / Enviar de todos modos» box (services/presend-check.ts).
  if (r.reason === "review_needed") return json({ ok: false, reason: r.reason, notes: r.notes });
  return json({ ok: false, reason: r.reason });
}

// ---- dispatcher ----

export async function handleAdminApi(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  ports: Ports,
): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname; // e.g. /admin/api/overview
  const method = req.method;

  // ---- login (unauthed, rate-limited) ----
  if (path === "/admin/api/login" && method === "POST") {
    return handleLogin(req, env);
  }

  // ---- auth gate (everything else) ----
  const cookieSession = await verifyAdminCookie(
    sessionSecret(env),
    req.headers.get("cookie"),
    nowSec(),
  );
  if (!cookieSession) return json({ error: "unauthorized" }, 401);
  // Server-side session row: logout / revoke-all delete it, so a leaked cookie
  // stops working immediately instead of living out its 30 days.
  const sessRow = await kvGet(env.DB, sessionKey(cookieSession.sid));
  if (sessRow !== cookieSession.user) return json({ error: "unauthorized" }, 401);

  // Per-request user lookup: makes "disable user" effective immediately.
  // Pre-migration (table absent) only evan's break-glass session exists.
  const userRow = await getAdminUserSoft(env.DB, cookieSession.user);
  let session: Session;
  if (userRow) {
    if (userRow.disabled) return json({ error: "unauthorized" }, 401);
    session = {
      user: userRow.username,
      role: userRow.role === "owner" ? "owner" : "staff",
      displayName: userRow.display_name,
    };
  } else if (cookieSession.user === "evan") {
    session = { user: "evan", role: "owner", displayName: "Evan" };
  } else {
    return json({ error: "unauthorized" }, 401); // deleted/unknown user
  }

  const forbidden = json({ error: "forbidden" }, 403);

  // ---- session ----
  if (path === "/admin/api/logout" && method === "POST") {
    await kvDelete(env.DB, sessionKey(cookieSession.sid));
    return jsonWithCookie({ ok: true }, buildSetCookie("", 0));
  }
  // Owner panic button: signs everyone out (stolen laptop, ex-staff, leaked cookie).
  if (path === "/admin/api/sessions/revoke-all" && method === "POST") {
    if (session.role !== "owner") return forbidden;
    await env.DB.prepare(`DELETE FROM kv WHERE key LIKE 'admin_sess:%'`).run();
    return jsonWithCookie({ ok: true }, buildSetCookie("", 0));
  }
  if (path === "/admin/api/me" && method === "GET") {
    return json({
      ok: true,
      user: session.user,
      displayName: session.displayName,
      role: session.role,
      // Dashboard 📹 Videos menu (Chats composer + Agenda): id + label only.
      savedVideos: publicSavedVideos(CLIENT.savedVideos),
    });
  }

  // Recent FAILED WhatsApp deliveries (status webhooks) — newest first.
  if (path === "/admin/api/wa-failures" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT key, value FROM kv WHERE key LIKE 'wa_fail:%' ORDER BY key DESC LIMIT 50`,
    ).all<{ key: string; value: string }>();
    return json({
      items: results.map((r) => {
        try {
          return JSON.parse(r.value) as unknown;
        } catch {
          return { raw: r.value };
        }
      }),
    });
  }

  // ---- D1 copy (owner-only; services/d1-copy.ts, page /admin/migrate) ----
  if (path.startsWith("/admin/api/migrate/")) {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    if (path === "/admin/api/migrate/status" && method === "GET") {
      return json({ targetBound: !!env.DB_TARGET });
    }
    if (!env.DB_TARGET) return json({ error: "DB_TARGET no está configurada en wrangler.jsonc" }, 409);
    const body = (await req.json().catch(() => ({}))) as { dir?: string; cursor?: CopyCursor | null };
    const fromTarget = body.dir === "from_target";
    const src = fromTarget ? env.DB_TARGET : env.DB;
    const dst = fromTarget ? env.DB : env.DB_TARGET;
    if (path === "/admin/api/migrate/schema" && method === "POST") {
      return json({ ran: await copySchema(src, dst) });
    }
    if (path === "/admin/api/migrate/copy" && method === "POST") {
      const cursor = body.cursor ?? (await startCursor(src));
      const r = await copyStep(src, dst, cursor, 20_000);
      return json(r);
    }
    if (path === "/admin/api/migrate/counts" && method === "POST") {
      return json({ counts: await tableCounts(src, dst) });
    }
    return json({ error: "not found" }, 404);
  }

  // ---- re-inject a lead's message that D1 refused (owner-only) ----
  // 2026-10-06: the Slack relay (📥 "Mensaje SIN guardar") kept the text but
  // the lead never reached the panel. This stores the message(s) as inbound,
  // then runs a forced-review brain turn ⇒ a draft in Aprobar for the team.
  if (path === "/admin/api/reinject" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const body = (await req.json().catch(() => null)) as
      | { phone?: string; name?: string; messages?: Array<{ body?: string; ts?: number }> }
      | null;
    const phone = (body?.phone ?? "").replace(/\D/g, "");
    const msgs = (body?.messages ?? []).filter((m) => typeof m.body === "string" && m.body.trim());
    if (phone.length < 8 || msgs.length === 0) return json({ error: "phone y messages[] requeridos" }, 400);
    const now = nowSec();
    await upsertContactRow(env.DB, { phone });
    if (body?.name) await setNameIfEmptyRow(env.DB, phone, body.name);
    let last: { wamid: string; body: string; ts: number } | null = null;
    msgs.forEach((m, i) => {
      const ts = Number.isFinite(m.ts) && (m.ts as number) > 0 ? Math.floor(m.ts as number) : now - (msgs.length - i) * 60;
      last = { wamid: `manual:${phone}:${ts}:${i}`, body: (m.body as string).trim(), ts };
    });
    for (const [i, m] of msgs.entries()) {
      const ts = Number.isFinite(m.ts) && (m.ts as number) > 0 ? Math.floor(m.ts as number) : now - (msgs.length - i) * 60;
      await insertMessageRow(env.DB, {
        wamid: `manual:${phone}:${ts}:${i}`,
        phone,
        direction: "in",
        body: (m.body as string).trim(),
        ts,
        meta: JSON.stringify({ reinjected: true, by: session.user }),
      });
    }
    const lastMsg = last as { wamid: string; body: string; ts: number } | null;
    if (!lastMsg) return json({ error: "sin mensajes" }, 400);
    await touchLastInboundRow(env.DB, phone, lastMsg.ts);
    await runBrainTurn(env, ports, { wamid: lastMsg.wamid, phone, body: lastMsg.body, ts: lastMsg.ts }, now, undefined, {
      forceReview: true,
      stale: staleReplyFor({ ts: lastMsg.ts }, now),
    });
    return json({ ok: true, phone, stored: msgs.length });
  }

  // ---- pre-trial questionnaire: manual send (owner-only; docs/cuestionario.md) ----
  // Same function the bot hook uses, always with resend (testing with one
  // phone). Ignores CUESTIONARIO_ENABLED so it works while the feature is dark.
  if (path === "/admin/api/cuestionario/send" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    // Body: {recordId} or {phone} (the dashboard chat view: the record is
    // resolved from the contact's Airtable link, then by phone, and the send
    // goes to that exact contact id).
    const body = (await req.json().catch(() => null)) as
      | { recordId?: unknown; phone?: unknown; version?: unknown; resend?: unknown }
      | null;
    const phone = typeof body?.phone === "string" ? body.phone.trim() : "";
    let recordId = typeof body?.recordId === "string" ? body.recordId.trim() : "";
    if (!recordId && phone) {
      recordId = (await recordIdForPhone(env, phone)) ?? "";
      if (!recordId) return json({ ok: false, reason: "not_found", detail: "sin registro en Airtable para este número" });
    }
    if (!/^rec[A-Za-z0-9]{14}$/.test(recordId)) return json({ error: "recordId o phone requerido" }, 400);
    if (body?.version !== undefined && !isCuestionarioVersion(body.version)) {
      return json({ error: "version inválida (adultos|kids|bfc)" }, 400);
    }
    const r = await sendCuestionario(
      env,
      { postNote: (t, o) => ports.slack.postNote(t, { kind: "cuestionario", ...o }) },
      {
        recordId,
        ...(phone ? { phone } : {}),
        ...(isCuestionarioVersion(body?.version) ? { version: body.version } : {}),
        resend: body?.resend !== false,
      },
    );
    return json(r);
  }

  // ---- Agenda tab (owner + staff; docs/dashboard-plan.md §11) ----
  // Trial classes read from Airtable Leads, joined to D1 contacts by wa_id.
  if (path.startsWith("/admin/api/agenda")) {
    if (path === "/admin/api/agenda" && method === "GET") {
      const view = url.searchParams.get("view") ?? "hoy";
      if (!isAgendaView(view)) return json({ error: "view inválida (hoy|manana|por_confirmar|no_asistieron)" }, 400);
      try {
        return json(await buildAgenda(env, view, nowSec(), { fresh: url.searchParams.get("fresh") === "1" }));
      } catch (err) {
        console.error("[agenda] load failed", err);
        return json({ error: "airtable_error", detail: String(err) }, 502);
      }
    }
    // Asistió / No asistió → Airtable `Resultado Clase Prueba` (only that pair changes).
    if (path === "/admin/api/agenda/result" && method === "POST") {
      const body = await readJson<{ recordId?: unknown; mark?: unknown }>(req);
      const recordId = typeof body.recordId === "string" ? body.recordId.trim() : "";
      if (!/^rec[A-Za-z0-9]{14}$/.test(recordId)) return json({ error: "recordId requerido" }, 400);
      if (!isMarkResult(body.mark)) return json({ error: "mark inválido (attended|no_show|clear)" }, 400);
      const r = await markAttendance(env, recordId, body.mark);
      if (r.ok) {
        const by = session.displayName || session.user;
        ctx.waitUntil(invalidateAgendaCache(env, nowSec()));
        ctx.waitUntil(
          ports.slack
            .postNote(`📋 Agenda: ${by} marcó ${r.result.join(", ") || "(sin resultado)"} en ${recordId}`, { kind: "agenda" })
            .catch(() => {}),
        );
      }
      return json(r, r.ok ? 200 : r.reason === "not_found" ? 404 : 502);
    }
    // "Enviar confirmación": the cron's own day-of / night-before reminder, on demand.
    if (path === "/admin/api/agenda/confirm" && method === "POST") {
      const body = await readJson<{ recordId?: unknown; phone?: unknown; kind?: unknown; force?: unknown; trialEpoch?: unknown }>(req);
      const recordId = typeof body.recordId === "string" ? body.recordId.trim() : "";
      const phone = normalizeMxPhone(typeof body.phone === "string" ? body.phone.trim() : "");
      if (!/^rec[A-Za-z0-9]{14}$/.test(recordId)) return json({ error: "recordId requerido" }, 400);
      if (!/^\d{8,15}$/.test(phone)) return json({ error: "phone requerido" }, 400);
      let kind: "same_day" | "day_before" | null = null;
      if (body.kind === "same_day" || body.kind === "day_before") kind = body.kind;
      else if (typeof body.trialEpoch === "number") kind = reminderKindFor(body.trialEpoch, nowSec());
      if (!kind) return json({ ok: false, reason: "not_due" });
      const by = session.displayName || session.user;
      try {
        const r = await sendTrialReminderNow(
          env,
          { slack: { postNote: (t, o) => ports.slack.postNote(t, { kind: "agenda", ...o }) } },
          { phone, recordId, kind, force: body.force === true },
        );
        if (r.ok) {
          ctx.waitUntil(invalidateAgendaCache(env, nowSec()));
          ctx.waitUntil(
            ports.slack
              .postNote(`📋 Agenda: ${by} envió la confirmación (${kind}) a ${phone} → ${r.how}`, { kind: "agenda" })
              .catch(() => {}),
          );
        }
        return json(r);
      } catch (err) {
        console.error("[agenda] confirm failed", err);
        return json({ ok: false, reason: "send_failed", detail: String(err) }, 502);
      }
    }
    return json({ error: "not found" }, 404);
  }

  // ---- template blasts (owner-only; docs/blasts.md, services/blast.ts) ----
  if (path.startsWith("/admin/api/blast/")) {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const by = session.displayName || session.user;
    if (path === "/admin/api/blast/templates" && method === "GET") return handleBlastTemplates(env);
    // Submit a template to Meta for review (2026-09-17; docs/blasts.md §1).
    if (path === "/admin/api/blast/templates/create" && method === "POST") {
      const body = (await req.json().catch(() => null)) as CreateTemplateInput | null;
      if (!body || typeof body !== "object") return json({ error: "body inválido" }, 400);
      const r = await createTemplate(env, body);
      if (r.ok) ctx.waitUntil(ports.slack.postNote(`📝 Plantilla *${body.name}* (${body.language}) enviada a Meta por ${by} → ${r.status ?? "?"}`, { kind: "template" }).catch(() => {}));
      return json(r, r.ok ? 200 : 400);
    }
    // Edit an existing template's body/footer in place (2026-09-21); since
    // 2026-11-05 also its full `buttons` list (the one-tap opt-out quick reply).
    // Body: {name, language, body, bodyExamples?, footer?, buttons?}. Meta
    // replaces every component, so send the CURRENT body verbatim.
    if (path === "/admin/api/blast/templates/update" && method === "POST") {
      const body = (await req.json().catch(() => null)) as UpdateTemplateInput | null;
      if (!body || typeof body !== "object") return json({ error: "body inválido" }, 400);
      const r = await updateTemplate(env, body);
      if (r.ok) ctx.waitUntil(ports.slack.postNote(`📝 Plantilla *${body.name}* (${body.language}) editada por ${by} → ${r.status ?? "?"}`, { kind: "template" }).catch(() => {}));
      return json(r, r.ok ? 200 : 400);
    }
    // Sends per cron tick (kv `blast_per_tick`, clamped 1..BLAST_PER_TICK_MAX).
    if (path === "/admin/api/blast/settings" && method === "POST") {
      const body = (await req.json().catch(() => null)) as { perTick?: unknown } | null;
      const n = Math.floor(Number(body?.perTick));
      if (!Number.isFinite(n) || n < 1 || n > BLAST_PER_TICK_MAX) {
        return json({ error: `perTick debe ser 1..${BLAST_PER_TICK_MAX}` }, 400);
      }
      await kvSet(env.DB, KV_PER_TICK, String(n));
      return json({ ok: true, perTick: n });
    }
    if (path === "/admin/api/blast/runs" && method === "GET") return handleBlastRuns(env);
    const runM = /^\/admin\/api\/blast\/runs\/([a-z0-9_-]{3,40})\/(pause|resume|cancel|failures)$/.exec(path);
    if (runM) {
      if (runM[2] === "failures" && method === "GET") return handleBlastFailures(env, runM[1]!);
      if (runM[2] !== "failures" && method === "POST") {
        const res = await handleBlastRunAction(env, runM[1]!, runM[2]!, by);
        if (res.note) ctx.waitUntil(ports.slack.postNote(res.note, { kind: "blast" }).catch(() => {}));
        return res.response;
      }
    }
    if (path === "/admin/api/blast/preview" && method === "POST") return handleBlastPreview(req, env);
    if (path === "/admin/api/blast/test" && method === "POST") return handleBlastTest(req, env);
    if (path === "/admin/api/blast/queue" && method === "POST") {
      const res = await handleBlastQueue(req, env, by);
      if (res.note) ctx.waitUntil(ports.slack.postNote(res.note, { kind: "blast" }).catch(() => {}));
      return res.response;
    }
    return json({ error: "not found" }, 404);
  }

  // One-time backfill (2026-09-30): classify unbooked leads from what they
  // wrote ("2 años", "mi hija") so blasts/nudges stop filing parents as adults.
  // Owner-only; {dryRun:true} reports without writing. Reads each unqualified
  // lead's inbound messages once (idx_messages_phone_ts) — run it once, not on a cron.
  if (path === "/admin/api/contacts/backfill-program" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    return handleBackfillProgram(req, env);
  }

  // Re-arm the reminder sequence for given bookings (owner-only, 2026-10-03).
  // Used after a reminder-timing change so bookings already on the books pick
  // up the new schedule. Never re-sends the confirmation; only scheduled rows move.
  if (path === "/admin/api/followups/rearm" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const body = await readJson<{ items?: { phone?: string; recordId?: string; trialIso?: string }[] }>(req);
    const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
    const done: string[] = [];
    for (const it of items) {
      const phone = normalizeMxPhone(String(it.phone ?? ""));
      if (!phone || !it.recordId || !it.trialIso) continue;
      await scheduleTrialSequence(env, phone, it.recordId, it.trialIso, { includeConfirm: false });
      done.push(phone);
    }
    return json({ ok: true, rearmed: done.length, phones: done });
  }

  // Nudge-drip catch-up (owner-only, 2026-11-03): resume the extended chain
  // for recent leads the broken drip left at 0–1 follow-ups. dryRun (default)
  // returns counts + a sample; apply only INSERTS followups rows (token
  // seq:catchup:<runId>) — the cron sends them through processExtendedNudge.
  // D1 only (no Airtable/Graph calls); ~110 statements for 2,000 leads.
  if (path === "/admin/api/nudges/catchup" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const now = nowSec();
    const parsed = parseCatchupBody(await readJson<Record<string, unknown>>(req), now, (p) =>
      normalizeMxPhone(p.replace(/\D/g, "")),
    );
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    await ensureIndexes(env.DB);
    return json(
      await runNudgeCatchup(env.DB, parsed.opts, now, {
        day7: CLIENT.features.nudgeDay7 === true,
        postNote: (t) => ports.slack.postNote(t, { kind: "followup" }),
      }),
    );
  }
  // Cancel a catch-up run's live rows (2026-11-05, after the Meta spam flag):
  // {runId | all: true, dryRun?: true, status?: "cancelled"} → scheduled OR
  // paused rows of that token (or every seq:catchup:%) become cancelled.
  // dryRun (default) only counts.
  if (path === "/admin/api/nudges/catchup/cancel" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const parsed = parseCatchupCancelBody(await readJson<Record<string, unknown>>(req));
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    await ensureIndexes(env.DB);
    return json(
      await cancelNudgeCatchup(env.DB, parsed.opts, {
        postNote: (t) => ports.slack.postNote(t, { kind: "followup" }),
      }),
    );
  }

  // Declined-stop backfill (owner-only, 2026-11-11): leads who declined BEFORE
  // the 2026-11-10 stop shipped have no marker and are still chased. Re-reads
  // the last `sinceDays` (default 14, max 30) of messages with the live
  // detectors + our "no te escribimos más" promises and applies applyDecline.
  // {dryRun?: true (default), sinceDays?, limit?} → counts + masked sample.
  if (path === "/admin/api/nudges/decline-backfill" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const parsed = parseBackfillBody(await readJson<Record<string, unknown>>(req));
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    await ensureIndexes(env.DB);
    return json(
      await runDeclineBackfill(env.DB, parsed.opts, nowSec(), {
        postNote: (t) => ports.slack.postNote(t, { kind: "decline" }),
      }),
    );
  }

  // No-send preview of the AI-written day-1 follow-ups (features.aiFollowups
  // ships dark): the exact processNudge compose path + one brain call per
  // lead, zero writes (services/ai-followup-preview.ts). Owner-only.
  // {kind?, phones?: ≤5, limit?: ≤5, sinceHours?: ≤168} → masked samples.
  if (path === "/admin/api/nudges/ai-followup-preview" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const parsed = parsePreviewBody(await readJson<Record<string, unknown>>(req));
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    await ensureIndexes(env.DB);
    return json(
      await runAiFollowupPreview(env, parsed.opts, nowSec(), {
        write: followupWriter(ports),
        campaignName: async (e, id) => (await getCampaign(e.DB, id))?.name ?? null,
      }),
    );
  }

  // Comebacks that the dated deferrals of the last days should have left
  // (cron/comeback.ts). Owner-only. {days?: ≤45, write?: true}: a dry run
  // unless `write` is exactly true; nothing is sent from here either way.
  if (path === "/admin/api/comeback/backfill" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const b = (await readJson<Record<string, unknown>>(req)) ?? {};
    await ensureIndexes(env.DB);
    return json(await backfillComebacks(env, { days: Number(b.days) || 30, write: b.write === true, now: nowSec() }));
  }

  // ---- marketing metrics (owner-only; docs/marketing-metrics.md) ----
  if (path.startsWith("/admin/api/metrics/")) {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    if (path === "/admin/api/metrics/probe" && method === "GET") return handleMetricsProbe(env);
    if (path === "/admin/api/metrics/pull" && method === "POST") return handleMetricsPull(req, env);
    if (path === "/admin/api/metrics/sweep" && method === "POST") return handleMetricsSweep(req, env);
    if (path === "/admin/api/metrics/relink-students" && method === "POST") {
      return handleMetricsRelink(req, env);
    }
    if (path === "/admin/api/metrics/brief" && method === "POST") return handleMetricsBrief(env, ports);
    // No-show rebook chain: does it work? (services/no-show-results*.ts) ?days=N (default 30, max 90).
    if (path === "/admin/api/metrics/no-show-chain" && method === "GET") {
      await ensureIndexes(env.DB);
      return json(await loadNoShowChainSummary(env, { days: clampDays(url.searchParams.get("days")), now: nowSec() }));
    }
    if (path === "/admin/api/metrics/booking-lead-time" && method === "GET") {
      return json(await bookingLeadTimeReport(env.DB, parseLeadDays(url.searchParams.get("days")), nowSec()));
    }
    return json({ error: "not_found" }, 404);
  }

  // ---- Meta Conversions API (owner-only; docs/meta-capi.md) ----
  if (path.startsWith("/admin/api/capi/")) {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    if (path === "/admin/api/capi/probe" && method === "GET") {
      return json(await capiProbe(env, cdmxDateStr(nowSec())));
    }
    if (path === "/admin/api/capi/dataset" && method === "GET") {
      return json(await lookupDataset(env));
    }
    // Get-or-create the dataset linked to the WABA (idempotent on Meta's side).
    if (path === "/admin/api/capi/dataset" && method === "POST") {
      const res = await ensureDataset(env);
      return json(res, res.ok ? 200 : 502);
    }
    if (path === "/admin/api/capi/test" && method === "POST") return handleCapiTest(req, env);
    // One page of "contacts.ad_ref.ctwaClid → CTWA Click ID" (fill-if-empty).
    if (path === "/admin/api/capi/backfill-clids" && method === "POST") {
      const body = await readJson<{ limit?: number; dryRun?: boolean; reset?: boolean }>(req);
      return json(
        await backfillCtwaClids(env, { limit: body.limit, dryRun: body.dryRun, reset: body.reset }),
      );
    }
    // Run the Airtable funnel sweep now (same code the cron runs every 15 min).
    if (path === "/admin/api/capi/sweep" && method === "POST") {
      return json(
        await runCapiFunnelSweep(env, nowSec(), { postNote: (t) => ports.slack.postNote(t, { kind: "capi" }) }),
      );
    }
    return json({ error: "not_found" }, 404);
  }

  // ---- customer-list audiences (owner-only; docs/meta-audiences.md) ----
  if (path.startsWith("/admin/api/audiences/")) {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    if (path === "/admin/api/audiences/probe" && method === "GET") {
      return json(await audienceProbe(env));
    }
    // {dryRun?: boolean} — dryRun computes the diff and touches nothing.
    // `force` lets the owner run it before the feature flag is flipped.
    if (path === "/admin/api/audiences/sync" && method === "POST") {
      const body = await readJson<{ dryRun?: boolean }>(req);
      const res = await runAudienceSync(
        env,
        nowSec(),
        { postNote: (t) => ports.slack.postNote(t, { kind: "audiences" }) },
        { dryRun: body.dryRun === true, force: true },
      );
      return json(res, res.error ? 502 : 200);
    }
    return json({ error: "not_found" }, 404);
  }

  // ---- release kill switches (owner-only; services/switches.ts) ----
  // GET = the state of each; POST {key, on} flips one (whitelisted keys only).
  if (path === "/admin/api/switches") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    if (method === "GET") return json({ switches: await loadSwitchStates(env.DB) });
    if (method === "POST") {
      const body = await readJson<{ key?: unknown; on?: unknown }>(req);
      if (!isReleaseSwitch(body.key) || typeof body.on !== "boolean") return json({ error: "bad_request" }, 400);
      const sw = RELEASE_SWITCHES.find((x) => x.key === body.key)!;
      await kvSet(env.DB, sw.key, body.on ? "1" : "0");
      ctx.waitUntil(
        ports.slack
          .postNote(switchNote(sw, body.on, session.displayName || session.user), { kind: "panel", level: body.on ? "info" : "warn" })
          .catch(() => {}),
      );
      return json({ ok: true, switches: await loadSwitchStates(env.DB) });
    }
    return json({ error: "method_not_allowed" }, 405);
  }

  // ---- tags in use, with counts (the Chats filter + the editor's suggestions) ----
  if (path === "/admin/api/tags" && method === "GET") {
    await carryInterestIntoTags(env.DB);
    return json({ tags: await listTags(env.DB) });
  }
  // ---- interest level per offer (services/lead-interest.ts) ----
  // GET ?offer=<key>&level=<bajo|medio|alto|pago>&limit= → counts per offer
  // and, with `offer`, that offer's leads (newest first). Read-only.
  if (path === "/admin/api/interest" && method === "GET") {
    const level = url.searchParams.get("level");
    const limit = Number(url.searchParams.get("limit"));
    return json(
      await listInterest(env.DB, {
        offerKey: url.searchParams.get("offer"),
        level: isInterestLevel(level) ? level : null,
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
      }),
    );
  }
  // POST {campaignId, after?, limit?, dryRun?, tagCrm?} → grade the stored
  // chats of one campaign, a page at a time (owner). dryRun defaults to TRUE:
  // nothing is written unless the body says dryRun:false. Never sends.
  if (path === "/admin/api/interest/backfill" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const body = await readJson<{ campaignId?: unknown; after?: unknown; limit?: unknown; dryRun?: unknown; tagCrm?: unknown }>(req);
    if (typeof body.campaignId !== "number" || !Number.isInteger(body.campaignId)) return json({ error: "bad_request" }, 400);
    const res = await backfillInterest(env, {
      campaignId: body.campaignId,
      after: typeof body.after === "string" ? body.after : null,
      ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      dryRun: body.dryRun !== false,
      tagCrm: body.tagCrm === true,
    });
    return json(res, res.ok ? 200 : res.error === "campaign_not_found" ? 404 : 409);
  }

  // ---- bot ops log (owner-only; services/ops-log.ts, tab "Logs") ----
  if (path === "/admin/api/ops-log" && method === "GET") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const now = nowSec();
    const res = await listOpsLog(env.DB, parseOpsLogParams((k) => url.searchParams.get(k), now), now);
    return json({ ...res, kinds: OPS_KINDS, levels: OPS_LEVELS, retentionDays: OPS_LOG_RETENTION_DAYS });
  }

  // ---- one-time WABA migration (owner-only; docs/waba-migration-runbook.md) ----
  if (path === "/admin/api/wa/migrate") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    if (method === "GET") return json(await migrationState(env));
    if (method === "POST") {
      const body = await readJson<MigrationInput>(req);
      const result = await runMigrationStep(env, body);
      return json(result, result.ok ? 200 : 502);
    }
    return json({ error: "method_not_allowed" }, 405);
  }

  // ---- staff users (owner-only) ----
  if (path === "/admin/api/users" && method === "GET") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    return handleUsersList(env);
  }
  if (path === "/admin/api/users" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    return handleUserCreate(req, env);
  }
  const userMatch = path.match(/^\/admin\/api\/users\/([a-z0-9_-]+)$/);
  if (userMatch && method === "PUT") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    return handleUserUpdate(req, env, userMatch[1]!, session);
  }
  // Assignment picker needs the roster; any session, names only (no role/hash).
  if (path === "/admin/api/staff" && method === "GET") {
    return handleStaffList(env, session);
  }

  // ---- overview ----
  if (path === "/admin/api/overview" && method === "GET") {
    return handleOverview(env, session);
  }

  // ---- owner-only writes (security review 2026-10-27) ----
  // Anything that changes what the bot says or whether a human reviews it:
  // bot on/off, supervision toggles, KB overlay + revisions, Editor confirm,
  // campaigns (first_reply goes to leads with no approval), Airtable rules.
  // Staff keep the chat/approval/booking tools, which are their job.
  const ownerWrite =
    (method === "POST" &&
      (path === "/admin/api/bot" ||
        path === "/admin/api/training-wheels" ||
        path === "/admin/api/autosend" ||
        path === "/admin/api/kb/sections" ||
        path === "/admin/api/kb/confirm" ||
        path === "/admin/api/campaigns" ||
        /^\/admin\/api\/kb\/revisions\/\d+\/revert$/.test(path))) ||
    ((method === "PUT" || method === "DELETE") &&
      (/^\/admin\/api\/kb\/sections\/\d+$/.test(path) ||
        /^\/admin\/api\/campaigns\/\d+$/.test(path) ||
        /^\/admin\/api\/rules\/\d+$/.test(path)));
  if (ownerWrite && session.role !== "owner") return forbidden;

  // ---- toggles ----
  if (path === "/admin/api/bot" && method === "POST") {
    return handleBotToggle(req, env, ctx);
  }
  if (path === "/admin/api/training-wheels" && method === "POST") {
    const body = await readJson<{ enabled?: boolean }>(req);
    await kvSet(env.DB, "training_wheels", body.enabled ? "1" : "0");
    return json({ ok: true });
  }
  // Gated auto-send lane (services/auto-send.ts). GET reads the switch + today's
  // usage; POST flips it (kv absent ⇒ disabled, so the lane ships inert).
  if (path === "/admin/api/autosend" && method === "GET") {
    return handleAutoSendState(env);
  }
  if (path === "/admin/api/autosend" && method === "POST") {
    const body = await readJson<{ enabled?: boolean }>(req);
    await setAutoSendEnabled(env.DB, body.enabled === true);
    // Best-effort: keep the pinned Slack control panel in sync.
    ctx.waitUntil(updateControlPanel(env).catch(() => {}));
    return handleAutoSendState(env);
  }

  // ---- conversations ----
  if (path === "/admin/api/conversations" && method === "GET") {
    return handleConversationsList(env, url);
  }
  // Must stay BEFORE convoMatch ([^/]+ would swallow "resolve").
  if (path === "/admin/api/conversations/resolve" && method === "GET") {
    const r = await resolveContactPhone(env.DB, url.searchParams.get("phone") ?? "");
    if (r.ok) return json({ phone: r.phone, via: r.via });
    return json({ error: r.reason }, r.reason === "invalid" ? 400 : 404);
  }
  // ---- media proxy (auth-gated; resolves Graph media ids to bytes) ----
  const mediaMatch = path.match(/^\/admin\/api\/media\/(\d+)$/);
  if (mediaMatch && method === "GET") {
    const got = await fetchMediaResponse(env, mediaMatch[1]!);
    if (!got) return json({ error: "media_unavailable" }, 404);
    const headers = new Headers();
    headers.set(
      "content-type",
      got.mimeType ?? got.res.headers.get("content-type") ?? "application/octet-stream",
    );
    const len = got.res.headers.get("content-length");
    if (len) headers.set("content-length", len);
    headers.set("cache-control", "private, max-age=3600");
    return new Response(got.res.body, { status: 200, headers });
  }

  if (path === "/admin/api/media/remux-check" && method === "POST") {
    return handleMediaRemuxCheck(req, session);
  }
  // «✨ IA» (routes/ai-draft.ts, brain/staff-draft.ts): owner and staff ask the
  // AI to write the next message. Returns text only — never sends, queues,
  // books or changes the chat. 30 drafts per user per hour.
  const aiDraftMatch = path.match(/^\/admin\/api\/conversations\/([^/]+)\/ai-draft$/);
  if (aiDraftMatch && method === "POST") {
    const loadOverlay = makeOverlayLoader(env.DB);
    return handleAiDraft(req, env, decodeURIComponent(aiDraftMatch[1]!), session.user, {
      buildCtx: (e, p, n) => buildBrainContext(e, p, n),
      write: async (c, instruction) =>
        writeStaffDraft(
          { fetchImpl: fetch, apiKey: env.ANTHROPIC_API_KEY, kb: KB, overlay: await loadOverlay(), accrue: (u) => accrueChatUsage(env, u) },
          c,
          instruction,
        ),
      now: nowSec,
    });
  }
  const convoMatch = path.match(
    /^\/admin\/api\/conversations\/([^/]+)(\/(pause|resume|status|reset|send|assign|interest|tags|read|unread|send-media|send-video|send-later|cancel-trial|booking\/parse|booking|reactivate))?$/,
  );
  if (convoMatch) {
    const phone = decodeURIComponent(convoMatch[1]!);
    const sub = convoMatch[3];
    if (!sub && method === "GET") return handleConversationDetail(env, phone, url);
    if (sub === "pause" && method === "POST") return handlePause(req, env, phone);
    if (sub === "resume" && method === "POST") return handleResume(env, phone);
    if (sub === "status" && method === "POST") {
      return handleStatus(req, env, phone, ports, session);
    }
    if (sub === "send" && method === "POST") {
      return handleStaffSend(req, env, ports, phone, session);
    }
    if (sub === "send-media" && method === "POST") {
      return handleStaffSendMedia(req, env, ports, phone, session);
    }
    if (sub === "send-video" && method === "POST") {
      return handleSendSavedVideo(req, env, ports, phone, session);
    }
    if (sub === "send-later" && method === "POST") {
      return handleSendLater(req, env, phone, session);
    }
    if (sub === "booking/parse" && method === "POST") {
      return handleBookingParse(env, phone);
    }
    if (sub === "booking" && method === "POST") {
      return handleBookingRegister(req, env, ports, phone, session);
    }
    if (sub === "assign" && method === "POST") {
      return handleAssign(req, env, phone);
    }
    // Tags on a chat (services/tags-db.ts): owner and staff add / remove.
    if (sub === "tags" && method === "POST") {
      const body = await readJson<{ add?: unknown; remove?: unknown }>(req);
      const r = await editTags(
        env.DB,
        phone,
        { add: body?.add, remove: body?.remove, by: session.displayName || session.user },
        nowSec(),
      );
      if (!r.ok) return json({ error: "Etiqueta no válida." }, 400);
      return json({ ok: true, tags: r.tags });
    }
    // Manual interest level (services/lead-interest-db.ts): owner and staff.
    // {offerKey, level: bajo|medio|alto|pago|"auto"}. Writes one D1 row and
    // moves the lead's tag in the CRM; never sends anything.
    if (sub === "interest" && method === "POST") {
      const body = await readJson<{ offerKey?: unknown; level?: unknown }>(req);
      const r = await setInterestManual(
        env,
        phone,
        { offerKey: body.offerKey, level: body.level, by: session.displayName || session.user },
        nowSec(),
      );
      if (r.ok) return json(r);
      return json({ error: r.error }, r.error === "not_found" ? 404 : r.error === "migration_pending" ? 409 : 400);
    }
    if (sub === "reactivate" && method === "POST") {
      return handleReactivateFollowup(env, phone, ports, session);
    }
    // «🚫 Cancelar clase de prueba» (owner + staff): stops the armed trial's
    // reminders + first no-show touch and marks the class so the no-show
    // chain and an Airtable re-sync never chase / re-arm it. Sends NOTHING to
    // the lead and never writes Airtable (staff update the date there).
    if (sub === "cancel-trial" && method === "POST") {
      const by = session.displayName || session.user;
      const res = await applyStaffCancellation(env, phone, by, {
        postTaskNote: (t) => taskNote(ports.slack, t),
      });
      if (!res) return json({ ok: false, error: "no_trial" });
      return json({ ok: true, cancelled: res.cancelled, classes: res.classes });
    }
    if (sub === "read" && method === "POST") {
      // Blue ticks to the lead: mark their newest inbound as read. Best-effort.
      const wamid = await newestInboundWamid(env.DB, phone);
      if (wamid) ctx.waitUntil(markRead(env, wamid, phone));
      // Shared (team-wide) read marker; no-op pre-migration.
      await setReadAtSoft(env.DB, phone, nowSec());
      return json({ ok: true });
    }
    if (sub === "unread" && method === "POST") {
      // 0 (not NULL) so the marker beats any per-browser localStorage read map.
      await setReadAtSoft(env.DB, phone, 0);
      return json({ ok: true });
    }
    if (sub === "reset" && method === "POST") {
      // Testing tool: wipe history + claims so the phone acts like a new lead.
      await resetConversation(env.DB, phone);
      return json({ ok: true });
    }
    return json({ error: "not_found" }, 404);
  }

  // ---- scheduled staff sends ----
  const schedMatch = path.match(/^\/admin\/api\/scheduled\/(\d+)\/cancel$/);
  if (schedMatch && method === "POST") {
    return json({ ok: await cancelStaffLater(env.DB, Number(schedMatch[1])) });
  }

  // ---- approvals ----
  if (path === "/admin/api/approvals" && method === "GET") {
    return handleApprovalsList(env);
  }
  if (path === "/admin/api/approvals/history" && method === "GET") {
    return handleApprovalsHistory(env, url);
  }
  // «Sin responder»: expired approvals the lead is still owed an answer for.
  if (path === "/admin/api/approvals/owed" && method === "GET") {
    return handleOwedList(env);
  }
  const owedDoneMatch = path.match(/^\/admin\/api\/approvals\/(\d+)\/owed-done$/);
  if (owedDoneMatch && method === "POST") {
    const id = Number(owedDoneMatch[1]);
    const row = await env.DB.prepare(`SELECT phone, status FROM pending_approvals WHERE id = ?1`)
      .bind(id)
      .first<{ phone: string | null; status: string }>();
    if (!row) return json({ ok: false, reason: "not_found" }, 404);
    await kvSet(env.DB, owedDoneKey(id), `${session.user}:${nowSec()}`);
    ctx.waitUntil(
      ports.slack
        .postNote(
          `☑️ Aprobación expirada #${id} (${row.phone ?? ""}) marcada como atendida por ${session.user} desde el panel (respondida por fuera).`,
          { kind: "approvals" },
        )
        .catch(() => {}),
    );
    return json({ ok: true });
  }
  // «💬 Esperando respuesta»: the lead wrote last and nobody answered
  // (services/unanswered.ts). One shared kv-cached computation per ~2 min.
  if (path === "/admin/api/unanswered" && method === "GET") {
    const now = nowSec();
    const c = await getUnansweredForPanel(env.DB, now);
    // Manual pins (services/unanswered-pins.ts): three point reads per pin,
    // none when there are no pins. Fails soft to the rule-based list.
    let items = c.items;
    try {
      const pins = parsePins(await kvGet(env.DB, UNANSWERED_PINS_KEY), now);
      if (pins.length) {
        const facts: PinFacts[] = await Promise.all(
          pins.map(async (pin) => {
            const contact = await getContact(env.DB, pin.phone);
            const lastInbound = await env.DB.prepare(
              `SELECT wamid, body, ts FROM messages INDEXED BY idx_messages_phone_ts
               WHERE phone = ?1 AND direction = 'in' ORDER BY ts DESC LIMIT 1`,
            )
              .bind(pin.phone)
              .first<{ wamid: string; body: string | null; ts: number }>();
            return {
              pin,
              name: contact?.name ?? null,
              status: contact?.status ?? null,
              lastInbound: lastInbound ?? null,
              humanReplyAfter: await humanReplyAfter(env.DB, pin.phone, pin.at),
            };
          }),
        );
        items = mergePinned(c.items, facts);
      }
    } catch (e) {
      console.error("unanswered pins failed", e);
    }
    return json({ items, computedAt: c.at, now });
  }
  // Owner: force chats into «Esperando respuesta» with a note.
  if (path === "/admin/api/unanswered/pin" && method === "POST") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const body = await readJson<{ phones?: unknown; note?: unknown }>(req);
    const phones = Array.isArray(body.phones) ? body.phones.filter((p): p is string => typeof p === "string") : [];
    const note = typeof body.note === "string" ? body.note : "";
    if (!phones.length) return json({ ok: false, reason: "bad_request" }, 400);
    const now = nowSec();
    const next = addPins(parsePins(await kvGet(env.DB, UNANSWERED_PINS_KEY), now), phones, note, session.user, now);
    await kvSet(env.DB, UNANSWERED_PINS_KEY, JSON.stringify(next));
    return json({ ok: true, pins: next.length });
  }
  if (path === "/admin/api/unanswered/done" && method === "POST") {
    const body = await readJson<{ phone?: unknown; wamid?: unknown }>(req);
    const phone = typeof body.phone === "string" ? body.phone.trim() : "";
    const wamid = typeof body.wamid === "string" ? body.wamid.trim() : "";
    if (!phone || phone.length > 64 || !wamid || wamid.length > 200) {
      return json({ ok: false, reason: "bad_request" }, 400);
    }
    await markUnansweredDone(env.DB, phone, wamid, session.user, nowSec());
    // A pinned chat: «Ya lo atendí» also drops the pin.
    {
      const pins = parsePins(await kvGet(env.DB, UNANSWERED_PINS_KEY), nowSec());
      if (pins.some((p) => p.phone === phone)) {
        await kvSet(env.DB, UNANSWERED_PINS_KEY, JSON.stringify(removePin(pins, phone)));
      }
    }
    ctx.waitUntil(
      ports.slack
        .postNote(
          `☑️ Chat ${phone} («Esperando respuesta») marcado como atendido por ${session.user} desde el panel.`,
          { kind: "approvals", meta: { phone } },
        )
        .catch(() => {}),
    );
    return json({ ok: true });
  }
  const apprMatch = path.match(/^\/admin\/api\/approvals\/(\d+)\/(approve|edit|discard)$/);
  if (apprMatch && method === "POST") {
    const id = Number(apprMatch[1]);
    const action = apprMatch[2]!;
    let result: ApprovalResult;
    // allowExpired: the «Sin responder» cards reuse Aprobar/Editar while the
    // lead's 24 h window is still open (services/owed-approvals.ts).
    // presend: the pre-send check of the person's text (services/presend-check.ts);
    // `force` = «Enviar de todos modos» after the notes were shown.
    const by = session.displayName || session.user;
    if (action === "approve") {
      const body = await readJson<{ force?: boolean }>(req);
      result = await approveAndSend(env, id, {
        allowExpired: true,
        presend: { by, path: "panel_approve", force: body.force === true },
      });
    } else if (action === "edit") {
      const body = await readJson<{ text?: string; force?: boolean }>(req);
      result = await editAndSend(env, id, body.text ?? "", {
        allowExpired: true,
        presend: { by, path: "panel_edit", force: body.force === true },
      });
    } else result = await discardApproval(env, id);
    if (result.ok) {
      // Attribution: who resolved it from the panel (Slack card stays generic).
      const verb =
        action === "approve" ? "aprobada" : action === "edit" ? "editada" : "descartada";
      // The sent text rides along: a card resolved from the panel is rewritten
      // in Slack to a one-liner, so without this the conversation record in
      // ops_log has a hole (2026-10-09 audit: most lead threads unreadable).
      ctx.waitUntil(
        (async () => {
          let tail = "";
          if (action !== "discard") {
            const row = await env.DB.prepare(
              `SELECT phone, final_text FROM pending_approvals WHERE id = ?1`,
            )
              .bind(id)
              .first<{ phone: string | null; final_text: string | null }>();
            if (row?.final_text) {
              tail = `\n*${row.phone ?? ""}*\n>${row.final_text.replace(/\n/g, "\n>")}`;
            }
          }
          await ports.slack.postNote(
            `✅ Aprobación #${id} ${verb} por ${session.user} desde el panel${tail}`,
            { kind: "approvals" },
          );
        })().catch(() => {}),
      );
    }
    return approvalJson(result);
  }

  const rewriteMatch = path.match(/^\/admin\/api\/approvals\/(\d+)\/rewrite$/);
  if (rewriteMatch && method === "POST") {
    const body = await readJson<{ guidance?: string }>(req);
    return handleApprovalRewrite(env, Number(rewriteMatch[1]), body.guidance ?? "");
  }

  // ---- KB ----
  if (path === "/admin/api/kb" && method === "GET") {
    return handleKbGet(env);
  }
  if (path === "/admin/api/kb/sections" && method === "POST") {
    return handleKbCreate(req, env);
  }
  const kbSecMatch = path.match(/^\/admin\/api\/kb\/sections\/(\d+)$/);
  if (kbSecMatch) {
    const id = Number(kbSecMatch[1]);
    if (method === "PUT") return handleKbUpdate(req, env, id);
    if (method === "DELETE") return handleKbDelete(env, id);
  }
  if (path === "/admin/api/kb/revisions" && method === "GET") {
    const limit = clampLimit(url.searchParams.get("limit"), 50);
    return json({ items: await listKbRevisions(env.DB, limit) });
  }
  const revertMatch = path.match(/^\/admin\/api\/kb\/revisions\/(\d+)\/revert$/);
  if (revertMatch && method === "POST") {
    return handleKbRevert(env, Number(revertMatch[1]));
  }
  if (path === "/admin/api/kb/chat" && method === "POST") {
    return handleKbChat(req, env);
  }
  if (path === "/admin/api/kb/confirm" && method === "POST") {
    return handleKbConfirm(req, env);
  }
  // On-demand edit-pattern analysis (Editor tab "🧠 Analizar ediciones").
  // Read-only wrt the tuner: does NOT touch the cron watermark.
  if (path === "/admin/api/kb/analyze-edits" && method === "POST") {
    const edits = await editsAfter(env.DB, 0, 30);
    if (edits.length === 0) {
      return json({ reply: "No hay ediciones registradas todavía.", proposals: [] });
    }
    const r = await runEditAnalysis(env, edits);
    return json({ reply: r.summary, proposals: r.proposals });
  }

  // ---- campaigns ----
  if (path === "/admin/api/campaigns" && method === "GET") {
    return json({ items: await listCampaigns(env.DB) });
  }
  if (path === "/admin/api/campaigns" && method === "POST") {
    return handleCampaignCreate(req, env);
  }
  const campMatch = path.match(/^\/admin\/api\/campaigns\/(\d+)$/);
  if (campMatch && method === "PUT") {
    return handleCampaignUpdate(req, env, Number(campMatch[1]));
  }

  // ---- airtable rules ----
  if (path === "/admin/api/rules" && method === "GET") {
    return handleRulesList(env);
  }
  const ruleMatch = path.match(/^\/admin\/api\/rules\/(\d+)$/);
  if (ruleMatch) {
    const id = Number(ruleMatch[1]);
    if (method === "PUT") return handleRuleUpdate(req, env, id);
    if (method === "DELETE") return handleRuleDelete(env, id);
  }

  // ---- edits ----
  // ---- audit export (owner-only, read-only, ≤ 7 days) ----
  if (path === "/admin/api/export" && method === "GET") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    const w = clampExportWindow(
      url.searchParams.get("since"),
      url.searchParams.get("until"),
      nowSec(),
    );
    if (!w) return json({ error: "since (epoch seconds) is required" }, 400);
    return json(await exportWindow(env.DB, w));
  }

  // ---- price-on-first-ask A/B test (owner-only, read-only) ----
  // ?phones=521…,521… → the arm each phone is assigned to, for comparing
  // booked / attended per variant (services/price-experiment.ts).
  if (path === "/admin/api/experiments/price-first-ask" && method === "GET") {
    if (session.role !== "owner") return json({ error: "forbidden" }, 403);
    return json(
      priceExperimentReport(
        CLIENT.experiments?.priceFirstAsk,
        url.searchParams.get("phones") ?? url.searchParams.get("phone") ?? "",
        cdmxDateStr(nowSec()),
      ),
    );
  }

  if (path === "/admin/api/edits" && method === "GET") {
    const limit = clampLimit(url.searchParams.get("limit"), 50);
    return json({ items: await listEdits(env.DB, limit) });
  }

  // ---- sandbox ----
  if (path === "/admin/api/sandbox" && method === "POST") {
    return handleSandbox(req, env);
  }

  return json({ error: "not_found" }, 404);
}

// ---- session shape (derived per request from the v2 cookie + admin_users) ----

interface Session {
  user: string;
  role: "owner" | "staff";
  displayName: string;
}

// ---- login ----

async function handleLogin(req: Request, env: Env): Promise<Response> {
  const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
  const rlKey = `admin_rl:${ip}`;
  const now = nowSec();

  const state = await kvGet(env.DB, rlKey);
  const decision = decideLoginRateLimit(state, now);
  if (decision.blocked) {
    // Persist the pruned state so the window can eventually clear.
    await kvSet(env.DB, rlKey, decision.stateJson);
    return json({ ok: false, error: "rate_limited" }, 429);
  }

  const body = await readJson<{ username?: string; password?: string }>(req);
  const provided = body.password ?? "";
  const usernameRaw = (body.username ?? "").trim().toLowerCase();
  // Invalid charset is treated as unknown-user (still constant-shaped flow).
  const username = isValidUsername(usernameRaw) ? usernameRaw : usernameRaw === "" ? "" : "\u0000";

  // Master-password compare (break-glass; SHA-256 both sides + timing-safe).
  const providedHash = await sha256Hex(provided);
  const expectedHash = await sha256Hex(env.ADMIN_PASSWORD);
  const masterMatches = timingSafeEqual(
    hexToBytes(providedHash),
    hexToBytes(expectedHash),
  );

  const dbRow = username && username !== "\u0000"
    ? await getAdminUserSoft(env.DB, username)
    : null;
  const userRow: AdminUserRow | null = dbRow
    ? {
        username: dbRow.username,
        display_name: dbRow.display_name,
        pass_salt: dbRow.pass_salt,
        pass_hash: dbRow.pass_hash,
        role: dbRow.role,
        disabled: dbRow.disabled,
      }
    : null;

  const decision2 = await authenticateLogin({
    username: username === "\u0000" ? "invalid" : username,
    password: provided,
    userRow,
    masterMatches,
  });

  if (!decision2.ok) {
    await kvSet(env.DB, rlKey, recordFailedLogin(state, now));
    return json({ ok: false, error: "invalid" }, 401);
  }

  const sid = newSessionId();
  await kvSet(env.DB, sessionKey(sid), decision2.user);
  const cookieValue = await signAdminCookie(
    sessionSecret(env),
    decision2.user,
    sid,
    now + THIRTY_DAYS,
  );
  return jsonWithCookie(
    { ok: true, user: decision2.user, role: decision2.role },
    buildSetCookie(cookieValue, THIRTY_DAYS),
  );
}

/** Cookie-signing key: a dedicated secret, falling back to the master password
 *  until ADMIN_SESSION_SECRET is set (docs/STATUS.md). */
function sessionSecret(env: Env): string {
  return env.ADMIN_SESSION_SECRET || env.ADMIN_PASSWORD;
}

// ---- staff users (owner-only handlers) ----

async function handleUsersList(env: Env): Promise<Response> {
  const rows = await listAdminUsersSoft(env.DB);
  return json({
    items: rows.map((r) => ({
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      disabled: !!r.disabled,
      createdAt: r.created_at,
    })),
  });
}

async function handleStaffList(env: Env, session: Session): Promise<Response> {
  let items: { user: string; displayName: string }[] = [];
  try {
    const rows = await listAdminUsersSoft(env.DB);
    items = rows
      .filter((r) => !r.disabled)
      .map((r) => ({ user: r.username, displayName: r.display_name }));
  } catch {
    items = [];
  }
  // Pre-migration (admin_users absent) the picker still needs one option.
  if (!items.length) items = [{ user: session.user, displayName: session.displayName }];
  return json({ items });
}

async function handleUserCreate(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{
    username?: string;
    displayName?: string;
    password?: string;
    role?: string;
  }>(req);
  const username = (body.username ?? "").trim().toLowerCase();
  const displayName = (body.displayName ?? "").trim() || username;
  const password = body.password ?? "";
  const role = body.role === "owner" ? "owner" : "staff";
  if (!isValidUsername(username)) return json({ error: "invalid_username" }, 400);
  if (password.length < 8) return json({ error: "password_too_short" }, 400);
  const salt = newSaltHex();
  const hash = await hashPassword(password, salt);
  try {
    await createAdminUser(env.DB, {
      username,
      displayName,
      passSalt: salt,
      passHash: hash,
      role,
    });
  } catch (err) {
    const msg = String(err);
    if (msg.includes("users_table_missing")) {
      return json({ error: "users_table_missing" }, 409);
    }
    if (/unique|constraint/i.test(msg)) return json({ error: "duplicate_user" }, 409);
    throw err;
  }
  return json({ ok: true });
}

async function handleUserUpdate(
  req: Request,
  env: Env,
  username: string,
  session: Session,
): Promise<Response> {
  const body = await readJson<{
    displayName?: string;
    password?: string;
    disabled?: boolean;
  }>(req);
  if (body.disabled === true && username === session.user) {
    return json({ error: "cannot_disable_self" }, 400);
  }
  const patch: Parameters<typeof updateAdminUser>[2] = {};
  if (typeof body.displayName === "string" && body.displayName.trim()) {
    patch.displayName = body.displayName.trim();
  }
  if (typeof body.password === "string" && body.password) {
    if (body.password.length < 8) return json({ error: "password_too_short" }, 400);
    patch.passSalt = newSaltHex();
    patch.passHash = await hashPassword(body.password, patch.passSalt);
  }
  if (typeof body.disabled === "boolean") patch.disabled = body.disabled;
  const found = await updateAdminUser(env.DB, username, patch);
  if (!found) return json({ error: "not_found" }, 404);
  return json({ ok: true });
}

// ---- staff send (dashboard inbox composer) ----

async function handleStaffSend(
  req: Request,
  env: Env,
  ports: Ports,
  phone: string,
  session: Session,
): Promise<Response> {
  const body = await readJson<{ text?: string; token?: string; force?: boolean }>(req);
  const token = (body.token ?? "").trim();
  // 'later:' is the scheduled-send claim namespace — an immediate send using it
  // would burn a scheduled row's at-most-once key into a fake 'sent'.
  if (!token || token.length > 128 || token.startsWith("later:"))
    return json({ error: "token_required" }, 400);
  const by = session.displayName || session.user;
  const result = await sendStaffText(
    env,
    phone,
    body.text ?? "",
    session.user,
    token,
    {
      sendText: (e, p, b, opts) => sendText(e, p, b, opts),
      isWindowClosed: (err) => err instanceof WindowClosedError,
      postNote: (_e, text) => ports.slack.postNote(text, { kind: "panel" }),
      // Booking-capture card + non-blocking schedule check (services/slot-audit).
      auditSend: (e, p, t, by) => auditStaffSend(e, p, t, "staff", by),
      // Pre-send check (schedule + promo); `force` = «Enviar de todos modos».
      presend: (t) => presendGate(env, phone, t, { by, path: "panel_send", force: body.force === true }),
    },
  );
  if (!result.ok && (result.reason === "empty" || result.reason === "too_long")) {
    return json({ error: result.reason }, 400);
  }
  // Everything else uses the approvalJson convention: HTTP 200 union.
  return json(result);
}

// ---- scheduled staff send ("send later") ----

/**
 * Queues a staff-composed reply as a followups row (kind='staff_later'). The due
 * time is clamped out of quiet hours here; the 24h window is deliberately NOT
 * checked now — it is re-checked at fire time, where a closed window becomes a
 * loud Slack note instead of a silently swapped template.
 */
async function handleSendLater(
  req: Request,
  env: Env,
  phone: string,
  session: Session,
): Promise<Response> {
  const body = await readJson<{ text?: string; dueAt?: number; token?: string; force?: boolean }>(req);
  const text = (body.text ?? "").trim();
  if (!text) return json({ error: "empty" }, 400);
  if (text.length > STAFF_TEXT_MAX) return json({ error: "too_long" }, 400);
  const token = (body.token ?? "").trim();
  if (!STAFF_LATER_TOKEN_RE.test(token)) return json({ error: "token_required" }, 400);
  const now = nowSec();
  const dueAt = Math.floor(Number(body.dueAt));
  if (
    !Number.isFinite(dueAt) ||
    dueAt <= now ||
    dueAt > now + STAFF_LATER_MAX_HORIZON_SECONDS
  ) {
    return json({ error: "bad_due_at" }, 400);
  }
  const contact = await getContact(env.DB, phone);
  if (!contact) return json({ error: "no_contact" }, 404);
  // Mirror the immediate-send rule: a queued message to a baja'd lead would
  // only be silently swallowed at fire time — reject it while a human is here.
  if (contact.status === "opted_out") return json({ error: "opted_out" }, 409);
  const clamped = shiftOutOfQuiet(dueAt);
  // Pre-send check (services/presend-check.ts), judged at the moment it will
  // go out ("hoy a las 7 pm" in a message for tomorrow means tomorrow).
  {
    const check = await presendGate(env, phone, text, {
      by: session.displayName || session.user,
      path: "panel_send_later",
      force: body.force === true,
      nowSec: clamped,
    });
    if (!check.ok) return json({ ok: false, reason: "review_needed", notes: check.notes });
  }
  // INSERT OR IGNORE on UNIQUE(phone, kind, airtable_record_id): a double submit
  // carrying the same client token is a no-op, never a second queued message.
  await scheduleFollowup(env.DB, {
    phone,
    kind: "staff_later",
    dueAt: clamped,
    airtableRecordId: `later:${token}`,
    note: staffLaterNote(text, session.user),
  });
  // A reused token after a lost response may carry NEW text/time while the OLD
  // row is what fires — confirm what is actually queued, or refuse the mismatch.
  const row = await env.DB.prepare(
    `SELECT due_at AS dueAt, note FROM followups
     WHERE phone = ?1 AND kind = 'staff_later' AND airtable_record_id = ?2`,
  )
    .bind(phone, `later:${token}`)
    .first<{ dueAt: number; note: string | null }>();
  const queued = row ? parseStaffLaterNote(row.note) : null;
  if (row && queued && queued.text !== text) {
    return json({ error: "token_reused" }, 409);
  }
  return json({ ok: true, dueAt: row?.dueAt ?? clamped });
}

// ---- staff media send (multipart: file + token + caption?) ----
// Voice notes (2026-10): audio/webm (Chrome) is remuxed to Ogg Opus,
// application/x-md-opus-packets (WebCodecs envelope) is muxed to Ogg Opus,
// audio/ogg|mp4|mpeg|aac pass through. Import kept next to its only users.
import {
  envelopeToOgg,
  OpusEnvelopeError,
  webmOpusToOgg,
  WebmRemuxError,
  type RemuxInfo,
} from "../services/ogg-opus.js";

const MEDIA_MAX_BYTES = 16 * 1024 * 1024; // WA image limit; videos/docs also capped here (v1)
/** How the upload is prepared before the Graph media upload. */
type MediaPrep = "passthrough" | "webm" | "envelope";
// MediaRecorder blobs carry parameters (`audio/webm;codecs=opus`,
// `video/mp4;codecs=avc1…`), so every pattern tolerates a `;…` suffix.
const MEDIA_KIND_BY_MIME: { re: RegExp; kind: OutboundMediaKind; prep: MediaPrep }[] = [
  { re: /^image\/(jpeg|png|webp)(;.*)?$/i, kind: "image", prep: "passthrough" },
  { re: /^video\/(mp4|3gpp)(;.*)?$/i, kind: "video", prep: "passthrough" },
  { re: /^application\/pdf(;.*)?$/i, kind: "document", prep: "passthrough" },
  { re: /^audio\/(ogg|mp4|mpeg|aac)(;.*)?$/i, kind: "audio", prep: "passthrough" },
  { re: /^audio\/webm(;.*)?$/i, kind: "audio", prep: "webm" },
  { re: /^application\/x-md-opus-packets(;.*)?$/i, kind: "audio", prep: "envelope" },
];
const VOICE_NOTE_FILENAME = "nota-de-voz.ogg";

type UploadFile = Blob & { name?: string; type: string; size: number };

/** Duck-typed multipart file check (workers-types' FormDataEntryValue lacks File). */
function formFile(form: FormData): UploadFile | null {
  const entry = form.get("file") as unknown;
  const isFileLike =
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as Blob).arrayBuffer === "function";
  return isFileLike ? (entry as UploadFile) : null;
}

/** webm/envelope → Ogg Opus; null for preps that need no conversion. */
async function convertVoice(
  file: UploadFile,
  prep: MediaPrep,
): Promise<{ ogg: Uint8Array; info: RemuxInfo } | null> {
  if (prep === "passthrough") return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  return prep === "webm" ? webmOpusToOgg(bytes) : envelopeToOgg(bytes);
}

function remuxErrorResponse(err: unknown): Response | null {
  if (err instanceof WebmRemuxError || err instanceof OpusEnvelopeError) {
    return json({ error: "remux_failed", code: err.code }, 400);
  }
  return null;
}

async function handleStaffSendMedia(
  req: Request,
  env: Env,
  ports: Ports,
  phone: string,
  session: Session,
): Promise<Response> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ error: "multipart_required" }, 400);
  }
  const token = String(form.get("token") ?? "").trim();
  if (!token || token.length > 128) return json({ error: "token_required" }, 400);
  const file = formFile(form);
  if (!file) return json({ error: "file_required" }, 400);
  if (file.size > MEDIA_MAX_BYTES) return json({ error: "file_too_large" }, 400);
  if (/^video\/quicktime(;.*)?$/i.test(file.type)) {
    return json({ error: "unsupported_type", hint: "quicktime" }, 400);
  }
  const match = MEDIA_KIND_BY_MIME.find((m) => m.re.test(file.type));
  if (!match) return json({ error: "unsupported_type" }, 400);
  // Voice notes carry no caption — silently dropped.
  const caption = match.kind === "audio" ? "" : String(form.get("caption") ?? "");
  // IG/FB contacts: media attachments are WA-only in v1 — reject before the
  // (WA-specific) Graph media upload burns a request.
  if (channelOf(phone) !== "wa") {
    return json({ error: "channel_unsupported" }, 400);
  }

  let upload: Blob = file;
  let fname = file.name || (match.kind === "audio" ? "audio" : "archivo");
  let mime: string | undefined =
    match.kind === "audio" ? file.type.split(";")[0]!.trim().toLowerCase() : undefined;
  try {
    const converted = await convertVoice(file, match.prep);
    if (converted) {
      upload = new Blob([converted.ogg], { type: "audio/ogg" });
      fname = VOICE_NOTE_FILENAME;
      mime = "audio/ogg";
    }
  } catch (err) {
    const res = remuxErrorResponse(err);
    if (res) return res;
    throw err;
  }

  let mediaId: string;
  try {
    mediaId = await uploadMedia(env, upload, fname, mime);
  } catch (err) {
    console.error("staff media upload failed", err);
    return json({ error: "upload_failed" }, 502);
  }

  const result = await sendStaffMedia(
    env,
    phone,
    {
      kind: match.kind,
      mediaId,
      caption,
      filename: match.kind === "document" ? fname : undefined,
    },
    session.user,
    token,
    {
      sendMedia: (e, p, k, id, opts) => sendMedia(e, p, k, id, opts),
      isWindowClosed: (err) => err instanceof WindowClosedError,
      postNote: (_e, text) => ports.slack.postNote(text, { kind: "panel" }),
    },
  );
  if (!result.ok && result.reason === "too_long") {
    return json({ error: "too_long" }, 400);
  }
  return json(result);
}

/**
 * POST /admin/api/conversations/:phone/send-video {id, caption?} — sends a
 * prerecorded CLIENT.savedVideos clip by link as a BOT send (no takeover, no
 * approval cancel; services/saved-videos.ts). Any role.
 */
async function handleSendSavedVideo(
  req: Request,
  env: Env,
  ports: Ports,
  phone: string,
  session: Session,
): Promise<Response> {
  const body = await readJson<{ id?: unknown; caption?: unknown }>(req);
  if (!findSavedVideo(CLIENT.savedVideos, body.id)) {
    return json({ ok: false, reason: "unknown_video" }, 404);
  }
  // Link sends are WA-only (IG/FB have no video-by-link path here).
  if (channelOf(phone) !== "wa") return json({ ok: false, reason: "channel_unsupported" }, 400);
  const by = session.displayName || session.user;
  const r = await sendSavedVideo(env, phone, { id: body.id, caption: body.caption }, by, {
    videos: CLIENT.savedVideos,
    sendVideo: (e, p, u, c, metaExtra) => sendVideo(e, p, u, c, { metaExtra }),
    isWindowClosed: (err) => err instanceof WindowClosedError,
    postNote: (text) => ports.slack.postNote(text, { kind: "panel" }),
  });
  return json(r, savedVideoStatus(r));
}

/**
 * Owner-only diagnostics: POST /admin/api/media/remux-check (multipart `file`,
 * audio/webm or the opus-packets envelope) → {ok, info}. No upload, no send.
 */
async function handleMediaRemuxCheck(req: Request, session: Session): Promise<Response> {
  if (session.role !== "owner") return json({ error: "forbidden" }, 403);
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ error: "multipart_required" }, 400);
  }
  const file = formFile(form);
  if (!file) return json({ error: "file_required" }, 400);
  if (file.size > MEDIA_MAX_BYTES) return json({ error: "file_too_large" }, 400);
  const match = MEDIA_KIND_BY_MIME.find((m) => m.re.test(file.type));
  if (!match || match.prep === "passthrough") return json({ error: "unsupported_type" }, 400);
  try {
    const converted = await convertVoice(file, match.prep);
    return json({ ok: true, info: converted!.info });
  } catch (err) {
    const res = remuxErrorResponse(err);
    if (res) return res;
    throw err;
  }
}

// ---- booking gap closure (Slice 4) ----

/**
 * Read-only: what class does the LAST outbound message promise? Runs the same
 * deterministic parse (+ the one cheap model fallback) booking-guard uses on
 * live sends, and returns the schedule verdict. Writes nothing.
 */
async function handleBookingParse(env: Env, phone: string): Promise<Response> {
  const messages = await recentMessages(env.DB, phone, 20);
  const lastOut = [...messages]
    .reverse()
    .find((m) => m.direction !== "in" && (m.body ?? "").trim() !== "");
  if (!lastOut) return json({ error: "no_outbound" }, 404);
  const parsed = await parseBookingFromText(
    env,
    phone,
    lastOut.body,
    nowSec(),
  );
  return json({
    ok: true,
    sentText: lastOut.body.slice(0, 500),
    hints: parsed.hints,
    verdict: parsed.verdict,
  });
}

/**
 * Register a trial a human already promised. Same core as the Slack capture
 * card's "Registrar" button: validateSlot (unless `force`) → Airtable →
 * anti-no-show sequence → booking video.
 */
async function handleBookingRegister(
  req: Request,
  env: Env,
  ports: Ports,
  phone: string,
  session: Session,
): Promise<Response> {
  const body = await readJson<{
    name?: string;
    childName?: string;
    discipline?: string;
    audience?: string;
    trialDate?: string;
    trialTime?: string;
    force?: boolean;
  }>(req);
  const discipline = (body.discipline ?? "").trim();
  const trialDate = (body.trialDate ?? "").trim();
  const trialTime = (body.trialTime ?? "").trim();
  if (!discipline) return json({ error: "discipline_required" }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trialDate)) return json({ error: "bad_trial_date" }, 400);
  if (!/^\d{1,2}:\d{2}$/.test(trialTime)) return json({ error: "bad_trial_time" }, 400);
  const contact = await getContact(env.DB, phone);
  if (!contact) return json({ error: "no_contact" }, 404);

  const input: BookTrialInput = {
    name: (body.name ?? contact.name ?? "").trim(),
    discipline,
    audience: body.audience === "kid" ? "kid" : "adult",
    trialDate,
    trialTime: trialTime.padStart(5, "0"),
    phone,
  };
  const childName = (body.childName ?? "").trim();
  if (childName) input.childName = childName;

  const result = await registerBooking(env, ports.slack, input, {
    force: body.force === true,
    by: session.user,
  });
  return json(result);
}

// ---- assignment ----

async function handleAssign(req: Request, env: Env, phone: string): Promise<Response> {
  const body = await readJson<{ user?: string | null }>(req);
  const raw = typeof body.user === "string" ? body.user.trim().toLowerCase() : null;
  const user = raw && isValidUsername(raw) ? raw : null;
  await setAssignedToSoft(env.DB, phone, user);
  return json({ ok: true, assignedTo: user });
}

// ---- overview ----

async function handleOverview(env: Env, session: Session): Promise<Response> {
  const owner = session.role === "owner";
  const [stats, botEnabled, trainingWheels, tokens, blastCounters, unansweredCount] = await Promise.all([
    statsOverview(env.DB),
    isBotEnabled(env.DB),
    getTrainingWheels(env),
    overlayTokens(env),
    // Bulk sends are owner-only, and so is what they cost (two kv index range
    // scans, ≤62 rows — see loadMonthCostCounters).
    owner ? loadMonthCostCounters(env, nowSec()) : Promise.resolve(null),
    // «Esperando respuesta» badge: the shared cache only (one kv row; null =
    // stale, the browser keeps its last count). Never computes here.
    cachedUnansweredCount(env.DB, nowSec()).catch(() => null),
  ]);
  return json({
    botEnabled,
    trainingWheels,
    pendingCount: stats.pendingCount,
    unansweredCount,
    convosToday: stats.convosToday,
    convosWeek: stats.convosWeek,
    month: stats.month,
    overlayTokens: tokens,
    ...(blastCounters ? { blastMonth: monthCost(blastCounters, blastPricing()) } : {}),
  });
}

// ---- gated auto-send ----

async function handleAutoSendState(env: Env): Promise<Response> {
  const [enabled, todayCount] = await Promise.all([
    isAutoSendEnabled(env.DB),
    getAutoSendCount(env.DB),
  ]);
  return json({ ok: true, enabled, todayCount, cap: AUTO_SEND_DAILY_CAP });
}

// ---- bot toggle ----

async function handleBotToggle(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJson<{ enabled?: boolean }>(req);
  await kvSet(env.DB, "bot_enabled", body.enabled ? "true" : "false");
  // Best-effort: reflect the change in the pinned Slack control panel.
  ctx.waitUntil(updateControlPanel(env).catch(() => {}));
  return json({ ok: true });
}

// ---- conversations ----

/** How long a cancelled staff_later row stays visible in the chat detail. */
const SCHEDULED_CANCELLED_TTL = 48 * 3600;

function clampLimit(raw: string | null, dflt: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(Math.floor(n), 200);
}

async function handleConversationsList(env: Env, url: URL): Promise<Response> {
  const limit = clampLimit(url.searchParams.get("limit"), 50);
  const offsetRaw = Number(url.searchParams.get("offset"));
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 80) || null;
  // The SPA polls this every few seconds. `etag` is the change fingerprint it
  // got last time: when nothing the list renders has changed we answer with a
  // handful of index reads instead of the full query (D1 rows-read budget).
  // Search results are never short-circuited (q changes the result set).
  // Tag filter (?tags=a,b = carries ALL of them); never short-circuited either.
  const tagKeys = parseTagFilter(url.searchParams.get("tags"));
  const filtered = !!q || tagKeys.length > 0;
  const clientEtag = filtered ? null : url.searchParams.get("etag");
  await ensureIndexes(env.DB);
  const etag = filtered ? null : await conversationsEtag(env.DB);
  if (clientEtag && etag && clientEtag === etag) {
    return json({ unchanged: true, etag, now: nowSec() });
  }
  const tagsReady = filtered ? await ensureTags(env.DB) : false;
  let rows: Awaited<ReturnType<typeof listConversations>>;
  if (tagKeys.length > 0) {
    rows = tagsReady ? await listConversations(env.DB, limit, offset, q, { keys: tagKeys }) : [];
  } else {
    rows = await listConversations(env.DB, limit, offset, q);
    // The search box also finds chats by tag name ("interes alto").
    const like = q ? tagKey(q) : "";
    if (like.length >= 3 && tagsReady && offset === 0) {
      try {
        const byTag = await listConversations(env.DB, limit, 0, null, { like });
        const have = new Set(rows.map((r) => r.phone));
        rows = [...rows, ...byTag.filter((r) => !have.has(r.phone))]
          .sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0))
          .slice(0, limit);
      } catch (err) {
        console.warn("[tags] search by tag failed", String(err));
      }
    }
  }
  const tagMap = await tagsForPhones(
    env.DB,
    rows.map((r) => r.phone),
  );
  const now = nowSec();
  // Template sends are stored as `[template:<name>]`; show what the lead saw
  // (texts are kv-cached per template name; fail-soft to the placeholder).
  let tplTexts = new Map<string, { body: string; footer: string | null; buttons: string[] }>();
  try {
    const names = rows.map((r) => templateNameOf(r.lastBody)).filter((n): n is string => !!n);
    if (names.length) tplTexts = await loadTemplateTexts(env, names);
  } catch {
    /* keep placeholders */
  }
  const previewOf = (body: string | null, name: string | null): string | null => {
    const tn = templateNameOf(body);
    const text = tn ? tplTexts.get(tn) : undefined;
    return text ? previewTemplateSend(text, paramsFor(null, name)) : body;
  };
  // "⏸ Sin seguimiento" chip: one batched kv PK probe for the page.
  const declined = await getDeclineMarkers(
    env.DB,
    rows.map((r) => r.phone),
  );
  const items = rows.map((r) => ({
    phone: r.phone,
    name: r.name,
    status: r.status,
    declined: declined.get(r.phone) ?? null,
    tags: tagMap.get(r.phone) ?? [],
    lastBody: previewOf(r.lastBody, r.name),
    lastTs: r.lastTs,
    lastDirection: r.lastDirection,
    paused: (r.humanOverrideUntil ?? 0) > now,
    pendingCount: r.pendingCount,
    hiConfCount: r.hiConfCount ?? 0,
    approvedAsIsCount: r.approvedAsIsCount ?? 0,
    inboundCount: r.inboundCount ?? 0,
    campaignName: r.campaignName,
    assignedTo: r.assignedTo ?? null,
    readAt: r.readAt ?? null,
    matchBody: r.matchBody ?? null,
  }));
  return json({ items, now, etag });
}

/**
 * Guided rewrite: the reviewer tells the model HOW to change a pending draft
 * and gets a new draft back. Deliberately a bare callAnthropic with NO tools —
 * not brain.respond — so book_trial can never fire from a rewrite. Never sends
 * and never resolves the approval: the client drops the text into the edit box
 * and the normal edit path (editAndSend → insertEdit) both sends and logs the
 * draft→final pair, so every guided rewrite feeds the edit tuner.
 */
async function handleApprovalRewrite(
  env: Env,
  id: number,
  guidance: string,
): Promise<Response> {
  const g = guidance.trim();
  if (!g || g.length > 500) return json({ error: "bad_guidance" }, 400);
  const pending = await getPendingApprovals(env.DB);
  const a = pending.find((x) => x.id === id);
  if (!a) return json({ error: "not_pending" }, 404);

  const [contact, rawHistory] = await Promise.all([
    getContact(env.DB, a.phone),
    recentMessages(env.DB, a.phone, 15),
  ]);
  const history = await withTemplateText(env, rawHistory, contact?.name ?? null);
  const overlay = await makeOverlayLoader(env.DB)();
  // Same emoji speaker prefixes the approval context uses — the model has seen
  // this transcript format in every draft it produced.
  const convo = history
    .map((m) => {
      const who =
        m.direction === "in"
          ? "👤"
          : m.direction === "out_human" || m.direction === "out_human_echo"
            ? "🧑"
            : "🤖";
      return `${who} ${m.body}`;
    })
    .join("\n");
  const user = [
    `<conversation>\n${convo}\n</conversation>`,
    `<current_draft>\n${a.draft}\n</current_draft>`,
    `<staff_guidance>\n${g}\n</staff_guidance>`,
    contact?.name ? `Lead: ${contact.name}` : "",
    "Reescribe el borrador siguiendo la indicación del staff. Mantén la voz del bot (cálida, breve, emojis ligeros) y el idioma del lead. Responde ÚNICAMENTE con el texto final del mensaje de WhatsApp — sin comillas, sin explicación.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const resp = await callAnthropic(
    fetch,
    env.ANTHROPIC_API_KEY,
    buildSystem(KB, overlay),
    [{ role: "user", content: user }],
    [],
    600,
  );
  await accrueChatUsage(env, resp.usage);
  const text = resp.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  if (!text) return json({ error: "empty" }, 502);
  return json({ ok: true, text: unescapeNewlines(text) });
}

async function handleConversationDetail(
  env: Env,
  phone: string,
  url: URL,
): Promise<Response> {
  // ?since=<epoch> → incremental poll (inclusive; SPA dedupes by wamid).
  const sinceRaw = Number(url.searchParams.get("since"));
  const since =
    Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : undefined;
  const [contact, messages, pendingRows, laterRows, declined, handoffMarker] = await Promise.all([
    getContact(env.DB, phone),
    recentMessages(env.DB, phone, 100, since),
    getPendingApprovals(env.DB, phone),
    listStaffLater(env.DB, phone, nowSec() - SCHEDULED_CANCELLED_TTL),
    getDeclineMarker(env.DB, phone),
    getHandoffMarker(env.DB, phone),
  ]);
  if (!contact) return json({ error: "not_found" }, 404);
  // Same escalation flag the Aprobar list carries, so the in-chat pending
  // card renders the "needs a human" variant too.
  const pending = await Promise.all(
    pendingRows.map(async (a) => ({ ...a, escalation: await escalationReason(env, a.id) })),
  );
  const shown = await withTemplateText(env, messages, contact.name, undefined, displayTemplateSend);
  // Unparseable notes are skipped, not surfaced — the cron cancels those rows.
  const scheduled = laterRows.flatMap((r) => {
    const note = parseStaffLaterNote(r.note);
    return note
      ? [{ id: r.id, dueAt: r.dueAt, status: r.status, text: note.text, by: note.by }]
      : [];
  });
  // Campaign name for the header attribution pill (best-effort).
  let campaignName: string | null = null;
  if (contact.campaign_id != null) {
    try {
      campaignName = (await getCampaign(env.DB, contact.campaign_id))?.name ?? null;
    } catch {
      campaignName = null;
    }
  }
  // Armed trial rows (reminders + first no-show touch) for the «🚫 Cancelar
  // clase de prueba» button. Full loads only (the 5 s incremental poll omits
  // it; the SPA keeps the last value): a ≤4-row lookup on the
  // UNIQUE(phone, kind, airtable_record_id) index.
  let trialRows: { id: number; kind: string; dueAt: number; trial: number | null }[] | undefined;
  if (since === undefined) {
    try {
      trialRows = await armedTrialRows(env, phone);
    } catch (err) {
      console.warn(`[admin] trial rows failed for ${phone}: ${String(err)}`);
      trialRows = [];
    }
  }
  return json({
    contact,
    messages: shown,
    pending,
    scheduled,
    campaignName,
    declined,
    // Hand-off hold (pipeline/handoff.ts) for the banner + «Reactivar»: the
    // same verdict the drip uses — marker OR what the thread itself says. Full
    // loads only (the incremental poll carries too few messages to judge; the
    // SPA keeps the last value).
    ...(since === undefined ? { handoff: handoffForPanel(handoffMarker, messages) } : {}),
    ...(trialRows ? { trialRows } : {}),
    // Interest level per offer (chips in the header). Full loads only; one
    // primary-key-prefix read, [] before the migration.
    ...(since === undefined ? await interestForPanel(env, phone, contact.campaign_id, campaignName) : {}),
    now: nowSec(),
  });
}

/** The lead's interest rows + the offers a person may set a level for (the «🔥 Interés…» select). */
async function interestForPanel(
  env: Env,
  phone: string,
  campaignId: number | null,
  campaignName: string | null,
): Promise<{ interest: Awaited<ReturnType<typeof interestForPhone>>; interestOffers: ReturnType<typeof offerOptions>; tags: string[] }> {
  const interest = await interestForPhone(env.DB, phone);
  return { interest, interestOffers: offerOptions({ campaignId, campaignName, now: nowSec() }, interest), tags: await tagsForPhone(env.DB, phone) };
}

async function armedTrialRows(
  env: Env,
  phone: string,
): Promise<{ id: number; kind: string; dueAt: number; trial: number | null }[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, kind, due_at, note FROM followups
     WHERE phone = ?1 AND kind IN ('trial_confirm', 'day_before', 'same_day', 'no_show_hoy') AND status = 'scheduled'
     ORDER BY due_at`,
  )
    .bind(phone)
    .all<{ id: number; kind: string; due_at: number; note: string | null }>();
  return (results ?? []).map((r) => ({ id: r.id, kind: r.kind, dueAt: r.due_at, trial: decodeChainNote(r.note).trial }));
}

async function handlePause(req: Request, env: Env, phone: string): Promise<Response> {
  const body = await readJson<{ hours?: number }>(req);
  const envHours = Number(env.HUMAN_SNOOZE_HOURS) || 8;
  const hours =
    typeof body.hours === "number" && Number.isFinite(body.hours) && body.hours > 0
      ? body.hours
      : envHours;
  const until = await setHumanOverride(env.DB, phone, hours);
  return json({ ok: true, until });
}

async function handleResume(env: Env, phone: string): Promise<Response> {
  await clearHumanOverride(env.DB, phone);
  return json({ ok: true });
}

/**
 * Manual status change from the dashboard. Setting `opted_out` is the human
 * equivalent of the inbound baja gate (a lead who says it by phone, or a
 * phrase the exact-match gate missed) and mirrors its side effects. Clearing it
 * does NOT untag Airtable — removing the Baja tag stays a manual call.
 */
async function handleStatus(
  req: Request,
  env: Env,
  phone: string,
  ports: Ports,
  session: Session,
): Promise<Response> {
  const body = await readJson<{ status?: string }>(req);
  // Strict whitelist: a malformed value must NOT coerce to "lead" — that would
  // silently clear a baja.
  if (
    body.status !== "student" &&
    body.status !== "opted_out" &&
    body.status !== "lead"
  ) {
    return json({ error: "bad_status" }, 400);
  }
  const status = body.status;
  const before = await getContact(env.DB, phone);
  await setContactStatus(env.DB, phone, status);

  if (status === "opted_out" && before?.status !== "opted_out") {
    await cancelFollowups(env.DB, phone, "skipped_optout");
    await cancelPendingApprovals(env.DB, phone, "discarded");
    try {
      await flagOptOutInAirtable(env, phone);
    } catch (err) {
      console.error("manual opt-out airtable flag failed", err);
    }
    await kvSet(
      env.DB,
      `optout_manual:${phone}`,
      JSON.stringify({ by: session.user, ts: nowSec(), dir: "set" }),
    );
    try {
      await ports.slack.postNote(`🚫 ${phone} marcado como baja por ${session.user}`, { kind: "optout" });
    } catch (err) {
      console.error("manual opt-out slack note failed", err);
    }
  } else if (status !== "opted_out" && before?.status === "opted_out") {
    await kvSet(
      env.DB,
      `optout_manual:${phone}`,
      JSON.stringify({ by: session.user, ts: nowSec(), dir: "clear" }),
    );
    try {
      await ports.slack.postNote(
        `↩️ ${phone} ya no está marcado como baja (${session.user}). La etiqueta Baja en Airtable se quita a mano.`,
        { kind: "optout" },
      );
    } catch (err) {
      console.error("manual opt-out slack note failed", err);
    }
  }
  // Staff reset of the "declined" stop (pipeline/decline.ts): setting Estado
  // «Lead» from the panel lifts it, so the drip can re-arm on the next reply.
  if (status === "lead") await clearDeclineFromPanel(env, phone, ports, session);
  return json({ ok: true });
}

/** The hard chat stop in force for this thread, shaped for the panel banner; null = none. */
function handoffForPanel(
  marker: Awaited<ReturnType<typeof getHandoffMarker>>,
  messages: readonly { direction: string; body: string | null; ts: number }[],
): { ts: number; reason: string; text: string } | null {
  const stop = chatStop({
    marker,
    recent: messages.map((m) => ({ direction: m.direction, body: m.body, ts: m.ts })),
    now: nowSec(),
  });
  return stop?.level === "hard" ? { ts: stop.ts, reason: stop.reason, text: stop.text } : null;
}

/** Lift the declined stop + the ops note. True when one was set. */
async function clearDeclineFromPanel(env: Env, phone: string, ports: Ports, session: Session): Promise<boolean> {
  if (!(await clearDecline(env.DB, phone))) return false;
  try {
    await ports.slack.postNote(`🔓 ${phone}: ${session.user} quitó el «declinó» — el seguimiento automático puede volver.`, {
      kind: "decline",
      meta: { phone, cleared: true, by: session.user },
    });
  } catch (err) {
    console.error("decline reset note failed", err);
  }
  return true;
}

/**
 * POST /admin/api/conversations/:phone/reactivate — panel «Reactivar
 * seguimiento» (owner and staff): clears kv `declined:<phone>` and the
 * hand-off hold (kv `handoff:<phone>`), and posts the
 * same ops note as the Estado «Lead» reset. Cancelled rows stay cancelled; the
 * drip re-arms on the lead's next reply / booking like after any reset.
 */
async function handleReactivateFollowup(env: Env, phone: string, ports: Ports, session: Session): Promise<Response> {
  const cleared = await clearDeclineFromPanel(env, phone, ports, session);
  // The hand-off hold too (pipeline/handoff.ts), whether it comes from the
  // marker or from the thread (a promise still in it): `force` stamps the lift
  // so nothing said before now holds the drip. Only when one is in force.
  let handoffCleared = false;
  try {
    const recent = await recentMessages(env.DB, phone, 30, nowSec() - 7 * 86400);
    if (handoffForPanel(await getHandoffMarker(env.DB, phone), recent)) {
      handoffCleared = await clearHandoff(env.DB, phone, { force: true });
    }
  } catch (err) {
    console.error("handoff reset failed", phone, err);
  }
  if (handoffCleared && !cleared) {
    try {
      await ports.slack.postNote(`🔓 ${phone}: ${session.user} reactivó el seguimiento automático (estaba en manos del equipo).`, {
        kind: "followup",
        meta: { phone, handoffCleared: true, by: session.user },
      });
    } catch (err) {
      console.error("handoff reset note failed", err);
    }
  }
  return json({ ok: true, cleared: cleared || handoffCleared });
}

// ---- approvals ----

async function handleApprovalsList(env: Env): Promise<Response> {
  const pending = await getPendingApprovals(env.DB);
  // Enrich each with the contact name (getPendingApprovals returns raw rows).
  const items = await Promise.all(
    pending.map(async (a) => {
      const contact = await getContact(env.DB, a.phone);
      // kv side-channels ride along so the panel (and best-bet debugging) can
      // see what the timeout cron will see.
      const surenessRaw = await kvGet(env.DB, surenessKey(a.id));
      const surenessNum = Number(surenessRaw);
      return {
        id: a.id,
        phone: a.phone,
        name: contact?.name ?? null,
        draft: a.draft,
        context: a.context,
        createdAt: a.created_at,
        sureness:
          surenessRaw !== null && Number.isFinite(surenessNum) ? surenessNum : null,
        guarded: (await kvGet(env.DB, guardedApprovalKey(a.id))) === "1",
        // Non-null ⇒ a draft-less "needs a human" row: the panel hides Aprobar
        // and offers Responder / Descartar instead.
        escalation: await escalationReason(env, a.id),
      };
    }),
  );
  return json({ items });
}

/**
 * «Sin responder» list (services/owed-approvals.ts). One created_at-indexed
 * scan of the last week's expired rows, newest-per-phone, then four point
 * reads per surviving phone. Polled every 2 min by the Aprobaciones tab only.
 */
async function handleOwedList(env: Env): Promise<Response> {
  const now = nowSec();
  const rows = await listExpiredApprovalsSince(env.DB, now - OWED_MAX_AGE_SEC, OWED_SCAN_LIMIT);
  const candidates = dedupeCandidates(
    rows.map((r) => ({
      id: r.id,
      phone: r.phone,
      createdAt: r.created_at,
      expiredAt: r.resolved_at ?? null,
      draft: r.draft,
      context: r.context,
    })),
  );
  const withFacts = await Promise.all(
    candidates.map(async (row) => {
      const contact = await getContact(env.DB, row.phone);
      return {
        row: { ...row, name: contact?.name ?? null },
        facts: {
          latestIdForPhone: await latestApprovalIdForPhone(env.DB, row.phone),
          humanReplyAfter: await humanReplyAfter(env.DB, row.phone, row.createdAt),
          handled: (await kvGet(env.DB, owedDoneKey(row.id))) !== null,
          optedOut: contact?.status === "opted_out",
          lastInboundAt: contact?.last_inbound_at ?? null,
        },
      };
    }),
  );
  const owed = selectOwed(withFacts, now);
  const items = await Promise.all(
    owed.map(async (o) => {
      const escalation = await escalationReason(env, o.id);
      return {
        id: o.id,
        phone: o.phone,
        name: o.name,
        draft: o.draft,
        context: o.context,
        createdAt: o.createdAt,
        expiredAt: o.expiredAt,
        escalation,
        windowOpen: o.windowOpen,
        windowHoursLeft: o.windowHoursLeft,
        // Other-WhatsApp escape hatch, draft prefilled (null for IG/FB ids).
        waMe: waMeLink(o.phone, escalation ? null : o.draft),
      };
    }),
  );
  return json({ items, now });
}

/**
 * Approvals archive: every approval (any status) in a created_at window,
 * newest first. Filters + paging are parsed and clamped by the pure
 * db/approvals-history.ts module (default window 15 days, default limit 100,
 * cap 200 — the same numbers as clampLimit); bad filters are a 400 rather than
 * a silently-wider query. Names come from ONE batched contacts lookup.
 */
async function handleApprovalsHistory(env: Env, url: URL): Promise<Response> {
  const now = nowSec();
  const parsed = parseApprovalHistoryParams(url.searchParams, now);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const q = parsed.query;

  const rows = await listApprovalHistory(env.DB, q);
  const names = await namesForPhones(env.DB, [...new Set(rows.map((r) => r.phone))]);
  const items = rows.map((r) => ({
    id: r.id,
    phone: r.phone,
    name: names.get(r.phone) ?? null,
    draft: r.draft,
    finalText: r.final_text,
    confidence: r.confidence,
    status: r.status,
    holdingSent: r.holding_sent === 1,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    edited: r.status === "edited",
  }));
  return json({ items, now, since: q.since, limit: q.limit, offset: q.offset });
}

// ---- KB ----

async function handleKbGet(env: Env): Promise<Response> {
  const [sections, meta] = await Promise.all([listKbSections(env.DB), readKbMeta(env.DB)]);
  return json({
    base: { version: kbBaseVersion(), text: KB },
    // + endsOn / promo / expired / expiryLabel / stale (services/kb-meta-core.ts)
    sections: decorateSections(sections, meta, nowSec()),
    overlayTokens: estimateTokens(assembleOverlay(sections)),
  });
}

async function handleKbCreate(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ title?: string; content?: string; sort?: number; endsOn?: unknown; promo?: unknown }>(req);
  const title = (body.title ?? "").trim();
  const content = body.content ?? "";
  if (!title) return json({ error: "title_required" }, 400);
  // End date / promo audience (kv meta map): validated before anything is written.
  const metaIn = applyMetaInput(undefined, { endsOn: body.endsOn, promo: body.promo }, { nowSec: nowSec(), enabling: true });
  if (!metaIn.ok) return json({ error: metaIn.error }, 400);

  const sections = await listKbSections(env.DB);
  // Cap check against a synthetic new section (id -1 never collides).
  const candidate: KbSection = {
    id: -1,
    title,
    content,
    sort: body.sort ?? 100,
    enabled: 1,
    created_at: 0,
    updated_at: 0,
  };
  if (overlayTokensWith(sections, candidate) > OVERLAY_TOKEN_CAP) {
    return json({ error: "overlay_too_large" }, 400);
  }

  const section = await createKbSection(env.DB, {
    title,
    content,
    sort: body.sort,
  });
  const metaChanged = metaIn.meta.endsOn !== undefined || metaIn.meta.promo !== undefined;
  if (metaChanged) await setSectionMeta(env.DB, section.id, metaIn.meta);
  await insertKbRevision(env.DB, {
    sectionId: section.id,
    action: "create",
    title: section.title,
    content: section.content,
    prevContent: null,
    reason: metaChanged ? metaReason(metaIn.meta) : null,
    source: "manual",
  });
  const after = await listKbSections(env.DB);
  return json({
    section: decorateSections([section], { [String(section.id)]: metaIn.meta }, nowSec())[0],
    overlayTokens: estimateTokens(assembleOverlay(after)),
  });
}

/** Revision note for an end-date / promo change ("Vence el 2026-11-30 · promo: attended"). */
function metaReason(m: { endsOn?: string; promo?: string }): string {
  return `Vence el ${m.endsOn ?? "—"} · promo: ${m.promo ?? "no"}`;
}

async function handleKbUpdate(req: Request, env: Env, id: number): Promise<Response> {
  const prev = await getKbSection(env.DB, id);
  if (!prev) return json({ error: "not_found" }, 404);

  const body = await readJson<{
    title?: string;
    content?: string;
    sort?: number;
    enabled?: number | boolean;
    endsOn?: unknown;
    promo?: unknown;
  }>(req);

  const enabled =
    body.enabled === undefined
      ? undefined
      : body.enabled === true || body.enabled === 1
        ? 1
        : 0;

  // End date / promo audience. Switching ON a section whose end date already
  // passed is refused (ends_on_past) — set a new date or clear it first.
  const metaMap = await readKbMeta(env.DB);
  const prevMeta = metaMap[String(id)];
  const metaTouched = body.endsOn !== undefined || body.promo !== undefined;
  const metaIn = applyMetaInput(prevMeta, { endsOn: body.endsOn, promo: body.promo }, { nowSec: nowSec(), enabling: enabled === 1 });
  if (!metaIn.ok) return json({ error: metaIn.error }, 400);

  // Cap check against the projected post-update section.
  const sections = await listKbSections(env.DB);
  const candidate: KbSection = {
    ...prev,
    title: body.title ?? prev.title,
    content: body.content ?? prev.content,
    sort: body.sort ?? prev.sort,
    enabled: enabled ?? prev.enabled,
  };
  if (overlayTokensWith(sections, candidate) > OVERLAY_TOKEN_CAP) {
    return json({ error: "overlay_too_large" }, 400);
  }

  const section = await updateKbSection(env.DB, id, {
    title: body.title,
    content: body.content,
    sort: body.sort,
    enabled,
  });
  if (!section) return json({ error: "not_found" }, 404);
  if (metaTouched) await setSectionMeta(env.DB, id, metaIn.meta);

  await insertKbRevision(env.DB, {
    sectionId: id,
    action: "update",
    title: section.title,
    content: section.content,
    prevContent: prev.content,
    reason: metaTouched ? metaReason(metaIn.meta) : null,
    source: "manual",
  });
  const after = await listKbSections(env.DB);
  return json({
    section: decorateSections([section], { [String(id)]: metaIn.meta }, nowSec())[0],
    overlayTokens: estimateTokens(assembleOverlay(after)),
  });
}

async function handleKbDelete(env: Env, id: number): Promise<Response> {
  const prev = await getKbSection(env.DB, id);
  if (!prev) return json({ error: "not_found" }, 404);
  await deleteKbSection(env.DB, id);
  await setSectionMeta(env.DB, id, null).catch(() => {});
  await insertKbRevision(env.DB, {
    sectionId: id,
    action: "delete",
    title: prev.title,
    content: null,
    prevContent: prev.content,
    source: "manual",
  });
  return json({ ok: true });
}

async function handleKbRevert(env: Env, revisionId: number): Promise<Response> {
  const rev = await getKbRevision(env.DB, revisionId);
  if (!rev) return json({ error: "not_found" }, 404);

  // Restore the section's prior content. If the section still exists, update it;
  // if it was deleted, re-create it. prev_content is the "before" snapshot.
  const restoredContent = rev.prev_content ?? "";
  const sectionId = rev.section_id;

  let section: KbSection | null = null;
  if (sectionId !== null) {
    const existing = await getKbSection(env.DB, sectionId);
    if (existing) {
      section = await updateKbSection(env.DB, sectionId, {
        title: rev.title,
        content: restoredContent,
      });
      await insertKbRevision(env.DB, {
        sectionId,
        action: "revert",
        title: rev.title,
        content: restoredContent,
        prevContent: existing.content,
        source: "manual",
      });
    }
  }

  if (!section) {
    // Section is gone (deleted) — re-create it from the revision snapshot.
    section = await createKbSection(env.DB, {
      title: rev.title,
      content: restoredContent,
    });
    await insertKbRevision(env.DB, {
      sectionId: section.id,
      action: "revert",
      title: rev.title,
      content: restoredContent,
      prevContent: null,
      source: "manual",
    });
  }

  return json({ ok: true, section });
}

async function handleKbChat(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ messages?: { role: string; content: string }[] }>(req);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const result = await runKbChat(env, messages);
  return json({ reply: result.reply, proposals: result.proposals });
}

// applyProposal validation reasons → HTTP status. duplicate_trigger is a 409
// (the UI keys off status===409); the rest are 4xx client errors keyed off
// `error` in the body (e.g. handleOverlayError reads error==="overlay_too_large").
const APPLY_FAIL_STATUS: Record<string, number> = {
  duplicate_trigger: 409,
  overlay_too_large: 400,
  section_not_found: 404,
  unknown_proposal: 400,
  // Airtable-rule proposal validation (WS-2): all client-side 400s.
  unknown_field: 400,
  bad_trigger: 400,
  bad_action: 400,
};

async function handleKbConfirm(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ proposal?: unknown }>(req);
  if (!body.proposal) return json({ error: "proposal_required" }, 400);
  try {
    const result = await applyProposal(env, body.proposal as never);
    // applyProposal returns a discriminated union; a failed validation is
    // {ok:false, reason} (NOT a thrown error). Map it to the right HTTP status
    // with an {error:<reason>} body so the SPA's api() helper (which only reacts
    // to non-2xx) surfaces it instead of rendering a false "✅ Aplicado".
    if (!result.ok) {
      return json({ error: result.reason }, APPLY_FAIL_STATUS[result.reason] ?? 400);
    }
    return json(result);
  } catch (err) {
    // Backstop: a DB-level unique-constraint violation still maps to 409.
    const msg = err instanceof Error ? err.message : String(err);
    const status = /duplicate|trigger|unique|conflict|exists/i.test(msg) ? 409 : 400;
    return json({ error: msg }, status);
  }
}

// ---- campaigns ----

async function handleCampaignCreate(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{
    name?: string;
    trigger?: string;
    info?: string;
    endsAt?: number | null;
    adId?: string | null;
    firstReply?: string | null;
    adKeywords?: string | null;
  }>(req);
  const name = (body.name ?? "").trim();
  const trigger = (body.trigger ?? "").trim();
  const info = body.info ?? "";
  if (!name || !trigger) return json({ error: "name_and_trigger_required" }, 400);
  const adId = typeof body.adId === "string" ? body.adId.trim() || null : null;
  const firstReply = typeof body.firstReply === "string" ? body.firstReply.trim() || null : null;
  const adKeywords = typeof body.adKeywords === "string" ? body.adKeywords.trim() || null : null;

  const triggerNorm = normalizeText(trigger);
  // Duplicate trigger (normalized) → 409. Check before insert; the unique index
  // is a backstop but we want a clean JSON error rather than a thrown DB error.
  const existing = await listCampaigns(env.DB);
  if (existing.some((c) => c.trigger_norm === triggerNorm)) {
    return json({ error: "duplicate_trigger" }, 409);
  }

  try {
    const campaign = await createCampaign(env.DB, {
      name,
      triggerPhrase: trigger,
      triggerNorm,
      info,
      endsAt: body.endsAt ?? null,
      adId,
      firstReply,
      adKeywords,
    });
    return json({ campaign });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unique|constraint/i.test(msg)) return json({ error: "duplicate_trigger" }, 409);
    throw err;
  }
}

async function handleCampaignUpdate(req: Request, env: Env, id: number): Promise<Response> {
  const existing = await getCampaign(env.DB, id);
  if (!existing) return json({ error: "not_found" }, 404);

  const body = await readJson<{
    name?: string;
    trigger?: string;
    info?: string;
    endsAt?: number | null;
    status?: string;
    adId?: string | null;
    firstReply?: string | null;
    adKeywords?: string | null;
  }>(req);

  let triggerNorm: string | undefined;
  if (body.trigger !== undefined) {
    triggerNorm = normalizeText(body.trigger);
    const all = await listCampaigns(env.DB);
    if (all.some((c) => c.id !== id && c.trigger_norm === triggerNorm)) {
      return json({ error: "duplicate_trigger" }, 409);
    }
  }

  const status =
    body.status === "active" || body.status === "paused" || body.status === "ended"
      ? body.status
      : undefined;

  const update: Parameters<typeof updateCampaign>[2] = {
    name: body.name,
    triggerPhrase: body.trigger,
    triggerNorm,
    info: body.info,
    status,
  };
  // endsAt / adId / firstReply: only forward the key when the client explicitly
  // sent it (an explicit null clears the column; absent leaves it unchanged).
  if ("endsAt" in body) update.endsAt = body.endsAt ?? null;
  if ("adId" in body) {
    update.adId = typeof body.adId === "string" ? body.adId.trim() || null : null;
  }
  if ("firstReply" in body) {
    update.firstReply = typeof body.firstReply === "string" ? body.firstReply.trim() || null : null;
  }
  if ("adKeywords" in body) {
    update.adKeywords = typeof body.adKeywords === "string" ? body.adKeywords.trim() || null : null;
  }

  try {
    const campaign = await updateCampaign(env.DB, id, update);
    if (!campaign) return json({ error: "not_found" }, 404);
    return json({ campaign });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unique|constraint/i.test(msg)) return json({ error: "duplicate_trigger" }, 409);
    throw err;
  }
}

// ---- airtable rules ----

/**
 * List rules with parsed trigger/actions, a Spanish summary, and the resolved
 * campaign name (for campaign-triggered rules). A rule whose JSON fails to parse
 * still lists (parsed:null) so the UI can flag it rather than hiding it.
 */
async function handleRulesList(env: Env): Promise<Response> {
  const rules = await listAirtableRules(env.DB);
  // Resolve campaign names once (only campaign-triggered rules need them).
  const campaigns = await listCampaigns(env.DB);
  const campName = (id: number): string | null =>
    campaigns.find((c) => c.id === id)?.name ?? null;

  const items = rules.map((r) => {
    const parsed = parseRule(r.trigger_json, r.actions_json);
    const campaignName =
      parsed && parsed.trigger.type === "campaign"
        ? campName(parsed.trigger.campaignId)
        : null;
    return {
      id: r.id,
      name: r.name,
      enabled: r.enabled === 1,
      lastError: r.last_error,
      trigger: parsed?.trigger ?? null,
      actions: parsed?.actions ?? null,
      campaignName,
      summaryEs: parsed ? ruleSummaryEs(parsed.trigger, parsed.actions, campaignName ?? undefined) : null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
  return json({ items });
}

async function handleRuleUpdate(req: Request, env: Env, id: number): Promise<Response> {
  const existing = await getAirtableRule(env.DB, id);
  if (!existing) return json({ error: "not_found" }, 404);

  const body = await readJson<{ enabled?: boolean; name?: string }>(req);
  const enabled =
    body.enabled === undefined ? undefined : body.enabled ? 1 : 0;
  const name =
    typeof body.name === "string" && body.name.trim() !== ""
      ? body.name.trim()
      : undefined;

  const rule = await updateAirtableRule(env.DB, id, { enabled, name });
  if (!rule) return json({ error: "not_found" }, 404);
  return json({ rule });
}

async function handleRuleDelete(env: Env, id: number): Promise<Response> {
  const existing = await getAirtableRule(env.DB, id);
  if (!existing) return json({ error: "not_found" }, 404);
  await deleteAirtableRule(env.DB, id);
  return json({ ok: true });
}

// ---- sandbox ----

interface CdmxNow {
  iso: string;
  weekday: string;
}

/** CDMX now → ISO + weekday. Mirrors the private helper in pipeline/inbound.ts. */
function cdmxNow(): CdmxNow {
  const parts = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City",
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  const iso = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  return { iso, weekday: get("weekday") };
}

/**
 * Sandbox: run the brain against a synthetic conversation with ZERO side effects.
 * No message inserts, no follow-ups, no Slack, no WhatsApp — we build a dedicated
 * brain per request that shares the real overlay loader + usage accrual, then map
 * the BrainResult straight to JSON. bookTrial is a no-op stub so a booking never
 * hits Airtable.
 */
// ---- template blasts (docs/blasts.md) ----------------------------------------

/** Default CRM window start: 2026-08-01 00:00 CDMX. */
const BLAST_DEFAULT_SINCE = Math.floor(Date.parse("2026-08-01T00:00:00-06:00") / 1000);
const RUN_ID_RE = /^[a-z0-9_-]{3,40}$/;

interface AudienceSpec {
  source?: "crm" | "list";
  /** crm: leads created/active since this epoch (default BLAST_DEFAULT_SINCE). */
  since?: number;
  /** crm: program groups to include (default all). */
  groups?: string[];
  /** crm: keep leads who already booked (default false). */
  includeBooked?: boolean;
  /** crm: phones to drop (e.g. leads Airtable marks Asistió / Se inscribió). Any format; max 5000. */
  excludePhones?: string[];
  /** crm: "freeform" targets the OPEN-window leads with free text instead. */
  mode?: "template" | "freeform";
  /** list: pasted "phone[,name]" lines. */
  list?: string;
  /** list: drop current students (default true). */
  excludeStudents?: boolean;
  /** Skip phones that got any blast in the last N days (default 7; 0 = off). */
  excludeBlastedDays?: number;
  /** Cap the audience to its first N (freshest) recipients. */
  limit?: number;
}

interface ResolvedAudience {
  mode: "template" | "freeform";
  candidates: BlastCandidate[];
  excluded: Record<string, number>;
  groups: Record<string, number>;
  list?: { parsedRows: number; invalid: number; duplicates: number };
}

async function resolveAudience(
  env: Env,
  spec: AudienceSpec,
  now: number,
): Promise<ResolvedAudience | { error: string }> {
  const days =
    typeof spec.excludeBlastedDays === "number" && spec.excludeBlastedDays >= 0
      ? spec.excludeBlastedDays
      : DEFAULT_EXCLUDE_BLASTED_DAYS;
  const recentlyBlasted = await recentlyBlastedPhones(env, days > 0 ? now - days * DAY : 0);
  const limit = typeof spec.limit === "number" && spec.limit > 0 ? Math.floor(spec.limit) : null;
  const mode: "template" | "freeform" = spec.mode === "freeform" ? "freeform" : "template";
  // Leads who declined / objected (pipeline/decline.ts) never get a blast.
  const declined = await declinedPhones(env.DB);

  if (spec.source === "list") {
    const parsed = parseContactList(spec.list ?? "");
    if (parsed.entries.length === 0) return { error: "La lista no tiene ningún teléfono válido." };
    const known = await contactsByPhone(
      env,
      parsed.entries.map((e) => e.phone),
    );
    const a = buildListAudience(parsed.entries, known, {
      excludeStudents: spec.excludeStudents !== false,
      recentlyBlasted,
      declined,
    });
    const candidates = limit ? a.candidates.slice(0, limit) : a.candidates;
    return {
      mode: "template",
      candidates,
      excluded: { ...a.excluded, overLimit: a.candidates.length - candidates.length },
      groups: { list: candidates.length },
      list: { parsedRows: parsed.entries.length + parsed.invalid + parsed.duplicates, invalid: parsed.invalid, duplicates: parsed.duplicates },
    };
  }

  const since = typeof spec.since === "number" && spec.since > 0 ? spec.since : BLAST_DEFAULT_SINCE;
  // Caller-supplied exclusions ride the same set as the no-repeat window (they
  // are counted under `recentBlast` in the preview).
  if (Array.isArray(spec.excludePhones)) {
    for (const raw of spec.excludePhones.slice(0, 5000)) {
      const p = normalizeMxPhone(String(raw ?? "").replace(/\D/g, ""));
      if (p) recentlyBlasted.add(p);
    }
  }
  const audience = await loadBlastAudience(env, since, now, {
    includeBooked: spec.includeBooked === true,
    recentlyBlasted,
    declined,
  });
  const wanted = new Set<Program>(
    (Array.isArray(spec.groups) && spec.groups.length > 0 ? spec.groups : ["adults", "kids", "baby"]).filter(
      (g): g is Program => g === "adults" || g === "kids" || g === "baby",
    ),
  );
  const src = mode === "freeform" ? audience.inWindow : audience;
  const groups: Record<string, number> = {};
  let candidates: BlastCandidate[] = [];
  for (const g of ["adults", "kids", "baby"] as const) {
    if (!wanted.has(g)) continue;
    groups[g] = src[g].length;
    candidates = candidates.concat(src[g]);
  }
  const capped = limit ? candidates.slice(0, limit) : candidates;
  return {
    mode,
    candidates: capped,
    excluded: {
      ...audience.excluded,
      overLimit: candidates.length - capped.length,
      ...(mode === "template" ? {} : { outOfWindow: audience.adults.length + audience.kids.length + audience.baby.length }),
    },
    groups,
  };
}

function sample(list: BlastCandidate[]): { phone: string; name: string | null; program: string }[] {
  return list.slice(0, 10).map((c) => ({ phone: c.phone, name: c.name, program: c.program }));
}

/** The client's Meta rate card, as the dashboard consumes it (null = none). */
function blastPricing(): (typeof CLIENT)["whatsappPricing"] | null {
  return CLIENT.whatsappPricing ?? null;
}

async function handleBlastTemplates(env: Env): Promise<Response> {
  const cat = await fetchTemplateCatalog(env);
  // The form prices the preview from the selected template's category.
  return json({ ...cat, pricing: blastPricing() }, cat.ok || cat.wabaId ? 200 : 200);
}

async function handleBlastRuns(env: Env): Promise<Response> {
  const now = nowSec();
  const pricing = blastPricing();
  const [metas, counts, sentToday, perTickRaw, monthCounters] = await Promise.all([
    listRunMetas(env),
    loadRunCounts(env),
    sentTodayCount(env, now),
    kvGet(env.DB, KV_PER_TICK),
    loadMonthCostCounters(env, now),
  ]);
  return json({
    // Each run carries what it has cost so far: SENT rows × the rate of its
    // template category (docs/blasts.md §7 — an estimate, not Meta's bill).
    items: summarizeRuns(metas, counts).map((r) => ({
      ...r,
      cost: runCost(r.counts.sent, r.category, pricing),
    })),
    pricing,
    monthToDate: monthCost(monthCounters, pricing),
    sentToday,
    perTick: Math.min(BLAST_PER_TICK_MAX, Math.max(1, Number(perTickRaw) || BLAST_PER_TICK)),
    windowOpen: blastWindowOpen(now),
    hours: `${BLAST_HOUR_START}:00–${BLAST_HOUR_END}:00`,
    // What a run queued right now would expire at unless the form says otherwise.
    defaultExpiresAt: defaultExpiresAt(now),
    catalog: !!env.WA_WABA_ID,
  });
}

async function handleBlastRunAction(
  env: Env,
  id: string,
  action: string,
  by: string,
): Promise<{ response: Response; note?: string }> {
  if (!RUN_ID_RE.test(id)) return { response: json({ error: "runId inválido" }, 400) };
  const meta = await getRunMeta(env, id);
  if (!meta) return { response: json({ error: "envío no encontrado" }, 404) };
  const now = nowSec();
  if (action === "pause") {
    if (meta.status !== "active") return { response: json({ error: `no se puede pausar (estado ${meta.status})` }, 409) };
    const n = await setRunRowsStatus(env, id, ["scheduled"], "paused");
    meta.status = "paused";
    meta.pausedReason = `pausado por ${by}`;
    meta.updatedAt = now;
    await saveRunMeta(env, meta);
    await refreshActiveFlag(env);
    return { response: json({ ok: true, affected: n, status: meta.status }), note: `⏸️ Envío masivo *${meta.name}* pausado por ${by} (${n} pendientes).` };
  }
  if (action === "resume") {
    if (meta.status !== "paused") return { response: json({ error: `no está pausado (estado ${meta.status})` }, 409) };
    const n = await setRunRowsStatus(env, id, ["paused"], "scheduled");
    meta.status = "active";
    meta.pausedReason = null;
    meta.updatedAt = now;
    await saveRunMeta(env, meta);
    await refreshActiveFlag(env);
    return { response: json({ ok: true, affected: n, status: meta.status }), note: `▶️ Envío masivo *${meta.name}* reanudado por ${by} (${n} pendientes).` };
  }
  if (action === "cancel") {
    if (meta.status === "cancelled" || meta.status === "done" || meta.status === "expired") return { response: json({ error: `ya terminó (estado ${meta.status})` }, 409) };
    const n = await setRunRowsStatus(env, id, ["scheduled", "paused"], "cancelled");
    meta.status = "cancelled";
    meta.updatedAt = now;
    await saveRunMeta(env, meta);
    await refreshActiveFlag(env);
    return { response: json({ ok: true, affected: n, status: meta.status }), note: `⛔ Envío masivo *${meta.name}* cancelado por ${by} (${n} no se enviarán).` };
  }
  return { response: json({ error: "acción desconocida" }, 400) };
}

async function handleBlastFailures(env: Env, id: string): Promise<Response> {
  if (!RUN_ID_RE.test(id)) return json({ error: "runId inválido" }, 400);
  return json({ items: await listRunFailures(env, id) });
}

async function handleBlastPreview(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ audience?: AudienceSpec; since?: number }>(req);
  // v1 callers posted {since} at the top level; keep that working.
  const spec: AudienceSpec = body.audience ?? { source: "crm", since: body.since };
  const r = await resolveAudience(env, spec, nowSec());
  if ("error" in r) return json({ error: r.error }, 400);
  return json({
    mode: r.mode,
    total: r.candidates.length,
    groups: r.groups,
    excluded: r.excluded,
    list: r.list ?? null,
    samples: sample(r.candidates),
  });
}

function headerFrom(raw: unknown): BlastHeader | null {
  if (!raw || typeof raw !== "object") return null;
  const h = raw as { type?: unknown; link?: unknown };
  const type = typeof h.type === "string" ? h.type.toLowerCase() : "";
  const link = typeof h.link === "string" ? h.link.trim() : "";
  if (!link) return null;
  if (type !== "image" && type !== "video" && type !== "document") return null;
  return { type, link };
}

/** One real template send to a named phone — smoke-tests the template name,
 *  language code, variable count and header before any bulk queue. */
async function handleBlastTest(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{
    phone?: string;
    template?: string;
    lang?: string;
    params?: string[];
    header?: { type?: string; link?: string };
    text?: string;
    name?: string;
    /** v1 shape. */
    param2?: string;
  }>(req);
  const phone = normalizeMxPhone((body.phone ?? "").replace(/\D/g, ""));
  if (!phone || phone.length < 10) return json({ error: "phone obligatorio" }, 400);
  try {
    if (body.text && body.text.trim()) {
      const wamid = await sendText(env, phone, body.text.trim());
      return json({ ok: true, wamid, mode: "freeform" });
    }
    if (!body.template) return json({ error: "template obligatorio" }, 400);
    const params = Array.isArray(body.params)
      ? body.params.map((p) => String(p))
      : typeof body.param2 === "string"
        ? ["{nombre}", body.param2]
        : [];
    const payload: BlastPayload = {
      t: body.template,
      l: body.lang ?? "es",
      v: params,
      ...(headerFrom(body.header) ? { h: headerFrom(body.header)! } : {}),
    };
    const wamid = await sendTemplate(
      env,
      phone,
      payload.t,
      payload.l,
      templateComponents(payload, body.name ?? null),
      { force: true },
    );
    return json({ ok: true, wamid, params: renderParams(params, body.name ?? null) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return json({ ok: false, error: msg, kind: classifySendError(msg).cls }, 502);
  }
}

function newRunId(now: number): string {
  const p = cdmxParts(now);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const rnd = Math.random().toString(36).slice(2, 6);
  return `b${String(p.year).slice(2)}${pad(p.month)}${pad(p.day)}${pad(p.hour)}${pad(p.minute)}${rnd}`;
}

async function handleBlastQueue(
  req: Request,
  env: Env,
  by: string,
): Promise<{ response: Response; note?: string }> {
  const body = await readJson<{
    confirm?: boolean;
    runId?: string;
    name?: string;
    template?: { name?: string; lang?: string; params?: string[]; header?: { type?: string; link?: string } };
    text?: string;
    audience?: AudienceSpec;
    startAt?: number;
    dailyCap?: number;
    /** Stop sending at this epoch (docs/blasts.md §2.5). Omitted = 21:00 CDMX of
     *  the first sending day; null / 0 = never (evergreen copy). */
    expiresAt?: number | null;
    /** Skip the Meta catalog check (catalog unreachable). Owner's call. */
    skipCheck?: boolean;
  }>(req);
  if (body.confirm !== true) return { response: json({ error: "confirm:true requerido" }, 400) };
  const now = nowSec();
  const runId = (body.runId ?? "").trim() || newRunId(now);
  if (!RUN_ID_RE.test(runId)) return { response: json({ error: "runId inválido (a-z0-9_-, 3-40)" }, 400) };
  const spec: AudienceSpec = body.audience ?? { source: "crm" };
  const mode: "template" | "freeform" = spec.mode === "freeform" || (!!body.text && !body.template) ? "freeform" : "template";
  spec.mode = mode;

  let payload: BlastPayload;
  let templateName = "";
  let lang = "";
  let params: string[] = [];
  let header: BlastHeader | null = null;
  let category = "";
  if (mode === "freeform") {
    const text = (body.text ?? "").trim();
    if (text.length < 10) return { response: json({ error: "text obligatorio (≥10 caracteres) en modo libre" }, 400) };
    payload = { t: "", l: "", txt: text };
  } else {
    templateName = (body.template?.name ?? "").trim();
    lang = (body.template?.lang ?? "").trim();
    params = Array.isArray(body.template?.params) ? body.template!.params!.map((p) => String(p)) : [];
    header = headerFrom(body.template?.header);
    if (!templateName || !lang) return { response: json({ error: "template.name y template.lang son obligatorios" }, 400) };
    if (params.some((p) => !p.trim())) return { response: json({ error: "ninguna variable puede ir vacía" }, 400) };
    if (body.skipCheck !== true) {
      const cat = await fetchTemplateCatalog(env);
      if (cat.ok) {
        const tpl = findTemplate(cat.templates, templateName, lang);
        const check = checkTemplateForRun(tpl, params, header);
        if (!check.ok) return { response: json({ error: check.reason, templateCheck: true }, 422) };
        // What each message will cost is decided by the template's Meta
        // category; store it now, the catalog may not be reachable later.
        category = tpl?.category ?? "";
      } else if (env.WA_WABA_ID) {
        return {
          response: json(
            { error: `No pude verificar la plantilla en Meta (${cat.error}). Reintenta o manda skipCheck:true bajo tu responsabilidad.` },
            502,
          ),
        };
      }
    }
    payload = { t: templateName, l: lang, v: params, ...(header ? { h: header } : {}) };
  }

  const r = await resolveAudience(env, spec, now);
  if ("error" in r) return { response: json({ error: r.error }, 400) };
  if (r.candidates.length === 0) return { response: json({ error: "audiencia vacía: nadie cumple los filtros" }, 400) };

  const startAt = typeof body.startAt === "number" && body.startAt > now ? Math.floor(body.startAt) : now;
  const dailyCap = typeof body.dailyCap === "number" && body.dailyCap > 0 ? Math.floor(body.dailyCap) : DEFAULT_DAILY_CAP;
  const name = (body.name ?? "").trim().slice(0, 80) || (templateName || "mensaje libre");
  const expiry = resolveExpiresAt(body.expiresAt, now, startAt);
  if (!expiry.ok) return { response: json({ error: expiry.error }, 400) };
  const queued = await queueBlast(env, {
    meta: {
      id: runId,
      name,
      mode,
      template: templateName,
      lang,
      params,
      header,
      text: mode === "freeform" ? payload.txt ?? null : null,
      category,
      createdAt: now,
      startAt,
      dailyCap,
      by,
      expiresAt: expiry.expiresAt,
    },
    candidates: r.candidates,
    payload,
  });
  if (queued === null) return { response: json({ error: "runId ya usado (envío duplicado)" }, 409) };
  const when = startAt > now ? ` a partir de ${cdmxDateStr(startAt)} ${String(cdmxParts(startAt).hour).padStart(2, "0")}:${String(cdmxParts(startAt).minute).padStart(2, "0")}` : "";
  const expiresNote = expiry.expiresAt
    ? ` Expira ${cdmxDateStr(expiry.expiresAt)} ${cdmxHm(expiry.expiresAt)}${expiry.defaulted ? " (por defecto)" : ""}: lo que siga en cola se cancela.`
    : " No expira.";
  return {
    response: json({
      ok: true,
      runId,
      queued,
      groups: r.groups,
      excluded: r.excluded,
      expiresAt: expiry.expiresAt,
      expiresDefaulted: expiry.defaulted,
    }),
    note:
      `📣 Envío masivo *${name}* encolado por ${by}: ${queued} destinatarios` +
      (mode === "template" ? ` · plantilla ${templateName} (${lang})` : " · texto libre") +
      `${when}. Sale en tandas cada 5 min, ${BLAST_HOUR_START}:00–${BLAST_HOUR_END}:00 CDMX, tope ${dailyCap}/día.${expiresNote} Pausa o cancela en /admin → Envíos.`,
  };
}

export async function handleSandbox(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{
    messages?: { role?: string; body?: string }[];
    referral?: { sourceId?: string; headline?: string; body?: string } | null;
  }>(req);
  const turns = Array.isArray(body.messages) ? body.messages : [];
  // Optional simulated ad referral ("Simular anuncio" in Probar). Cleaned to
  // nulls so empty inputs behave exactly like no referral.
  const rawRef = body.referral;
  const referral =
    rawRef && (rawRef.sourceId?.trim() || rawRef.headline?.trim() || rawRef.body?.trim())
      ? {
          sourceId: rawRef.sourceId?.trim() || null,
          headline: rawRef.headline?.trim() || null,
          body: rawRef.body?.trim() || null,
        }
      : null;

  // Build history oldest→newest with descending fake timestamps (newest = now).
  const base = nowSec();
  const history: StoredMessage[] = turns.map((t, i) => {
    const isUser = t.role === "user";
    return {
      wamid: `sandbox-${i}`,
      phone: "sandbox",
      direction: isUser ? "in" : "out_bot",
      body: t.body ?? "",
      ts: base - (turns.length - i), // strictly increasing, all in the past
      meta: null,
    };
  });

  const cdmx = cdmxNow();

  // Mirror the pipeline's tiered campaign matching so campaigns are testable in
  // Probar: exact ad-id → ad-creative keywords (simulated referral) → trigger
  // phrase on any user turn. NO auto-learn from the sandbox — zero side effects.
  let campaign: ConvoContext["campaign"];
  let firstReplyCandidate: string | null = null;
  try {
    const active = await getActiveCampaigns(env.DB);
    if (active.length > 0) {
      const adTextNorm = adTextForMatch(referral);
      for (const t of turns) {
        if (t.role !== "user") continue;
        const match = matchCampaignTiered({
          sourceId: referral?.sourceId,
          adTextNorm,
          bodyNorm: normalizeText(t.body ?? ""),
          campaigns: active,
        });
        if (match !== null) {
          const c = active.find((x) => x.id === match.id);
          if (c) {
            campaign = { name: c.name, info: c.info };
            // Instant-reply gate mirrors gate 5c: only fires when this is the
            // lead's first message (a real conversation has no prior outbound).
            firstReplyCandidate = firstReplyFor(c, turns.length !== 1);
          }
          break;
        }
      }
    }
  } catch {
    // sandbox must never fail because of campaign lookup
  }

  // Campaign first-reply short-circuit (gate 5c parity): a fresh lead whose only
  // message matches a campaign with a pre-written welcome gets it instantly — no
  // brain call, mirrors "✅ Enviaría directo" in the sandbox reply card.
  if (firstReplyCandidate) {
    return json({ action: "send", message: firstReplyCandidate, language: "es", confidence: "high" });
  }

  const convoCtx: ConvoContext = {
    phone: "sandbox",
    contact: {
      phone: "sandbox",
      name: null,
      lang: "es",
      status: "lead",
      qualification: null,
      human_override_until: null,
      last_inbound_at: base,
      campaign_id: null,
      ad_ref: null,
      airtable_lead_id: null,
      created_at: base,
      updated_at: base,
    },
    history,
    nowCdmx: cdmx.iso,
    weekday: cdmx.weekday,
    windowOpen: true,
    trainingWheels: false,
    ...(campaign ? { campaign } : {}),
    // Simulated referral also feeds <ad_info> so Probar mirrors the live prompt.
    ...(referral
      ? { adRef: { headline: referral.headline, body: referral.body, sourceId: referral.sourceId } }
      : {}),
  };

  const brain = createBrainWithKb({
    apiKey: env.ANTHROPIC_API_KEY,
    airtable: { bookTrial: async () => "sandbox-record" },
    accrueUsage: (day, inTok, cachedTok, outTok, cost) =>
      accrueUsage(env.DB, day, inTok, cachedTok, outTok, cost),
    loadOverlay: makeOverlayLoader(env.DB),
    // The sandbox answers like the live bot: the claims check runs (no log sink).
    claimsCheckSwitches: async () => ({ claims: true, constraints: true }),
  });

  const result = await brain.respond(convoCtx);
  return json(brainResultJson(result));
}

/** Maps the brain's discriminated union to the sandbox response shape. */
function brainResultJson(result: BrainResult): Record<string, unknown> {
  switch (result.action) {
    case "send":
      return {
        action: "send",
        message: result.message,
        language: result.language,
        confidence: result.confidence,
        sureness: result.sureness ?? null,
        // Shown only: the sandbox never sends anything, media included.
        ...(result.attachSchedule ? { attachSchedule: true } : {}),
      };
    case "draft":
      return {
        action: "draft",
        message: result.message,
        language: result.language,
        confidence: result.confidence,
        sureness: result.sureness ?? null,
        reason: result.reason,
        ...(result.attachSchedule ? { attachSchedule: true } : {}),
      };
    case "escalate":
      return {
        action: "escalate",
        reason: result.reason,
      };
    case "book":
      return {
        action: "book",
        message: result.followupMessage,
        booking: {
          name: result.name,
          discipline: result.discipline,
          audience: result.audience,
          trialDate: result.trialDate,
          trialTime: result.trialTime,
        },
      };
  }
}

// ---- marketing metrics (owner-only; docs/marketing-metrics.md) ----

function metricsErrorResponse(err: unknown): Response {
  const message = err instanceof Error ? err.message : String(err);
  return json(
    { ok: false, error: message, schema: err instanceof MetricsSchemaError },
    err instanceof MetricsSchemaError ? 422 : 502,
  );
}

/** Go/no-go: token + ad account + one-day pull, plus the feeder's kv state. Never the token. */
async function handleMetricsProbe(env: Env): Promise<Response> {
  const now = nowSec();
  const probe = await probeMetaAds(env, cdmxDateStr(now - DAY));
  const kv = (k: string) => kvGet(env.DB, k);
  return json({
    ...probe,
    featureEnabled: CLIENT.features.marketingMetrics === true,
    metricsSince: env.METRICS_SINCE ?? null,
    state: {
      spendMark: await kv(KV_SPEND_MARK),
      spendLastOk: await kv(KV_SPEND_LAST_OK),
      spendLastError: await kv(KV_SPEND_LAST_ERROR),
      currency: await kv(KV_SPEND_CURRENCY),
      backfillCursor: await kv(KV_BACKFILL_CURSOR),
      backfillDone: await kv(KV_BACKFILL_DONE),
      briefMark: await kv("metrics_brief_mark"),
      linkLastOk: await kv(KV_LINK_LAST_OK),
      linkError: await kv(KV_LINK_ERROR),
    },
  });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Manual spend pull for a window (≤ 31 days) — backfill/repair without waiting for 05:30. */
async function handleMetricsPull(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ since?: string; until?: string }>(req);
  const since = body.since ?? "";
  const until = body.until ?? since;
  if (!DATE_RE.test(since) || !DATE_RE.test(until) || until < since) {
    return json({ error: "since/until must be YYYY-MM-DD and since <= until" }, 400);
  }
  // ~25 ads × 4 days = 100 rows = 10 PATCH batches + insights/campaign/ad upserts,
  // inside Cloudflare's per-invocation subrequest cap. Loop calls for longer spans.
  if (addDays(since, 3) < until) return json({ error: "window too large (max 4 days per call)" }, 400);
  try {
    return json({ ok: true, ...(await pullAdSpend(env, since, until)) });
  } catch (err) {
    return metricsErrorResponse(err);
  }
}

/**
 * Run ONE link sweep now (backfill). `target`: "leads" (default, ≤100 per call =
 * ≤2 lists + 10 PATCH; also back-fills `Anuncio` on day-linked leads whose ad
 * arrived late) or "students" (≤10 per call = 1 list + 10 lookups + 1 PATCH).
 * Caps keep each call inside Cloudflare's per-invocation subrequest limit; loop
 * the call until `linked` is 0.
 */
async function handleMetricsSweep(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ limit?: number; target?: string }>(req);
  const target = body.target === "students" ? "students" : body.target === "twins" ? "twins" : "leads";
  const max = target === "students" ? 10 : target === "twins" ? 20 : 100;
  const limit = Math.max(1, Math.min(max, Math.floor(Number(body.limit ?? max)) || max));
  try {
    const result =
      target === "students"
        ? await runStudentLinkSweep(env, {}, { limit })
        : target === "twins"
          ? await runTwinAttributionSweep(env, {}, { limit })
          : await runLeadLinkSweep(env, {}, { limit });
    return json({ ok: true, target, limit, ...result });
  } catch (err) {
    return metricsErrorResponse(err);
  }
}

/** Duplicate-student relink (payment-automation race). dryRun defaults to true. */
async function handleMetricsRelink(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ dryRun?: boolean }>(req);
  const dryRun = body.dryRun !== false;
  const sinceIso = metricsSinceIso(env);
  if (!sinceIso) return json({ error: "METRICS_SINCE unset" }, 400);
  try {
    return json({ ok: true, dryRun, ...(await relinkDuplicateStudents(env, { dryRun, sinceIso })) });
  } catch (err) {
    return metricsErrorResponse(err);
  }
}

// ---- Meta Conversions API (owner-only; docs/meta-capi.md) ----

/**
 * Build (and optionally SEND) one conversion event for a real contact, so Evan
 * can watch it land in Events Manager → Test events before the feature is armed.
 * Body: {phone, kind?: booked|attended|purchase, send?: boolean,
 *        testEventCode?: string, value?: number}.
 *
 * Without `send` nothing leaves the worker — it just returns the exact payload.
 */
async function handleCapiTest(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{
    phone?: string;
    kind?: string;
    send?: boolean;
    testEventCode?: string;
    value?: number;
  }>(req);
  const phone = normalizeMxPhone(String(body.phone ?? "").trim());
  if (!phone) return json({ error: "phone required" }, 400);
  const kind: CapiEventKind =
    body.kind === "attended" || body.kind === "purchase" ? body.kind : "booked";

  const cfg = capiConfig(env);
  const contact = await getContact(env.DB, phone);
  if (!contact) return json({ error: "contact not found", phone }, 404);
  const ctwaClid = ctwaClidFromAdRef(contact.ad_ref);
  if (!ctwaClid) {
    return json(
      { error: "contact has no ctwa_clid (not a click-to-WhatsApp lead)", phone },
      422,
    );
  }
  if (!cfg.wabaId) return json({ error: "WA_WABA_ID unset" }, 400);

  const now = nowSec();
  const event = buildMessagingEvent({
    eventName: CAPI_EVENT_NAMES[kind],
    eventTimeSec: now,
    ctwaClid,
    wabaId: cfg.wabaId,
    eventId: capiEventId(kind, phone, `test:${now}`),
    value: kind === "purchase" ? (body.value ?? null) : null,
  });

  if (body.send !== true) {
    return json({
      ok: true,
      sent: false,
      enabled: cfg.enabled,
      reason: cfg.reason,
      datasetIdSet: !!cfg.datasetId,
      tokenSource: cfg.tokenSource,
      payload: { data: [event] },
    });
  }
  const res = await sendMessagingEvents(env, [event], undefined, {
    testEventCode: body.testEventCode ?? null,
  });
  return json(
    { ok: res.ok, sent: res.ok, result: res, payload: { data: [event] } },
    res.ok ? 200 : 502,
  );
}

/** Post the daily brief now (also returns the text). */
async function handleMetricsBrief(env: Env, ports: Ports): Promise<Response> {
  try {
    const text = await runMetricsBrief(env, nowSec(), {
      postNote: (t) => ports.slack.postNote(t, { kind: "metrics" }),
    });
    return json({ ok: true, text });
  } catch (err) {
    return metricsErrorResponse(err);
  }
}

async function handleBackfillProgram(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ dryRun?: boolean; sinceDays?: number }>(req);
  const dryRun = body.dryRun !== false;
  const sinceDays = Math.min(365, Math.max(1, Number(body.sinceDays) || 120));
  const since = nowSec() - sinceDays * 86400;
  const { results } = await env.DB.prepare(
    `SELECT c.phone AS phone, c.qualification AS qualification, m.body AS body
       FROM contacts c JOIN messages m ON m.phone = c.phone AND m.direction = 'in'
      WHERE c.status = 'lead' AND m.ts >= ?1
        AND (c.qualification IS NULL OR c.qualification NOT LIKE '%"audience"%')
      ORDER BY c.phone, m.ts`,
  )
    .bind(since)
    .all<{ phone: string; qualification: string | null; body: string | null }>();
  const byPhone = new Map<string, { q: Qualification; changed: boolean }>();
  for (const r of results) {
    let cur = byPhone.get(r.phone);
    if (!cur) {
      let q: Qualification = {};
      try {
        q = r.qualification ? (JSON.parse(r.qualification) as Qualification) : {};
      } catch {
        q = {};
      }
      cur = { q, changed: false };
      byPhone.set(r.phone, cur);
    }
    const merged = mergeProgramSignal(cur.q, programSignalFromText(r.body));
    if (merged) {
      cur.q = merged;
      cur.changed = true;
    }
  }
  const changes = [...byPhone.entries()].filter(([, v]) => v.changed);
  const counts = { baby: 0, kids: 0 };
  for (const [, v] of changes) counts[(v.q.discipline ?? "").includes("baby") ? "baby" : "kids"]++;
  if (!dryRun) {
    for (const [phone, v] of changes) await setQualification(env.DB, phone, JSON.stringify(v.q));
  }
  return json({
    ok: true,
    dryRun,
    scannedLeads: byPhone.size,
    scannedMessages: results.length,
    updated: changes.length,
    counts,
    sample: changes.slice(0, 15).map(([phone, v]) => ({ phone, q: v.q })),
  });
}
