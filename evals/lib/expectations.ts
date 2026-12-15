// Expectations for the replay suite (npm run evals). Each one is a small PURE
// function of (what the brain returned, what the case set up) -> pass/fail with
// a one-line reason. No model calls, no clock, no I/O: the unit tests under
// test/evals-*.test.ts run in `npm test`; only tools/run-evals.mjs talks to the
// model. Spec shapes are documented in docs/evals.md.

import type { BookTrialInput, BrainResult, Contact, ConvoContext, Language } from "../../src/types.js";
import { isNoReplySentinel } from "../../src/brain/prompt.js";
import { factGuardIssues, guardBookingDateClaim, guardUnverifiedSlotClaim } from "../../src/brain/claude.js";
import { parseAllDisciplines, parseAllTimes } from "../../src/services/booking-claims.js";
import { detectLanguage } from "../../src/services/lang-detect.js";

// ---- shapes ---------------------------------------------------------------

export type ResultAction = "send" | "draft" | "book" | "escalate";

/** One tool_use block the model emitted during the turn (raw API input). */
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

/** Everything the runner records about one brain turn. */
export interface EvalOutcome {
  result: BrainResult;
  /** EVERY tool call of the turn (first pass and retry), failed ones included. */
  toolCalls: ToolCall[];
  /** Bookings the (stubbed) Airtable port accepted — nothing is saved anywhere. */
  bookings: BookTrialInput[];
}

/** What the case set up, as the expectations need it. */
export interface EvalEnv {
  /** Compiled knowledge base text (kb/compiled/kb.md). */
  kb: string;
  nowCdmx: string;
  contact: Contact;
  campaign?: ConvoContext["campaign"];
  recordedBooking?: ConvoContext["recordedBooking"];
  /** Text of the lead's last message (what the brain is answering). */
  lastLeadText: string;
  /** Set by evaluate(): this turn booked, so the recorded (older) booking is not what the copy confirms. */
  bookedThisTurn?: boolean;
  /** Overrides SCHEDULE_VALIDATORS (tests only). */
  validators?: readonly ScheduleValidator[];
}

export type ExpectSpec =
  | { type: "reply_matches"; pattern: string; flags?: string; note?: string }
  | { type: "reply_not_matches"; pattern: string; flags?: string; note?: string }
  | { type: "action"; is?: ResultAction; in?: ResultAction[]; note?: string }
  | { type: "tool_called"; name: string; args?: Record<string, string | number | boolean>; note?: string }
  | { type: "tool_not_called"; name: string; args?: Record<string, string | number | boolean>; note?: string }
  | { type: "names_time"; time: string; note?: string }
  | { type: "not_names_time"; time: string; ignoreClausePattern?: string; note?: string }
  | { type: "names_no_time"; note?: string }
  | { type: "weekday_times_after"; time: string; ignoreClausePattern?: string; note?: string }
  | { type: "no_pairing"; discipline: string; time?: string; times?: string[]; skipWeekendClauses?: boolean; note?: string }
  | { type: "schedule_valid"; note?: string }
  | { type: "language"; is: Language; note?: string }
  | { type: "max_length"; chars: number; note?: string }
  | { type: "figures_in_kb"; note?: string }
  | { type: "any_of"; of: ExpectSpec[]; note?: string }
  | { type: "all_of"; of: ExpectSpec[]; note?: string };

export interface Verdict {
  pass: boolean;
  /** Why it failed (or a short "ok" when it passed). */
  detail: string;
}

// ---- reply text -----------------------------------------------------------

/** The text the lead would receive: '' for an escalation or the no-reply sentinel. */
export function replyOf(result: BrainResult): string {
  let text = "";
  if (result.action === "send" || result.action === "draft") text = result.message;
  else if (result.action === "book") text = result.followupMessage;
  return isNoReplySentinel(text) ? "" : text;
}

const WEEKEND_RE = /s[aá]bado|domingo|fin de semana|weekend|saturday|sunday/i;

/** "a.m." / "p.m." would be cut by the sentence split below. */
function protectMeridiem(text: string): string {
  return text.replace(/\b([ap])\.\s?m\./gi, "$1m");
}

/** Reply cut into offer-sized clauses: sentences, lines, " o " alternatives and
 *  "… y a las 10 …" (a second hour of its own). "7 y 8 am" runs stay whole. */
export function clausesOf(text: string): string[] {
  return protectMeridiem(text)
    .split(/[.!?¿¡\n;]+|\s+o\s+|\s+y\s+(?=a\s+las?\b)/i)
    .map((c) => c.trim())
    .filter((c) => c !== "");
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

function compile(pattern: string, flags: string | undefined): RegExp {
  return new RegExp(pattern, flags ?? "i");
}

function ok(detail = "ok"): Verdict {
  return { pass: true, detail };
}
function fail(detail: string): Verdict {
  return { pass: false, detail };
}

// ---- schedule validators (the repo's own deterministic checks) -------------

/** A validator returns the problems it finds in `reply` ([] = clean). */
export type ScheduleValidator = (reply: string, env: EvalEnv) => string[];

function asSend(reply: string): BrainResult {
  return { action: "send", message: reply, language: "es", confidence: "high" };
}

/** guardUnverifiedSlotClaim: impossible hour for the discipline, day+hour pairs,
 *  band/day claims, range claims — the guard production runs on every reply. */
export const slotClaimValidator: ScheduleValidator = (reply, env) => {
  const out = guardUnverifiedSlotClaim(asSend(reply), {
    nowCdmx: env.nowCdmx,
    contact: env.contact,
    ...(env.campaign ? { campaign: env.campaign } : {}),
  });
  return out.action === "draft" && out.reason ? [out.reason] : [];
};

/** factGuardIssues: capacity talk and adult two-class combos the grid lacks. */
export const factGuardValidator: ScheduleValidator = (reply, env) =>
  factGuardIssues(reply, {
    nowCdmx: env.nowCdmx,
    contact: env.contact,
    ...(env.campaign ? { campaign: env.campaign } : {}),
  });

/** guardBookingDateClaim: a booking claim whose date differs from the recorded one. */
export const bookingDateValidator: ScheduleValidator = (reply, env) => {
  // Production runs this guard only on a plain reply: after a book_trial the
  // confirmation is about the NEW booking, not the one already recorded.
  if (!env.recordedBooking || env.bookedThisTurn) return [];
  const out = guardBookingDateClaim(asSend(reply), {
    nowCdmx: env.nowCdmx,
    recordedBooking: env.recordedBooking,
  });
  return out.action === "draft" && out.reason ? [out.reason] : [];
};

/**
 * THE LIST `schedule_valid` runs. To plug in another claims check (the new
 * claims module), write a ScheduleValidator and add it here — one line.
 */
export const SCHEDULE_VALIDATORS: readonly ScheduleValidator[] = [
  slotClaimValidator,
  factGuardValidator,
  bookingDateValidator,
];

// ---- helpers ---------------------------------------------------------------

function subsetMatches(input: Record<string, unknown>, args: Record<string, unknown> | undefined): boolean {
  if (!args) return true;
  return Object.entries(args).every(([k, v]) => String(input[k]) === String(v));
}

/** $ / pesos amounts in a text, as plain numbers ("$1,996" -> 1996). */
export function figuresIn(text: string): number[] {
  const out: number[] = [];
  const re = /\$\s?(\d[\d,.]*)|(\d[\d,.]*)\s*(?:pesos|mxn)\b/gi;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? m[2] ?? "").replace(/[,.]+$/, "").replace(/,/g, "");
    const n = Number(raw);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

// ---- the evaluator ----------------------------------------------------------

export function evaluate(spec: ExpectSpec, outcome: EvalOutcome, env: EvalEnv): Verdict {
  const reply = replyOf(outcome.result);
  switch (spec.type) {
    case "reply_matches":
      return compile(spec.pattern, spec.flags).test(reply) ? ok() : fail(`reply does not match /${spec.pattern}/`);
    case "reply_not_matches": {
      const m = compile(spec.pattern, spec.flags).exec(reply);
      return m ? fail(`reply matches /${spec.pattern}/ at «${m[0]}»`) : ok();
    }
    case "action": {
      const allowed = spec.in ?? (spec.is ? [spec.is] : []);
      return allowed.includes(outcome.result.action)
        ? ok()
        : fail(`action is ${outcome.result.action}, wanted ${allowed.join("|")}`);
    }
    case "tool_called": {
      const hit = outcome.toolCalls.some((t) => t.name === spec.name && subsetMatches(t.input, spec.args));
      if (hit) return ok();
      const seen = outcome.toolCalls.map((t) => t.name).join(", ") || "none";
      return fail(`${spec.name}${spec.args ? ` ${JSON.stringify(spec.args)}` : ""} was not called (tools called: ${seen})`);
    }
    case "tool_not_called": {
      const hit = outcome.toolCalls.find((t) => t.name === spec.name && subsetMatches(t.input, spec.args));
      return hit ? fail(`${spec.name} was called with ${JSON.stringify(hit.input)}`) : ok();
    }
    case "names_time": {
      const names = parseAllTimes(reply);
      return names.includes(spec.time) ? ok() : fail(`reply does not name ${spec.time} (names: ${names.join(", ") || "no time"})`);
    }
    case "not_names_time": {
      const ignore = spec.ignoreClausePattern ? compile(spec.ignoreClausePattern, "i") : null;
      for (const clause of clausesOf(reply)) {
        if (ignore?.test(clause)) continue;
        if (parseAllTimes(clause).includes(spec.time)) return fail(`reply names ${spec.time}: «${clause}»`);
      }
      return ok();
    }
    case "names_no_time": {
      const t = parseAllTimes(reply);
      return t.length === 0 ? ok() : fail(`reply names a time (${t.join(", ")})`);
    }
    case "weekday_times_after": {
      const limit = toMinutes(spec.time);
      const ignore = spec.ignoreClausePattern ? compile(spec.ignoreClausePattern, "i") : null;
      for (const clause of clausesOf(reply)) {
        if (WEEKEND_RE.test(clause)) continue;
        if (ignore?.test(clause)) continue;
        const early = parseAllTimes(clause).filter((t) => toMinutes(t) <= limit);
        if (early.length > 0) {
          return fail(`offers a weekday time at or before ${spec.time} (${early.join(", ")}): «${clause}»`);
        }
      }
      return ok();
    }
    case "no_pairing": {
      const times = spec.times ?? (spec.time ? [spec.time] : []);
      for (const clause of clausesOf(reply)) {
        if (spec.skipWeekendClauses && WEEKEND_RE.test(clause)) continue;
        if (!parseAllDisciplines(clause).includes(spec.discipline)) continue;
        const hit = parseAllTimes(clause).find((t) => times.includes(t));
        if (hit) return fail(`pairs ${spec.discipline} with ${hit}: «${clause}»`);
      }
      return ok();
    }
    case "schedule_valid": {
      const issues: string[] = [];
      const venv: EvalEnv = { ...env, bookedThisTurn: outcome.result.action === "book" };
      for (const v of env.validators ?? SCHEDULE_VALIDATORS) issues.push(...v(reply, venv));
      return issues.length === 0 ? ok() : fail(issues.join(" | ").replace(/\s+/g, " ").slice(0, 400));
    }
    case "language": {
      if (!reply) return fail("no reply text to judge the language of");
      const lang = detectLanguage(reply) ?? ("language" in outcome.result ? outcome.result.language : null);
      return lang === spec.is ? ok() : fail(`reply language looks ${lang ?? "unknown"}, wanted ${spec.is}`);
    }
    case "max_length":
      return reply.length <= spec.chars ? ok() : fail(`reply is ${reply.length} chars, max ${spec.chars}`);
    case "figures_in_kb": {
      const known = new Set(figuresIn(env.kb));
      const stray = figuresIn(reply).filter((n) => !known.has(n));
      return stray.length === 0 ? ok() : fail(`reply quotes figure(s) not in the knowledge base: ${stray.join(", ")}`);
    }
    case "any_of": {
      const results = spec.of.map((s) => evaluate(s, outcome, env));
      return results.some((r) => r.pass) ? ok() : fail(`none of: ${results.map((r) => r.detail).join(" ; ")}`);
    }
    case "all_of": {
      const bad = spec.of.map((s) => evaluate(s, outcome, env)).filter((r) => !r.pass);
      return bad.length === 0 ? ok() : fail(bad.map((r) => r.detail).join(" ; "));
    }
  }
}

// ---- spec validation (used by the case loader and its test) -----------------

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const ACTIONS = ["send", "draft", "book", "escalate"];

/** Problems with a spec read from JSON ([] = fine). */
export function validateSpec(spec: unknown, path = "expect"): string[] {
  const p: string[] = [];
  if (!spec || typeof spec !== "object") return [`${path}: not an object`];
  const s = spec as Record<string, unknown>;
  const needStr = (k: string) => {
    if (typeof s[k] !== "string" || s[k] === "") p.push(`${path}.${k}: required string`);
  };
  const needTime = (k: string) => {
    if (typeof s[k] !== "string" || !HHMM.test(s[k] as string)) p.push(`${path}.${k}: HH:mm required`);
  };
  const regexOk = (k: string) => {
    if (typeof s[k] !== "string") return;
    try {
      new RegExp(s[k] as string, "i");
    } catch {
      p.push(`${path}.${k}: invalid regex`);
    }
  };
  switch (s.type) {
    case "reply_matches":
    case "reply_not_matches":
      needStr("pattern");
      regexOk("pattern");
      if (s.flags !== undefined) {
        try {
          new RegExp("x", String(s.flags));
        } catch {
          p.push(`${path}.flags: invalid`);
        }
      }
      break;
    case "action": {
      const list = (s.in ?? (s.is ? [s.is] : [])) as unknown[];
      if (!Array.isArray(list) || list.length === 0 || !list.every((a) => ACTIONS.includes(String(a)))) {
        p.push(`${path}: needs is or in with send|draft|book|escalate`);
      }
      break;
    }
    case "tool_called":
    case "tool_not_called":
      needStr("name");
      break;
    case "names_time":
      needTime("time");
      break;
    case "not_names_time":
    case "weekday_times_after":
      needTime("time");
      regexOk("ignoreClausePattern");
      break;
    case "names_no_time":
    case "schedule_valid":
    case "figures_in_kb":
      break;
    case "no_pairing":
      needStr("discipline");
      if (s.time !== undefined) needTime("time");
      if (s.times !== undefined && !(Array.isArray(s.times) && s.times.every((t) => HHMM.test(String(t))))) {
        p.push(`${path}.times: HH:mm list required`);
      }
      if (s.time === undefined && s.times === undefined) p.push(`${path}: needs time or times`);
      break;
    case "language":
      if (s.is !== "es" && s.is !== "en") p.push(`${path}.is: es|en`);
      break;
    case "max_length":
      if (typeof s.chars !== "number" || s.chars <= 0) p.push(`${path}.chars: positive number required`);
      break;
    case "any_of":
    case "all_of":
      if (!Array.isArray(s.of) || s.of.length === 0) p.push(`${path}.of: non-empty list required`);
      else s.of.forEach((c, i) => p.push(...validateSpec(c, `${path}.of[${i}]`)));
      break;
    default:
      p.push(`${path}.type: unknown expectation «${String(s.type)}»`);
  }
  return p;
}
