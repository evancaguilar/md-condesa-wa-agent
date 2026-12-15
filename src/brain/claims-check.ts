// Claims check, I/O half (2026-12-01): the extractor call and the lead
// context. The truth is decided in schedule-claims.ts (pure); this file only
// (1) asks a small fast model to transcribe the claims of a text, under a hard
// deadline, failing OPEN (null) on timeout / API error / unparseable output,
// and (2) derives the lead's band and stated constraints from what the turn
// already loaded (no extra D1 reads).
//
// checkScheduleText() is the one entry point for ANY outgoing text with a lead
// context — the brain's respond() uses it, and staff-typed / edited drafts can
// use it too (warn before a human sends "Solo trabajamos por la mañana").

import type { Contact, ConvoContext, StoredMessage } from "../types.js";
import { bandFromQualification, type ProgramBand } from "../services/age-band.js";
import { classifyProgram, parseQualification } from "../cron/nudge-copy.js";
import { conversationFacts, daysInText, timeRangesInText } from "../cron/nudge-context.js";
import { cdmxIsoEpoch, dropCourseSessionClaims } from "../services/course.js";
import {
  EXTRACT_SCHEMA,
  EXTRACT_SYSTEM,
  constraintIssues,
  extractUserMessage,
  parseExtractorOutput,
  validateClaims,
  type ClaimIssue,
  type ClaimLeadContext,
  type LeadConstraints,
  type ScheduleClaim,
} from "./schedule-claims.js";

const API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
/** The fastest current Claude model: transcription only, no judgment. */
export const EXTRACT_MODEL = "claude-haiku-5-5";
/** Default hard deadline for the extractor call. */
export const EXTRACT_TIMEOUT_MS = 4_000;
const EXTRACT_MAX_TOKENS = 1_500;
// claude-haiku-5-5 per MTok: input $0.10, output $0.50 (prompts ≤ 100K).
const PRICE_IN = 0.1 / 1_000_000;
const PRICE_OUT = 0.5 / 1_000_000;

export interface ExtractUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export type ExtractResult =
  | { ok: true; claims: ScheduleClaim[]; usage: ExtractUsage; ms: number }
  | { ok: false; reason: "timeout" | "error" | "unparseable"; detail?: string; usage: ExtractUsage; ms: number };

/**
 * ONE extractor call (no retry: the deadline is the budget). Same transport
 * conventions as callAnthropic (raw fetch, x-api-key, anthropic-version), its
 * own small request: no tools, structured JSON output, thinking off at low
 * effort (Haiku 5.5 accepts disabled thinking at effort ≤ high). Never throws.
 */
export async function extractClaims(
  doFetch: typeof fetch,
  apiKey: string,
  text: string,
  nowCdmx: string,
  timeoutMs: number = EXTRACT_TIMEOUT_MS,
): Promise<ExtractResult> {
  const t0 = Date.now();
  const usage: ExtractUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1, timeoutMs));
  try {
    const res = await doFetch(API_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: EXTRACT_MODEL,
        max_tokens: EXTRACT_MAX_TOKENS,
        thinking: { type: "disabled" },
        output_config: { effort: "low", format: { type: "json_schema", schema: EXTRACT_SCHEMA } },
        system: EXTRACT_SYSTEM,
        messages: [{ role: "user", content: extractUserMessage(text, nowCdmx) }],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { ok: false, reason: "error", detail: `HTTP ${res.status}: ${detail.slice(0, 160)}`, usage, ms: Date.now() - t0 };
    }
    const body = (await res.json()) as {
      content?: { type: string; text?: string }[];
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    usage.inputTokens = body.usage?.input_tokens ?? 0;
    usage.outputTokens = body.usage?.output_tokens ?? 0;
    usage.costUsd = usage.inputTokens * PRICE_IN + usage.outputTokens * PRICE_OUT;
    if (body.stop_reason === "refusal" || body.stop_reason === "max_tokens") {
      return { ok: false, reason: "unparseable", detail: body.stop_reason, usage, ms: Date.now() - t0 };
    }
    const raw = (body.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
    const claims = parseExtractorOutput(raw, nowCdmx.slice(0, 10));
    if (!claims) return { ok: false, reason: "unparseable", detail: raw.slice(0, 120), usage, ms: Date.now() - t0 };
    return { ok: true, claims, usage, ms: Date.now() - t0 };
  } catch (err) {
    if (ctrl.signal.aborted) return { ok: false, reason: "timeout", usage, ms: Date.now() - t0 };
    const detail = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 160);
    return { ok: false, reason: "error", detail, usage, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

// ---- lead context ---------------------------------------------------------------

export interface LeadInput {
  nowCdmx: string;
  contact?: Contact | null;
  campaign?: { name: string } | null;
  /** Band/age of a booking made this turn (bookResult): already validated. */
  booked?: { band?: ProgramBand | null; ageMonths?: number | null };
}

/**
 * Pure. Band evidence exactly as guardUnverifiedSlotClaim derives it: the
 * booking's band, else the stored qualification, else the campaign guess.
 */
export function claimLeadContext(input: LeadInput, text: string): ClaimLeadContext {
  const contact = input.contact ?? null;
  const qual = contact ? parseQualification(contact) : null;
  const stated = input.booked?.band ?? (qual ? bandFromQualification(qual) : null);
  const guessed =
    !stated && contact && input.campaign?.name ? classifyProgram(contact, input.campaign.name) : null;
  return {
    todayYmd: input.nowCdmx.slice(0, 10),
    band: stated ?? guessed ?? null,
    bandStated: !!stated,
    ageMonths: input.booked?.ageMonths ?? qual?.child_age_months ?? null,
    ...(/T(\d{2}):(\d{2})/.test(input.nowCdmx)
      ? { nowMin: Number(/T(\d{2})/.exec(input.nowCdmx)![1]) * 60 + Number(/T\d{2}:(\d{2})/.exec(input.nowCdmx)![1]) }
      : {}),
    mentionsAdults: /\badult(?:o|a|os|as)\b/i.test(text),
  };
}

const SOFT_RANGES = ["por la mañana", "por la tarde", "por la noche"]
  .map((s) => timeRangesInText(s)?.[0])
  .filter((r): r is readonly [number, number] => !!r);
const ONLY_RE = /\b(?:solo|sólo|solamente|únicamente|unicamente|nada más|nada mas|nomás|nomas)\b/i;

function clockLabel(min: number): string {
  const h = Math.floor(min / 60) % 24;
  const m = min % 60;
  return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "am" : "pm"}`;
}

const DAY_ES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];

/**
 * Pure. What the lead said about when they can come, from the turn's history,
 * via the nudge path's conversationFacts — keeping only the UNAMBIGUOUS
 * parts: hard hour windows ("después de las 6:30", "salgo a las 8", "mañanas
 * no"; a plain "en la tarde" is a preference and is dropped), declined days
 * and dates, and preferred days only when the lead said "solo …".
 */
export function leadConstraintsFromHistory(history: readonly StoredMessage[], nowCdmx: string): LeadConstraints | null {
  // nowCdmx is Mexico City wall time; without an offset Date.parse reads it in
  // the runtime's zone (UTC on Workers = 6 h behind). CDMX is UTC-6 all year.
  const nowSec = Math.floor(Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(nowCdmx) ? nowCdmx : `${nowCdmx}-06:00`) / 1000);
  if (!Number.isFinite(nowSec) || history.length === 0) return null;
  const facts = conversationFacts(history, nowSec);
  const hard = facts.timeRanges?.some((r) => !SOFT_RANGES.some((s) => s[0] === r[0] && s[1] === r[1]))
    ? facts.timeRanges
    : null;
  // The latest inbound day statement decides preferredWeekdays in conversationFacts.
  let onlyDays = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.direction !== "in") continue;
    if (daysInText(m.body).preferred) {
      onlyDays = ONLY_RE.test(m.body ?? "");
      break;
    }
  }
  const preferred = onlyDays ? facts.preferredWeekdays : null;
  if (!hard && !preferred && facts.declinedWeekdays.length === 0 && facts.excludeDates.length === 0) return null;
  const parts: string[] = [];
  if (hard) {
    parts.push(
      hard
        .map(([a, b]) =>
          b >= 24 * 60 ? `después de las ${clockLabel(a)}` : a <= 0 ? `antes de las ${clockLabel(b)}` : `entre ${clockLabel(a)} y ${clockLabel(b)}`,
        )
        .join(" o "),
    );
  }
  if (preferred) parts.push(`solo ${preferred.map((d) => DAY_ES[d]).join(", ")}`);
  if (facts.declinedWeekdays.length) parts.push(`no ${facts.declinedWeekdays.map((d) => DAY_ES[d]).join(", ")}`);
  if (facts.excludeDates.length) parts.push(`no el ${facts.excludeDates.join(", ")}`);
  return {
    timeRanges: hard,
    preferredWeekdays: preferred,
    declinedWeekdays: facts.declinedWeekdays,
    excludeDates: facts.excludeDates,
    label: `que puede ${parts.join("; ")}`,
  };
}

// ---- one entry point for any outgoing text ------------------------------------------

export interface CheckTextInput extends LeadInput {
  apiKey: string;
  text: string;
  /** The conversation (oldest → newest): enables the lead-constraint check. */
  history?: readonly StoredMessage[];
  /** Off by default here; respond() turns it on behind its own kv switch. */
  checkConstraints?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type CheckTextResult =
  | { ok: true; issues: ClaimIssue[]; claims: ScheduleClaim[]; usage: ExtractUsage; ms: number }
  | { ok: false; reason: "timeout" | "error" | "unparseable"; detail?: string; usage: ExtractUsage; ms: number };

/**
 * Extract + validate ANY outgoing text against the real grid for this lead.
 * `issues` carry the real options in their notes. ok:false = the check could
 * not run (fail open: the caller sends as it would have without it).
 */
export async function checkScheduleText(input: CheckTextInput): Promise<CheckTextResult> {
  const ex = await extractClaims(input.fetchImpl ?? fetch, input.apiKey, input.text, input.nowCdmx, input.timeoutMs);
  if (!ex.ok) return ex;
  return { ok: true, issues: judgeClaims(ex.claims, input), claims: ex.claims, usage: ex.usage, ms: ex.ms };
}

/** Pure. The validation half of checkScheduleText (shared with respond()). */
export function judgeClaims(
  claims: readonly ScheduleClaim[],
  input: LeadInput & { text: string; history?: readonly StoredMessage[]; checkConstraints?: boolean },
): ClaimIssue[] {
  const lead = claimLeadContext(input, input.text);
  // A course lead's reply may name the course's own sessions next to a regular
  // class (the free day, services/course.ts): only the regular part is judged.
  const now = cdmxIsoEpoch(input.nowCdmx);
  const judged = now === null ? claims : dropCourseSessionClaims(claims, input.campaign?.name, now);
  const issues = validateClaims(judged, lead);
  if (input.checkConstraints && input.history?.length) {
    issues.push(...constraintIssues(judged, leadConstraintsFromHistory(input.history, input.nowCdmx), lead));
  }
  return issues;
}

/** Pure. The LeadInput of a brain turn. */
export function leadInputOf(ctx: Pick<ConvoContext, "nowCdmx" | "contact" | "campaign">): LeadInput {
  return { nowCdmx: ctx.nowCdmx, contact: ctx.contact, campaign: ctx.campaign ?? null };
}
