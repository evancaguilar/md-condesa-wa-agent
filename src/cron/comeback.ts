// Comeback follow-up (2026-12-24).
//
// Two holes in the review of Dec 17–24:
//  - 13 leads without a class said WHEN to come back ("hasta enero", "la
//    próxima semana", "el próximo mes") and 11 of them had nothing scheduled:
//    the deferral cancels the day-1 nudges, the extended chain hangs off those,
//    and a date more than 21 days out drops every step that was left;
//  - every follow-up the bot promised more than 24 h ahead (`custom`, brain
//    tool set_followup) was marked `sent` without anything going out: the
//    window was closed and the generic kind had no template.
//
// This module is the one answer to both: ONE message on the date the lead gave
// (free-form in the window, an approved template outside it), and the template
// a promised follow-up falls back to. Arming is deterministic (a dated
// deferral in a statement of the lead's); the send re-checks everything
// (contact state, a live booking, a hand-off, a chat that moved on, other
// chasing rows, the send ceiling in followups.ts, quiet hours).
//
// kv switch `comeback_followups` ("0" = off): nothing new is armed and due rows
// close without sending.

import type { Contact, Env, Followup, Language } from "../types.js";
import { CLIENT } from "../client.gen.js";
import type { ClosedDate } from "../client-config.js";
import { closureBlocksDay, weekdayIndex } from "../brain/tools.js";
import { normalizeText } from "../pipeline/campaigns.js";
import { DECLINE_CANCEL_KINDS } from "../pipeline/decline.js";
import { chatStop, type HandoffMarker } from "../pipeline/handoff.js";
import { channelOf } from "../services/channel.js";
import { courseTrack } from "../services/course.js";
import { getHandoffMarker } from "../services/handoff-hold.js";
import { switchOn } from "../services/switches.js";
import { isTemplateMissingError, nameParam, tpl } from "../services/template-params.js";
import { recentMessages, scheduleOrReviveFollowup } from "../db/queries.js";
import { cancelFollowupsByKinds, getCampaign, hasScheduledFollowupOfKind } from "../db/queries-admin.js";
import { greetingName } from "./display-name.js";
import { gateState, PENDING_APPROVAL_DEFER_SECONDS, type FollowupState } from "./followup-gate.js";
import { parseQualification } from "./nudge-copy.js";
import { deferUntilInText } from "./nudge-context.js";
import { BOOKING_KINDS, bookingHistory, hasPendingApproval, loadFollowupState } from "./nudges.js";
import { enrolLink } from "./post-trial.js";
import { shiftOutOfQuiet } from "./quiet.js";
import { cdmxParts, DAY } from "./time.js";

const HOUR = 3600;

export const COMEBACK_KIND = "comeback" as const;
export const COMEBACK_SWITCH = "comeback_followups";
/** The message goes out at 10:00 CDMX of the day the lead gave. */
export const COMEBACK_HOUR = 10;
/** Nearer than this the drip (or the chat itself) still covers the lead. */
export const COMEBACK_MIN_AHEAD_SECONDS = 20 * HOUR;
/** "En junio" said in December is not a promise anyone remembers. */
export const COMEBACK_MAX_AHEAD_SECONDS = 90 * DAY;
/** A lead who wrote this recently is in a conversation, not waiting for us. */
export const COMEBACK_RECENT_CHAT_SECONDS = 3 * DAY;
/** Room around other chasing messages (sent before, or due soon). */
export const COMEBACK_SPACING_SECONDS = 3 * DAY;
/** Pushed back past this many days after its date, the moment is gone. */
export const COMEBACK_STALE_SECONDS = 10 * DAY;

/** `trial`: the free class was put off. `enrol`: they came, the sign-up was put off. */
export type ComebackVariant = "trial" | "enrol";

// ---- arming (pure) -------------------------------------------------------------------

/** The lead is asking about OUR dates ("¿hay curso en enero?"), not giving theirs. */
const ASKING_RE =
  /\b(?:tienen|tendran|hay|habra|abren|abriran|dan|manejan|cuanto|cuando|cuesta|cuestan|precio|costo|horarios?|que dias|sigue|siguen|(?:curso|clase|clases|promo|promocion|inscripcion) (?:es|son|sera|seran|empieza|empiezan|inicia|inician|termina|terminan|dura|aplica))\b/;
/** A child's birthday or age ("en un mes cumple 4"), not a date to come back on. */
const AGE_RE = /\b(?:cumple|cumplen|cumplio|cumplira|cumpliran|cumplo|nace|nacio|de edad)\b/;
/** The lead is talking about their own plans. */
const OWN_PLAN_RE =
  /\b(?:hasta|mejor|regreso|regresamos|regresando|vuelvo|volvemos|aviso|avisamos|escribo|escribimos|comunico|comunicamos|busco|buscamos|contacto|empiezo|empezamos|empezar|empezaria|empezariamos|inicio|iniciamos|iniciar|iniciaria|voy|vamos|iria|iriamos|ire|iremos|puedo|podemos|podria|podriamos|podre|podremos|quiero|queremos|quisiera|me gustaria|nos gustaria|planeo|pienso|retomo|retomamos|ando|estoy|estamos|estare|salgo|salimos|viaje|vacaciones|ahorita no|por ahora|ya que|pasando|despues de|me interesa|nos interesa|lo vemos|la vemos|vemos|agendo|agendamos|inscribo|inscribimos)\b/;

function ymd(epoch: number): string {
  const p = cdmxParts(epoch);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * Pure. The day (CDMX midnight) a comeback should land for a CDMX-midnight
 * `until` from deferUntilInText. A month-level date ("en enero", "el próximo
 * mes", "el año que entra" → the 1st) means "once the month is under way":
 * the first Monday on or after the 2nd. Never a Sunday or a closed day.
 */
export function comebackDay(until: number, closedDates: readonly ClosedDate[] = CLIENT.closedDates ?? []): number {
  const closed = new Set(closedDates.filter((c) => closureBlocksDay(c)).map((c) => c.date));
  let day = until;
  if (cdmxParts(day).day === 1) {
    day += DAY;
    for (let i = 0; i < 7 && weekdayIndex(ymd(day)) !== 0; i++) day += DAY;
  }
  for (let i = 0; i < 14 && (weekdayIndex(ymd(day)) === 6 || closed.has(ymd(day))); i++) day += DAY;
  return day;
}

/**
 * Pure. When to come back for ONE inbound lead message, or null. Only a
 * statement counts (questions are dropped clause by clause), and only when it
 * reads as the lead's own plan: a short answer ("hasta enero", "la próxima
 * semana mejor") or one with a first-person cue. "¿Tienen curso en enero?"
 * and "el curso es en enero" arm nothing.
 */
export function comebackDueAt(
  text: string | null | undefined,
  msgTs: number,
  closedDates: readonly ClosedDate[] = CLIENT.closedDates ?? [],
): number | null {
  const body = text ?? "";
  if (!body.trim()) return null;
  // Clause by clause; a "?" closes a question even without a period after it.
  for (const clause of body.split(/(?<=\?)|[.!;\n…,]+/)) {
    if (/[?¿]/.test(clause)) continue;
    const n = normalizeText(clause);
    if (!n) continue;
    const until = deferUntilInText(clause, msgTs);
    if (until === null) continue;
    if (AGE_RE.test(n)) continue;
    const own = OWN_PLAN_RE.test(n);
    if (ASKING_RE.test(n) && !own) continue;
    if (!own && n.split(" ").length > 6) continue;
    const due = comebackDay(until, closedDates) + COMEBACK_HOUR * HOUR;
    const ahead = due - msgTs;
    if (ahead < COMEBACK_MIN_AHEAD_SECONDS || ahead > COMEBACK_MAX_AHEAD_SECONDS) return null;
    return due;
  }
  return null;
}

/** The row's dedupe key: one comeback per phone per target day. */
export function comebackKey(dueAt: number): string {
  return `cb:${ymd(dueAt)}`;
}

/** Row note: the variant decided when it was armed, and what the lead said. */
export function comebackNote(variant: ComebackVariant, said: string): string {
  return `${variant}|${said.replace(/\s+/g, " ").trim().slice(0, 140)}`;
}

export function comebackVariantOf(note: string | null | undefined): ComebackVariant {
  return (note ?? "").startsWith("enrol|") ? "enrol" : "trial";
}

// ---- the send-time gate (pure) -------------------------------------------------------

export interface ComebackGateInput {
  state: FollowupState;
  /** The variant the row was armed with. */
  variant: ComebackVariant;
  /** 10:00 of the day the lead gave (the row's first due time). */
  targetAt: number;
  handoffMarker: HandoffMarker | null;
  recent: readonly { direction: string; body: string | null; ts: number }[];
  pendingApproval: boolean;
  /** Other chasing rows of this phone: sent lately, or still waiting to go. */
  others: readonly { kind: string; status: string; due_at: number }[];
  /** On the track of a paid course that is running (services/course.ts courseTrack). */
  courseLead?: boolean;
}

export type ComebackVerdict =
  | { act: "send"; variant: ComebackVariant }
  | { act: "cancel"; reason: string }
  | { act: "defer"; retryAt: number; reason: string };

const CHASING = new Set<string>(DECLINE_CANCEL_KINDS.filter((k) => k !== "origin_ask"));

/**
 * Pure. THE answer for one due comeback. A lead who booked before and did not
 * come still gets it (that is who says "mejor en enero"); a lead who came
 * AFTER a trial comeback was armed does not (the post-trial chain owns them).
 */
export function comebackGate(input: ComebackGateInput): ComebackVerdict {
  const { state, variant } = input;
  const now = state.now;
  const cancel = (reason: string): ComebackVerdict => ({ act: "cancel", reason });
  const early = gateState(state);
  if (early && early.reason !== "booked_before" && early.reason !== "attended_trial") return cancel(early.reason);
  if (state.attended && variant === "trial") return cancel("attended_trial");
  // A running course has its own follow-ups; once it is over the comeback applies.
  if (input.courseLead) return cancel("course_lead");
  if (now - input.targetAt > COMEBACK_STALE_SECONDS) return cancel("stale");
  const chat = chatStop({ marker: input.handoffMarker, recent: input.recent, now });
  if (chat?.level === "hard") return cancel(chat.reason);
  const lastIn = state.contact?.last_inbound_at ?? 0;
  if (lastIn > 0 && now - lastIn < COMEBACK_RECENT_CHAT_SECONDS) return cancel("recent_chat");
  if (input.pendingApproval) {
    return { act: "defer", retryAt: shiftOutOfQuiet(now + PENDING_APPROVAL_DEFER_SECONDS), reason: "pending_approval" };
  }
  // Never a second voice: a follow-up we promised, or a one-to-one step that
  // went out these days (the drip waits for the lead's date too), already is
  // the comeback.
  if (alreadyCovered(input.others.filter((o) => o.status === "sent"), now)) return cancel("covered");
  // Another row is about to go: let it, and look again the day after. If it
  // went out, the line above closes this one; if its own gate dropped it, the
  // comeback is what is left for this lead.
  const waiting = input.others.filter((o) => CHASING.has(o.kind) && o.status !== "sent" && nearNow(o, now));
  if (waiting.length > 0) {
    const after = Math.max(now, ...waiting.map((o) => o.due_at)) + DAY;
    return { act: "defer", retryAt: shiftOutOfQuiet(after), reason: "waiting_other" };
  }
  // A bulk send in the last days: keep a distance, do not stack.
  const crowded = input.others.some((o) => o.kind === "blast" && nearNow(o, now));
  if (crowded) {
    return { act: "defer", retryAt: shiftOutOfQuiet(now + COMEBACK_SPACING_SECONDS), reason: "spacing" };
  }
  return { act: "send", variant };
}

type OtherRow = { kind: string; status: string; due_at: number };

/** Sent in the last 3 days, or waiting to go in the next 3. */
function nearNow(o: OtherRow, now: number): boolean {
  if (o.status === "sent") return o.due_at <= now && now - o.due_at < COMEBACK_SPACING_SECONDS;
  return (o.status === "scheduled" || o.status === "sending") && o.due_at - now < COMEBACK_SPACING_SECONDS;
}

/**
 * Pure. Someone already speaks to this lead these days: any one-to-one chasing
 * row near now (drip, course, post-trial, no-show, a promised follow-up,
 * another comeback), or a promised follow-up / comeback sent in the last 10
 * days (the same "quedamos en retomar"). A bulk send is not that.
 */
export function alreadyCovered(others: readonly OtherRow[], now: number): boolean {
  return others.some((o) => {
    if (!CHASING.has(o.kind) || o.kind === "blast") return false;
    if (nearNow(o, now)) return true;
    return (
      (o.kind === "custom" || o.kind === COMEBACK_KIND) &&
      o.status === "sent" &&
      o.due_at <= now &&
      now - o.due_at < COMEBACK_STALE_SECONDS
    );
  });
}

// ---- copy ------------------------------------------------------------------------------

function copyKey(variant: ComebackVariant, lang: Language): string {
  return `comeback${variant === "enrol" ? "Enrol" : "Trial"}${lang === "en" ? "En" : "Es"}`;
}

/** Pure. The free-form text, or null when the client has no copy for it. */
export function comebackText(variant: ComebackVariant, lang: Language, name: string | null | undefined): string | null {
  const copy = (CLIENT.copy as unknown as Record<string, string | undefined>)[copyKey(variant, lang)];
  if (!copy) return null;
  if (variant === "enrol" && !CLIENT.links.enrol) return null;
  const who = greetingName(name);
  return copy.replaceAll("{who}", who ? ` ${who}` : "").replaceAll("{enrol}", enrolLink(lang));
}

/** Template base name (language suffix added by `tpl`). */
export function comebackTemplateBase(variant: ComebackVariant): string {
  return `comeback_${variant}`;
}

/** Pure. The template body Meta gets: the same copy with {{1}} for the name. */
export function comebackTemplateBody(variant: ComebackVariant, lang: Language): string | null {
  const copy = (CLIENT.copy as unknown as Record<string, string | undefined>)[copyKey(variant, lang)];
  if (!copy) return null;
  if (variant === "enrol" && !CLIENT.links.enrol) return null;
  return copy.replace("{who}", " {{1}}").replaceAll("{enrol}", enrolLink(lang));
}

// ---- I/O -------------------------------------------------------------------------------

/**
 * Inbound hook (pipeline/inbound.ts): arm ONE comeback when a lead's message
 * defers to a date. Reads only on a detector hit. A later deferral replaces
 * the earlier one; the same date never arms twice. Fails soft.
 */
export async function armComebackFromInbound(env: Env, contact: Contact | null, body: string, now: number): Promise<number | null> {
  const dueAt = comebackDueAt(body, now);
  if (dueAt === null) return null;
  if (!contact || contact.status !== "lead" || channelOf(contact.phone) !== "wa") return null;
  if (!(await switchOn(env.DB, COMEBACK_SWITCH))) return null;
  if (await hasScheduledFollowupOfKind(env.DB, contact.phone, BOOKING_KINDS)) return null;
  const { attended } = await bookingHistory(env, contact.phone);
  await armComeback(env, contact.phone, dueAt, attended ? "enrol" : "trial", body);
  return dueAt;
}

/** Replace this phone's waiting comeback with one at `dueAt`. */
export async function armComeback(env: Env, phone: string, dueAt: number, variant: ComebackVariant, said: string): Promise<void> {
  await cancelFollowupsByKinds(env.DB, phone, [COMEBACK_KIND]);
  await scheduleOrReviveFollowup(env.DB, {
    phone,
    kind: COMEBACK_KIND,
    dueAt,
    airtableRecordId: comebackKey(dueAt),
    note: comebackNote(variant, said),
  });
}

/** 10:00 of the row's target day, from its key (falls back to the due time). */
export function comebackTargetAt(f: Pick<Followup, "airtable_record_id" | "due_at">): number {
  const m = /^cb:(\d{4})-(\d{2})-(\d{2})$/.exec(f.airtable_record_id ?? "");
  if (!m) return f.due_at;
  // CDMX is UTC-6 all year (no DST since 2022): 10:00 local = 16:00 UTC.
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), COMEBACK_HOUR + 6, 0, 0) / 1000);
}

export interface ComebackSendDeps {
  sendText: (env: Env, phone: string, body: string) => Promise<string>;
  sendTemplate: (env: Env, phone: string, name: string, lang: string, components?: unknown[]) => Promise<string>;
  isWindowClosed: (err: unknown) => boolean;
}

export type ComebackSendResult =
  | { outcome: "sent"; via: "text" | "template" }
  | { outcome: "no_copy" }
  | { outcome: "template_missing"; template: string; missing: boolean; error: string };

/**
 * Send the comeback copy: free-form when the window is open, else its
 * template (the English twin falls back to the approved Spanish one, as the
 * drip does). `textFirst: false` skips the free-form try (the caller already
 * knows the window is closed).
 */
export async function sendComeback(
  env: Env,
  contact: Contact,
  variant: ComebackVariant,
  deps: ComebackSendDeps,
  opts: { textFirst?: boolean } = {},
): Promise<ComebackSendResult> {
  const lang: Language = contact.lang === "en" ? "en" : "es";
  const name = parseQualification(contact).name || contact.name;
  const text = comebackText(variant, lang, name);
  if (!text) return { outcome: "no_copy" };
  if (opts.textFirst !== false) {
    try {
      await deps.sendText(env, contact.phone, text);
      return { outcome: "sent", via: "text" };
    } catch (err) {
      if (!deps.isWindowClosed(err)) throw err;
    }
  }
  const base = comebackTemplateBase(variant);
  const first = greetingName(name);
  try {
    await deps.sendTemplate(env, contact.phone, tpl(base, lang), lang, [nameParam(first, lang)]);
    return { outcome: "sent", via: "template" };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const missing = isTemplateMissingError(error);
    if (lang === "en" && missing) {
      try {
        await deps.sendTemplate(env, contact.phone, tpl(base, "es"), "es", [nameParam(first, "es")]);
        return { outcome: "sent", via: "template" };
      } catch {
        /* report the English failure */
      }
    }
    return { outcome: "template_missing", template: tpl(base, lang), missing, error };
  }
}

export type ComebackOutcome =
  | { outcome: "sent"; via: "text" | "template"; variant: ComebackVariant }
  | { outcome: "cancelled"; reason: string }
  | { outcome: "deferred"; retryAt: number; reason: string }
  | { outcome: "template_missing"; template: string; missing: boolean; error: string };

/** Rows of this phone sent in the last 10 days or due in the next 3 (one indexed read; [] on failure). */
async function otherChasingRows(env: Env, phone: string, selfId: number, now: number): Promise<{ kind: string; status: string; due_at: number }[]> {
  try {
    const r = await env.DB.prepare(
      `SELECT kind, status, due_at FROM followups
       WHERE phone = ?1 AND id <> ?2
         AND ((status = 'sent' AND due_at > ?3) OR (status IN ('scheduled', 'sending') AND due_at < ?4))`,
    )
      .bind(phone, selfId, now - COMEBACK_STALE_SECONDS, now + COMEBACK_SPACING_SECONDS)
      .all<{ kind: string; status: string; due_at: number }>();
    return r.results ?? [];
  } catch (err) {
    console.warn(`[comeback] spacing probe failed for ${phone}: ${String(err)}`);
    return [];
  }
}

/** A due `comeback` row. The caller (cron/followups.ts) marks / reschedules it. */
export async function processComeback(
  env: Env,
  f: Followup,
  contact: Contact | null,
  now: number,
  deps: ComebackSendDeps,
): Promise<ComebackOutcome> {
  if (!(await switchOn(env.DB, COMEBACK_SWITCH))) return { outcome: "cancelled", reason: "switch_off" };
  if (channelOf(f.phone) !== "wa") return { outcome: "cancelled", reason: "channel" };
  const state = await loadFollowupState(env, contact, now);
  const recent = contact ? await recentMessages(env.DB, f.phone, 30, now - 7 * DAY) : [];
  const campaignName =
    contact && contact.campaign_id !== null ? ((await getCampaign(env.DB, contact.campaign_id))?.name ?? null) : null;
  const verdict = comebackGate({
    state,
    variant: comebackVariantOf(f.note),
    targetAt: comebackTargetAt(f),
    handoffMarker: contact ? await getHandoffMarker(env.DB, f.phone) : null,
    recent,
    pendingApproval: contact ? await hasPendingApproval(env, f.phone) : false,
    others: await otherChasingRows(env, f.phone, f.id, now),
    courseLead: !!courseTrack({ contact, campaignName, recent, now }),
  });
  if (verdict.act === "cancel") return { outcome: "cancelled", reason: verdict.reason };
  if (verdict.act === "defer") return { outcome: "deferred", retryAt: verdict.retryAt, reason: verdict.reason };
  const res = await sendComeback(env, contact!, verdict.variant, deps);
  if (res.outcome === "no_copy") return { outcome: "cancelled", reason: "no_copy" };
  if (res.outcome === "template_missing") return res;
  return { outcome: "sent", via: res.via, variant: verdict.variant };
}

/**
 * A promised follow-up (`custom`) whose window is closed: instead of dropping
 * it, the comeback template goes out (a lead who came gets the sign-up one).
 * Only to a lead with no class on the books, never over a hand-off.
 */
export async function sendPromisedFallback(
  env: Env,
  contact: Contact | null,
  now: number,
  deps: ComebackSendDeps,
  /** The due `custom` row (left out of the "already covered" probe). */
  selfId = 0,
): Promise<ComebackOutcome> {
  if (!contact) return { outcome: "cancelled", reason: "no_contact" };
  if (!(await switchOn(env.DB, COMEBACK_SWITCH))) return { outcome: "cancelled", reason: "switch_off" };
  if (channelOf(contact.phone) !== "wa") return { outcome: "cancelled", reason: "channel" };
  const state = await loadFollowupState(env, contact, now);
  const early = gateState(state);
  if (early && early.reason !== "booked_before" && early.reason !== "attended_trial") {
    return { outcome: "cancelled", reason: early.reason };
  }
  const chat = chatStop({
    marker: await getHandoffMarker(env.DB, contact.phone),
    recent: await recentMessages(env.DB, contact.phone, 30, now - 7 * DAY),
    now,
  });
  if (chat?.level === "hard") return { outcome: "cancelled", reason: chat.reason };
  // A comeback (or another promise) that went out these days already said it.
  const others = (await otherChasingRows(env, contact.phone, selfId, now)).filter(
    (o) => o.status === "sent" && (o.kind === "custom" || o.kind === COMEBACK_KIND),
  );
  if (alreadyCovered(others, now)) return { outcome: "cancelled", reason: "covered" };
  const variant: ComebackVariant = state.attended ? "enrol" : "trial";
  const res = await sendComeback(env, contact, variant, deps, { textFirst: false });
  if (res.outcome === "no_copy") return { outcome: "cancelled", reason: "no_copy" };
  if (res.outcome === "template_missing") return res;
  return { outcome: "sent", via: res.via, variant };
}

// ---- owner backfill --------------------------------------------------------------------

export interface ComebackBackfillRow {
  /** Last four digits only: the route's answer is read by people and tools. */
  phone: string;
  said: string;
  /** CDMX date the comeback would land on. */
  date: string;
  variant: ComebackVariant;
}

export interface ComebackBackfillResult {
  dryRun: boolean;
  days: number;
  scanned: number;
  candidates: ComebackBackfillRow[];
  armed: number;
  skipped: { booked: number; alreadyArmed: number; past: number };
}

/** Pure. Per phone, the LATEST message that gives a date still ahead of `now`. */
export function backfillPicks(
  rows: readonly { phone: string; body: string | null; ts: number }[],
  now: number,
): { picks: Map<string, { dueAt: number; said: string; ts: number }>; past: number } {
  const latest = new Map<string, { dueAt: number; said: string; ts: number }>();
  for (const r of [...rows].sort((a, b) => a.ts - b.ts)) {
    const dueAt = comebackDueAt(r.body, r.ts);
    if (dueAt !== null) latest.set(r.phone, { dueAt, said: r.body ?? "", ts: r.ts });
  }
  let past = 0;
  for (const [phone, p] of latest) {
    if (p.dueAt <= now) {
      latest.delete(phone);
      past++;
    }
  }
  return { picks: latest, past };
}

/**
 * Owner-only (routes/admin-api.ts): arm the comebacks that dated deferrals of
 * the last `days` days should have left. A dry run unless `write`; either way
 * nothing is sent here, and every row still passes the send-time gate on its
 * date. One read of recent inbound lead messages, then a few probes per pick.
 */
export async function backfillComebacks(
  env: Env,
  opts: { days: number; write: boolean; now: number },
): Promise<ComebackBackfillResult> {
  const days = Math.min(Math.max(Math.trunc(opts.days) || 30, 1), 45);
  const r = await env.DB.prepare(
    `SELECT m.phone AS phone, m.body AS body, m.ts AS ts
     FROM messages m JOIN contacts c ON c.phone = m.phone
     WHERE m.direction = 'in' AND m.ts > ?1 AND c.status = 'lead'
       AND (m.body LIKE '%semana%' OR m.body LIKE '%mes%' OR m.body LIKE '%quincena%' OR m.body LIKE '%a_o%'
            OR m.body LIKE '%enero%' OR m.body LIKE '%febrero%' OR m.body LIKE '%marzo%' OR m.body LIKE '%abril%'
            OR m.body LIKE '%regres%' OR m.body LIKE '%vuelv%' OR m.body LIKE '%a partir%' OR m.body LIKE '%next %')
     ORDER BY m.ts ASC LIMIT 5000`,
  )
    .bind(opts.now - days * DAY)
    .all<{ phone: string; body: string | null; ts: number }>();
  const rows = r.results ?? [];
  const { picks, past } = backfillPicks(rows, opts.now);
  const out: ComebackBackfillResult = {
    dryRun: !opts.write,
    days,
    scanned: rows.length,
    candidates: [],
    armed: 0,
    skipped: { booked: 0, alreadyArmed: 0, past },
  };
  for (const [phone, p] of picks) {
    if (out.candidates.length >= 200) break;
    if (channelOf(phone) !== "wa") continue;
    if (await hasScheduledFollowupOfKind(env.DB, phone, BOOKING_KINDS)) {
      out.skipped.booked++;
      continue;
    }
    if (await hasScheduledFollowupOfKind(env.DB, phone, [COMEBACK_KIND])) {
      out.skipped.alreadyArmed++;
      continue;
    }
    const variant: ComebackVariant = (await bookingHistory(env, phone)).attended ? "enrol" : "trial";
    out.candidates.push({ phone: `…${phone.slice(-4)}`, said: p.said.replace(/\s+/g, " ").trim().slice(0, 100), date: ymd(p.dueAt), variant });
    if (opts.write) {
      await armComeback(env, phone, p.dueAt, variant, p.said);
      out.armed++;
    }
  }
  return out;
}
