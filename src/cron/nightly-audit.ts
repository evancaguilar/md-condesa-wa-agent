// Auditor nocturno (owner directive 2026-08-28): once a day, an OPUS-tier
// review of the last 24h of conversations. Since 2026-10-22 the FULL report
// goes to the D1 ops_log (kind "audit", /admin → Logs) and #evan-alerts gets
// ONE summary message (auditSummaryMessage) linking to it. It REPORTS — it never edits code, campaigns, or the KB, and
// it never messages a lead. Structural fixes stay with a human + Claude Code.
//
// Cost note: claude-opus-5-5 at $4/$20 per MTok over a compacted day (~30–60K
// input, ~2K output incl. thinking) ≈ $0.15–0.30 per night. Usage is accrued
// into the same usage_log the budget report reads, at OPUS rates.

import type { Env } from "../types.js";
import { callAnthropic, type ApiMessage, type ApiResponse, type ApiUsage } from "../brain/claude.js";
import type { SystemBlock } from "../brain/prompt.js";
import { SLOTS } from "../brain/slots.gen.js";
import { accrueUsage, kvGet, kvSet } from "../db/queries.js";
import { listApprovalHistory, listKbSections } from "../db/queries-admin.js";
import { cdmxDateStr } from "./time.js";
import { CLIENT } from "../client.gen.js";
import { priceTestActive } from "../services/price-experiment.js";
import type { ClosedDate, PriceExperimentConfig } from "../client-config.js";
import { dashboardUrl } from "../services/dashboard-link.js";
import { assembleOverlay } from "../brain/overlay.js";
import { declinedKey, DECLINED_KEY_PREFIX, parseDeclineMarker } from "../pipeline/decline.js";
import { handoffKey, HANDOFF_KEY_PREFIX, handoffLive, parseHandoffMarker } from "../pipeline/handoff.js";
import { addPins, parsePins, UNANSWERED_PINS_KEY } from "../services/unanswered-pins.js";
import {
  AUDIT_META_VERSION,
  AUDIT_OUTPUT_FORMAT,
  AUDIT_PIN_BY,
  AUDIT_PINS_SWITCH_KEY,
  approvalStats,
  auditLogMeta,
  countFindings,
  criticosAverage,
  parseAuditStructured,
  renderAuditReport,
  selectAuditPins,
  structuredSummaryMessage,
  type AuditNumbers,
} from "./audit-findings.js";

export const AUDIT_MODEL = "claude-opus-5-5";
// Owner call 2026-10-26: Opus 5.5 at medium effort (was opus-5 high).
const AUDIT_EFFORT = "medium" as const;
/** Thinking spends from this too; the structured result is ~1–6K tokens
 *  (≤40 findings). A cut-off JSON is unparseable → raw-text fallback. */
const AUDIT_MAX_TOKENS = 16000;
/** Compacted transcript budget (chars ≈ tokens×3.5). Oldest convos drop first. */
const MAX_DATA_CHARS = 220_000;
/** Slack message ceiling per postNote chunk. */
// Slack rejects a section block over 3,000 characters ("invalid_blocks"), so a
// 3,400 chunk made the whole digest vanish from #bot-ops (2026-10-07/08: only
// the header posted). Keep headroom for mrkdwn escaping.
const SLACK_CHUNK = 2800;

const PRICE_IN = 4 / 1_000_000;
const PRICE_OUT = 20 / 1_000_000;

export interface AuditMessageRow {
  phone: string;
  direction: string;
  body: string;
  ts: number;
  /** messages.meta JSON (template name, staff `by`, follow-up flags…). */
  meta?: string | null;
}

/** Per-chat facts for the transcript header (all optional / fail-soft). */
export interface AuditChatFacts {
  status: string | null;
  campaign: string | null;
  /** The decline stop (kv `declined:<phone>`) is set. */
  declined: boolean;
  /** The hand-off hold (kv `handoff:<phone>`) is in force. */
  handoff: boolean;
}

export interface AuditApprovalRow {
  id: number;
  phone: string;
  draft: string;
  final_text: string | null;
  status: string;
  created_at: number;
  resolved_at: number | null;
}

// ---- pure: when to run (retry-safe daily schedule) -------------------------
//
// 2026-10-20 had no report: the dispatcher wrote the day mark BEFORE the run,
// so a thrown run was never retried. Now the mark is written only after a
// successful run; attempts are tracked in kv `nightly_audit_try` with a lease
// (a killed run — Worker wall time — can't be told from a slow one, so a new
// attempt waits until the lease of the last one expires), at most
// NIGHTLY_AUDIT_MAX_ATTEMPTS inside the 05:00 hour, and ONE #evan-alerts note
// if the day ends up with no report.

export const NIGHTLY_AUDIT_MARK_KEY = "nightly_audit_mark";
export const NIGHTLY_AUDIT_TRY_KEY = "nightly_audit_try";
export const NIGHTLY_AUDIT_HOUR = 5;
export const NIGHTLY_AUDIT_MAX_ATTEMPTS = 3;
/** A started attempt blocks the next one for this long (cron ticks are 5 min). */
export const NIGHTLY_AUDIT_LEASE_SECONDS = 15 * 60;

export interface NightlyAuditTry {
  /** CDMX date the attempts belong to. */
  date: string;
  /** Attempts started that day. */
  n: number;
  /** Epoch of the running attempt; 0 once it finished (ok or thrown). */
  startedAt: number;
  /** Last thrown error (capped), for the give-up note. */
  lastError?: string;
  /** The give-up note already went out. */
  noted?: boolean;
}

export function parseNightlyAuditTry(raw: string | null): NightlyAuditTry | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<NightlyAuditTry>;
    if (typeof o.date !== "string" || typeof o.n !== "number") return null;
    return {
      date: o.date,
      n: o.n,
      startedAt: typeof o.startedAt === "number" ? o.startedAt : 0,
      ...(typeof o.lastError === "string" ? { lastError: o.lastError } : {}),
      ...(o.noted === true ? { noted: true } : {}),
    };
  } catch {
    return null;
  }
}

export type NightlyAuditStep =
  | { action: "skip" }
  | { action: "run"; attempt: number }
  | { action: "give_up"; attempts: number; lastError: string | null };

/**
 * Pure. What this tick does about today's audit. Runs only in the 05:00 CDMX
 * hour; gives up (one note) once the attempts are spent or the hour is over
 * (checked through 06:59) with no successful run.
 */
export function nightlyAuditStep(opts: {
  hour: number;
  today: string;
  now: number;
  mark: string | null;
  state: NightlyAuditTry | null;
}): NightlyAuditStep {
  if (opts.hour !== NIGHTLY_AUDIT_HOUR && opts.hour !== NIGHTLY_AUDIT_HOUR + 1) return { action: "skip" };
  if (opts.mark === opts.today) return { action: "skip" };
  const st: NightlyAuditTry =
    opts.state && opts.state.date === opts.today ? opts.state : { date: opts.today, n: 0, startedAt: 0 };
  if (st.noted) return { action: "skip" };
  if (st.startedAt > 0 && opts.now - st.startedAt < NIGHTLY_AUDIT_LEASE_SECONDS) return { action: "skip" };
  if (opts.hour === NIGHTLY_AUDIT_HOUR && st.n < NIGHTLY_AUDIT_MAX_ATTEMPTS) {
    return { action: "run", attempt: st.n + 1 };
  }
  return { action: "give_up", attempts: st.n, lastError: st.lastError ?? null };
}

/** The #evan-alerts line when the day ends with no report. Pure. */
export function nightlyAuditGiveUpNote(step: { attempts: number; lastError: string | null }, today: string): string {
  const why =
    step.attempts === 0
      ? "no llegó a correr en la hora de las 05:00"
      : `falló ${step.attempts} ${step.attempts === 1 ? "vez" : "veces"}${step.lastError ? ` — último error: ${step.lastError}` : " (sin error registrado: posible timeout del Worker)"}`;
  return `⚠️ Auditor nocturno ${today}: no hay reporte hoy — ${why}. Se vuelve a intentar mañana a las 05:00 (revisar logs del Worker).`;
}

// ---- pure: compaction ------------------------------------------------------

const WEEKDAY_ES: Record<string, string> = {
  Sun: "dom",
  Mon: "lun",
  Tue: "mar",
  Wed: "mié",
  Thu: "jue",
  Fri: "vie",
  Sat: "sáb",
};

/**
 * Pure. "mar 01 00:48" in Mexico City time. A 24 h window spans two days, so
 * HH:MM alone made Monday 00:48 and Tuesday 00:48 the same line (the auditor
 * called a correct "hoy martes" wrong).
 */
export function cdmxStamp(ts: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Mexico_City",
    weekday: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ts * 1000));
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  return `${WEEKDAY_ES[get("weekday")] ?? get("weekday")} ${get("day")} ${get("hour")}:${get("minute")}`;
}

const APPROVAL_SENT = new Set(["approved", "edited", "auto_sent"]);
const ws = (s: string): string => s.replace(/\s+/g, " ").trim();

function parseMeta(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Pure. Which outbound message each sent approval became (index into `rows`).
 * An approval (approved / edited / auto_sent, resolved) matches an out_bot row
 * of the same phone sent from 10 s before to 5 min after it was resolved —
 * by text first (final_text, else the draft), else the nearest plain-text row
 * within 90 s. Each row matches at most one approval. Unmatched rows are never
 * guessed to be approvals.
 */
export function matchApprovalsToMessages(
  rows: readonly AuditMessageRow[],
  approvals: readonly AuditApprovalRow[],
): Map<number, AuditApprovalRow> {
  const out = new Map<number, AuditApprovalRow>();
  const sent = approvals
    .filter((a) => APPROVAL_SENT.has(a.status) && a.resolved_at !== null)
    .slice()
    .sort((x, y) => (x.resolved_at as number) - (y.resolved_at as number));
  for (const a of sent) {
    const at = a.resolved_at as number;
    const text = ws(a.final_text ?? a.draft ?? "");
    let best = -1;
    let bestText = false;
    let bestGap = Infinity;
    rows.forEach((r, i) => {
      if (out.has(i) || r.phone !== a.phone || r.direction !== "out_bot") return;
      if (r.ts < at - 10 || r.ts > at + 300) return;
      const same = !!text && ws(r.body) === text;
      const gap = Math.abs(r.ts - at);
      if (!same) {
        const type = parseMeta(r.meta).type;
        if (gap > 90 || (type !== undefined && type !== "text")) return;
      }
      if ((same && !bestText) || (same === bestText && gap < bestGap)) {
        best = i;
        bestText = same;
        bestGap = gap;
      }
    });
    if (best >= 0) out.set(best, a);
  }
  return out;
}

/** A bot message within this long after the lead wrote counts as a reply. */
const REPLY_WINDOW_SEC = 15 * 60;

/**
 * Pure. Sender tag of every row (index-aligned; null for lead messages), as
 * far as messages.meta and the approval rows allow: template name, staff
 * user, follow-up flags, approved / edited / auto-sent drafts; otherwise a
 * bot message answering a lead message (still unanswered, or ≤15 min old) is
 * an automatic reply and anything else an automatic follow-up.
 */
export function outboundTags(
  rows: readonly AuditMessageRow[],
  approvals: readonly AuditApprovalRow[] = [],
): (string | null)[] {
  const matched = matchApprovalsToMessages(rows, approvals);
  const lastIn = new Map<string, number>();
  const owed = new Map<string, boolean>();
  return rows.map((r, i) => {
    if (r.direction === "in") {
      lastIn.set(r.phone, r.ts);
      owed.set(r.phone, true);
      return null;
    }
    const pending = owed.get(r.phone) === true;
    owed.set(r.phone, false);
    const meta = parseMeta(r.meta);
    if (r.direction === "out_human") return typeof meta.by === "string" && meta.by ? `equipo:${meta.by}` : "equipo";
    if (r.direction === "out_human_echo") return "equipo·app WhatsApp";
    if (meta.type === "template") return `plantilla:${typeof meta.name === "string" ? meta.name : "?"}`;
    if (meta.holding) return "línea de espera";
    if (meta.cuestionario !== undefined) return "cuestionario";
    if (meta.aiFollowup) return "seguimiento IA";
    if (meta.aiFollowupFallback !== undefined) return "seguimiento auto";
    const a = matched.get(i);
    if (a) return a.status === "edited" ? "IA editada" : a.status === "auto_sent" ? "IA auto (sin revisión)" : "IA aprobada";
    const li = lastIn.get(r.phone);
    if (pending || (li !== undefined && r.ts - li <= REPLY_WINDOW_SEC)) return "respuesta auto";
    return "seguimiento auto";
  });
}

/** Pure. Header suffix of a chat: status, campaign, hand-off / decline. */
export function chatHeaderFacts(f: AuditChatFacts | undefined): string {
  if (!f) return "";
  const bits: string[] = [];
  if (f.status) bits.push(f.status);
  if (f.campaign) bits.push(`campaña: ${f.campaign}`);
  if (f.handoff) bits.push("🤝 pasado a una persona");
  if (f.declined) bits.push("🛑 pidió no seguir");
  return bits.length ? ` — ${bits.join(" · ")}` : "";
}

/**
 * Collapse template blasts so the model reads each canned text ONCE. Any
 * outbound body ≥120 chars that repeats across the day keeps its first
 * occurrence and becomes `[= plantilla #k]` afterwards — robust to future
 * template changes, no hand-kept pattern list. Every line carries weekday +
 * day + CDMX time and (outbound) its sender tag; each chat header carries the
 * chat's facts when `extra.chats` has them.
 */
export function compactTranscripts(
  rows: AuditMessageRow[],
  names: Map<string, string | null>,
  extra: { chats?: ReadonlyMap<string, AuditChatFacts>; approvals?: readonly AuditApprovalRow[] } = {},
): string {
  const tags = outboundTags(rows, extra.approvals ?? []);
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (r.direction !== "in" && r.body.length >= 120) {
      counts.set(r.body, (counts.get(r.body) ?? 0) + 1);
    }
  }
  const tplId = new Map<string, number>();
  const seen = new Map<string, boolean>();
  let nextTpl = 1;

  const byPhone = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const list = byPhone.get(r.phone) ?? [];
    list.push(i);
    byPhone.set(r.phone, list);
  });

  const blocks: string[] = [];
  for (const [phone, idxs] of byPhone) {
    const name = names.get(phone);
    const lines: string[] = [`## ${phone}${name ? ` (${name})` : ""}${chatHeaderFacts(extra.chats?.get(phone))}`];
    for (const i of idxs) {
      const m = rows[i]!;
      const tag = tags[i];
      const human = m.direction === "out_human" || m.direction === "out_human_echo";
      const who = m.direction === "in" ? "LEAD" : `${human ? "HUMANO" : "BOT"}${tag ? `[${tag}]` : ""}`;
      let body = m.body;
      if (m.direction !== "in" && (counts.get(m.body) ?? 0) >= 2) {
        if (seen.has(m.body)) {
          body = `[= plantilla #${tplId.get(m.body)}]`;
        } else {
          seen.set(m.body, true);
          tplId.set(m.body, nextTpl);
          body = `[plantilla #${nextTpl}] ${m.body}`;
          nextTpl++;
        }
      }
      lines.push(`${cdmxStamp(m.ts)} ${who}: ${body.replace(/\n+/g, " ⏎ ")}`);
    }
    blocks.push(lines.join("\n"));
  }
  // Newest conversations survive truncation (they're the ones worth reading).
  let out = blocks.join("\n\n");
  while (out.length > MAX_DATA_CHARS && blocks.length > 1) {
    blocks.shift();
    out = `[…conversaciones más antiguas omitidas por espacio…]\n\n` + blocks.join("\n\n");
  }
  return out;
}

/** The real bookable grid, so "impossible hour" claims are judged vs truth. */
export function renderSlotsForAudit(): string {
  const days = ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"];
  return SLOTS.map(
    (s) =>
      `${days[s.weekday]} ${s.time} ${s.discipline} (${s.audience})${s.trial === false ? " [SIN prueba]" : ""}${s.pp ? " [padres participan]" : ""}`,
  ).join("\n");
}

/**
 * Pure. Holidays / special-schedule days near the audited window (2 days back,
 * 14 ahead), so an offer on such a day is judged against THAT day's schedule
 * and not the normal grid (2026-11-16: the auditor could not tell which
 * holiday hours were right and flagged correct offers "(verificar)").
 */
export function closuresForAudit(
  today: string,
  closedDates: readonly ClosedDate[] = CLIENT.closedDates ?? [],
): string[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
  if (!m) return [];
  const base = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const out: string[] = [];
  for (const c of closedDates) {
    const cm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(c.date);
    if (!cm) continue;
    const days = Math.round((Date.UTC(Number(cm[1]), Number(cm[2]) - 1, Number(cm[3])) - base) / 86400000);
    if (days < -2 || days > 14) continue;
    const why = c.reason ? ` (${c.reason})` : "";
    const slots = c.mode === "special" ? (c.slots ?? []) : [];
    if (slots.length > 0) {
      const list = slots
        .slice()
        .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
        .map((s) => `${s.time} ${s.label ?? s.discipline} (${s.group ?? "adult"})`)
        .join(", ");
      out.push(`${c.date}${why}: HORARIO ESPECIAL. La parrilla normal NO aplica ese día; las ÚNICAS clases son: ${list}.`);
    } else if (c.mode === "tbd") {
      out.push(`${c.date}${why}: horario especial POR CONFIRMAR. El bot no debe ofrecer ni confirmar clases ese día.`);
    } else {
      out.push(`${c.date}${why}: CERRADO, sin clases.`);
    }
  }
  return out;
}

// 2026-11-21 had no report: `draft.slice(0, 160)` cut an emoji in half, the
// lone surrogate serialised as "\\ud83d" and Anthropic rejected the whole body
// ("not valid JSON: unexpected end of hex escape") on all three attempts.

/** Truncate to at most `max` UTF-16 units without splitting a surrogate pair. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/** Replace any lone surrogate with U+FFFD so the JSON body is always valid. */
export function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

export function formatApprovals(rows: AuditApprovalRow[]): string {
  if (!rows.length) return "(ninguna)";
  return rows
    .map((a) => {
      const lat = a.resolved_at ? `${Math.round((a.resolved_at - a.created_at) / 60)}m` : "PENDIENTE";
      const edited =
        a.final_text !== null && a.final_text !== a.draft ? ` | EDITADA→ «${clip(a.final_text, 120)}»` : "";
      return `#${a.id} ${a.phone} [${a.status} ${lat}] «${clip(a.draft, 160)}»${edited}`;
    })
    .join("\n");
}

// ---- pure: prompt ----------------------------------------------------------

/**
 * Pure. Prompt lines about A/B tests that are ACTIVE on `cdmxDate`, derived
 * from the client config (no dates/percentages hardcoded here). Empty when
 * nothing runs, so the line disappears once an experiment expires. The
 * auditor kept reporting the deliberate price-on-first-ask variant as a bug.
 */
export function activeExperimentLines(
  cfg: { priceFirstAsk?: PriceExperimentConfig } | null | undefined,
  cdmxDate: string,
): string[] {
  const out: string[] = [];
  const p = cfg?.priceFirstAsk;
  if (p && priceTestActive(p, cdmxDate)) {
    out.push(
      `- EXPERIMENTO ACTIVO (A/B de precio en la primera pregunta, del ${p.start} al ${p.end} CDMX, fin excluyente): una parte de los leads, asignada por hash del teléfono, recibe el precio aprobado YA en la primera pregunta de precio, junto con la invitación a la clase de prueba con día y hora; el resto recibe el reencuadre del KB. Que el bot dé el precio a la primera pregunta NO es un problema ni una contradicción con el flujo del KB: no lo reportes. SÍ repórtalo si el monto es INCORRECTO para el programa del lead (p. ej. el rango de precios de adultos dado a un lead de Kids/Teens/Baby) o si inventa una cifra.`,
    );
  }
  return out;
}

export function buildAuditSystem(
  kb: string,
  opts: {
    experiments?: { priceFirstAsk?: PriceExperimentConfig } | null;
    today?: string;
    closedDates?: readonly ClosedDate[];
    /** Live overlay notes (kb_sections, assembleOverlay) — what the bot sees on top of the KB. */
    overlay?: string;
  } = {},
): SystemBlock[] {
  const experiments = opts.experiments !== undefined ? opts.experiments : CLIENT.experiments;
  const today = opts.today ?? cdmxDateStr(Math.floor(Date.now() / 1000));
  const expLines = activeExperimentLines(experiments, today);
  const closures = closuresForAudit(today, opts.closedDates);
  const closureBlock = closures.length
    ? `\n\nDÍAS ESPECIALES / FERIADOS (ese día mandan sobre la parrilla; una clase ofrecida fuera de esta lista en esa fecha SÍ es un error, y una dentro de la lista NO lo es):\n${closures.join("\n")}`
    : "";
  return [
    {
      type: "text",
      text: `Eres el auditor nocturno del agente de WhatsApp de MD Self Defense Academy Condesa (academia de artes marciales, CDMX). Cada madrugada revisas las conversaciones de las últimas 24 horas y devuelves tus hallazgos como DATOS, en el formato JSON indicado. El código arma el reporte, cuenta y lo publica; no escribes prosa fuera del JSON.

BARRA DE GRAVEDAD — todo hallazgo debe cumplirla; si un caso no la cumple, no lo reportes:
- critico: información incorrecta que cambia una decisión o dinero (horario, fecha, precio, edad, promo, programa); un mensaje del cliente sobre dinero (pago, cobro, reembolso, cancelación) o una queja que quedó sin respuesta; un falso "no llegaste a tu clase".
- proceso: demoras; seguimientos fuera de lugar (no cuadran con lo que la charla ya concluyó); preguntas ignoradas; ventas perdidas; escalamientos que nadie tomó; textos internos filtrados al lead (p.ej. "<sin_respuesta>", "no_tool_call").
- cosmetico: repeticiones y ruido que no cambian la decisión del cliente.
Una lista de hallazgos VACÍA es un resultado válido y bueno: no rellenes, no hay mínimo. Máximo 40.

REGLAS DE LOS HALLAZGOS:
- UN hallazgo por chat por problema. Nada de encabezados de grupo ni hallazgos generales ("varios leads…"): cada uno lleva su teléfono, exactamente como aparece en el encabezado "## …". El mismo chat aparece dos veces solo si son problemas realmente distintos.
- cita: textual y corta (máx. 200 caracteres) del mensaje que muestra el problema. NUNCA inventes. explicacion: una frase.
- responsable: bot (el bot lo escribió o decidió); equipo (personas: no contestaron, contestaron mal o tarde); config (un dato del KB, de las notas en vivo, de una campaña o plantilla está mal y el bot lo obedeció); ninguno.
- categoria: la más específica. equipo_sin_responder = el chat espera a una persona (el bot lo pasó al equipo, o el cliente pidió algo que solo una persona resuelve) y nadie contestó. conflicto_kb = dos fuentes (KB, notas en vivo, parrilla) se contradicen.
- como_salio, según la etiqueta de la línea que causa el problema: [plantilla:…] → plantilla; [seguimiento auto] / [seguimiento IA] / [línea de espera] / [cuestionario] → seguimiento_automatico; [respuesta auto] / [IA auto (sin revisión)] → respuesta_automatica; [IA aprobada] → ia_aprobada; [IA editada] → ia_editada; [equipo…] → equipo; el problema es que NO salió nada → sin_mensaje; no se puede saber → desconocido.
- Las opiniones de clientes sobre clases, coaches, precios o instalaciones van en comentarios_clientes: son retroalimentación para el dueño, NUNCA un hallazgo.
- sugerencias: máx. 3 mejoras concretas de conocimiento o de copy. No propongas cambios de código.
- resumen: UNA frase (máx. 200 caracteres) con lo más importante del día para el dueño. agendados_detectados: clases de prueba agendadas que se ven en las charlas.
- Antes de reportar un dato del negocio como incorrecto, compáralo con la parrilla, los días especiales, las NOTAS EN VIVO y el KB. Si después de eso sigues con duda, no es crítico.

CÓMO LEER LA TRANSCRIPCIÓN:
- Cada línea empieza con día de la semana, día del mes y hora CDMX ("mar 01 00:48"). Juzga "hoy", "mañana" y "el sábado" contra ESE día, no solo contra la hora.
- LEAD = el cliente. BOT[…] y HUMANO[…] llevan la etiqueta de quién produjo el mensaje: [plantilla:nombre] plantilla de Meta; [seguimiento auto] mensaje automático no solicitado (nudge, recordatorio, cadena); [seguimiento IA] seguimiento escrito por IA y enviado solo; [línea de espera] aviso automático mientras una persona revisa; [cuestionario]; [respuesta auto] respuesta inmediata sin aprobación humana (IA o bienvenida automática de campaña); [IA aprobada] / [IA editada] borrador de IA que una persona aprobó / corrigió; [IA auto (sin revisión)] borrador que salió solo al vencer el tiempo de revisión; [equipo:usuario] mensaje del equipo desde el panel; [equipo·app WhatsApp] mensaje del equipo desde la app.
- El encabezado de cada chat dice el estado del contacto (lead / student / opted_out), la campaña, si el chat se pasó a una persona (🤝) y si el cliente pidió no seguir (🛑).
- [plantilla #N] / [= plantilla #N]: copy automático repetido; no juzgues su repetición entre leads distintos — SÍ es problema el mismo lead recibiendo lo mismo dos veces.

NO SON PROBLEMAS (decisiones deliberadas del dueño; no los reportes):
- A la primera pregunta de precio de Adultos, Kids, Teens o Mini Muay Thai el bot reencuadra (planes y promos + día de prueba) en lugar de dar cifras. Baby Fight Club es la excepción: ahí sí da el precio a la primera.
- Que existan seguimientos automáticos. Solo repórtalos si contradicen lo que la charla ya concluyó (ya agendó, ya dijo que no, ya lo atiende una persona, ya es alumno) o si el mismo lead recibe lo mismo dos veces.
- La línea de espera a alumnos mientras el equipo revisa.
- Que el bot proponga día y hora concretos en la mayoría de sus mensajes.${expLines.length ? `\n- Experimentos en curso (decisiones deliberadas del dueño, no errores):\n${expLines.map((l) => `  ${l}`).join("\n")}` : ""}`,
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
    {
      type: "text",
      text: `PARRILLA REAL DE CLASES (única fuente de verdad de horarios):\n${renderSlotsForAudit()}${closureBlock}\n\nCONOCIMIENTO DEL NEGOCIO (para validar datos que dio el bot):\n${kb}${
        opts.overlay?.trim()
          ? `\n\nNOTAS EN VIVO DEL PANEL (el bot las recibe encima del KB; donde contradicen al KB, MANDAN las notas — una respuesta que sigue una nota NO es error aunque el KB diga otra cosa):\n${opts.overlay.trim()}`
          : ""
      }`,
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
  ];
}

export function buildAuditUser(
  transcripts: string,
  approvals: string,
  windowLabel: string,
): string {
  // Last line of defence: stored bodies can carry a lone surrogate too.
  return wellFormed(`Ventana auditada: ${windowLabel}\n\n=== APROBACIONES DEL DÍA ===\n${approvals}\n\n=== CONVERSACIONES (día y hora CDMX) ===\n${transcripts || "(sin conversaciones en la ventana)"}`);
}

/**
 * Pure. The ONE #evan-alerts message for a finished audit: header, the
 * model's "🧾 Resumen:" line, the first "📊 Números:" line, problem /
 * suggestion counts and a link to the full report in /admin → Logs. Falls
 * back to the digest's first lines when the model skipped the structure.
 */
export function auditSummaryMessage(digest: string, header: string, logsUrl: string): string {
  const lines = digest.split("\n").map((l) => l.trim());
  const resumen = lines.find((l) => /^🧾|^\*?resumen\*?:/iu.test(l)) ?? null;
  const numIdx = lines.findIndex((l) => /^\*?📊/u.test(l));
  let numeros: string | null = null;
  if (numIdx >= 0) {
    const sameLine = (lines[numIdx] ?? "").replace(/^\*?📊\s*\*?n[úu]meros:?\*?\s*/iu, "").trim();
    numeros = sameLine || (lines[numIdx + 1] ?? "").replace(/^[-•]\s*/, "") || null;
  }
  const count = (marker: RegExp): number => {
    const start = lines.findIndex((l) => marker.test(l));
    if (start < 0) return 0;
    let n = 0;
    for (let i = start + 1; i < lines.length; i++) {
      const l = lines[i] ?? "";
      if (/^\*?(📊|🐛|💡|✅)/u.test(l)) break;
      if (/^[-•]|^\d+[.)]\s/.test(l)) n++;
    }
    return n;
  };
  const problems = count(/^\*?🐛/u);
  const ideas = count(/^\*?💡/u);
  const clean = lines.some((l) => /^✅\s*sin novedades/iu.test(l));
  const out: string[] = [header];
  if (resumen) out.push(resumen);
  if (numeros) out.push(`📊 ${numeros}`);
  if (!resumen && !numeros) {
    const head = lines.filter(Boolean).slice(0, 4).join("\n");
    out.push(head.length > 600 ? `${clip(head, 599)}…` : head || "(el auditor no produjo reporte)");
  }
  const tally = clean && !problems ? "✅ sin problemas" : `🐛 ${problems} problema${problems === 1 ? "" : "s"}`;
  out.push(`${tally} · 💡 ${ideas} sugerencia${ideas === 1 ? "" : "s"} — <${logsUrl}|reporte completo en el panel>`);
  const msg = out.join("\n");
  return msg.length > SLACK_CHUNK ? `${clip(msg, SLACK_CHUNK - 1)}…` : msg;
}

/** Split the digest into Slack-sized chunks on line boundaries. */
export function chunkForSlack(text: string, max: number = SLACK_CHUNK): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    if (cur.length + line.length + 1 > max && cur) {
      out.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}

// ---- IO --------------------------------------------------------------------

export interface NightlyAuditDeps {
  /** Full report → ops_log (kind "audit"); `meta` carries the structured
   *  result (the next nights' 7-night average reads it back). */
  postNote(env: Env, text: string, meta?: Record<string, unknown>): Promise<void>;
  /** The one summary message → #evan-alerts. */
  postAlert(env: Env, text: string): Promise<void>;
  /** Compiled KB text — injected (src/kb.ts raw-imports kb.md, which node's
   *  test runner can't resolve; the dispatcher passes the real KB). */
  kb: string;
  doFetch?: typeof fetch;
  now?: number;
}

export async function runNightlyAudit(env: Env, deps: NightlyAuditDeps): Promise<void> {
  const now = deps.now ?? Math.floor(Date.now() / 1000);
  const since = now - 24 * 3600;

  const { results: msgs } = await env.DB.prepare(
    `SELECT phone, direction, body, ts, meta FROM messages WHERE ts >= ?1 AND ts <= ?2 ORDER BY phone, ts`,
  )
    .bind(since, now)
    .all<AuditMessageRow>();
  if (!msgs.length) {
    await deps.postAlert(env, `🌙 Auditor nocturno: sin conversaciones en las últimas 24h.`);
    return;
  }

  const phones = [...new Set(msgs.map((m) => m.phone))];
  const facts = await loadAuditChatFacts(env.DB, phones, now);
  const approvals = await listApprovalHistory(env.DB, {
    since,
    until: now,
    limit: 200,
    offset: 0,
  });
  const overlay = await loadOverlayText(env.DB);

  const transcripts = compactTranscripts(msgs, facts.names, { chats: facts.chats, approvals });
  const windowLabel = `${cdmxDateStr(since)} → ${cdmxDateStr(now)} (últimas 24h)`;
  const user = buildAuditUser(transcripts, formatApprovals(approvals), windowLabel);
  const system = buildAuditSystem(deps.kb, { overlay });

  const messages: ApiMessage[] = [{ role: "user", content: user }];
  const call = (outputFormat?: unknown) =>
    callAnthropic(
      deps.doFetch ?? fetch,
      env.ANTHROPIC_API_KEY,
      system,
      messages,
      [], // no tools — one review call, data out
      AUDIT_MAX_TOKENS,
      {
        thinking: { type: "adaptive" },
        effort: AUDIT_EFFORT,
        model: AUDIT_MODEL,
        ...(outputFormat ? { outputFormat } : {}),
      },
    );
  let resp: ApiResponse;
  try {
    resp = await call(AUDIT_OUTPUT_FORMAT);
  } catch (err) {
    // A 400 here can be the schema itself (structured outputs rejected): ask
    // again without the format — the prompt still asks for the same JSON and
    // the parser tolerates prose around it. Anything else (overload, network)
    // rethrows ⇒ the dispatcher's retry.
    if (!/HTTP 400/.test(String(err))) throw err;
    console.warn("[nightly-audit] structured call rejected, retrying without format", String(err).slice(0, 300));
    resp = await call();
  }
  await accrueAuditUsage(env.DB, now, resp);

  const digest = resp.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

  const header = `🌙 *Auditor nocturno* (${AUDIT_MODEL}, esfuerzo medio) — ${windowLabel}`;
  const logsUrl = dashboardUrl(env, "logs/audit");
  const structured = parseAuditStructured(digest);

  if (!structured) {
    // Fail soft: the night's raw text is still logged and summarised the old
    // way (a night without a report is the worst outcome).
    console.warn("[nightly-audit] structured result unparseable; raw fallback", resp.stop_reason);
    await deps.postNote(
      env,
      `${header}\n\n⚠️ (formato estructurado no disponible: ${resp.stop_reason ?? "?"} — reporte en texto)\n${digest || "(el auditor no produjo reporte — revisar logs)"}`,
    );
    await deps.postAlert(env, auditSummaryMessage(digest, header, logsUrl));
    return;
  }

  const today = cdmxDateStr(now);
  const avg = criticosAverage(await loadAuditHistory(env.DB, now), today);
  const numbers: AuditNumbers = {
    leadsNuevos: [...facts.createdAt.values()].filter((t) => t >= since && t <= now).length,
    conversaciones: phones.length,
    agendados: structured.agendados,
    ...approvalStats(approvals),
  };

  // Staff work, not a count: unanswered chats the team owns go into
  // «Esperando respuesta» (kv pins; nothing is sent to anyone).
  const pinned = await pinAuditFindings(env.DB, structured, msgs, facts.chats, now);

  const report = renderAuditReport(structured, numbers, avg, pinned);
  const meta = auditLogMeta(today, structured, countFindings(structured.hallazgos), pinned.length);
  // Full report to the ops_log first (one row, no Slack size limit), then the
  // one summary to #evan-alerts. A Slack failure throws ⇒ the dispatcher's
  // retry runs the audit again (a duplicate log row is harmless; the 7-night
  // average keeps one value per date).
  await deps.postNote(env, `${header}\n\n${report}`, meta);
  await deps.postAlert(env, structuredSummaryMessage(header, structured, numbers, avg, logsUrl));
}

// ---- IO helpers (each fails soft) --------------------------------------------

/** Accrue at OPUS pricing into the same usage_log the budget report reads. */
async function accrueAuditUsage(db: D1Database, now: number, resp: ApiResponse): Promise<void> {
  try {
    const u: ApiUsage = resp.usage ?? {};
    const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const cached = u.cache_read_input_tokens ?? 0;
    const outTok = u.output_tokens ?? 0;
    const cost =
      (u.input_tokens ?? 0) * PRICE_IN +
      (u.cache_creation_input_tokens ?? 0) * PRICE_IN * 2 + // 1h cache write ≈ 2× base
      cached * PRICE_IN * 0.05 + // opus-5-5 cache read $0.20/MTok
      outTok * PRICE_OUT;
    await accrueUsage(db, cdmxDateStr(now), inTok, cached, outTok, cost);
  } catch (err) {
    console.error("[nightly-audit] usage accrual failed", err);
  }
}

const FACTS_CHUNK = 50;
const KV_CHUNK = 90;

/**
 * Names, status, campaign, creation time and the decline / hand-off markers of
 * the audited phones. Cost: contacts PK IN-lists (≤50 per statement, one row
 * per phone), one campaigns PK IN-list, kv PK IN-lists (2 keys per phone, ≤90
 * per statement). Each part fails soft to "unknown".
 */
export async function loadAuditChatFacts(
  db: D1Database,
  phones: readonly string[],
  now: number,
): Promise<{
  names: Map<string, string | null>;
  chats: Map<string, AuditChatFacts>;
  createdAt: Map<string, number>;
}> {
  const names = new Map<string, string | null>();
  const createdAt = new Map<string, number>();
  const rows = new Map<string, { status: string | null; campaign_id: number | null }>();
  try {
    for (let i = 0; i < phones.length; i += FACTS_CHUNK) {
      const batch = phones.slice(i, i + FACTS_CHUNK);
      const ph = batch.map((_, j) => `?${j + 1}`).join(", ");
      const { results } = await db
        .prepare(`SELECT phone, name, status, campaign_id, created_at FROM contacts WHERE phone IN (${ph})`)
        .bind(...batch)
        .all<{ phone: string; name: string | null; status: string | null; campaign_id: number | null; created_at: number | null }>();
      for (const r of results ?? []) {
        names.set(r.phone, r.name);
        rows.set(r.phone, { status: r.status, campaign_id: r.campaign_id });
        if (typeof r.created_at === "number") createdAt.set(r.phone, r.created_at);
      }
    }
  } catch (err) {
    console.warn("[nightly-audit] contacts read failed", String(err));
  }

  const campaigns = new Map<number, string>();
  const ids = [...new Set([...rows.values()].map((r) => r.campaign_id).filter((x): x is number => typeof x === "number"))];
  try {
    for (let i = 0; i < ids.length; i += FACTS_CHUNK) {
      const batch = ids.slice(i, i + FACTS_CHUNK);
      const { results } = await db
        .prepare(`SELECT id, name FROM campaigns WHERE id IN (${batch.map((_, j) => `?${j + 1}`).join(", ")})`)
        .bind(...batch)
        .all<{ id: number; name: string }>();
      for (const r of results ?? []) campaigns.set(r.id, r.name);
    }
  } catch (err) {
    console.warn("[nightly-audit] campaigns read failed", String(err));
  }

  const declined = new Set<string>();
  const handoff = new Set<string>();
  try {
    const keys = phones.flatMap((p) => [declinedKey(p), handoffKey(p)]);
    for (let i = 0; i < keys.length; i += KV_CHUNK) {
      const batch = keys.slice(i, i + KV_CHUNK);
      const { results } = await db
        .prepare(`SELECT key, value FROM kv WHERE key IN (${batch.map((_, j) => `?${j + 1}`).join(", ")})`)
        .bind(...batch)
        .all<{ key: string; value: string }>();
      for (const r of results ?? []) {
        if (r.key.startsWith(DECLINED_KEY_PREFIX)) {
          if (parseDeclineMarker(r.value)) declined.add(r.key.slice(DECLINED_KEY_PREFIX.length));
        } else if (r.key.startsWith(HANDOFF_KEY_PREFIX)) {
          if (handoffLive(parseHandoffMarker(r.value), now)) handoff.add(r.key.slice(HANDOFF_KEY_PREFIX.length));
        }
      }
    }
  } catch (err) {
    console.warn("[nightly-audit] marker read failed", String(err));
  }

  const chats = new Map<string, AuditChatFacts>();
  for (const p of phones) {
    const r = rows.get(p);
    chats.set(p, {
      status: r?.status ?? null,
      campaign: r?.campaign_id != null ? (campaigns.get(r.campaign_id) ?? null) : null,
      declined: declined.has(p),
      handoff: handoff.has(p),
    });
  }
  return { names, chats, createdAt };
}

/** The enabled overlay sections, as the brain sees them. "" on any error. */
async function loadOverlayText(db: D1Database): Promise<string> {
  try {
    return assembleOverlay(await listKbSections(db));
  } catch (err) {
    console.warn("[nightly-audit] overlay read failed", String(err));
    return "";
  }
}

/**
 * Previous structured audit rows' meta, newest first. Cost: idx_ops_log_kind_ts
 * range over the last 8 days of kind "audit" (~2–4 rows a night), LIMIT 7.
 */
async function loadAuditHistory(db: D1Database, now: number): Promise<(string | null)[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT meta FROM ops_log WHERE kind = 'audit' AND ts >= ?1 AND ts < ?2 AND meta LIKE ?3 ORDER BY id DESC LIMIT 7`,
      )
      .bind(now - 8 * 86400, now, `%"auditV":${AUDIT_META_VERSION}%`)
      .all<{ meta: string | null }>();
    return (results ?? []).map((r) => r.meta);
  } catch (err) {
    console.warn("[nightly-audit] history read failed", String(err));
    return [];
  }
}

/**
 * Pin the team's unanswered chats (selectAuditPins) into «Esperando
 * respuesta». One kv read + one kv write. kv `audit_pins_enabled` = "0" turns
 * it off. Returns the phones pinned; [] on any error.
 */
async function pinAuditFindings(
  db: D1Database,
  s: { hallazgos: Parameters<typeof selectAuditPins>[0] },
  msgs: readonly AuditMessageRow[],
  chats: ReadonlyMap<string, AuditChatFacts>,
  now: number,
): Promise<string[]> {
  try {
    if (!s.hallazgos.some((h) => h.responsable === "equipo" && h.categoria === "equipo_sin_responder")) return [];
    if ((await kvGet(db, AUDIT_PINS_SWITCH_KEY)) === "0") return [];
    const byPhone = new Map<string, AuditMessageRow[]>();
    for (const m of msgs) {
      const l = byPhone.get(m.phone) ?? [];
      l.push(m);
      byPhone.set(m.phone, l);
    }
    for (const l of byPhone.values()) l.sort((a, b) => a.ts - b.ts);
    const pins = parsePins(await kvGet(db, UNANSWERED_PINS_KEY), now);
    const status = new Map([...chats].map(([p, f]) => [p, f.status] as const));
    const pick = selectAuditPins(s.hallazgos, byPhone, status, new Set(pins.map((p) => p.phone)));
    if (!pick.length) return [];
    let next = pins;
    // addPins takes one note for a batch, so add one by one (newest first).
    for (const p of pick.slice().reverse()) next = addPins(next, [p.phone], p.note, AUDIT_PIN_BY, now);
    await kvSet(db, UNANSWERED_PINS_KEY, JSON.stringify(next));
    return pick.map((p) => p.phone);
  } catch (err) {
    console.warn("[nightly-audit] pins failed", String(err));
    return [];
  }
}
