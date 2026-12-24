import type { Env, Ports } from "./types.js";
import { handleVerify, handleWebhook } from "./routes/whatsapp.js";
import { handleHealth } from "./routes/admin.js";
import { handleSlackInteractive } from "./routes/slack.js";
import { handleAdminUi, handleMigrateUi } from "./routes/admin-ui.js";
import { handleAdminApi, handleSandbox } from "./routes/admin-api.js";
import { AUDIT_API_PREFIX, handleAuditApi, makeAuditApiDeps } from "./routes/audit-api.js";
import { REV } from "./rev.gen.js";
import { handleGoogleClickBeacon } from "./routes/google-click.js";
import { handleCuestionario } from "./routes/cuestionario.js";
import { HOOK_PATH, handleEnrolledHook, makeEnrolledHookDeps } from "./routes/airtable-hooks.js";
import { COURSE_PAID_PATH, COURSE_SOLD_PATH, handleCoursePaid, handleCourseSold, makeCoursePaidDeps } from "./routes/course-paid.js";
import { coursePresaleSold } from "./cron/course-followups.js";
import { ONLINE_ENROL_PATH, handleOnlineEnrol, makeOnlineEnrolDeps } from "./routes/online-enrol.js";
import { CLIENT } from "./client.gen.js";
import { getCronDeps, runCron, setCronDeps } from "./cron/dispatcher.js";
import { followupWriter, runBrainTurn, runOverrideChecks } from "./pipeline/inbound.js";
import { turnRunnerClass } from "./pipeline/turn-runner.js";
import { staleReplyFor } from "./cron/redrive.js";
import { rescueTurnOptions } from "./cron/missed-turns.js";
import { readOriginState } from "./services/origin-question.js";
import { createBrainWithKb, makeOverlayLoader } from "./brain/index.js";
import { accrueUsage, kvClaimIfAbsentOrOlder } from "./db/queries.js";
import { reportInfraError } from "./services/infra-alert.js";
import { makeAirtablePort } from "./services/airtable.js";
import { sendText } from "./services/send.js";
import { handleMedia } from "./routes/media.js";
import { makeBookingFailureNotifier } from "./services/booking-alerts.js";
import { bookingRetryNote } from "./brain/booking-retry.js";
import { claimsCheckNote } from "./brain/schedule-claims.js";
import {
  makeSlackPort,
  postNote,
  postTaskNote,
  postAlert,
  ensureStatusLine,
  postAttendanceCheck,
  postPostTrialCard,
  ensureControlPanel,
  runApprovalTimeouts,
} from "./services/slack.js";

// Ports are built per request via a lazy, per-isolate factory: real `env` is
// only available inside fetch()/scheduled(), and makeSlackPort/makeAirtablePort/
// the brain all need it. We memoize by env identity so a warm isolate reuses the
// same bundle across requests (these are cheap object constructions anyway).
let cachedEnv: Env | null = null;
let cachedPorts: Ports | null = null;
let cronDepsInstalled = false;

function makePorts(env: Env): Ports {
  if (cachedPorts && cachedEnv === env) return cachedPorts;

  const airtable = makeAirtablePort(env);
  const brain = createBrainWithKb({
    apiKey: env.ANTHROPIC_API_KEY,
    airtable,
    accrueUsage: (day, inTok, cachedTok, outTok, cost) =>
      accrueUsage(env.DB, day, inTok, cachedTok, outTok, cost),
    loadOverlay: makeOverlayLoader(env.DB),
    onBookingFailure: makeBookingFailureNotifier(env),
    onBookingRetry: (ev) =>
      postNote(env, bookingRetryNote(ev), {
        kind: "booking",
        level: ev.ending === "booked" || ev.ending === "asked" ? "info" : "warn",
        meta: { phone: ev.phone, ending: ev.ending, ms: ev.ms },
      }),
    // Claims check (brain/schedule-claims.ts) + copy-guard self-correction.
    // Switches: ONE kv batch per turn (five primary-key reads), only on
    // replies that name times/days/denials or that a copy guard held.
    claimsCheckSwitches: async () => {
      const [a, b, c, d, e] = await env.DB.batch<{ value: string }>([
        env.DB.prepare(`SELECT value FROM kv WHERE key = 'claims_check_enabled'`),
        env.DB.prepare(`SELECT value FROM kv WHERE key = 'claims_check_constraints'`),
        env.DB.prepare(`SELECT value FROM kv WHERE key = 'guard_retry_enabled'`),
        env.DB.prepare(`SELECT value FROM kv WHERE key = 'named_day_booking'`),
        env.DB.prepare(`SELECT value FROM kv WHERE key = 'plan_quote_guard'`),
      ]);
      return {
        claims: a?.results?.[0]?.value !== "0",
        constraints: b?.results?.[0]?.value !== "0",
        guardRetry: c?.results?.[0]?.value !== "0",
        namedDay: d?.results?.[0]?.value !== "0",
        planQuote: e?.results?.[0]?.value !== "0",
      };
    },
    onClaimsCheck: (ev) =>
      postNote(env, claimsCheckNote(ev), {
        kind: "claims_check",
        level:
          ev.ending === "fixed" ||
          ev.ending === "booked" ||
          ev.ending === "guard_fixed" ||
          ev.ending === "guard_booked" ||
          ev.ending === "price_fixed" ||
          ev.ending === "price_booked"
            ? "info"
            : "warn",
        meta: { phone: ev.phone, ending: ev.ending, ms: ev.ms },
      }),
    // Skip counter: one kv upsert per skipped check (timeout / API error / bad output).
    onClaimsCheckSkip: async (ev) => {
      await env.DB.prepare(
        `INSERT INTO kv(key, value) VALUES(?1, '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
      )
        .bind(`claims_check_skips:${new Date(Date.now() - 6 * 3600_000).toISOString().slice(0, 10)}`)
        .run();
      console.warn(`[claims-check] skipped for ${ev.phone}: ${ev.reason} (${ev.ms} ms)`);
    },
  });
  const slack = makeSlackPort(env);

  cachedEnv = env;
  cachedPorts = { brain, slack, airtable };

  // Cron needs three things beyond the Ports interface (C's Slack helpers).
  // Their raw signatures differ from CronDeps, so adapt them here. Install once
  // per isolate.
  if (!cronDepsInstalled) {
    setCronDeps({
      ensureStatusLine: (e, pending, now) => ensureStatusLine(e, pending, now),
      slack: {
        postNote: (text, opts) => postNote(env, text, opts),
        postTaskNote: (text) => postTaskNote(env, text),
        postAlert: (text, opts) => postAlert(env, text, opts),
        postAttendanceCheck: (a) =>
          postAttendanceCheck(env, a.name, a.phone, a.recordId).then(() => {}),
        postPostTrialCard: (a) => postPostTrialCard(env, a).then(() => {}),
      },
      // slack's runApprovalTimeouts re-fetches pending approvals itself, so we
      // ignore the list the dispatcher passes and just bind env. `regenerate`
      // = one fresh brain turn on the newest lead message for a moot draft
      // (stale hoy/mañana, lead wrote again, brain apology); normal routing,
      // with the <respuesta_tardia> hint once the lead waited an hour.
      runApprovalTimeouts: (e) =>
        runApprovalTimeouts(e, undefined, {
          sendText,
          regenerate: (m, nowSec) =>
            runBrainTurn(
              env,
              cachedPorts!,
              m,
              nowSec,
              undefined,
              nowSec - m.ts >= 3600 ? { stale: staleReplyFor(m, nowSec) } : undefined,
            ),
        }),
      ensureControlPanel: (e) => ensureControlPanel(e).then(() => {}),
      overrideChecks: (nowSec) => runOverrideChecks(env, cachedPorts!, nowSec),
      // AI-written day-1 follow-up (cron/ai-followup.ts): the lead's normal
      // brain context + the <seguimiento> block, ONE brain call, text only.
      // Every failure is a reason the cron turns into the fixed copy.
      aiFollowup: (e, phone, instruction) => followupWriter(cachedPorts!)(e, phone, instruction),
      redriveTurn: (row, nowSec) =>
        runBrainTurn(
          env,
          cachedPorts!,
          { wamid: row.wamid, phone: row.phone, body: row.body, ts: row.ts },
          nowSec,
          undefined,
          { forceReview: true, stale: staleReplyFor(row, nowSec) },
        ),
      rescueTurn: async (row, nowSec) =>
        runBrainTurn(
          env,
          cachedPorts!,
          { wamid: row.wamid, phone: row.phone, body: row.body, ts: row.ts },
          nowSec,
          undefined,
          rescueTurnOptions(row, nowSec, await readOriginState(env, row.phone)),
        ),
    });
    cronDepsInstalled = true;
  }

  return cachedPorts;
}

/** Durable Object class bound as TURNS (wrangler.jsonc, docs/turn-runner.md). */
export const TurnRunner = turnRunnerClass(makePorts);

/**
 * Re-throws after reporting an INFRA failure (D1 saturated, etc.) to Slack,
 * throttled (src/services/infra-alert.ts). The dashboard polls every 5 s, so
 * it is usually the first thing to hit a D1 outage — well before a lead does.
 */
async function withInfraAlert(
  env: Env,
  ctx: ExecutionContext,
  scope: string,
  fn: () => Promise<Response>,
): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    ctx.waitUntil(
      reportInfraError(
        {
          postNote: (t) => postNote(env, t, { kind: "infra", level: "critical" }),
          kvClaim: (k, n, a) => kvClaimIfAbsentOrOlder(env.DB, k, n, a),
        },
        scope,
        err,
      ),
    );
    throw err;
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;

    // /webhook/meta is an alias for the Messenger/Instagram products (same
    // Meta app → same verify token + signature; the parser dispatches on the
    // payload's `object` field, so one handler serves all three channels).
    if (pathname === "/webhook/whatsapp" || pathname === "/webhook/meta") {
      if (req.method === "GET") return handleVerify(req, env);
      if (req.method === "POST")
        return handleWebhook(req, env, ctx, makePorts(env));
      return new Response("method not allowed", { status: 405 });
    }

    // Slack interactivity endpoint (Block Kit actions + modal submits).
    if (pathname === "/slack/interactive" && req.method === "POST") {
      // Ensure cron deps are installed even if this is the first request.
      makePorts(env);
      return withInfraAlert(env, ctx, "slack", () => handleSlackInteractive(req, env, ctx));
    }

    if (pathname === "/health") return handleHealth(env);

    // Public media the bot sends by link (the schedule image, routes/media.ts).
    if (pathname.startsWith("/media/")) {
      return handleMedia(req, pathname) ?? new Response("not found", { status: 404 });
    }

    // The site's attribution.js reports a Google Ads click under a short code
    // (the WhatsApp prefill then carries "[K7M2QX]", not a 100-char gclid).
    if (pathname === "/g") return handleGoogleClickBeacon(req, env);

    // Pre-trial questionnaire (docs/cuestionario.md): the mdcondesa.com page
    // reads/saves answers over CORS; /send is the Bearer-keyed trigger.
    if (pathname === "/api/cuestionario" || pathname === "/api/cuestionario/send" || pathname === "/api/cuestionario/ics") {
      return handleCuestionario(req, env, ctx);
    }

    // "Se inscribió" push hook (docs/airtable-enrolled-hook.md): the Airtable
    // automation's last action, so the welcome + student kit go out in seconds
    // instead of waiting for the cron. makePorts installs the cron's Slack deps.
    if (pathname === HOOK_PATH) {
      makePorts(env);
      return handleEnrolledHook(req, makeEnrolledHookDeps(env, ctx, getCronDeps()));
    }

    // Course page paid signal (routes/course-paid.ts, docs/curso-invierno-2026.md):
    // md-condesa-site → bot, Bearer COURSE_PAID_SECRET, after an approved payment.
    if (pathname === COURSE_SOLD_PATH) {
      return handleCourseSold(req.method, new URL(req.url).searchParams.get("course"), async (key) =>
        (CLIENT.courses ?? []).some((c) => c.key === key && c.presale) ? coursePresaleSold(env, key) : null,
      );
    }
    if (pathname === COURSE_PAID_PATH) {
      return withInfraAlert(env, ctx, "course_paid", () => handleCoursePaid(req, makeCoursePaidDeps(env)));
    }
    // Online membership sign-up (routes/online-enrol.ts, docs/airtable-enrolled-hook.md):
    // md-condesa-site → bot, same Bearer COURSE_PAID_SECRET, just before the
    // site marks the lead "Se inscribió"; stores the freshness marker only.
    if (pathname === ONLINE_ENROL_PATH) {
      return withInfraAlert(env, ctx, "online_enrol", () => handleOnlineEnrol(req, makeOnlineEnrolDeps(env)));
    }

    // Admin dashboard: SPA shell + JSON API (W3 owns the handler bodies).
    if (pathname === "/admin" && req.method === "GET") {
      return handleAdminUi(req, env, ctx);
    }
    if (pathname === "/admin/migrate" && req.method === "GET") return handleMigrateUi();
    if (pathname.startsWith("/admin/api/")) {
      return withInfraAlert(env, ctx, "admin", () => handleAdminApi(req, env, ctx, makePorts(env)));
    }
    // Read-only audit key (routes/audit-api.ts): a fixed list of read routes for
    // a review session without an owner cookie. Off until AUDIT_READ_KEY is set.
    if (pathname.startsWith(AUDIT_API_PREFIX)) {
      return withInfraAlert(env, ctx, "audit_api", () =>
        handleAuditApi(req, makeAuditApiDeps(env, { rev: REV, sandbox: (r) => handleSandbox(r, env) })),
      );
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(
    _event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(runCron(env, makePorts(env)));
  },
} satisfies ExportedHandler<Env>;
