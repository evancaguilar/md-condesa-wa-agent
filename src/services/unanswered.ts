// «💬 Esperando respuesta» — conversations where the LEAD wrote last and
// nobody answered (2026-11-12).
//
// Three real chats from 2026-11-11 died silently and nothing in the panel
// listed them:
//   1. staff tapped «Tomar control» (override, no expiry); the lead later asked
//      «Hoy a la misma hora vdd?» — the bot is silenced, staff never answered;
//   2. «Si por favor» to a post-trial template: only the holding line went out,
//      the approval was DISCARDED (a discarded row never reaches «Sin
//      responder», which only lists EXPIRED approvals — owed-approvals.ts);
//   3. a student wrote «Buena noche. Una pregunta»: the student gate sends no
//      bot reply.
//
// Rules (all pure, unit-tested in test/unanswered.test.ts):
//   - Walk the chat newest → oldest. Holding lines (meta.holding, the exact
//     holding/student-ack texts) are NOT an answer from us: skipped.
//   - Inbound that does NOT need an answer is skipped too: reactions, stickers
//     alone, and pure closers (classifyInbound). A plain acknowledgement
//     ("ok", "va", "sí", 👍) counts as a closer ONLY when our last real message
//     was not a question — "¿Te aparto el jueves 5 pm?" → "Va" needs a reply.
//   - The first message that counts decides: an outbound (bot, staff panel,
//     WA Business echo) ⇒ answered; an inbound that needs an answer ⇒ waiting.
//     A baja/opt-out inbound ends the walk (it never qualifies by itself).
//   - Waiting since = the OLDEST unanswered inbound of that streak; it shows
//     once that is ≥ UNANSWERED_MIN_WAIT_SEC old and ≤ 7 days old.
//   - A pending approval for the phone hides the row (it is already in
//     Aprobaciones). Discarded / expired approvals never hide it — they are
//     shown as the reason. «Ya lo atendí» is a kv marker keyed by phone + the
//     newest unanswered inbound's wamid, so a NEW inbound brings the row back.
//
// The I/O half (four set-based D1 reads per computation, no per-row queries)
// lives in services/unanswered-db.ts.

import { normalizeText } from "../pipeline/campaigns.js";
import { isOptOut } from "../pipeline/opt-out.js";
import { isReminderConfirmText } from "../pipeline/reminder-reply.js";
import { HOLDING_LINE, HOLDING_LINE_EN } from "./slack-timeouts.js";
import { HOLDING_LINE_EN as HOLDING_LINE_EN_V2 } from "./holding-line.js";
import { cdmxParts } from "../cron/time.js";
import { OWED_MAX_AGE_SEC } from "./owed-approvals.js";
import { HANDOFF_HOLD_SECONDS, handoffLive, promisesHumanContact, type HandoffMarker } from "../pipeline/handoff.js";
import { comparePriority, priorityBadge, priorityRank, type PriorityVerdict, type UnansweredPriority } from "./unanswered-priority.js";

/** The lead must have waited this long before the row shows (live turn + approval flow first). */
export const UNANSWERED_MIN_WAIT_SEC = 20 * 60;
/** Only inbound from the last 7 days (older = re-engagement, not a reply). */
export const UNANSWERED_MAX_AGE_SEC = 7 * 86400;
/** Rows returned, newest first. */
export const UNANSWERED_LIMIT = 60;
/** Contacts examined per computation (rows-read bound on the candidate scan). */
export const UNANSWERED_CANDIDATE_LIMIT = 400;
/** Messages per chat read in the walk-back (second pass). */
export const UNANSWERED_TAIL_LIMIT = 12;
/** Slack: ping #wa-leads once a chat has waited this long… */
export const UNANSWERED_SLACK_AFTER_SEC = 60 * 60;
/** …inside 08:00–21:30 CDMX (minutes since midnight, end exclusive). */
export const UNANSWERED_SLACK_START_MIN = 8 * 60;
export const UNANSWERED_SLACK_END_MIN = 21 * 60 + 30;
/** The cron only looks back this far (a reminder is for fresh silences; keeps its scan small). */
export const UNANSWERED_SLACK_LOOKBACK_SEC = 24 * 3600;
/** Lines in one Slack reminder before "+N más". */
export const UNANSWERED_SLACK_MAX_LINES = 15;
/**
 * The panel's shared cache (kv) is reused for this long by every browser
 * (the UI polls every 2 min). A full 7-day computation is ~2–4k rows read, so
 * this caps the panel at ≤ 12 computations/h no matter how many tabs are open;
 * «Ya lo atendí» edits the cache in place, a reply clears within ≤ 5 min.
 */
export const UNANSWERED_CACHE_TTL_SEC = 5 * 60;
/** The cron reuses the shared list this fresh instead of recomputing (two ticks per quarter hour share one computation). */
export const UNANSWERED_CRON_CACHE_TTL_SEC = 10 * 60;
/** Truncation of the lead's message in the panel / Slack. */
export const UNANSWERED_BODY_MAX = 160;

export const UNANSWERED_CACHE_KEY = "unanswered_cache";

/** kv marker: staff tapped «Ya lo atendí» on this inbound. */
export function unansweredDoneKey(phone: string, wamid: string): string {
  return `unanswered_done:${phone}:${wamid}`;
}
/** kv marker: the Slack reminder already listed this inbound. */
export function unansweredPingKey(phone: string, wamid: string): string {
  return `unanswered_ping:${phone}:${wamid}`;
}

// ---------------------------------------------------------------------------
// Message classification
// ---------------------------------------------------------------------------

export interface TailMsg {
  wamid: string;
  direction: string; // in | out_bot | out_human | out_human_echo
  body: string | null;
  ts: number;
  meta: string | null;
}

/**
 * Outbound texts that are a "we'll answer you" placeholder, not an answer:
 * both holding lines (ES + the two EN variants in the tree) plus whatever
 * extra the caller passes (the client's student acknowledgement copy).
 */
export function holdingTexts(extra: ReadonlyArray<string | null | undefined> = []): Set<string> {
  const s = new Set<string>([HOLDING_LINE, HOLDING_LINE_EN, HOLDING_LINE_EN_V2]);
  for (const t of extra) if (t && t.trim()) s.add(t.trim());
  return s;
}

/** Pure. An outbound that is NOT an answer (holding line / ack placeholder). */
export function isHoldingMessage(m: TailMsg, holding: ReadonlySet<string>): boolean {
  if (m.direction === "in") return false;
  const meta = m.meta ?? "";
  if (/"holding"\s*:\s*(1|true)/.test(meta)) return true;
  if (holding.has((m.body ?? "").trim())) return true;
  // 2026-12-01: a BOT reply that promises a person will contact the lead
  // ("nuestro gerente de ventas te va a contactar") is a placeholder too —
  // the promise is owed by a human. A staff message is a human answer.
  return m.direction === "out_bot" && promisesHumanContact(m.body);
}

/**
 * Closers that never need an answer: thanks / farewells / "ahí estaré".
 * Normalized (normalizeText: lowercase, no accents, no punctuation).
 * Exported for the report + tests.
 */
export const THANKS_PHRASES: readonly string[] = [
  "muchisimas gracias",
  "muchas gracias",
  "mil gracias",
  "gracias a ti",
  "gracias a usted",
  "gracias a ustedes",
  "gracias igualmente",
  "gracias",
  "grax",
  "igualmente",
  "de nada",
  "thank you",
  "thanks",
  "thx",
  "nos vemos manana",
  "nos vemos pronto",
  "nos vemos",
  "hasta manana",
  "hasta luego",
  "hasta pronto",
  "bye",
  "adios",
  "saludos",
  "bonito dia",
  "bonita tarde",
  "lindo dia",
  "excelente dia",
  "ahi estare",
  "alli estare",
  "ahi estaremos",
  "ahi nos vemos",
  // blessings — a closer, never a question (2026-12-01 acknowledgement gate)
  "primero dios",
  "si dios quiere",
  "dios quiera",
  "dios mediante",
  "con el favor de dios",
  "gracias a dios",
  "dios te bendiga",
  "dios le bendiga",
  "dios lo bendiga",
  "dios la bendiga",
  "dios los bendiga",
  "dios les bendiga",
  "bendiciones",
  "amen",
];

/**
 * Acknowledgements: a closer after a statement, but a YES (needs action) after
 * our question. Normalized.
 */
export const ACK_PHRASES: readonly string[] = [
  "de acuerdo",
  "muy bien",
  "sale y vale",
  "ok",
  "okay",
  "okey",
  "oki",
  "okis",
  "okas",
  "va",
  "vale",
  "sale",
  "perfecto",
  "perfect",
  "excelente",
  "entendido",
  "enterado",
  "listo",
  "genial",
  "super",
  "claro",
  "si",
];

/** Emoji that read as 👍 / thanks when they are the whole message. */
const ACK_EMOJI = new Set<number>(
  ["👍", "👌", "🙏", "❤", "♥", "🙌", "😊", "☺", "😁", "😀", "😃", "🤝", "✅", "💪", "👏", "🫡", "🥰", "😍", "💯", "🤗"].map(
    (e) => e.codePointAt(0)!,
  ),
);

export type InboundClass = "needs" | "thanks" | "ack" | "ignore" | "optout";

/** Greedy longest-phrase tokenization: every token must belong to a phrase. */
function consumeAll(words: string[], phrases: ReadonlyArray<{ w: string[]; kind: "thanks" | "ack" }>): "thanks" | "ack" | null {
  let i = 0;
  let sawAck = false;
  while (i < words.length) {
    let hit: { w: string[]; kind: "thanks" | "ack" } | null = null;
    for (const p of phrases) {
      if (p.w.length > words.length - i) continue;
      let ok = true;
      for (let k = 0; k < p.w.length; k++) if (words[i + k] !== p.w[k]) { ok = false; break; }
      if (ok && (!hit || p.w.length > hit.w.length)) hit = p;
    }
    if (!hit) return null;
    if (hit.kind === "ack") sawAck = true;
    i += hit.w.length;
  }
  return sawAck ? "ack" : "thanks";
}

const PHRASES: ReadonlyArray<{ w: string[]; kind: "thanks" | "ack" }> = [
  ...THANKS_PHRASES.map((p) => ({ w: p.split(" "), kind: "thanks" as const })),
  ...ACK_PHRASES.map((p) => ({ w: p.split(" "), kind: "ack" as const })),
];

/** Pure. True when the text is only emoji from ACK_EMOJI (modifiers allowed). */
function isAckEmojiOnly(raw: string): boolean {
  const s = raw.replace(/[\s️‍]/gu, "").replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "");
  if (!s) return false;
  for (const ch of s) if (!ACK_EMOJI.has(ch.codePointAt(0)!)) return false;
  return true;
}

/**
 * Pure. Conservative: anything not clearly a closer NEEDS an answer.
 *  - "[reaccionó …]" / "[quitó su reacción]" / a bare sticker → ignore;
 *  - opt-out ("baja", "ya no me manden mensajes") → optout;
 *  - a "?" anywhere, or > 60 normalized chars → needs;
 *  - only THANKS phrases (or "ahí estaré") → thanks; any ACK phrase (or an
 *    ack emoji alone) → ack; any other word → needs.
 */
export function classifyInbound(m: Pick<TailMsg, "body" | "meta">): InboundClass {
  const raw = (m.body ?? "").trim();
  if (/^\[(reaccion|quit[oó] su reacci)/i.test(raw)) return "ignore";
  const meta = m.meta ?? "";
  const sticker = /"type"\s*:\s*"sticker"/.test(meta);
  if (sticker && (raw === "" || raw === "[sticker]")) return "ignore";
  if (!raw) return sticker ? "ignore" : "needs";
  if (isOptOut(raw)) return "optout";
  if (raw.includes("?") || raw.includes("¿")) return "needs";
  const norm = normalizeText(raw);
  if (!norm) return isAckEmojiOnly(raw) ? "ack" : "needs";
  if (norm.length > 60) return "needs";
  if (isReminderConfirmText(raw)) return "thanks";
  return consumeAll(norm.split(" "), PHRASES) ?? "needs";
}

/** Pure. Our message asks the lead something (so "va"/"ok"/👍 is an answer to act on). */
export function isQuestion(body: string | null): boolean {
  return /[?¿]/.test(body ?? "");
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

export type TailVerdict =
  | { kind: "answered" }
  | { kind: "quiet" }
  | {
      kind: "waiting";
      /** Newest inbound that needs an answer (its wamid keys the markers). */
      last: TailMsg;
      /** Oldest unanswered inbound of the streak. */
      since: number;
      /** Lead messages walked (need an answer, or an ack after our question), newest first. */
      streak?: TailMsg[];
      /** Our placeholders skipped in the walk (holding lines, acks, promises), newest first. */
      placeholders?: TailMsg[];
      /**
       * Set when the row is listed ONLY because a promise is unpaid (the bot
       * answered after it, so the walk alone says "answered"): its wamid keys
       * «Ya lo atendí» and the Slack markers instead of `last`'s.
       */
      promise?: TailMsg;
    };

/**
 * Pure. `tail` newest first. "answered" = a real outbound came after the
 * lead's last message that needs one; "quiet" = nothing to answer in what was
 * read (closers only, a baja, or an empty tail). A "waiting" verdict on a
 * SHORT tail can understate `since`; the I/O layer re-reads a longer tail for
 * every chat that is not "answered".
 */
export function judgeTail(tail: readonly TailMsg[], holding: ReadonlySet<string>): TailVerdict {
  let last: TailMsg | null = null;
  let since: number | null = null;
  const acks: TailMsg[] = []; // skipped acknowledgements, newest first
  const streak: TailMsg[] = [];
  const placeholders: TailMsg[] = [];
  let answered = false;
  for (const m of tail) {
    if (m.direction !== "in") {
      if (isHoldingMessage(m, holding)) {
        placeholders.push(m);
        continue;
      }
      // First real message from us. Acks right after our QUESTION are a yes
      // that needs action ("¿Te agendo el jueves?" → "Va").
      if (isQuestion(m.body) && acks.length) {
        if (!last) last = acks[0]!;
        const oldestAck = acks[acks.length - 1]!.ts;
        since = since === null ? oldestAck : Math.min(since, oldestAck);
        streak.push(...acks);
      }
      answered = true;
      break;
    }
    const c = classifyInbound(m);
    if (c === "optout") break;
    if (c === "ignore" || c === "thanks") continue;
    if (c === "ack") {
      acks.push(m);
      continue;
    }
    // needs an answer
    if (!last) last = m;
    since = m.ts;
    streak.push(m);
  }
  if (last && since !== null) {
    const from = since;
    return { kind: "waiting", last, since, streak, placeholders: placeholders.filter((p) => p.ts >= from) };
  }
  return { kind: answered ? "answered" : "quiet" };
}

// ---------------------------------------------------------------------------
// The promise nobody paid (2026-12-21)
// ---------------------------------------------------------------------------
//
// Yazmin, 2026-12-21: the bot told her twice that a person from the team
// would write, she answered "Muchas gracias!!! Igualmente" and a 🙏, the bot
// said "¡Felices fiestas!" back — and the walk above stopped at that goodbye
// ("answered"). The chat left «Esperando respuesta» with the promise unpaid.
// A promise is owed by a PERSON: only a staff message (panel `out_human`,
// WhatsApp-app echo `out_human_echo`), «Ya lo atendí» or «Reactivar
// seguimiento» settles it. Bot replies after it never do.

function isStaffDirection(direction: string): boolean {
  return direction === "out_human" || direction === "out_human_echo";
}

/** Pure. A BOT message that promises a person will write (reply text, or a promo hand-off ack). */
export function isBotPromise(m: Pick<TailMsg, "direction" | "body">, promoAcks: ReadonlySet<string> = new Set()): boolean {
  if (m.direction !== "out_bot") return false;
  const b = (m.body ?? "").trim();
  return promoAcks.has(b) || promisesHumanContact(b);
}

export interface OwedPromiseInput {
  /** The chat's newest messages, newest first (any length; the walk stops early). */
  tail: readonly TailMsg[];
  /** kv handoff:<phone>. Its `cleared` stamp («Reactivar seguimiento») settles everything before it. */
  marker: HandoffMarker | null;
  /** kv promise_done:<phone> («Ya lo atendí»): everything at or before it is settled. */
  doneTs: number | null;
  promoAcks?: ReadonlySet<string>;
  now: number;
}

/**
 * Pure. The newest bot promise no person has answered yet, or null.
 * Walk newest → oldest inside the hold window (HANDOFF_HOLD_SECONDS, after any
 * «Reactivar» / «Ya lo atendí» stamp): a staff message first ⇒ settled; a bot
 * promise first ⇒ owed. When the tail read does not reach back to a live
 * marker (a long chat after the promise) and no staff message showed up, the
 * marker stands in for the promise: listing a settled chat costs one «Ya lo
 * atendí», missing an owed one costs a lead. A marker the tail DOES cover with
 * no promise in it (a draft that was discarded or replaced) owes nothing.
 */
export function owedPromise(f: OwedPromiseInput): TailMsg | null {
  const floor = Math.max(
    f.now - HANDOFF_HOLD_SECONDS,
    f.marker?.cleared ? f.marker.ts : 0,
    f.doneTs ?? 0,
  );
  const acks = f.promoAcks ?? new Set<string>();
  let oldest = Infinity;
  for (const m of f.tail) {
    if (m.ts <= floor) return null;
    oldest = Math.min(oldest, m.ts);
    if (m.direction === "in") continue;
    if (isStaffDirection(m.direction)) return null;
    if (isBotPromise(m, acks)) return m;
  }
  const mk = f.marker;
  if (mk && handoffLive(mk, f.now) && mk.ts > floor && mk.ts < oldest) {
    return { wamid: `handoff:${mk.ts}`, direction: "out_bot", body: mk.text ?? null, ts: mk.ts, meta: null };
  }
  return null;
}

/**
 * Pure. The verdict a chat gets once its unpaid promise is known.
 *  - Already waiting (the lead wrote last): unchanged — the promise is in its
 *    placeholders or the hand-off marker, and the priority says 🤝 PROMESA.
 *  - Otherwise (answered / quiet): waiting since the promise. `last` = the
 *    lead's newest message that is not a bare reaction (the panel shows it),
 *    or, with none in the tail, the promise itself.
 */
export function withOwedPromise(base: TailVerdict, tail: readonly TailMsg[], promise: TailMsg | null): TailVerdict {
  if (!promise || base.kind === "waiting") return base;
  const inbound = tail.filter((m) => m.direction === "in");
  const shown = inbound.find((m) => classifyInbound(m) !== "ignore") ?? inbound[0] ?? promise;
  return { kind: "waiting", last: shown, since: promise.ts, streak: [], placeholders: [promise], promise };
}

// ---------------------------------------------------------------------------
// Why the bot is not answering
// ---------------------------------------------------------------------------

export type UnansweredReason =
  | { code: "human_override"; until: number }
  | { code: "student" }
  | { code: "bot_off" }
  | { code: "approval_discarded"; approvalId: number }
  | { code: "approval_expired"; approvalId: number }
  | { code: "approval_other"; approvalId: number; status: string }
  /** Pinned by hand (services/unanswered-pins.ts). */
  | { code: "pinned"; note: string };

export interface ReasonFacts {
  now: number;
  botEnabled: boolean;
  status: string | null;
  overrideUntil: number | null;
  /** Newest approval for the phone, any status. */
  latestApproval: { id: number; status: string; createdAt: number } | null;
  /** Oldest unanswered inbound. */
  since: number;
}

/** Pure. Known reasons the bot is silent (empty = unknown: e.g. a dead turn). */
export function reasonsFor(f: ReasonFacts): UnansweredReason[] {
  const out: UnansweredReason[] = [];
  if (f.overrideUntil && f.overrideUntil > f.now) out.push({ code: "human_override", until: f.overrideUntil });
  if (f.status === "student") out.push({ code: "student" });
  if (!f.botEnabled) out.push({ code: "bot_off" });
  const a = f.latestApproval;
  // Only an approval queued for THIS silence explains it (not one from last week).
  if (a && a.createdAt >= f.since - 60) {
    if (a.status === "discarded") out.push({ code: "approval_discarded", approvalId: a.id });
    else if (a.status === "expired") out.push({ code: "approval_expired", approvalId: a.id });
    else if (a.status !== "pending") out.push({ code: "approval_other", approvalId: a.id, status: a.status });
  }
  return out;
}

/** Spanish label for the panel / Slack. */
export function reasonLabel(r: UnansweredReason): string {
  switch (r.code) {
    case "human_override":
      return "🙋 control humano activo";
    case "student":
      return "🎓 alumno (el bot no contesta)";
    case "bot_off":
      return "⏸ bot apagado";
    case "approval_discarded":
      return `🗑 aprobación #${r.approvalId} descartada`;
    case "approval_expired":
      return `⏱ aprobación #${r.approvalId} expirada`;
    case "approval_other":
      return `aprobación #${r.approvalId} (${r.status}) sin envío`;
    case "pinned":
      return `📌 ${r.note || "marcado para seguimiento"}`;
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export interface UnansweredItem {
  phone: string;
  name: string | null;
  status: string | null;
  /** Newest unanswered inbound (wamid keys «Ya lo atendí» + the Slack marker). */
  wamid: string;
  lastBody: string;
  lastTs: number;
  /** Oldest unanswered inbound of the streak = "esperando desde". */
  since: number;
  reasons: UnansweredReason[];
  /** unanswered-priority.ts class (absent on rows cached before 2026-12-01 = normal). */
  priority?: UnansweredPriority;
  /** Short Spanish reason for the class ("" for normal). */
  priorityWhy?: string;
}

export interface CandidateFacts {
  phone: string;
  name: string | null;
  status: string | null;
  overrideUntil: number | null;
  verdict: TailVerdict;
  latestApproval: { id: number; status: string; createdAt: number } | null;
  hasPending: boolean;
  /** «Ya lo atendí» set for verdict.last.wamid. */
  handled: boolean;
  /** classifyPriority over this chat (absent = normal). */
  priority?: PriorityVerdict;
}

/**
 * Pure. Dedupe against «⏱ Sin responder» (owed-approvals.ts lists the newest
 * EXPIRED approval per phone for 7 days until «Ya lo atendí»): when the newest
 * approval was queued for THIS silence and expired within that window, the
 * chat lives there (or was already marked handled there) — not here.
 */
export function isInOwedList(
  latest: { status: string; createdAt: number } | null,
  since: number,
  now: number,
): boolean {
  return (
    !!latest &&
    latest.status === "expired" &&
    latest.createdAt >= since - 60 &&
    now - latest.createdAt <= OWED_MAX_AGE_SEC
  );
}

export function truncateBody(s: string, max = UNANSWERED_BODY_MAX): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Pure. Final list, newest last-message first, capped. */
export function selectUnanswered(
  rows: readonly CandidateFacts[],
  o: { now: number; botEnabled: boolean; maxAgeSec?: number; minWaitSec?: number; limit?: number },
): UnansweredItem[] {
  const maxAge = o.maxAgeSec ?? UNANSWERED_MAX_AGE_SEC;
  const minWait = o.minWaitSec ?? UNANSWERED_MIN_WAIT_SEC;
  const out: UnansweredItem[] = [];
  for (const r of rows) {
    if (r.status === "opted_out") continue;
    if (r.verdict.kind !== "waiting") continue;
    if (r.hasPending || r.handled) continue;
    const { last, since } = r.verdict;
    if (o.now - since < minWait) continue;
    if (o.now - last.ts > maxAge) continue;
    out.push({
      phone: r.phone,
      name: r.name,
      status: r.status,
      wamid: r.verdict.promise?.wamid ?? last.wamid,
      lastBody: truncateBody(last.body ?? ""),
      lastTs: last.ts,
      since,
      reasons: reasonsFor({
        now: o.now,
        botEnabled: o.botEnabled,
        status: r.status,
        overrideUntil: r.overrideUntil,
        latestApproval: r.latestApproval,
        since,
      }),
      priority: r.priority?.priority ?? "normal",
      priorityWhy: r.priority?.why ?? "",
    });
  }
  return sortAndCap(out, o.limit ?? UNANSWERED_LIMIT);
}

/**
 * Pure. The cap keeps the most urgent classes and, within a class, the
 * freshest chats (a week-old silence must not crowd out today's); the list is
 * then shown by class, longest wait first (2026-12-01).
 */
export function sortAndCap(items: readonly UnansweredItem[], limit: number = UNANSWERED_LIMIT): UnansweredItem[] {
  const kept = [...items]
    .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || b.lastTs - a.lastTs || (a.phone < b.phone ? -1 : 1))
    .slice(0, limit);
  return kept.sort(comparePriority);
}

// ---------------------------------------------------------------------------
// Cache + Slack reminder
// ---------------------------------------------------------------------------

export interface UnansweredCache {
  at: number;
  /** Look-back the list was computed with (the cron's 24 h list is a subset). */
  maxAgeSec: number;
  items: UnansweredItem[];
}

/** Pure. Parses the kv cache; null when missing/garbled/too old. */
export function parseCache(raw: string | null, now: number, ttlSec: number, needMaxAgeSec: number): UnansweredCache | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as UnansweredCache;
    if (typeof c?.at !== "number" || !Array.isArray(c.items)) return null;
    if (now - c.at > ttlSec || now < c.at - 5) return null;
    if ((c.maxAgeSec ?? 0) < needMaxAgeSec) return null;
    return c;
  } catch {
    return null;
  }
}

/** Pure. 08:00 ≤ CDMX time < 21:30. */
export function inReminderWindow(now: number): boolean {
  const p = cdmxParts(now);
  const min = p.hour * 60 + p.minute;
  return min >= UNANSWERED_SLACK_START_MIN && min < UNANSWERED_SLACK_END_MIN;
}

/** Pure. Classes whose reminders repeat (dinero / queja / promesa). */
export function isUrgentItem(it: Pick<UnansweredItem, "priority">): boolean {
  return it.priority === "dinero" || it.priority === "queja" || it.priority === "promesa";
}

/**
 * Pure. Items due for the #wa-leads reminder by time (marker filtering is the
 * caller's): waited >= 60 min; a normal chat only while its last message is
 * < 24 h old (once per message, unchanged), an urgent one for as long as it is
 * listed (the caller repeats it every UNANSWERED_REPEAT_SEC).
 */
export function dueForReminder(items: readonly UnansweredItem[], now: number): UnansweredItem[] {
  return items.filter(
    (it) =>
      now - it.since >= UNANSWERED_SLACK_AFTER_SEC &&
      (isUrgentItem(it) || now - it.lastTs <= UNANSWERED_SLACK_LOOKBACK_SEC),
  );
}

/** Repeat cadence for urgent chats (owner alert + #wa-leads), staffed hours only. */
export const UNANSWERED_REPEAT_SEC = 2 * 3600;
/** Owner alert once an urgent chat has waited this long (inside staffed hours). */
export const UNANSWERED_OWNER_ALERT_AFTER_SEC = 30 * 60;
/** Lines in one owner alert before "+N más". */
export const UNANSWERED_ALERT_MAX_LINES = 10;
/** Twice-daily digest: chats that waited more than this many STAFFED seconds. */
export const UNANSWERED_DIGEST_AFTER_STAFFED_SEC = 4 * 3600;
/** Digest slots (CDMX minute of day they open; each runs once a day, until the next slot / 21:30). */
export const UNANSWERED_DIGEST_SLOTS: ReadonlyArray<{ id: "am" | "pm"; startMin: number; endMin: number }> = [
  { id: "am", startMin: 8 * 60 + 5, endMin: 15 * 60 },
  { id: "pm", startMin: 15 * 60, endMin: UNANSWERED_SLACK_END_MIN },
];

/** kv marker: last owner alert for this silence (keyed by its start, so new messages don't re-alert). */
export function unansweredAlertKey(phone: string, since: number): string {
  return `unanswered_alert:${phone}:${since}`;
}
/** kv marker: the digest of this CDMX day + slot went out. */
export function unansweredDigestKey(day: string, slot: "am" | "pm"): string {
  return `unanswered_digest:${day}:${slot}`;
}

/**
 * Pure. Which items get a #wa-leads line this tick. `lastPing` = epoch of the
 * last reminder that listed the item's wamid (kv unansweredPingKey), absent =
 * never. Normal chats: once per message. Urgent: again every 2 h.
 */
export function teamReminderBatch(
  items: readonly UnansweredItem[],
  now: number,
  lastPing: ReadonlyMap<string, number>,
): UnansweredItem[] {
  return dueForReminder(items, now).filter((it) => {
    const at = lastPing.get(unansweredPingKey(it.phone, it.wamid));
    if (at === undefined) return true;
    return isUrgentItem(it) && now - at >= UNANSWERED_REPEAT_SEC;
  });
}

/**
 * Pure. Urgent chats due for the #evan-alerts line: waited >= 30 min and never
 * alerted for this silence, or alerted >= 2 h ago. Called only inside staffed
 * hours, so the first tick after 08:00 picks up everything that piled up at
 * night (the last alert was >= 10 h earlier).
 */
export function ownerAlertBatch(
  items: readonly UnansweredItem[],
  now: number,
  lastAlert: ReadonlyMap<string, number>,
): UnansweredItem[] {
  return items.filter((it) => {
    if (!isUrgentItem(it)) return false;
    if (now - it.since < UNANSWERED_OWNER_ALERT_AFTER_SEC) return false;
    const at = lastAlert.get(unansweredAlertKey(it.phone, it.since));
    return at === undefined || now - at >= UNANSWERED_REPEAT_SEC;
  });
}

/** Pure. Seconds of [from, to) that fall inside 08:00–21:30 CDMX. */
export function staffedSecondsBetween(from: number, to: number): number {
  if (to <= from) return 0;
  const DAY_S = 86400;
  const off = -6 * 3600; // CDMX, fixed UTC-6 (no DST since 2022)
  let total = 0;
  const firstDay = Math.floor((from + off) / DAY_S);
  const lastDay = Math.floor((to + off) / DAY_S);
  for (let d = firstDay; d <= lastDay; d++) {
    const open = d * DAY_S - off + UNANSWERED_SLACK_START_MIN * 60;
    const close = d * DAY_S - off + UNANSWERED_SLACK_END_MIN * 60;
    total += Math.max(0, Math.min(to, close) - Math.max(from, open));
  }
  return total;
}

/** Pure. The digest slot open at `now` (CDMX), or null. */
export function digestSlotAt(now: number): "am" | "pm" | null {
  const p = cdmxParts(now);
  const min = p.hour * 60 + p.minute;
  return UNANSWERED_DIGEST_SLOTS.find((s) => min >= s.startMin && min < s.endMin)?.id ?? null;
}

/** Pure. Every listed chat that has waited more than 4 staffed hours, by class then wait. */
export function digestItems(items: readonly UnansweredItem[], now: number): UnansweredItem[] {
  return items
    .filter((it) => staffedSecondsBetween(it.since, now) > UNANSWERED_DIGEST_AFTER_STAFFED_SEC)
    .sort(comparePriority);
}

function itemLine(it: UnansweredItem, now: number, chat: (phone: string) => string | null, withReasons = true): string {
  const who = it.name && it.name.trim() ? `*${it.name.trim()}* (${it.phone})` : `*${it.phone}*`;
  const badge = priorityBadge(it.priority);
  const why = withReasons && it.reasons.length ? ` — ${it.reasons.map(reasonLabel).join(", ")}` : "";
  const pwhy = it.priorityWhy ? ` — ${it.priorityWhy}` : "";
  const url = chat(it.phone);
  return `• ${badge ? `${badge} · ` : ""}${who} — espera ${waitedLabel(now - it.since)} — «${truncateBody(it.lastBody, 100)}»${pwhy}${why}${url ? ` <${url}|💬 Abrir>` : ""}`;
}

/** Pure. ONE #evan-alerts line per tick for the urgent chats (no @here). */
export function ownerAlertText(
  items: readonly UnansweredItem[],
  now: number,
  links: { panel: string; chat: (phone: string) => string | null },
): string {
  const sorted = [...items].sort(comparePriority);
  const shown = sorted.slice(0, UNANSWERED_ALERT_MAX_LINES);
  const n = items.length;
  return (
    `📣 *${n} ${n === 1 ? "chat espera" : "chats esperan"} a una persona* (dinero, queja o le prometimos que alguien le escribe):\n` +
    shown.map((it) => itemLine(it, now, links.chat, false)).join("\n") +
    (n > shown.length ? `\n…y ${n - shown.length} más.` : "") +
    `\n<${links.panel}|Abrir «Esperando respuesta»> — se repite cada 2 h (08:00–21:30) hasta que alguien conteste o marque «Ya lo atendí».`
  );
}

/** Pure. The 08:05 / 15:00 digest (count first, <= 15 lines, panel link). */
export function digestText(
  items: readonly UnansweredItem[],
  now: number,
  links: { panel: string; chat: (phone: string) => string | null },
): string {
  const shown = items.slice(0, UNANSWERED_SLACK_MAX_LINES);
  const n = items.length;
  return (
    `📋 *${n} ${n === 1 ? "chat lleva" : "chats llevan"} más de 4 h hábiles esperando a una persona*:\n` +
    shown.map((it) => itemLine(it, now, links.chat)).join("\n") +
    (n > shown.length ? `\n…y ${n - shown.length} más.` : "") +
    `\n<${links.panel}|Ver «Esperando respuesta» en Aprobaciones> — contesta (✨ Responder con IA ayuda) o marca «Ya lo atendí».`
  );
}

/** "45 min" / "1 h 20 min" / "2 d 3 h". */
export function waitedLabel(sec: number): string {
  const m = Math.max(0, Math.floor(sec / 60));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** Pure. ONE aggregated #wa-leads message (no @here). */
export function reminderText(
  items: readonly UnansweredItem[],
  now: number,
  links: { panel: string; chat: (phone: string) => string | null },
): string {
  const shown = [...items].sort(comparePriority).slice(0, UNANSWERED_SLACK_MAX_LINES);
  const lines = shown.map((it) => itemLine(it, now, links.chat));
  const more = items.length > shown.length ? `\n…y ${items.length - shown.length} más.` : "";
  const n = items.length;
  return (
    `💬 *${n} ${n === 1 ? "chat espera" : "chats esperan"} respuesta* (el lead escribió último y nadie contestó en ≥ 1 h, o le prometimos que alguien le escribe y ninguna persona lo ha hecho):\n` +
    lines.join("\n") +
    more +
    `\n<${links.panel}|Ver «Esperando respuesta» en Aprobaciones> — contesta o marca «Ya lo atendí».`
  );
}
