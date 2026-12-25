// Shared contract for all workstreams (A–E). B/C/D implement against the
// port interfaces at the bottom; do not add runtime logic here.

import type { CoursePaidMarker } from "./services/course.js";

/**
 * Minimal Workers AI binding surface. The pinned @cloudflare/workers-types does
 * not ship an `Ai` type, so we declare just the `run` method the media/whisper
 * path uses. Kept local to avoid a types-package bump.
 */
export interface Ai {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

/** Worker bindings, secrets, and vars. Mirrors wrangler.jsonc + `wrangler secret`. */
export interface Env {
  // Bindings
  DB: D1Database;
  /** Second D1 binding for the in-worker database copy (/admin/migrate,
   *  services/d1-copy.ts). Only present while a migration is in flight. */
  DB_TARGET?: D1Database;
  /** Workers AI (Whisper transcription). Optional so local/sandbox runs skip it. */
  AI?: Ai;
  /** Per-phone turn runner (src/pipeline/turn-runner.ts, docs/turn-runner.md).
   *  Unset until the durable_objects block in wrangler.jsonc is deployed;
   *  inbound turns then run inline in the webhook's waitUntil, as before. */
  TURNS?: DurableObjectNamespace;

  // Secrets
  META_APP_SECRET: string;
  WA_ACCESS_TOKEN: string;
  WA_PHONE_NUMBER_ID: string;
  WA_VERIFY_TOKEN: string;
  ANTHROPIC_API_KEY: string;
  /** Page-scoped token for IG/FB Messenger sends. Optional: unset until the
   *  Meta Messenger/Instagram products are configured — non-WA sends fail
   *  soft with a descriptive error, WA is unaffected. */
  PAGE_ACCESS_TOKEN?: string;
  /** Optional Meta token with ads_read on the ad account — enables the ad-name
   *  attribution tier (lookupAdMeta). Falls back to WA_ACCESS_TOKEN when unset. */
  ADS_ACCESS_TOKEN?: string;
  /** Optional token for the Conversions API for Business Messaging (docs/meta-capi.md).
   *  Needs `business_management` on the dataset's business; set it only when the
   *  ads token lacks that scope — otherwise ADS_ACCESS_TOKEN is used. */
  META_CAPI_TOKEN?: string;
  SLACK_BOT_TOKEN: string;
  SLACK_SIGNING_SECRET: string;
  /** Comma-separated Slack member ids (U…) allowed to click bot buttons /
   *  submit modals (Aprobar, Editar, autosend…). Unset ⇒ any member of the
   *  channel can (pre-2026-10-27 behaviour); set it before adding guests. */
  SLACK_ALLOWED_USER_IDS?: string;
  AIRTABLE_PAT: string;

  // Vars
  SLACK_CHANNEL_ID: string;
  /** #evan-alerts: ONLY what needs Evan (docs/slack-routing.md). Unset ⇒ those
   *  alerts are kept in ops_log only. */
  SLACK_CHANNEL_ALERTS_ID?: string;
  /** Retired #bot-ops (2026-10-22): never posted to; kept only so buttons on
   *  cards posted there before the restructure can still be edited. */
  SLACK_CHANNEL_OPS_ID?: string;
  AIRTABLE_BASE_ID: string;
  AIRTABLE_TRIALS_TABLE: string;
  /** Airtable field holding the trial-class outcome. Defaults in code to
   *  "Resultado clase prueba" when unset. */
  AIRTABLE_RESULT_FIELD?: string;
  TRAINING_WHEELS: string; // "1" forces approval; "0" allows auto-send
  HUMAN_SNOOZE_HOURS: string; // stringified integer, default "8"
  /** Booking-confirmation video URL. Defaults in code (DEFAULT_BOOKING_VIDEO_URL). */
  BOOKING_VIDEO_URL?: string;
  /** Facebook Page id backing Messenger + IG DMs. Optional (see PAGE_ACCESS_TOKEN). */
  FB_PAGE_ID?: string;
  /** Meta ad account for the spend import ("act_<id>"). Unset = metrics jobs skip. */
  META_AD_ACCOUNT_ID?: string;
  /** First day (YYYY-MM-DD, CDMX) covered by the metrics backfill + link sweeps. */
  METRICS_SINCE?: string;
  /** WhatsApp Business Account that holds the sales number — lets the blast
   *  tab list/validate message templates (docs/blasts.md). Unset = manual names. */
  WA_WABA_ID?: string;
  /** Meta app the WhatsApp token belongs to — only needed to upload template
   *  header samples (Resumable Upload API, src/services/blast-templates.ts).
   *  Optional: unset ⇒ discovered once via /debug_token and cached in kv
   *  `meta_app_id`. */
  META_APP_ID?: string;
  /** Meta dataset (pixel-like id) the business-messaging conversion events are
   *  posted to (docs/meta-capi.md). UNSET = the whole CAPI path is a no-op. */
  META_CAPI_DATASET_ID?: string;
  /** md-condesa-site endpoint for Reto course logins
   *  (https://mdcondesa.com/api/reto/wa-login). Gate 3a in pipeline/inbound.ts
   *  stays OFF until this AND RETO_BOT_SECRET are set. */
  RETO_LOGIN_URL?: string;
  /** md-condesa-site endpoint for Red MD Condesa logins
   *  (https://mdcondesa.com/api/red/wa-login). Uses RETO_BOT_SECRET too; that
   *  gate stays OFF until both are set. */
  RED_LOGIN_URL?: string;
  /** Secret shared with md-condesa-site (Pages secret of the same name); used by
   *  both the Reto and the Red MD Condesa logins. */
  RETO_BOT_SECRET?: string;
  /** Bearer secret of POST /api/course/paid (the course page's paid signal,
   *  routes/course-paid.ts; same-name Pages secret on md-condesa-site). Unset ⇒
   *  that route answers 503 to every call. */
  COURSE_PAID_SECRET?: string;
  /** Read-only audit key (routes/audit-api.ts, docs/audit-key.md): opens the
   *  fixed list of read routes under /audit/api/ for a review session that has
   *  no owner cookie. Secret, 32+ characters. Unset or shorter ⇒ those routes
   *  answer 503 to every call. */
  AUDIT_READ_KEY?: string;
  /** Pre-trial questionnaire (docs/cuestionario.md). HMAC key for the
   *  `?t=` tokens in mdcondesa.com/cuestionario/ links. Secret. Unset ⇒ the
   *  /api/cuestionario routes answer 503 and nothing is ever sent. */
  CUESTIONARIO_SECRET?: string;
  /** Bearer key for POST /api/cuestionario/send (the future Airtable
   *  automation). Secret. Unset ⇒ that endpoint refuses every call. */
  CUESTIONARIO_SEND_KEY?: string;
  /** "1" ⇒ the bot sends the questionnaire link right after every booking
   *  confirmation. Var (wrangler.jsonc), default "0" — ships dark. */
  CUESTIONARIO_ENABLED?: string;
  /** X-Hook-Key for POST /hooks/airtable/enrolled (the "Se inscribió"
   *  automation's last action, docs/airtable-enrolled-hook.md). Secret, also
   *  pasted into the Airtable script. Anti-spam only: the hook re-reads the
   *  Leads record and acts only if Airtable itself says "Se inscribió". Unset ⇒
   *  the endpoint refuses every call (the cron still handles enrolments). */
  AIRTABLE_HOOK_KEY?: string;
  /** "1" ⇒ inbound brain turns run in the TURNS Durable Object (needs that
   *  binding too). Anything else ⇒ inline in the webhook's waitUntil. */
  TURN_RUNNER?: string;

  // Admin dashboard secret (Cloudflare secret; auth for /admin)
  ADMIN_PASSWORD: string;
  /** Signs admin session cookies. Falls back to ADMIN_PASSWORD when unset —
   *  set it (32 random bytes, hex) so the master password is never a MAC key. */
  ADMIN_SESSION_SECRET?: string;
}

export type Language = "es" | "en";
export type Audience = "kid" | "adult";
export type ContactStatus = "lead" | "student" | "opted_out";

/** Parsed shape of contacts.qualification JSON. */
export interface Qualification {
  name?: string;
  discipline?: string;
  audience?: Audience;
  goal?: string;
  /** Child's name (kid/baby leads) — the lead told us, or book_trial wrote it. */
  child_name?: string;
  /** Child's age in months — the ONLY thing the age→program routing trusts. */
  child_age_months?: number;
  /** Program band derived from age (or stated outright): see age-band.ts. */
  program?: ProgramBand;
  /** Weekday keys (lun|mar|mie|jue|vie|sab|dom) the lead said work / don't. */
  preferred_days?: string[];
  declined_days?: string[];
  /** Where the lead lives, as THEY said it (services/residency.ts): the free
   *  trial day is for Mexico City residents; a visitor books a paid drop-in. */
  residency?: "resident" | "visitor";
}

/** Age/program band a lead books into. "adults" also covers unknown ages. */
export type ProgramBand = "baby" | "mini" | "kids" | "teens" | "adults";

/** Facts the model reports in send_reply (merged into Qualification). */
export interface QualUpdate {
  /** send_reply.class_for: who the class is for, as the lead said it. "adult"
   *  clears the child-only facts (program-signal.mergeQualUpdate). */
  audience?: Audience;
  child_name?: string;
  child_age_months?: number;
  preferred_days?: string[];
  declined_days?: string[];
  /** send_reply.lives_in_cdmx / book_trial.lives_in_cdmx. */
  residency?: "resident" | "visitor";
}

/** Row of the `contacts` table. Epoch fields are seconds. */
export interface Contact {
  phone: string; // digits only, e.g. 5215512345678
  name: string | null;
  lang: Language;
  status: ContactStatus;
  qualification: string | null; // JSON (see Qualification)
  human_override_until: number | null;
  last_inbound_at: number | null;
  campaign_id: number | null; // FK-ish → campaigns.id; the campaign the lead arrived through
  /** JSON click-to-WhatsApp ad referral captured on first inbound (see AdRef). */
  ad_ref: string | null;
  /** Airtable Leads record id (rec…) once the lead is synced; null before first sync. */
  airtable_lead_id: string | null;
  created_at: number;
  updated_at: number;
}

/** Parsed shape of contacts.ad_ref JSON — a Meta click-to-WhatsApp referral. */
export interface AdRef {
  sourceId: string | null; // referral.source_id (the ad id)
  headline: string | null;
  body: string | null;
  sourceUrl: string | null;
  ctwaClid: string | null;
  /** Ad creative thumbnail (fbcdn url), when Meta included it. Optional — older rows lack it. */
  thumbnailUrl?: string | null;
}

// ---- Admin dashboard: knowledge-base overlay + campaigns ----

/** A live-editable overlay section layered on top of the compiled KB base. */
export interface KbSection {
  id: number;
  title: string;
  content: string;
  sort: number;
  enabled: number; // 0 | 1
  created_at: number;
  updated_at: number;
}

/** Audit row for every overlay change (manual dashboard edit or chat proposal). */
export interface KbRevision {
  id: number;
  section_id: number | null;
  action: "create" | "update" | "delete" | "revert";
  title: string;
  content: string | null; // after (NULL on delete)
  prev_content: string | null; // before (NULL on create)
  reason: string | null;
  source: "manual" | "chat";
  created_at: number;
}

/** An ad/promo campaign; leads whose first message matches its trigger are tagged. */
export interface Campaign {
  id: number;
  name: string;
  trigger_phrase: string;
  trigger_norm: string; // normalized (diacritic-stripped, lowercased) for matching
  info: string; // extra knowledge fed to the brain for this campaign's leads
  status: "active" | "paused" | "ended";
  ends_at: number | null; // epoch seconds; null = no end date
  /** Meta ad id(s), comma/whitespace-separated: leads whose referral.source_id matches auto-attach (ad_id > phrase). */
  ad_id: string | null;
  /** pre-written instant welcome; property may be ABSENT at runtime pre-migration (SELECT *) — consumers must `?? null`. */
  first_reply: string | null;
  /** comma-separated ad-creative keyword phrases matched (normalized, whole-phrase) against referral headline+body; property may be ABSENT pre-migration — consumers must `?? null`. */
  ad_keywords: string | null;
  created_at: number;
  updated_at: number;
}

// ---- Airtable rules engine ----

/** Program bucket a rule can target (mirrors cron/nudge-copy classifyProgram). */
export type RuleProgram = "adults" | "kids" | "baby";

/**
 * What makes a rule fire. v1 triggers:
 * - campaign: the lead is tagged with campaigns.id === campaignId
 * - program:  the lead classifies as this program (adults|kids|baby)
 * - always:   every synced lead
 */
export type RuleTrigger =
  | { type: "campaign"; campaignId: number }
  | { type: "program"; program: RuleProgram }
  | { type: "always" };

/**
 * A single Airtable field mutation. `set` overwrites, `add` unions into a
 * multi-select (read-modify-write), `clear` empties the field.
 */
export type RuleAction =
  | { op: "set"; field: string; value: string }
  | { op: "add"; field: string; value: string }
  | { op: "clear"; field: string };

/** Row of the `airtable_rules` table. trigger_json/actions_json are JSON blobs. */
export interface AirtableRule {
  id: number;
  name: string;
  trigger_json: string; // JSON RuleTrigger
  actions_json: string; // JSON RuleAction[]
  enabled: number; // 0 | 1
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

// out_human = staff reply sent from the admin dashboard inbox (meta.by = username);
// out_human_echo = legacy coexistence echo (human replied from the WA Business app).
export type MessageDirection = "in" | "out_bot" | "out_human_echo" | "out_human";

/** Row of the `messages` table. */
export interface StoredMessage {
  wamid: string;
  phone: string;
  direction: MessageDirection;
  body: string;
  ts: number; // epoch seconds
  meta: string | null; // JSON
}

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "edited"
  | "taken_over"
  | "expired"
  | "discarded"
  | "superseded"
  /**
   * Best-bet timeout (owner directive 2026-08-25): nobody reviewed the draft
   * within an hour and the model was at least 25% sure, so the bot sent it
   * itself. Additive TEXT value — no D1 migration; every renderer/filter must
   * treat an unknown status as "just show it", never crash.
   */
  | "auto_sent";

export type Confidence = "high" | "low";

/** Row of the `pending_approvals` table. */
export interface PendingApproval {
  id: number;
  phone: string;
  draft: string;
  context: string | null;
  confidence: Confidence;
  slack_ts: string | null;
  status: ApprovalStatus;
  holding_sent: number; // 0 | 1
  created_at: number;
  resolved_at: number | null;
  final_text: string | null;
}

export type FollowupKind =
  | "trial_confirm"
  | "day_before"
  | "same_day"
  /** The entrance clip for a lead who has not confirmed on the day-of reminder
   *  (services/directions-video.ts). Armed with the booking. */
  | "directions_video"
  /** The second ask (src/cron/second-ask.ts): ONE "¿sigues en pie?" per trial
   *  when the class reminder got no answer. Armed with the reminders. */
  | "reconfirm"
  /** No message: a class the lead called off in advance and did not rebook has
   *  its Airtable trial date cleared (services/trial-cancel-crm.ts). */
  | "cancel_crm"
  | "attendance_check"
  | "no_show_1"
  | "reengage_7d"
  /** Second no-show touch, ~3 days after the missed trial (src/cron/post-trial.ts).
   *  The first one goes out the moment Airtable is marked "No asistió". */
  | "no_show_d3"
  /** Post-trial sequence for a lead who CAME and did not sign up: same evening,
   *  +2 days, +5 days (src/cron/post-trial.ts). Armed by the result watcher when
   *  `Resultado Clase Prueba` says "Asistió". */
  | "post_trial_d0"
  | "post_trial_d2"
  | "post_trial_d5"
  /** v2 attended chain (2026-10-11): +3 / +6 days at 11:00 (d2/d5 legacy). */
  | "post_trial_d3"
  | "post_trial_d6"
  /** v2 no-show chain: class start + 2 h (armed with the booking, sends only
   *  while Resultado is empty / "No asistió"), then +2 / +7 days at 11:00. */
  | "no_show_hoy"
  | "no_show_d2"
  | "no_show_d7"
  /** The Slack "asistió y no se inscribió" card, held until ~30 min after the
   *  class ends so the front desk can close in person first (src/cron/post-trial.ts). */
  | "post_trial_card"
  | "nudge_1h"
  | "nudge_6h"
  | "nudge_8h"
  | "nudge_d2"
  | "nudge_d3"
  | "nudge_d4"
  | "nudge_d5"
  | "nudge_d7"
  /** ONE message on the date the lead gave us ("hasta enero", "la próxima
   *  semana"): free-form in the window, the comeback template outside it
   *  (src/cron/comeback.ts). Armed on the lead's own dated deferral. */
  | "comeback"
  /** Paid-course follow-ups (src/services/course.ts, cron/course-followups.ts):
   *  the day after the lead's last message, and the eve of the early-price
   *  deadline. Free-form only — a closed window cancels, never a template. */
  | "course_same_day"
  | "course_next_day"
  | "course_early_price"
  | "course_last_call"
  /** The WhatsApp confirmation to the parent after the course page's paid
   *  signal (cron/course-followups.ts processCoursePaidConfirm). One per payment:
   *  airtable_record_id = 'pay:<paymentId>', note = JSON {paymentId, courseKey,
   *  option?, children?}. Not a chasing kind (declines / hand-offs / the
   *  `course_paid` stop leave it alone); kv switch `course_paid_confirm`. */
  | "course_paid_confirm"
  /** Owner-approved template blast row (src/services/blast.ts BlastPayload in
   *  note; airtable_record_id = 'blast:<runId>' so UNIQUE(phone,kind,record)
   *  dedupes per run). Drained by src/cron/blasts.ts, NOT by runDueFollowups. */
  | "blast"
  /** Staff-composed reply queued from the dashboard composer ("send later").
   *  note = JSON {text, by}; airtable_record_id = 'later:<client token>' so the
   *  UNIQUE(phone, kind, airtable_record_id) index dedupes per submit instead of
   *  capping the lead at one queued message. */
  | "staff_later"
  /** New-student kit ~90 s after "Se inscribió": check-in QR image + responsiva
   *  link (src/cron/student-kit.ts). note = retry state ("alumno:N;tpl:N;…");
   *  airtable_record_id = the Leads record. */
  | "student_kit"
  /** "¿Cómo nos encontraste?" a few minutes after a booking confirmation, for
   *  leads with no ad / Google click / campaign (src/services/origin-question.ts).
   *  note = "defers:N" while the conversation is still live. */
  | "origin_ask"
  | "custom";

/** `paused` is used by blast rows only (docs/blasts.md); `failed` by blast and
 *  student_kit rows (gave up after its retries, one Slack note posted). */
export type FollowupStatus =
  | "scheduled"
  /** Claimed by a cron tick that is mid-send (cron/followups.ts). Transient:
   *  the tick re-arms it to 'scheduled' or marks it sent/cancelled. */
  | "sending"
  | "sent"
  | "cancelled"
  | "skipped_optout"
  | "paused"
  | "failed";

/** Row of the `followups` table. */
export interface Followup {
  id: number;
  phone: string;
  kind: FollowupKind;
  due_at: number; // epoch seconds
  status: FollowupStatus;
  airtable_record_id: string | null;
  note: string | null;
  created_at: number;
}

/** Everything the brain needs for one turn. Assembled by the inbound pipeline. */
export interface ConvoContext {
  phone: string;
  /** Conversation channel ("wa" default). IG/FB lets the brain avoid saying
   *  "te escribimos por WhatsApp" to an Instagram lead. */
  channel?: "wa" | "ig" | "fb";
  contact: Contact;
  history: StoredMessage[]; // oldest → newest, already capped
  nowCdmx: string; // ISO 8601 in America/Mexico_City
  weekday: string; // e.g. "lunes" / "Monday" — lets the model resolve relative dates
  windowOpen: boolean; // true if within the 24h customer-service window
  trainingWheels: boolean; // true ⇒ every reply routes through approval
  campaign?: { name: string; info: string }; // present when the lead arrived via a campaign
  /** Parsed contacts.ad_ref — the Meta ad the lead clicked, when known. Lets the
   *  brain infer program/audience even when the ad isn't mapped to a campaign. */
  adRef?: { headline: string | null; body: string | null; sourceId: string | null };
  /**
   * The campaign's canned welcome that was JUST delivered this same turn, when
   * the first-reply gate fell through because the lead's opening message
   * carried a real question (pipeline/inbound.ts §5c). The lead is already
   * reading that text, so this turn's reply must only add what the welcome
   * left out — and may be dropped entirely via the no-reply sentinel.
   * Absent on every ordinary turn.
   */
  justSentWelcome?: string;
  /**
   * A recent REAL booking for this phone (kv `booking_recorded:<phone>`,
   * younger than 72h), when one exists. Backs booking-claim language in the
   * reply: with this present, guardUnbackedBookingClaim lets "nos vemos
   * mañana"-style acks through instead of demoting them to low drafts.
   */
  recordedBooking?: { ts: number; trialDate?: string; trialTime?: string };
  /**
   * Set ONLY by the outage redrive (src/cron/redrive.ts): the lead's last
   * message sat unanswered for hours because of a failure on OUR side. The
   * prompt then asks for a short apology, relative-time care ("mañana" meant
   * the day after they WROTE) and no booking without re-confirming the slot.
   */
  staleReply?: { waitedHours: number; lastInboundCdmx: string };
  /** The lead tapped/wrote "Necesito reagendar" after a trial reminder (WP3). */
  reschedule?: boolean;
  /** The lead called off a booked trial in chat (pipeline/lead-cancel.ts):
   *  its reminders were cancelled; the prompt asks to offer a new date. */
  leadCancel?: "cancel" | "reschedule";
  /** The lead just answered "¿cómo nos encontraste?" (services/origin-question.ts):
   *  already recorded → <origen> hint, thank briefly, never ask again.
   *  canal null = they named a source we couldn't place (e.g. "Instagram"). */
  originAnswer?: { canal: string | null };
  /**
   * Set ONLY by the AI-written day-1 follow-up (src/cron/ai-followup.ts): the
   * complete `<seguimiento>` instruction block, appended LAST to the per-turn
   * context. The cached system blocks stay byte-identical to a normal turn.
   */
  followupInstruction?: string;
  /**
   * Set ONLY by respond()'s one corrective call (brain/booking-retry.ts): the
   * first pass claimed a booking without calling book_trial. The
   * `<reintento_agendado>` block rides at the end of the per-turn context; the
   * cached system blocks, tools and thinking config stay byte-identical.
   */
  bookingRetryInstruction?: string;
  /**
   * Lead stage (attended a trial and not enrolled?) + the live promo sections
   * with their audience, loaded per turn (services/lead-stage.ts
   * loadOfferContext). Drives the per-turn promo / "already came" lines
   * (brain/prompt.ts offerLines). Absent ⇒ no such lines.
   */
  offer?: import("./services/promo-eligibility.js").OfferContext;
  /**
   * Set ONLY by respond()'s claims-check corrective call (brain/schedule-claims.ts):
   * the reply stated classes the grid contradicts. `<revision_horarios>` rides
   * at the end of the per-turn context; system blocks, tools and thinking stay
   * byte-identical.
   */
  claimsCheckInstruction?: string;
  /**
   * Kill switches of the "what we believe follows the chat" package
   * (services/chat-truth.ts, kv `profile_follows_chat` / `price_reask_line` /
   * `moved_booking_retry`; missing key = ON, "0" = off). Loaded once per turn
   * in buildBrainContext. Absent ⇒ every switch ON.
   */
  chatTruth?: ChatTruthSwitches;
  /**
   * Kill switches of the slot-offer flow (services/reply-switches.ts, kv
   * `ctx_slots_fit_lead` / `schedule_image_enabled`; missing = ON, "0" = off).
   * Loaded once per turn in buildBrainContext. Absent ⇒ both ON.
   */
  replySwitches?: ReplySwitches;
  /**
   * Residency gate (services/residency.ts, kv `residency_gate`; missing = ON,
   * "0" = off): the free trial is for Mexico City residents. false ⇒ no
   * residency line in <context> and book_trial never asks. Absent ⇒ ON.
   */
  residencyGate?: boolean;
  /** Paid-course block (services/course.ts, kv `course_followups`; missing = ON):
   *  a parent from a course campaign is told to sell the course, never a free
   *  trial or adult class unless they ask. false ⇒ no block. */
  courseGate?: boolean;
  /** The site's paid signal for this phone (services/course.ts, kv
   *  `course_paid:<key>:<phone>`; [] / absent when the `course_paid_signal`
   *  switch is off). Non-empty ⇒ the <curso> block says the family already
   *  paid: logistics only, never sell or ask for a payment again. */
  coursePaid?: readonly CoursePaidMarker[];
  /** Free day for course leads (services/course.ts, kv `course_free_day`;
   *  missing kv = ON, set by inbound.ts buildBrainContext). ABSENT here = OFF:
   *  a context built elsewhere keeps the pre-free-day behavior. */
  courseFreeDay?: boolean;
  /** "Trial first" for course leads while the free day is bookable
   *  (services/course.ts courseTrialFirstMode, kv `course_trial_first`; missing
   *  kv = ON, set by inbound.ts buildBrainContext). ABSENT here = OFF. Only has
   *  effect with courseFreeDay on. */
  courseTrialFirst?: boolean;
  /** Presale for course leads (services/course.ts coursePresalePhase, kv
   *  `course_presale`; missing kv = ON, set by inbound.ts buildBrainContext).
   *  ABSENT here = OFF. */
  coursePresale?: boolean;
  /** Children paid on the course page since the presale started (kv
   *  `course_presale_sold:<key>`, services/course.ts presaleSeatsLeft). Absent = 0. */
  coursePresaleSold?: number;
  /**
   * Kill switches of the booking-quality release (services/booking-quality.ts,
   * 2026-12-15; kv missing = ON, "0" = off). Loaded once per turn in
   * buildBrainContext. ABSENT here = every one OFF: a context built elsewhere
   * (older tests, the sandbox) keeps the earlier behaviour.
   */
  bookingQuality?: BookingQualitySwitches;
}

/** See ConvoContext.bookingQuality. */
export interface BookingQualitySwitches {
  /** book_trial waits until a cold ad lead has read the address + zone line. */
  locationCheck: boolean;
  /** A quick-reply tap on a template never books by itself. */
  blastTapConfirm: boolean;
  /** The booking confirmation carries how to get in + the questionnaire step. */
  confirmExtras: boolean;
  /** Arrival / access questions on the trial day get the fixed directions at once. */
  arrivalHelp: boolean;
  /** A holiday-course question outside the course campaign gets the course's facts. */
  courseAsk: boolean;
}

/** See ConvoContext.replySwitches. */
export interface ReplySwitches {
  /** The <context> hour list is filtered by what the lead said + a "next 3" line. */
  slotsFitLead: boolean;
  /** send_reply.attach_schedule sends the schedule image after the text. */
  scheduleImage: boolean;
}

/** See ConvoContext.chatTruth. */
export interface ChatTruthSwitches {
  /** send_reply.class_for + the adult backstop + declined-day revival persist. */
  profile: boolean;
  /** The second-price-ask <context> line. */
  priceReask: boolean;
  /** "Your class is moved" claims vs the recorded booking: guard + one retry. */
  movedBooking: boolean;
}

/** Input to AirtablePort.bookTrial (also emitted inside a 'book' BrainResult). */
export interface BookTrialInput {
  name: string;
  discipline: string;
  audience: Audience;
  trialDate: string; // YYYY-MM-DD (America/Mexico_City)
  trialTime: string; // HH:mm 24h (America/Mexico_City)
  phone: string;
  /** "headline (id)" string from the contact's ad_ref, when the lead came via an ad. */
  ad?: string;
  /** Child's name for kid/baby bookings (`name` stays the parent/contact). */
  childName?: string;
  /**
   * The name WE wrote to the CRM earlier (the WhatsApp push name, i.e. the
   * contact's current `name`). A stored Airtable name equal to it is ours to
   * overwrite with `name` — the lead just told us their real one. A name a
   * human typed in Airtable never matches and is kept. Absent ⇒ fill-if-empty.
   */
  replaceName?: string | null;
  /** Age band of the person booked (book_trial child_age / stored qualification). Drives Airtable Programa. */
  program?: ProgramBand;
  /** Child age in months when known (persisted into qualification at booking). */
  childAgeMonths?: number;
  /** The lead does NOT live in Mexico City: a paid drop-in, not a free trial
   *  (services/residency.ts). Tags the Airtable row and the Slack FYI. */
  visitor?: boolean;
  /** The lead confirmed they live in Mexico City (persisted into qualification). */
  resident?: boolean;
  /** A course-track lead's free day (services/course.ts): the course's name.
   *  The Slack FYI tells the front desk to offer the course after class. */
  course?: string;
}

/**
 * A book_trial attempt that did NOT produce an Airtable record. Emitted by the
 * brain's tool loop so the failure is visible outside the model conversation
 * (Slack note + structured log) — before this, a rejected slot or an Airtable
 * throw only ever existed as a tool_result string inside the loop.
 */
export interface BookingFailureEvent {
  phone: string;
  /** invalid_slot = validateSlot rejected it; airtable_error = bookTrial threw. */
  kind: "invalid_slot" | "airtable_error";
  /** What the model asked to book (post-normalization). */
  requested: BookTrialInput;
  /** validateSlot's corrective reason, or the Airtable error message. */
  reason: string;
  /** Same-day alternatives from validateSlot, when it offered any. */
  alternatives?: string[];
}

/** Side-effect sink for BookingFailureEvent (Slack + logs). Never throws into
 *  the tool loop — the brain wraps every call. */
export type BookingFailureNotifier = (ev: BookingFailureEvent) => Promise<void>;

/** A custom follow-up the model asked to schedule (set_followup tool). The
 *  pipeline persists this as a `kind:'custom'` followup row. */
export interface FollowupRequest {
  hoursFromNow: number;
  note: string;
}

/**
 * Discriminated union returned by the brain, mirroring the model tools in the
 * spec (send_reply / book_trial / escalate_to_human / set_followup).
 *
 * `followup` rides on send/draft results: the brain acknowledges set_followup so
 * the model still ends with send_reply, and the pipeline persists the request.
 */
export type BrainResult =
  | {
      action: "send";
      message: string;
      language: Language;
      confidence: Confidence;
      /**
       * The model's own 0–100 read of "is this answer correct and complete"
       * (send_reply.sureness). `confidence` is DERIVED from it (>=75 ⇒ high).
       * Absent on legacy/synthesized results — every consumer must have a
       * fallback. ≥75 auto-sends; 25–74 waits for a human up to an hour and
       * then sends anyway; <25 never auto-sends.
       */
      sureness?: number;
      followup?: FollowupRequest;
      /** False when the lead was just closing (thanks/ok) — nobody is waiting. */
      awaitingReply?: boolean;
      /** send_reply.lead_name: the real name the lead gave this turn (no booking). */
      leadName?: string;
      /** send_reply child_name / child_age_years / preferred_days / declined_days (WP1). */
      qualUpdate?: QualUpdate;
      /** send_reply.lead_declined: objection / decline → the chase stops (pipeline/decline.ts). */
      leadDeclined?: true;
      /** send_reply.lead_interested: renewed interest after an objection → may re-open it. */
      leadInterested?: true;
      /** send_reply.attach_schedule: send the schedule image right after the text (services/schedule-image.ts). */
      attachSchedule?: true;
    }
  | {
      action: "draft";
      message: string;
      language: Language;
      confidence: Confidence;
      /** See the 'send' member: model's 0–100 self-report, may be absent. */
      sureness?: number;
      reason?: string;
      followup?: FollowupRequest;
      /** False when the lead was just closing (thanks/ok) — nobody is waiting. */
      awaitingReply?: boolean;
      /** send_reply.lead_name: the real name the lead gave this turn (no booking). */
      leadName?: string;
      /** See the send member. */
      qualUpdate?: QualUpdate;
      leadDeclined?: true;
      leadInterested?: true;
      /** See the send member. */
      attachSchedule?: true;
    }
  | { action: "escalate"; reason: string; summary: string }
  | ({
      action: "book";
      followupMessage: string;
      /** Airtable record id from bookTrial — keys the anti-no-show sequence. */
      recordId: string;
      /**
       * EVERY booking the model made this turn, in call order (slice 5:
       * family/group bookings — "mi hijo y yo" — are one book_trial call per
       * person). The flat BookTrialInput fields + `recordId` above mirror
       * bookings[0] for back-compat (Slack cards, the sandbox, chat-local);
       * `followupMessage` is the LAST call's, because that is where the model
       * writes the closing text covering everyone.
       */
      bookings: (BookTrialInput & { recordId: string })[];
      /** The closing send_reply's sureness (0–100), when it had one. */
      replySureness?: number;
      /** The closing send_reply's escalation_reason, when it had one. */
      replyReason?: string;
      /** True when the turn ended without send_reply (max iterations). */
      replyMissing?: boolean;
      /** guardUnverifiedSlotClaim's warning on the confirmation text, if any. */
      confirmationWarning?: string;
    } & BookTrialInput);

// ---- Ports (stable interfaces B/C/D implement against) ----

/** What the brain wrote for an AI follow-up: plain text, or why it could not. */
export type FollowupWrite = { ok: true; text: string } | { ok: false; reason: string };

export interface BrainPort {
  respond(ctx: ConvoContext): Promise<BrainResult>;
  /**
   * One brain call for a day-1 follow-up (ctx.followupInstruction set): text
   * only — no booking, no escalation, no follow-up row, no side effects.
   * Optional so the many test fakes stay one-liners; absent ⇒ fixed copy.
   */
  writeFollowup?(ctx: ConvoContext, opts?: { timeoutMs?: number }): Promise<FollowupWrite>;
}

/** Payload of the "the bot answered on its own" card (gated auto-send lane). */
export interface AutoSentFyi {
  phone: string;
  name: string | null;
  text: string;
  /** Auto-sends today INCLUDING this one. */
  dailyCount: number;
  /** Model's 0–100 sureness for the reply that went out (when it reported one). */
  sureness?: number;
}

/** postNote / postAlert options: ops_log kind + level + structured meta. */
export interface NoteOpts {
  kind?: string;
  level?: import("./services/ops-log.js").OpsLevel;
  meta?: Record<string, unknown>;
}

export interface SlackPort {
  /** Posts a draft-approval card; returns the Slack message ts. */
  postDraft(
    a: PendingApproval & { contextText: string; sureness?: number },
  ): Promise<string>;
  /** Mechanical note → D1 ops_log, not Slack (level "critical" also posts one
   *  line to #evan-alerts). Never throws. services/slack.ts postNote. */
  postNote(text: string, opts?: NoteOpts): Promise<void>;
  /** Needs Evan → #evan-alerts. Optional for one-line fakes (alertNote() falls back). */
  postAlert?(text: string, opts?: Omit<NoteOpts, "level">): Promise<void>;
  /** Plain note to the TASK channel (#wa-leads): a human must do something.
   *  Optional so one-line test fakes stay one-liners; callers fall back to postNote. */
  postTaskNote?(text: string): Promise<void>;
  /** One open escalation task per phone (updates instead of a new <!here>); optional, falls back to postTaskNote. */
  postEscalationTask?(phone: string, approvalId: number, text: string): Promise<void>;
  /** 🤝 card when a reply that promises a person will write REACHED the lead (services/slack.ts postPromiseTask). Optional; never throws. */
  postPromiseTask?(phone: string, promise: string, leadSaid: string): Promise<void>;
  /** FYI card posted whenever book_trial fires (spec: always ALSO to Slack). */
  postBookingFyi(booking: BookTrialInput): Promise<void>;
  /** FYI card for a reply the gated auto-send lane sent without approval. */
  postAutoSentFyi(fyi: AutoSentFyi): Promise<void>;
  /** Swaps a stale pending card to "reemplazada por #newId" (new draft covers it). */
  /** newId null = superseded by a direct send/booking, not by a newer card. */
  markSuperseded(a: PendingApproval, newId: number | null): Promise<void>;
}

export interface AirtablePort {
  /** Creates a trial record (Source=WhatsApp); returns the Airtable record id. */
  bookTrial(input: BookTrialInput): Promise<string>;
}

/** Ports bundle injected into the inbound pipeline. */
export interface Ports {
  brain: BrainPort;
  slack: SlackPort;
  airtable: AirtablePort;
}
