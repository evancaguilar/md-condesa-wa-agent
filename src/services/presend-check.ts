// Pre-send check for text a PERSON is responsible for (2026-12-01).
//
// Why: in the graded review of 434 chats (week of 2026-11-24), 7 of the 24
// confirmed serious errors were written, edited or approved by staff — "Solo
// trabajamos por la mañana (7-10 am)" to a night-shift worker (evening classes
// exist Mon–Thu), "la de Jiu-Jitsu" on Saturday 12 pm (that slot is Blindaje),
// and the "$999 first month" promo (attended-only) offered to leads who had
// never come. The only staff check was slot-audit.ts, which reports AFTER the
// message left.
//
// This runs BEFORE the send, on every path where a person's text goes to a
// lead: Editar (panel + Slack), Aprobar on a draft the bot flagged ⚠️ (panel +
// Slack), the panel composer (send + send-later). Two parts, Spanish notes:
//   1. schedule — brain/claims-check.ts checkScheduleText (extract + validate
//      against the grid for this lead); only when needsClaimsCheck() says the
//      text names a time / day / denial; FAILS OPEN (timeout / API error ⇒ no
//      note, the send goes ahead);
//   2. promo — the text names a live promo (title words) or promos in general
//      (mentionsPromo) and this lead's verdict for it is not "offer".
//
// A person stays in charge: notes are a speed bump, never a wall. The panel
// gets `review_needed` + the notes and can repeat with `force`; Slack gets the
// notes in the approval thread and a second identical submission sends. Every
// raise (and every force) is one ops_log line (kind `presend`).
//
// kv kill switch `staff_presend_check` (missing = ON, "0" = off ⇒ every path
// behaves exactly as before: no reads beyond the switch, no notes, no log).

import type { Env, StoredMessage } from "../types.js";
import { getContact, kvGet, recentMessages } from "../db/queries.js";
import { getCampaign, listKbSections } from "../db/queries-admin.js";
import { writeOpsLog } from "./ops-log.js";
import { checkScheduleText } from "../brain/claims-check.js";
import { needsClaimsCheck } from "../brain/schedule-claims.js";
import { skipClaimsForCourse } from "./course.js";
import { skipClaimsForEvent } from "./event.js";
import { cdmxHintContext } from "../cron/time.js";
import { KB_META_KEY, parseMetaMap } from "./kb-meta-core.js";
// lead-stage.ts is loaded lazily inside the real checker: a static import
// closes the cycle approvals → presend-check → lead-stage → cron/post-trial →
// … → approvals, and post-trial's constants are then read before they exist.
import { mentionsPromo, promoVerdict, type LeadStageInfo, type LivePromo } from "./promo-eligibility.js";

/** kv kill switch (missing = ON, "0" = off). */
export const PRESEND_SWITCH = "staff_presend_check";
/** Same switch the brain's claims check uses for the lead-constraint rule. */
export const CONSTRAINTS_SWITCH = "claims_check_constraints";
/** ops_log kind of every line this module writes. */
export const PRESEND_OPS_KIND = "presend";
/** How long a Slack "send it anyway by submitting the same text again" lasts. */
export const SLACK_REPEAT_TTL_SEC = 30 * 60;
/** History the lead-constraint rule reads (same order of size as a brain turn). */
const HISTORY_LIMIT = 20;

export type PresendPath =
  | "panel_edit"
  | "panel_approve"
  | "panel_send"
  | "panel_send_later"
  | "slack_edit"
  | "slack_approve";

const PATH_ES: Record<PresendPath, string> = {
  panel_edit: "panel · editar aprobación",
  panel_approve: "panel · aprobar borrador ⚠️",
  panel_send: "panel · chat",
  panel_send_later: "panel · envío programado",
  slack_edit: "Slack · editar",
  slack_approve: "Slack · aprobar borrador ⚠️",
};

/**
 * The checker seam: Spanish notes for this text and this lead, [] when clear.
 * The real one never throws and fails open; a fake one in tests may throw (the
 * gate treats a throw as "no notes").
 */
export type PresendChecker = (
  env: Env,
  phone: string,
  text: string,
  opts: { nowSec: number },
) => Promise<string[]>;

/** What a send path passes to opt into the check. */
export interface PresendRequest {
  /** Who is sending (panel username / Slack name). */
  by: string;
  path: PresendPath;
  /** The person saw the notes and chose «Enviar de todos modos». */
  force?: boolean;
  approvalId?: number;
  /** Test seam; default realPresendChecker. */
  checker?: PresendChecker;
  /** The moment the text is meant for (send-later: its due time). Default now. */
  nowSec?: number;
}

export type PresendOutcome = { ok: true; forced?: boolean } | { ok: false; notes: string[] };

// ---- promo part (pure) ----------------------------------------------------------

function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// Words that say "promo" in general (mentionsPromo covers them) or that every
// offer shares — never enough to NAME one promo.
const GENERIC_WORDS = new Set([
  "promo", "promos", "promocion", "promociones", "oferta", "ofertas", "descuento", "descuentos",
  "especial", "clase", "clases", "prueba", "mes", "meses", "primer", "primera", "gratis", "para",
  "con", "sin", "del", "las", "los", "una", "uno", "por", "que", "solo", "todos", "todas", "inscripcion",
  "mensualidad", "plan", "planes", "precio", "nuevo", "nueva", "nuevos", "dia", "dias",
]);

/** Pure. Distinctive tokens of a text: folded words ≥ 3 letters and amounts ("$1,999" → "1999"). */
function tokens(s: string): string[] {
  const out: string[] = [];
  for (const m of fold(s).matchAll(/\$?\s?\d[\d,.]*|[a-z0-9]+/g)) {
    const raw = m[0]!;
    if (/\d/.test(raw) && /^[$\s\d,.]+$/.test(raw)) {
      const n = raw.replace(/[^\d.,]/g, "").replace(/[.,]00$/, "").replace(/[.,]/g, "");
      // Amounts of 3+ digits; a bare 4-digit year is not a name.
      if (n.length >= 3 && !/^20\d\d$/.test(n)) out.push(n);
      continue;
    }
    if (raw.length >= 3 && !/^\d+$/.test(raw)) out.push(raw);
  }
  return out;
}

/** Pure. The words of a promo title that can name it (generic words dropped). */
export function promoTitleKeys(title: string): string[] {
  return [...new Set(tokens(title).filter((t) => !GENERIC_WORDS.has(t)))];
}

/**
 * Pure. Does `text` name this promo by its title? One distinctive word is
 * enough for a one-word title; otherwise two must appear ("Black Friday $999"
 * is named by "black friday" or "$999 … friday", not by "$999" alone — $999 is
 * also the regular inscription).
 */
export function namesPromo(text: string, title: string): boolean {
  const keys = promoTitleKeys(title);
  if (keys.length === 0) return false;
  const have = new Set(tokens(text));
  const hits = keys.filter((k) => have.has(k)).length;
  return keys.length === 1 ? hits === 1 : hits >= 2;
}

const MONTHS_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
function dateEs(ymd: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd ?? "");
  return m ? ` el ${Number(m[3])} de ${MONTHS_ES[Number(m[2]) - 1]}` : "";
}

function cleanTitle(t: string): string {
  return t.replace(/[\r\n\t]+/g, " ").replace(/[«»]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Pure. Why this lead does not get this promo (audience × stage), one Spanish clause. */
export function promoWhyNot(p: LivePromo, stage: LeadStageInfo): string {
  const lead =
    stage.stage === "student"
      ? "este lead ya es alumno"
      : stage.stage === "attended"
        ? `este lead ya vino a su clase de prueba${dateEs(stage.trialDate)}`
        : "este lead todavía no ha venido a su clase de prueba";
  const who =
    p.audience === "attended"
      ? "es solo para quien ya vino a su clase de prueba y no se ha inscrito"
      : p.audience === "new"
        ? "es solo para quien todavía no ha venido a su clase de prueba"
        : "no aplica a este lead";
  return `${who}, y ${lead}`;
}

/**
 * Pure. Promo notes for a text sent to a lead at `stage`.
 *  - A promo the text NAMES (title words) whose verdict is "withhold" → note.
 *  - A generic promo mention (mentionsPromo) naming none of them → a note for
 *    each withheld live promo, unless some live promo is "offer" for this lead
 *    (then the person is most likely talking about that one).
 *  - "team" promos (verdict handoff) never get a note: the team IS who handles
 *    them, and this text comes from the team.
 *  - No live promo ⇒ no note.
 */
export function promoNotes(text: string, promos: readonly LivePromo[], stage: LeadStageInfo): string[] {
  if (promos.length === 0 || !text.trim()) return [];
  const named = promos.filter((p) => namesPromo(text, p.title));
  let flagged: LivePromo[];
  if (named.length > 0) {
    flagged = named.filter((p) => promoVerdict(p.audience, stage.stage) === "withhold");
  } else if (mentionsPromo(text)) {
    const anyOffer = promos.some((p) => promoVerdict(p.audience, stage.stage) === "offer");
    flagged = anyOffer ? [] : promos.filter((p) => promoVerdict(p.audience, stage.stage) === "withhold");
  } else {
    flagged = [];
  }
  return flagged.map((p) => `Promo «${cleanTitle(p.title)}»: este lead no califica — ${promoWhyNot(p, stage)}.`);
}

// ---- real checker (I/O, fails open) ---------------------------------------------

export interface RealCheckerDeps {
  /** Test seam for the extractor transport. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * The production checker. Reads (all indexed / primary key):
 *   - contacts by phone (PK), 1 row;
 *   - kv IN (kb_section_meta, claims_check_constraints): ≤ 2 rows;
 *   - only when the meta map marks a promo: kb_sections (a dozen rows), and
 *     — only when the text mentions/names one — loadLeadStage (followups by
 *     phone on the UNIQUE(phone, kind, …) prefix, ≤ 20 rows + ≤ 1 kv);
 *   - only when needsClaimsCheck(text): campaigns by id (PK) and the last 20
 *     messages of this phone (idx on phone, ts), then ONE extractor call
 *     (~2 s, hard deadline 4 s, fails open).
 * Never throws: any failure ⇒ [] for that part.
 */
export function realPresendChecker(deps: RealCheckerDeps = {}): PresendChecker {
  return async (env, phone, text, { nowSec }) => {
    const contact = await getContact(env.DB, phone).catch(() => null);
    if (!contact) return [];

    const kv = await env.DB.prepare(`SELECT key, value FROM kv WHERE key IN (?1, ?2)`)
      .bind(KB_META_KEY, CONSTRAINTS_SWITCH)
      .all<{ key: string; value: string }>()
      .then((r) => new Map((r.results ?? []).map((x) => [x.key, x.value])))
      .catch(() => new Map<string, string>());

    const promoPart = async (): Promise<string[]> => {
      try {
        const metaRaw = kv.get(KB_META_KEY) ?? null;
        if (!Object.values(parseMetaMap(metaRaw)).some((m) => !!m.promo)) return [];
        const { livePromos, loadLeadStage } = await import("./lead-stage.js");
        const promos = livePromos(await listKbSections(env.DB), metaRaw, nowSec);
        if (promos.length === 0) return [];
        if (!mentionsPromo(text) && !promos.some((p) => namesPromo(text, p.title))) return [];
        const stage = await loadLeadStage(env.DB, contact);
        return promoNotes(text, promos, stage);
      } catch (err) {
        console.warn("[presend] promo part failed", phone, err);
        return [];
      }
    };

    const schedulePart = async (): Promise<string[]> => {
      try {
        if (!needsClaimsCheck(text) || !env.ANTHROPIC_API_KEY) return [];
        const campaign =
          contact.campaign_id !== null && contact.campaign_id !== undefined
            ? await getCampaign(env.DB, contact.campaign_id).catch(() => null)
            : null;
        // Paid-course lead: its dates and hours are not on the class grid
        // (staff got this warning 43 times on approve, Dec 5–8).
        if (skipClaimsForCourse(campaign?.name, text, nowSec)) return [];
        const history: StoredMessage[] = await recentMessages(env.DB, phone, HISTORY_LIMIT).catch(() => []);
        // Same for a ticketed event (services/event.ts).
        if (skipClaimsForEvent(history, text, nowSec)) return [];
        const res = await checkScheduleText({
          apiKey: env.ANTHROPIC_API_KEY,
          text,
          nowCdmx: cdmxHintContext(nowSec).iso,
          contact,
          campaign: campaign?.name ? { name: campaign.name } : null,
          history,
          checkConstraints: kv.get(CONSTRAINTS_SWITCH) !== "0",
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
        });
        if (!res.ok) {
          console.warn("[presend] schedule check skipped (fail open)", phone, res.reason, res.detail ?? "");
          return [];
        }
        return res.issues.map((i) => i.note);
      } catch (err) {
        console.warn("[presend] schedule part failed", phone, err);
        return [];
      }
    };

    const [schedule, promo] = await Promise.all([schedulePart(), promoPart()]);
    return [...schedule, ...promo];
  };
}

// ---- the gate --------------------------------------------------------------------

function oneLine(s: string, cap: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > cap ? `${t.slice(0, cap)}…` : t;
}

/** Pure. The ops_log line when notes stopped a send. */
export function presendRaisedLine(path: PresendPath, by: string, phone: string, notes: readonly string[]): string {
  return `🛑 Aviso antes de enviar (${PATH_ES[path]}) — ${by || "?"} → ${phone}: ${notes.map((n) => oneLine(n, 300)).join(" | ")} → no se envió todavía.`;
}

/** Pure. The ops_log line when the person sent it anyway. */
export function presendForcedLine(path: PresendPath, by: string, phone: string): string {
  return `⏭️ Enviado de todos modos tras el aviso (${PATH_ES[path]}) — ${by || "?"} → ${phone}.`;
}

/** Is the pre-send check on? Missing key = on. A failed read counts as on. */
export async function presendEnabled(db: D1Database): Promise<boolean> {
  try {
    return (await kvGet(db, PRESEND_SWITCH)) !== "0";
  } catch {
    return true;
  }
}

/**
 * The one gate every person-text path calls before sending. Switch off ⇒ ok
 * (nothing else read, nothing logged). `force` ⇒ ok + one ops_log line. Else
 * the checker's notes: none ⇒ ok; some ⇒ one ops_log line and {ok:false}.
 * A checker that throws counts as "no notes" (fail open).
 */
export async function presendGate(
  env: Env,
  phone: string,
  text: string,
  req: PresendRequest,
): Promise<PresendOutcome> {
  if (!(await presendEnabled(env.DB))) return { ok: true };
  const meta = { phone, path: req.path, by: req.by, ...(req.approvalId !== undefined ? { approvalId: req.approvalId } : {}) };
  if (req.force) {
    await writeOpsLog(env.DB, {
      level: "info",
      kind: PRESEND_OPS_KIND,
      message: presendForcedLine(req.path, req.by, phone),
      meta: { ...meta, forced: true, text: oneLine(text, 300) },
    });
    return { ok: true, forced: true };
  }
  const nowSec = req.nowSec ?? Math.floor(Date.now() / 1000);
  let notes: string[] = [];
  try {
    notes = (await (req.checker ?? realPresendChecker())(env, phone, text, { nowSec })).filter((n) => !!n && !!n.trim());
  } catch (err) {
    console.warn("[presend] checker failed (fail open)", phone, err);
    notes = [];
  }
  if (notes.length === 0) return { ok: true };
  await writeOpsLog(env.DB, {
    level: "warn",
    kind: PRESEND_OPS_KIND,
    message: presendRaisedLine(req.path, req.by, phone, notes),
    meta: { ...meta, forced: false, notes, text: oneLine(text, 300) },
  });
  return { ok: false, notes };
}

// ---- Slack: "submit the same text again to send it as is" -------------------------

/** Pure. Stable short hash of a text, whitespace-insensitive (cyrb53). */
export function textHash(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * kv key holding a Slack attempt that raised notes: approval id + a hash of
 * the text, value = epoch seconds of the attempt (TTL checked on read).
 */
export function slackAttemptKey(id: number, text: string): string {
  return `presend_seen:${id}:${textHash(text)}`;
}

/** kv key with the last held Slack EDIT text, so ✏️ Editar reopens with it. */
export function slackLastEditKey(id: number): string {
  return `presend_last:${id}`;
}

/** Pure. Was this exact text already held for this approval within the TTL? */
export function isRepeatWithinTtl(storedAt: string | null, nowSec: number, ttlSec: number = SLACK_REPEAT_TTL_SEC): boolean {
  const at = Number(storedAt);
  return Number.isFinite(at) && at > 0 && nowSec - at >= 0 && nowSec - at <= ttlSec;
}

/** Pure. Value of slackLastEditKey: the text + when, so a stale one is ignored. */
export function encodeLastEdit(text: string, nowSec: number): string {
  return JSON.stringify({ text, at: nowSec });
}

/** Pure. The held edit text when still fresh, else null. */
export function decodeLastEdit(raw: string | null, nowSec: number, ttlSec: number = SLACK_REPEAT_TTL_SEC): string | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as { text?: unknown; at?: unknown };
    if (typeof o.text !== "string" || !o.text.trim()) return null;
    return isRepeatWithinTtl(String(o.at), nowSec, ttlSec) ? o.text : null;
  } catch {
    return null;
  }
}

/** Pure. The thread note under the approval card. */
export function slackPresendNote(kind: "edit" | "approve", notes: readonly string[]): string {
  const how =
    kind === "edit"
      ? "Si el texto está bien así, abre ✏️ Editar (trae tu texto) y envíalo igual: el mismo texto se manda tal cual."
      : "Si está bien así, toca ✅ Aprobar otra vez y se manda tal cual.";
  return `⚠️ *Todavía no se envió* — revisa antes de mandarlo:\n${notes.map((n) => `• ${oneLine(n, 500)}`).join("\n")}\n_${how} (vale 30 min)_`;
}
