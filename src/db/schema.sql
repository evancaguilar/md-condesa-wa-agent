-- D1 schema for the MD Condesa WhatsApp agent. Idempotent.

CREATE TABLE IF NOT EXISTS contacts(
  phone TEXT PRIMARY KEY,            -- WA: digits only (5215512345678); IG/FB DMs: namespaced id "ig:<IGSID>" / "fb:<PSID>" (see src/services/channel.ts)
  name TEXT, lang TEXT DEFAULT 'es',
  status TEXT DEFAULT 'lead',        -- lead|student|opted_out
  qualification TEXT,                -- JSON {discipline, audience:'kid'|'adult', goal, name}
  human_override_until INTEGER,      -- epoch seconds; bot silent until then
  last_inbound_at INTEGER,           -- drives 24h-window logic
  campaign_id INTEGER,               -- campaigns.id the lead arrived through (nullable)
  ad_ref TEXT,                       -- JSON click-to-WhatsApp referral {sourceId,headline,body,sourceUrl,ctwaClid}
  airtable_lead_id TEXT,             -- Airtable Leads record id once synced (nullable)
  created_at INTEGER, updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS messages(
  wamid TEXT PRIMARY KEY,            -- INSERT OR IGNORE = webhook-retry dedupe; WA wamid.* or IG/FB mid (m_* / aWd*)
  phone TEXT, direction TEXT,        -- in|out_bot|out_human_echo
  body TEXT, ts INTEGER, meta TEXT
);

CREATE TABLE IF NOT EXISTS pending_approvals(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT, draft TEXT, context TEXT,
  confidence TEXT, slack_ts TEXT,
  status TEXT DEFAULT 'pending',     -- pending|approved|edited|taken_over|expired|discarded
  holding_sent INTEGER DEFAULT 0,
  created_at INTEGER, resolved_at INTEGER, final_text TEXT
);

CREATE TABLE IF NOT EXISTS followups(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT, kind TEXT,             -- trial_confirm|day_before|same_day|attendance_check|no_show_1|no_show_d3|reengage_7d|post_trial_d0|post_trial_d2|post_trial_d5|nudge_1h|nudge_6h|nudge_8h|nudge_d2|nudge_d3|nudge_d4|nudge_d5|nudge_d7|course_same_day|course_next_day|course_early_price|course_last_call|course_paid_confirm|student_kit|custom
                                     -- NOTE: `kind` has no CHECK constraint, so new kinds (2026-09-21: no_show_d3, post_trial_*) need NO migration.
  due_at INTEGER, status TEXT DEFAULT 'scheduled', -- scheduled|sent|cancelled|skipped_optout | blast rows also: paused|failed (docs/blasts.md)
  airtable_record_id TEXT, note TEXT, created_at INTEGER,
  UNIQUE(phone, kind, airtable_record_id)
);

CREATE TABLE IF NOT EXISTS outbound_wamids(wamid TEXT PRIMARY KEY, ts INTEGER);

CREATE TABLE IF NOT EXISTS edits(id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT, draft TEXT, final TEXT, ts INTEGER);

CREATE TABLE IF NOT EXISTS usage_log(day TEXT PRIMARY KEY, input_tokens INTEGER DEFAULT 0, cached_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0);

CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT);  -- bot_enabled flag, airtable sync cursor, budget alert marks, training_wheels override, admin login rate-limit
-- Marketing metrics (docs/marketing-metrics.md) keys: ad_spend_mark, ad_spend_last_ok,
-- ad_spend_last_error, ad_spend_currency, ad_spend_backfill_cursor, ad_spend_backfill_done,
-- metrics_brief_mark, metrics_link_last_ok, metrics_link_error, metrics_link_note:<day>.

-- ---- Admin dashboard: KB overlay, revision audit log, and campaigns ----

CREATE TABLE IF NOT EXISTS kb_sections(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_revisions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  section_id INTEGER,
  action TEXT NOT NULL,              -- create|update|delete|revert
  title TEXT NOT NULL,
  content TEXT,                      -- after (NULL on delete)
  prev_content TEXT,                 -- before (NULL on create)
  reason TEXT, source TEXT NOT NULL DEFAULT 'manual',  -- manual|chat
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS campaigns(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  trigger_phrase TEXT NOT NULL,
  trigger_norm TEXT NOT NULL,
  info TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',  -- active|paused|ended
  ends_at INTEGER,
  ad_id TEXT,                             -- Meta ad id(s), comma-separated; referral.source_id match auto-attaches (ad_id > phrase)
  first_reply TEXT,  -- pre-written instant welcome sent on a new ad lead's first message (no brain, no approval); NULL = off
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_campaigns_trigger ON campaigns(trigger_norm);

-- ---- Airtable rules engine (dashboard-defined lead-sync automations) ----
-- NOTE: production is a live DB — Evan pastes the migration in the D1 console
-- (docs/airtable-rules-plan.md §Migration); this mirror is for fresh installs.

CREATE TABLE IF NOT EXISTS airtable_rules(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  trigger_json TEXT NOT NULL,             -- JSON RuleTrigger {type:campaign|program|always,...}
  actions_json TEXT NOT NULL,             -- JSON RuleAction[] [{op:set|add|clear,field,value?}]
  enabled INTEGER NOT NULL DEFAULT 1,
  last_error TEXT,                        -- last Airtable apply error (amber chip); NULL when healthy
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

-- ---- Dashboard inbox v1 (staff accounts + live Chats; 2026-08-03) ----
-- Prod migration (Evan pastes in D1 console): the CREATEs + index + ALTER below.
-- The ALTER errors with "duplicate column" on rerun — harmless, ignore it.
-- Code fail-softs pre-migration (getAdminUserSoft / setAssignedToSoft).

CREATE TABLE IF NOT EXISTS admin_users(
  username TEXT PRIMARY KEY,            -- lowercase /^[a-z0-9_-]{1,32}$/
  display_name TEXT NOT NULL,
  pass_salt TEXT NOT NULL,              -- 16 random bytes hex
  pass_hash TEXT NOT NULL,              -- PBKDF2-SHA256(pw, salt, 100000) hex
  role TEXT NOT NULL DEFAULT 'staff',   -- 'owner' | 'staff'
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_phone_ts ON messages(phone, ts);

ALTER TABLE contacts ADD COLUMN assigned_to TEXT;  -- staff username owning the convo (nullable)

-- ---- Campaign ad-keyword matching (2026-08-04) ----
-- Prod migration (Evan pastes in D1 console): the ALTER below.
-- Rerun errors "duplicate column" — harmless, ignore it. Code fail-softs
-- pre-migration (setCampaignAdKeywordsSoft writes; reads use `?? null`).

ALTER TABLE campaigns ADD COLUMN ad_keywords TEXT;  -- comma-separated keyword PHRASES matched (normalized, whole-phrase) against the ad creative headline+body; NULL = keyword tier off for this campaign

-- ---- Shared (team-wide) read/unread for the Chats inbox (2026-08-04) ----
-- Prod migration (Evan pastes in D1 console): the ALTER below.
-- Rerun errors "duplicate column" — harmless, ignore it. Code fail-softs
-- pre-migration (setReadAtSoft writes; listConversations drops the column
-- and the dashboard falls back to its per-browser localStorage read map).

ALTER TABLE contacts ADD COLUMN read_at INTEGER;  -- unix seconds the team last marked the convo read; 0 = explicitly marked unread, NULL = never read from the panel

-- ---- Approvals history endpoint (2026-08-25) ----
-- Prod migration (Evan pastes in D1 console): the CREATE INDEX below.
-- Pure speed-up for /admin/api/approvals/history, whose window filter scans
-- pending_approvals by created_at. The endpoint works without it (full scan),
-- so there is nothing to fail-soft in code.

CREATE INDEX IF NOT EXISTS idx_pending_approvals_created ON pending_approvals(created_at);

-- ---- Rows-read budget indexes (2026-09-11, after the D1 free-tier incident) ----
-- Applied FROM THE WORKER (src/db/indexes.ts, kv guard `migr_idx_2026_09_11`,
-- first cron tick or first inbox load after deploy) — nothing for Evan to paste.
-- Mirrored here for fresh installs; all additive + idempotent.

CREATE INDEX IF NOT EXISTS idx_pending_approvals_phone ON pending_approvals(phone);
CREATE INDEX IF NOT EXISTS idx_pending_approvals_status ON pending_approvals(status);
CREATE INDEX IF NOT EXISTS idx_followups_status_due ON followups(status, due_at);
CREATE INDEX IF NOT EXISTS idx_messages_direction_ts ON messages(direction, ts);
CREATE INDEX IF NOT EXISTS idx_followups_kind_status_due ON followups(kind, status, due_at);  -- blast drain / runs counts (2026-09-16, kv guard migr_idx_2026_09_16)
CREATE INDEX IF NOT EXISTS idx_contacts_updated ON contacts(updated_at);
CREATE INDEX IF NOT EXISTS idx_messages_phone_ts ON messages(phone, ts);  -- ALSO worker-applied since 2026-09-17 (kv guard migr_idx_2026_09_17): the console migration above was never run in prod
CREATE INDEX IF NOT EXISTS idx_contacts_last10 ON contacts(substr(phone,-10));  -- worker-applied (kv guard migr_idx_2026_10_19): dashboard deep-link resolve
CREATE INDEX IF NOT EXISTS idx_contacts_created ON contacts(created_at);  -- worker-applied (kv guard migr_idx_2026_11_03): nudge catch-up scan

-- ---- ops_log: the bot's own log, replaces the #bot-ops Slack channel (2026-10-22) ----
-- Prod migration (Evan pastes in D1 console): the CREATE TABLE + 3 indexes below.
-- Code fail-softs pre-migration (services/ops-log.ts: writes fall back to
-- console, the Logs tab shows "migración pendiente"). The indexes are ALSO
-- created from the worker by the daily prune (pruneOpsLog), so a skipped paste
-- can't turn the Logs tab into a full scan. Rows > 30 days are pruned daily.

CREATE TABLE IF NOT EXISTS ops_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,        -- unix seconds
  level TEXT NOT NULL,        -- debug | info | warn | error | critical (critical also posts one line to #evan-alerts)
  kind TEXT NOT NULL,         -- subsystem: template, blast, booking, metrics, audit, infra, … (OPS_KINDS)
  message TEXT NOT NULL,      -- the text that used to go to #bot-ops
  meta TEXT                   -- JSON, optional
);
CREATE INDEX IF NOT EXISTS idx_ops_log_ts ON ops_log(ts);
CREATE INDEX IF NOT EXISTS idx_ops_log_kind_ts ON ops_log(kind, ts);
CREATE INDEX IF NOT EXISTS idx_ops_log_level_ts ON ops_log(level, ts);

-- ---- lead_interest: interest level per lead and offer (2026-12-10) ----
-- Prod migration (Evan pastes in the D1 console): the CREATE TABLE + index below.
-- Code fails soft before it (services/lead-interest-db.ts: no rows written,
-- no chips, the API answers ready:false). One row per (phone, offer). The level
-- (bajo < medio < alto < pago) follows the chat, up and down; peak_level keeps
-- the highest ever reached; manual = 1 when a person set it in the panel (the
-- bot then leaves it alone). offer_key = evento:<key> | curso:<key> |
-- camp:<campaign id>.

CREATE TABLE IF NOT EXISTS lead_interest(
  phone TEXT NOT NULL,
  offer_key TEXT NOT NULL,
  offer_label TEXT NOT NULL,
  level TEXT NOT NULL,          -- bajo | medio | alto | pago
  peak_level TEXT,              -- highest level ever reached
  manual INTEGER NOT NULL DEFAULT 0,  -- 1 = set by a person in the panel
  set_by TEXT,                  -- panel user, when manual
  reasons TEXT,                 -- JSON array of short Spanish reasons
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (phone, offer_key)
);
CREATE INDEX IF NOT EXISTS idx_lead_interest_offer ON lead_interest(offer_key, level, updated_at);

-- ---- contact_tags: tags on a contact (2026-12-16) ----
-- Created BY THE WORKER on first use (services/tags-db.ts ensureTags, kv guard
-- migr_contact_tags_2026_12_16); mirrored here for fresh installs. One row per
-- (phone, tag key); tag_key = lowercase, no accents. source = bot | manual;
-- removed = 1 is a tombstone (a person took the bot's tag off: the bot does
-- not put it back).

CREATE TABLE IF NOT EXISTS contact_tags(
  phone TEXT NOT NULL,
  tag_key TEXT NOT NULL,
  tag TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'bot',
  set_by TEXT,
  removed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (phone, tag_key)
);
CREATE INDEX IF NOT EXISTS idx_contact_tags_key ON contact_tags(tag_key, removed, phone);
