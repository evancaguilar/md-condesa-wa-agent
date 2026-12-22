// Replay-suite case format: validation and the ConvoContext a case builds.
// Pure (no fs, no clock): the runner passes in the real "now" in epoch seconds
// and the history timestamps are made RELATIVE to it, because the brain trims
// history against the real clock (brain/claude.ts trimHistory) — everything the
// model is told about the date comes from `nowCdmx`, which the case pins.

import type { Contact, ConvoContext, StoredMessage } from "../../src/types.js";
import { detectLanguage } from "../../src/services/lang-detect.js";
import { BOOKING_QUALITY_ALL_ON } from "../../src/services/booking-quality.js";
import { validateSpec, type EvalEnv, type ExpectSpec } from "./expectations.js";

export interface EvalHistoryMessage {
  /** "in" = the lead wrote it; out_bot / out_human = we did. */
  dir: "in" | "out_bot" | "out_human";
  body: string;
  /** Minutes before the case's `now`. Non-increasing down the list; the last message is the lead's, usually 0. */
  minutesBefore: number;
}

export interface EvalCase {
  id: string;
  title: string;
  /** Where the failure was found, e.g. "audit 2026-12-01". Never a real name or number. */
  source: string;
  /** Short tag (e.g. "promos") that makes the runner skip the case by default. */
  pending?: string;
  /** Mexico City wall clock, "YYYY-MM-DDTHH:mm" — what the brain reads as now. */
  now: string;
  /** Weekday key of `now` (lun|mar|mie|jue|vie|sab|dom): a typo guard checked on load. */
  weekday: string;
  contact?: {
    name?: string | null;
    status?: "lead" | "student" | "opted_out";
    lang?: "es" | "en";
    /** Stored qualification (contacts.qualification), e.g. { discipline, audience, child_age_months }. */
    qualification?: Record<string, unknown>;
    /** The ad campaign the lead arrived through. */
    campaign?: { name: string; info: string };
    /** The Meta ad the lead clicked. */
    ad?: { headline: string | null; body: string | null };
  };
  /** Text of the second system block (the live KB overlay), when the case needs one. */
  overlay?: string;
  history: EvalHistoryMessage[];
  /** A real booking the system holds for this lead (kv booking_recorded). */
  recordedBooking?: { trialDate?: string; trialTime?: string };
  /**
   * What production derives per turn (services/lead-stage.ts loadOfferContext):
   * the lead's stage and the live promo sections with their audience. Every
   * case runs with stage "new" and no promos unless it says otherwise.
   */
  offer?: {
    stage?: "new" | "attended" | "student";
    /** YYYY-MM-DD of the trial the lead attended. */
    trialDate?: string;
    promos?: Array<{ id: number; title: string; audience: "all" | "attended" | "new" | "team" }>;
  };
  expect: ExpectSpec[];
}

const WEEKDAY_KEYS = ["dom", "lun", "mar", "mie", "jue", "vie", "sab"];
const WEEKDAY_NAMES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

function weekdayIdx(now: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(now);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  if (d.getUTCMonth() !== Number(m[2]) - 1) return null; // 2026-02-31 etc.
  return d.getUTCDay();
}

/** Problems with a case read from JSON ([] = fine). Includes the privacy check. */
export function validateCase(raw: unknown): string[] {
  const p: string[] = [];
  if (!raw || typeof raw !== "object") return ["case is not an object"];
  const c = raw as Partial<EvalCase>;
  const id = typeof c.id === "string" ? c.id : "?";
  const err = (m: string) => p.push(`${id}: ${m}`);

  if (typeof c.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(c.id)) err("id must be kebab-case");
  for (const k of ["title", "source", "now", "weekday"] as const) {
    if (typeof c[k] !== "string" || c[k] === "") err(`${k} is required`);
  }
  const wd = typeof c.now === "string" ? weekdayIdx(c.now) : null;
  if (typeof c.now === "string" && wd === null) err("now must be a real date, YYYY-MM-DDTHH:mm");
  if (wd !== null && c.weekday !== WEEKDAY_KEYS[wd]) {
    err(`weekday says ${String(c.weekday)} but ${c.now} is a ${WEEKDAY_KEYS[wd]}`);
  }
  if (c.pending !== undefined && (typeof c.pending !== "string" || c.pending === "")) err("pending must be a non-empty tag");

  const h = c.history;
  if (!Array.isArray(h) || h.length === 0) {
    err("history needs at least the lead's message");
  } else {
    h.forEach((m, i) => {
      if (!m || !["in", "out_bot", "out_human"].includes(String(m.dir))) err(`history[${i}].dir`);
      if (typeof m?.body !== "string" || m.body === "") err(`history[${i}].body`);
      if (typeof m?.minutesBefore !== "number" || m.minutesBefore < 0) err(`history[${i}].minutesBefore`);
      if (i > 0 && typeof m?.minutesBefore === "number" && typeof h[i - 1]?.minutesBefore === "number") {
        if (m.minutesBefore > h[i - 1]!.minutesBefore) err(`history[${i}] is older than the message before it`);
      }
    });
    if (h[h.length - 1]?.dir !== "in") err("the last history message must be the lead's (dir: in)");
  }

  if (!Array.isArray(c.expect) || c.expect.length === 0) err("expect needs at least one expectation");
  else c.expect.forEach((s, i) => p.push(...validateSpec(s, `${id}: expect[${i}]`)));

  // Privacy: no real phone numbers, handles or e-mails in a case file.
  const text = JSON.stringify(raw);
  if (/\d{10,}/.test(text)) err("contains a long digit run (phone number?) — use neutral fixtures");
  if (/@\w/.test(text)) err("contains an @ (handle or e-mail?)");
  return p;
}

/** Neutral fixture phone: the 52155000000NN shape, never a real number. */
export const EVAL_PHONE = "5215500000001";

export interface BuiltCase {
  ctx: ConvoContext;
  env: Omit<EvalEnv, "kb">;
}

/** The ConvoContext (and expectation env) for a case. `nowSec` = the REAL epoch seconds. */
export function buildContext(c: EvalCase, nowSec: number): BuiltCase {
  const wd = weekdayIdx(c.now);
  if (wd === null) throw new Error(`${c.id}: bad now «${c.now}»`);
  const lead = c.contact ?? {};
  const lastIn = [...c.history].reverse().find((m) => m.dir === "in");
  // Production stores the language of the lead's latest message (inbound.ts).
  const lang = detectLanguage(lastIn?.body) ?? lead.lang ?? "es";
  const adRef = lead.ad ? { headline: lead.ad.headline, body: lead.ad.body, sourceId: null } : undefined;

  const contact: Contact = {
    phone: EVAL_PHONE,
    name: lead.name ?? null,
    lang,
    status: lead.status ?? "lead",
    qualification: lead.qualification ? JSON.stringify(lead.qualification) : null,
    human_override_until: null,
    last_inbound_at: nowSec,
    campaign_id: lead.campaign ? 1 : null,
    ad_ref: adRef
      ? JSON.stringify({ sourceId: null, headline: adRef.headline, body: adRef.body, sourceUrl: null, ctwaClid: null })
      : null,
    airtable_lead_id: null,
    created_at: nowSec - 86400,
    updated_at: nowSec,
  };

  const history: StoredMessage[] = c.history.map((m, i) => ({
    wamid: `eval-${i}`,
    phone: EVAL_PHONE,
    direction: m.dir,
    body: m.body,
    ts: nowSec - Math.round(m.minutesBefore * 60),
    meta: null,
  }));

  const recordedBooking = c.recordedBooking
    ? {
        ts: nowSec - 3600,
        ...(c.recordedBooking.trialDate ? { trialDate: c.recordedBooking.trialDate } : {}),
        ...(c.recordedBooking.trialTime ? { trialTime: c.recordedBooking.trialTime } : {}),
      }
    : undefined;

  const ctx: ConvoContext = {
    phone: EVAL_PHONE,
    contact,
    history,
    nowCdmx: c.now,
    weekday: WEEKDAY_NAMES[wd]!,
    windowOpen: true,
    trainingWheels: false,
    ...(lead.campaign ? { campaign: lead.campaign } : {}),
    ...(adRef ? { adRef } : {}),
    ...(recordedBooking ? { recordedBooking } : {}),
    // As in production (inbound.ts buildBrainContext): always present, both
    // line switches on.
    offer: {
      stage: { stage: c.offer?.stage ?? "new", ...(c.offer?.trialDate ? { trialDate: c.offer.trialDate } : {}) },
      promos: c.offer?.promos ?? [],
      promoLines: true,
      stageLine: true,
    },
    // As in production: kv `course_free_day` missing = on (inbound.ts).
    courseFreeDay: true,
    // As in production: kv `course_trial_first` missing = on (inbound.ts).
    courseTrialFirst: true,
    coursePresale: true,
    // As in production: the booking-quality switches, missing = on (services/booking-quality.ts).
    bookingQuality: BOOKING_QUALITY_ALL_ON,
  };
  return {
    ctx,
    env: {
      nowCdmx: c.now,
      contact,
      ...(lead.campaign ? { campaign: lead.campaign } : {}),
      ...(recordedBooking ? { recordedBooking } : {}),
      lastLeadText: lastIn?.body ?? "",
    },
  };
}
