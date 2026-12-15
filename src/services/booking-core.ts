// The ONE place a trial booking is finalized, regardless of who booked it.
//
// Before Slice 4 the only path that wrote Airtable + armed the anti-no-show
// sequence was the brain's book_trial (routeResult's `book` branch). Humans
// confirm classes over WhatsApp all the time — approving/editing a draft in
// Slack, or typing straight from the dashboard — and none of that reached the
// CRM. This module extracts the post-booking work so both callers share it:
//
//  - finalizeBooking  : Slack FYI + anti-no-show sequence + qualification +
//                       lead sync. Called by routeResult (record already exists,
//                       created inside the brain's tool loop) and by
//                       registerBooking below.
//  - registerBooking  : the HUMAN entry point. validateSlot → Airtable
//                       bookTrial → finalizeBooking → booking video, plus the
//                       `booking_recorded:<phone>` marker booking-guard reads to
//                       know a claim is backed.
//
// Every dependency is injectable (defaults built lazily inside each call, so the
// booking-core ↔ cron/followups import cycle can never see a half-initialized
// module) — the unit tests drive the whole flow with fakes.

import type { BookTrialInput, Env, Qualification, SlackPort } from "../types.js";
import { getContact, kvSet, setContactName, setQualification } from "../db/queries.js";
import { syncLead } from "./lead-sync.js";
import { scheduleTrialSequence } from "../cron/followups.js";
import { cdmxDateStr, cdmxIso } from "../cron/time.js";
import { normalizeDiscipline, validateSlot } from "../brain/tools.js";
import { bookTrial } from "./airtable.js";
import { afterBookingConfirmed } from "./cuestionario.js";
import { bookingSlot, claimBookingConfirmation } from "./confirm-once.js";
import { captureCapiEvent } from "./meta-capi.js";
import { clearDecline } from "./decline-stop.js";

/** A booking that already has its Airtable record id. */
export interface FinalizeBookingInput extends BookTrialInput {
  recordId: string;
}

/**
 * kv marker written on every HUMAN registration: `booking_recorded:<phone>`.
 * booking-guard treats a marker younger than 72h as proof that a confirmation
 * is backed, so re-confirming the same class never re-cards.
 */
export function bookingRecordedKey(phone: string): string {
  return `booking_recorded:${phone}`;
}

/** What a `booking_recorded:<phone>` value carries once parsed. */
export interface BookingRecordedMarker {
  /** When the booking was registered (epoch seconds). */
  ts: number;
  /** The registered slot — absent on LEGACY bare-epoch rows. */
  trialDate?: string;
  trialTime?: string;
}

/**
 * The marker value: JSON `{"ts":…,"trialDate":"YYYY-MM-DD","trialTime":"HH:mm"}`.
 * The slot is stored (it used to be a bare epoch) so booking-guard can tell
 * "they re-confirmed THIS class" from "they just promised ANOTHER one".
 */
export function bookingRecordedValue(
  ts: number,
  trialDate: string,
  trialTime: string,
): string {
  return JSON.stringify({ ts, trialDate, trialTime });
}

/**
 * Read a marker in EITHER shape: the JSON above, or a legacy bare epoch string
 * (rows written before the slot was recorded still live in prod kv for up to
 * 72h after a deploy). Legacy rows come back without a slot, which callers
 * treat as "backs any claim" — the pre-slice behavior.
 */
export function parseBookingRecordedMarker(
  raw: string | null,
): BookingRecordedMarker | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const p = JSON.parse(trimmed) as Partial<BookingRecordedMarker>;
      if (!Number.isFinite(p.ts)) return null;
      const marker: BookingRecordedMarker = { ts: Number(p.ts) };
      if (typeof p.trialDate === "string" && p.trialDate) marker.trialDate = p.trialDate;
      if (typeof p.trialTime === "string" && p.trialTime) marker.trialTime = p.trialTime;
      return marker;
    } catch {
      return null;
    }
  }
  const ts = Number.parseInt(trimmed, 10);
  return Number.isFinite(ts) ? { ts } : null;
}

/** A marker younger than this backs a claim even without a recorded slot. */
export const RECORDED_MARKER_TTL_SECONDS = 72 * 3600;

/**
 * Is this marker still the lead's CURRENT booking? Yes while it is younger than
 * the TTL, and — when the slot was recorded — until the trial's CDMX day is
 * over. A Tuesday booking for Saturday used to expire on Friday evening, so a
 * lead answering a Friday blast met a brain with no idea she was already booked
 * (history is a 48h window) and got re-qualified from scratch (2026-09-18).
 */
export function bookingMarkerLive(marker: BookingRecordedMarker | null, nowSec: number): boolean {
  if (!marker) return false;
  if (nowSec - marker.ts < RECORDED_MARKER_TTL_SECONDS) return true;
  return !!marker.trialDate && marker.trialDate >= cdmxDateStr(nowSec);
}

export interface PlannedBookingSequence {
  /** The booking that represents this slot (the first one that asked for it). */
  booking: FinalizeBookingInput;
  /** airtable_record_id to key the sequence's followup rows to. */
  sequenceKey: string;
}

/**
 * Which of a turn's bookings get an anti-no-show sequence, and under what key.
 * Pure — unit-tested directly.
 *
 * Slice 5: the model books one person per book_trial call, so "mamá + hijo, los
 * dos el sábado" arrives as two bookings for the SAME slot. Airtable keeps one
 * row per phone (option A), so every booking of the turn carries the same
 * recordId, and scheduleFollowup dedupes on UNIQUE(phone, kind,
 * airtable_record_id) (db/schema.sql:36). Consequences:
 *
 *  - same slot twice ⇒ ONE sequence (the reminders are per household, not per
 *    person — two copies of "te esperamos mañana" would be spam);
 *  - two DIFFERENT slots ⇒ two sequences, which the UNIQUE index would collapse
 *    into one. The 2nd+ distinct slot is therefore keyed `<recordId>#<n>` so
 *    both survive. Everything that reads the key back tolerates the suffix:
 *    it is stored verbatim in followups.airtable_record_id, so
 *    phoneForRecordId (queries.ts, exact match) and the attendance card's
 *    kv `attendance:<recordId>` both round-trip.
 *
 * ACCEPTED TRADE-OFF: the Airtable result watcher (cron/followups.processResult)
 * keys off the BARE record id — its `resultado:<recordId>` marker and Airtable's
 * one-row-per-phone shape know nothing about `#n`. A "no asistió"/"se inscribió"
 * result still cancels every pending followup for the PHONE (cancelFollowups is
 * per-phone), so a #n sequence is not orphaned; what it cannot do is treat the
 * two slots independently. Fine for v1 — multi-slot family bookings are rare and
 * the CRM row only ever holds the last slot anyway.
 */
export function planBookingSequences(
  bookings: FinalizeBookingInput[],
): PlannedBookingSequence[] {
  const plans: PlannedBookingSequence[] = [];
  const seen = new Set<string>();
  for (const booking of bookings) {
    const slot = `${booking.trialDate}|${booking.trialTime}`;
    if (seen.has(slot)) continue;
    const n = seen.size;
    seen.add(slot);
    plans.push({
      booking,
      sequenceKey: n === 0 ? booking.recordId : `${booking.recordId}#${n}`,
    });
  }
  return plans;
}

export interface FinalizeBookingOpts {
  /**
   * airtable_record_id the anti-no-show sequence is keyed to. Defaults to the
   * booking's own recordId; pass a `#n`-suffixed key for a second distinct slot
   * booked in the same turn (see planBookingSequences), or `null` to skip the
   * sequence entirely because another person already armed this exact slot.
   */
  sequenceKey?: string | null;
  /**
   * Skip setQualification + syncLead. Set for the 2nd+ person of a group
   * booking: both write per-PHONE state, so re-running them would just
   * overwrite the lead's qualification with a family member's.
   */
  skipLeadSync?: boolean;
}

export interface BookingCoreDeps {
  scheduleTrialSequence: typeof scheduleTrialSequence;
  setQualification: typeof setQualification;
  /** Current contacts.qualification JSON (merged, never clobbered, at booking).
   *  Optional so test fakes stay small; absent ⇒ start from {}. */
  getQualification?: (db: D1Database, phone: string) => Promise<string | null>;
  setContactName: typeof setContactName;
  syncLead: typeof syncLead;
  bookTrial: (env: Env, input: BookTrialInput) => Promise<string>;
  validateSlot: typeof validateSlot;
  /** Runs after a human registration: booking video + (when enabled) the
   *  questionnaire invite — services/cuestionario.afterBookingConfirmed. */
  sendBookingVideo: (env: Env, phone: string, recordId?: string) => Promise<void>;
  /** services/confirm-once.claimBookingConfirmation: false ⇒ this slot's
   *  confirmation + video already reached the lead (the brain confirmed it,
   *  then a human registered it too) → no second video. Optional so test
   *  fakes stay small; absent ⇒ always send. */
  claimConfirmation?: (env: Env, phone: string, slot: string | null) => Promise<boolean>;
  kvSet: typeof kvSet;
  /** Lift the phone's "declined" stop (services/decline-stop.ts): a booking is
   *  renewed intent. Optional so test fakes stay small. */
  clearDeclined?: (env: Env, phone: string) => Promise<unknown>;
  now(): number;
}

/** Built per call (not at module scope) so import cycles stay harmless. */
export function realBookingDeps(): BookingCoreDeps {
  return {
    scheduleTrialSequence,
    setQualification,
    getQualification: async (db, phone) => (await getContact(db, phone))?.qualification ?? null,
    setContactName,
    syncLead,
    bookTrial,
    validateSlot,
    sendBookingVideo: (env, phone, recordId) => afterBookingConfirmed(env, phone, { recordId: recordId ?? null }),
    claimConfirmation: (env, phone, slot) =>
      claimBookingConfirmation(env.DB, phone, slot, Math.floor(Date.now() / 1000)),
    kvSet,
    clearDeclined: (env, phone) => clearDecline(env.DB, phone),
    now: () => Math.floor(Date.now() / 1000),
  };
}

/**
 * Everything that must happen once a trial record EXISTS in Airtable: the Slack
 * FYI card, the anti-no-show sequence keyed to that record, the stored
 * qualification, and the `booking_created` lead sync.
 *
 * Lifted from routeResult's `book` branch — including the `includeConfirm:false`
 * sequence option (the confirmation goes out inline, so the scheduled
 * trial_confirm is only for web-form bookers).
 *
 * Deliberate change vs. the old inline code: this NEVER throws, and each step is
 * INDEPENDENTLY isolated so one failure can't skip the ones after it. The old
 * branch let a Slack or sequence failure propagate out of routeResult, which
 * meant the lead never got their confirmation text. Swallowing (+logging) is
 * strictly safer and invisible unless something is already broken.
 *
 * `opts` only exists for group bookings (slice 5): called once PER PERSON so
 * everyone gets their own Slack FYI, with the sequence/lead-sync parts switched
 * off for the people whose slot or phone another call already covered. Omit it
 * and the behavior is exactly the single-booking one.
 */
export async function finalizeBooking(
  env: Env,
  slack: Pick<SlackPort, "postBookingFyi">,
  b: FinalizeBookingInput,
  deps: BookingCoreDeps = realBookingDeps(),
  opts?: FinalizeBookingOpts,
): Promise<void> {
  const booking: BookTrialInput = {
    name: b.name,
    discipline: b.discipline,
    audience: b.audience,
    trialDate: b.trialDate,
    trialTime: b.trialTime,
    phone: b.phone,
  };
  // undefined = "no opinion" → the record's own id (the single-booking default).
  // null = an explicit "someone else already armed this slot's sequence".
  const sequenceKey = opts?.sequenceKey === undefined ? b.recordId : opts.sequenceKey;

  // "This phone has a REAL Airtable booking" marker. registerBooking writes it
  // earlier (crash-safety), but BRAIN bookings reach finalize directly — and
  // without the marker every post-booking "nos vemos mañana" ack was demoted
  // to a low draft and its approval raised a false capture card (the José
  // Luis double-registration, 2026-08-26). Last write wins on multi-person
  // turns; any recent marker backs the phone's claims.
  try {
    await deps.kvSet(
      env.DB,
      bookingRecordedKey(b.phone),
      bookingRecordedValue(deps.now(), b.trialDate, b.trialTime),
    );
  } catch (err) {
    console.error("[finalizeBooking] recorded marker failed", err);
  }
  // A real booking re-opens a lead who had declined (never throws).
  if (deps.clearDeclined) {
    try {
      await deps.clearDeclined(env, b.phone);
    } catch (err) {
      console.error("[finalizeBooking] decline clear failed", err);
    }
  }

  // EVERY step gets its own try/catch: a Slack outage must never cost the lead
  // their anti-no-show reminders (the step that actually gets people to show
  // up), and a failed qualification write must never skip the CRM sync. They
  // used to share one try, so the first failure ate every later step.
  try {
    await slack.postBookingFyi(booking);
  } catch (err) {
    console.error("[finalizeBooking] slack_fyi failed", err);
  }

  // Chat booking: the bot/human confirms inline, so skip the scheduled
  // trial_confirm (it's for web-form bookers detected via syncBookings).
  if (sequenceKey !== null) {
    try {
      await deps.scheduleTrialSequence(
        env,
        b.phone,
        sequenceKey,
        cdmxIso(b.trialDate, b.trialTime),
        { includeConfirm: false },
      );
    } catch (err) {
      console.error("[finalizeBooking] sequence failed", err);
    }
  }

  // ---- Meta CAPI hook (docs/meta-capi.md) — BEGIN ----
  // "Booked" for the chat/human path. Enqueue only (a D1 write, no network), so
  // a Meta outage can never slow a confirmation down; the cron drains it. A
  // no-op unless the feature flag + dataset id are set, and silent for any lead
  // without a ctwa_clid. Runs before the skipLeadSync return so the 2nd person
  // of a group booking still can't produce a second event (the claim row is
  // per phone + kind).
  try {
    await captureCapiEvent(env, { kind: "booked", phone: b.phone, recordId: b.recordId });
  } catch (err) {
    console.warn("[finalizeBooking] capi hook failed", err);
  }
  // ---- Meta CAPI hook — END ----

  if (opts?.skipLeadSync) return;
  // Persist qualification (gives classifyProgram real data) then sync the
  // booking to Airtable + fire program rules.
  try {
    const current = deps.getQualification ? await deps.getQualification(env.DB, b.phone) : null;
    await deps.setQualification(env.DB, b.phone, JSON.stringify(bookingQualification(current, b)));
  } catch (err) {
    console.error("[finalizeBooking] qualification failed", err);
  }
  // The booking name is one the lead TOLD us (or a human typed) — it replaces
  // the WhatsApp push name on the contact, so greetings/inbox/CRM stop calling
  // them by their profile handle (2026-09-28).
  const statedName = (b.name ?? "").trim();
  if (statedName) {
    try {
      await deps.setContactName(env.DB, b.phone, statedName);
    } catch (err) {
      console.error("[finalizeBooking] contact name failed", err);
    }
  }
  try {
    await deps.syncLead(env, b.phone, "booking_created");
  } catch (err) {
    console.error("[finalizeBooking] lead_sync failed", err);
  }
}

export type RegisterBookingResult =
  | { ok: true; recordId: string }
  | {
      ok: false;
      reason: "invalid_slot" | "airtable_error";
      detail: string;
      alternatives?: string[];
    };

export interface RegisterBookingOpts {
  /** Skip validateSlot — "Registrar de todos modos" / an explicit override. */
  force?: boolean;
  /** Admin username, when a human registered it from the dashboard. */
  by?: string;
  /** Send the booking video after registering. Default TRUE (R4 parity). */
  sendVideo?: boolean;
}

/**
 * Register a trial a HUMAN already promised the lead. Mirrors the brain's
 * book_trial path end to end, minus the model: validate the slot (unless
 * forced), create/patch the Airtable row, then finalizeBooking, then the video.
 *
 * Failure is returned, never thrown — both call sites (the Slack capture card
 * and the dashboard endpoint) render the reason back to a human.
 */
export async function registerBooking(
  env: Env,
  slack: Pick<SlackPort, "postBookingFyi" | "postNote">,
  input: BookTrialInput,
  opts?: RegisterBookingOpts,
  deps: BookingCoreDeps = realBookingDeps(),
): Promise<RegisterBookingResult> {
  // validateSlot normalizes internally, but Airtable's select mapping keys off
  // the service key — so normalize once, up front, for both.
  const discipline = normalizeDiscipline(input.discipline ?? "");
  const booking: BookTrialInput = { ...input, discipline };

  if (opts?.force !== true) {
    const check = deps.validateSlot(
      booking.trialDate,
      booking.trialTime,
      booking.audience,
      discipline,
    );
    if (!check.ok) {
      return {
        ok: false,
        reason: "invalid_slot",
        detail: check.reason ?? "horario inválido",
        ...(check.alternatives ? { alternatives: check.alternatives } : {}),
      };
    }
  }

  let recordId: string;
  try {
    recordId = await deps.bookTrial(env, booking);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[booking] airtable register failed for ${booking.phone}:`, err);
    return { ok: false, reason: "airtable_error", detail };
  }

  // Written BEFORE the (best-effort) finalize work so the "this claim is
  // backed" marker exists even if Slack/D1 hiccups after the Airtable write.
  try {
    await deps.kvSet(
      env.DB,
      bookingRecordedKey(booking.phone),
      bookingRecordedValue(deps.now(), booking.trialDate, booking.trialTime),
    );
  } catch (err) {
    console.error(`[booking] recorded marker failed for ${booking.phone}:`, err);
  }

  await finalizeBooking(env, slack, { ...booking, recordId }, deps);

  // Attribution note only when a named human did it from the dashboard — the
  // Slack capture card swaps itself, so a note there would just be noise.
  if (opts?.by) {
    try {
      await slack.postNote(
        `🗓 ${opts.by} registró el agendado de ${booking.phone} en Airtable (${recordId}) — secuencia anti-no-show activada.`,
        { kind: "booking" },
      );
    } catch (err) {
      console.error("[booking] attribution note failed", err);
    }
  }

  if (opts?.sendVideo !== false) {
    try {
      const slot = bookingSlot(booking.trialDate, booking.trialTime);
      if (deps.claimConfirmation && !(await deps.claimConfirmation(env, booking.phone, slot))) {
        console.log(`[booking] ${booking.phone} ${slot}: confirmation + video already sent — no second video`);
        return { ok: true, recordId };
      }
      await deps.sendBookingVideo(env, booking.phone, recordId);
    } catch (err) {
      console.error(`[booking] video failed for ${booking.phone}:`, err);
    }
  }

  return { ok: true, recordId };
}

/**
 * Pure. The qualification to store after a booking: the booked discipline /
 * audience / name on top of what we ALREADY knew. Until 2026-10-11 this
 * replaced the whole JSON, so a child age the lead told us (the only thing
 * the age→program routing trusts) vanished the moment they booked.
 */
export function bookingQualification(currentJson: string | null, b: BookTrialInput): Qualification {
  let cur: Qualification = {};
  if (currentJson) {
    try {
      const v = JSON.parse(currentJson) as Qualification;
      if (v && typeof v === "object") cur = v;
    } catch {
      // corrupt JSON: start over
    }
  }
  const next: Qualification = { ...cur, discipline: b.discipline, audience: b.audience, name: b.name };
  if (b.childName) next.child_name = b.childName;
  if (typeof b.childAgeMonths === "number") next.child_age_months = b.childAgeMonths;
  if (b.program) next.program = b.program;
  if (b.visitor) next.residency = "visitor";
  else if (b.resident) next.residency = "resident";
  return next;
}
