// Nightly auditor, structured report (2026-12-01). Pure module (no I/O).
//
// Until now the auditor wrote prose and auditSummaryMessage counted the bullet
// lines under "🐛 Problemas" — group headings included. Over November that
// count was 9–24 every night: the prompt asked for ~2,500 chars and the model
// filled the space, and a repeated goodbye weighed the same as an ignored
// refund request. Now the model returns DATA (output_config.format
// json_schema): each finding has a category, a severity and an owner, and code
// renders, counts and averages. Opinions about classes/coaches/prices are a
// separate list (feedback for the owner, never findings).
//
// Everything here fails soft: an unparseable result is null and the caller
// falls back to logging the raw text like before (a night with no report is
// the worst outcome — it has happened twice).

/** Truncate without splitting a surrogate pair (same rule as nightly-audit clip). */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

// ---- enums -------------------------------------------------------------------

export const AUDIT_CATEGORIES = [
  "horario_incorrecto",
  "dato_incorrecto",
  "promo_incorrecta",
  "pregunta_ignorada",
  "programa_equivocado",
  "agenda_sin_respaldo",
  "seguimiento_fuera_de_lugar",
  "duplicado",
  "respuesta_lenta",
  "equipo_sin_responder",
  "error_del_equipo",
  "insistente",
  "venta_perdida",
  "escalamiento_perdido",
  "post_prueba",
  "conflicto_kb",
  "otro",
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_SEVERITIES = ["critico", "proceso", "cosmetico"] as const;
export type AuditSeverity = (typeof AUDIT_SEVERITIES)[number];

export const AUDIT_OWNERS = ["bot", "equipo", "config", "ninguno"] as const;
export type AuditOwner = (typeof AUDIT_OWNERS)[number];

/** How the offending message went out (mirrors the transcript's sender tags). */
export const AUDIT_CHANNELS = [
  "plantilla",
  "seguimiento_automatico",
  "respuesta_automatica",
  "ia_aprobada",
  "ia_editada",
  "equipo",
  "sin_mensaje",
  "desconocido",
] as const;
export type AuditChannel = (typeof AUDIT_CHANNELS)[number];

export const MAX_FINDINGS = 40;
export const MAX_SUGGESTIONS = 3;
export const MAX_COMMENTS = 15;
const RESUMEN_MAX = 200;
const CITA_MAX = 200;
const EXPLICACION_MAX = 300;

const CATEGORY_LABEL: Record<AuditCategory, string> = {
  horario_incorrecto: "Horario incorrecto",
  dato_incorrecto: "Dato incorrecto",
  promo_incorrecta: "Promo incorrecta",
  pregunta_ignorada: "Pregunta ignorada",
  programa_equivocado: "Programa equivocado",
  agenda_sin_respaldo: "Agenda sin respaldo",
  seguimiento_fuera_de_lugar: "Seguimiento fuera de lugar",
  duplicado: "Duplicado",
  respuesta_lenta: "Respuesta lenta",
  equipo_sin_responder: "Equipo sin responder",
  error_del_equipo: "Error del equipo",
  insistente: "Insistente",
  venta_perdida: "Venta perdida",
  escalamiento_perdido: "Escalamiento perdido",
  post_prueba: "Post-prueba",
  conflicto_kb: "Conflicto en el KB",
  otro: "Otro",
};

const OWNER_LABEL: Record<AuditOwner, string> = {
  bot: "Bot",
  equipo: "Equipo",
  config: "Configuración / KB",
  ninguno: "Sin responsable",
};

const CHANNEL_LABEL: Record<AuditChannel, string> = {
  plantilla: "plantilla",
  seguimiento_automatico: "seguimiento automático",
  respuesta_automatica: "respuesta automática",
  ia_aprobada: "IA aprobada por una persona",
  ia_editada: "IA editada por una persona",
  equipo: "equipo",
  sin_mensaje: "no salió mensaje",
  desconocido: "origen desconocido",
};

// ---- schema (sent as output_config.format) -----------------------------------
//
// Structured outputs reject minLength/maxLength/maxItems/minimum, so the caps
// (40 findings, 3 suggestions, string lengths) are enforced in normalize below
// and stated in the prompt. Every object: all properties required,
// additionalProperties false.

const str = { type: "string" } as const;

export const AUDIT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["resumen", "agendados_detectados", "hallazgos", "comentarios_clientes", "sugerencias"],
  properties: {
    resumen: { type: "string", description: "Una frase, máx. 200 caracteres, lo más importante del día para el dueño." },
    agendados_detectados: { type: "integer", description: "Clases de prueba agendadas que se ven en las conversaciones." },
    hallazgos: {
      type: "array",
      description: "Máx. 40. Lista vacía si ningún caso cumple la barra de gravedad.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["telefono", "categoria", "severidad", "responsable", "cita", "explicacion", "como_salio"],
        properties: {
          telefono: str,
          categoria: { type: "string", enum: [...AUDIT_CATEGORIES] },
          severidad: { type: "string", enum: [...AUDIT_SEVERITIES] },
          responsable: { type: "string", enum: [...AUDIT_OWNERS] },
          cita: { type: "string", description: "Cita textual corta del mensaje que muestra el problema." },
          explicacion: { type: "string", description: "Una frase: por qué es un problema." },
          como_salio: { type: "string", enum: [...AUDIT_CHANNELS] },
        },
      },
    },
    comentarios_clientes: {
      type: "array",
      description: "Opiniones de clientes sobre clases, coaches, precios o instalaciones. Retroalimentación, NO hallazgos.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["telefono", "tema", "cita"],
        properties: { telefono: str, tema: str, cita: str },
      },
    },
    sugerencias: { type: "array", description: "Máx. 3.", items: str },
  },
} as const;

/** output_config.format for the Messages API. */
export const AUDIT_OUTPUT_FORMAT = { type: "json_schema", schema: AUDIT_OUTPUT_SCHEMA } as const;

// ---- types -------------------------------------------------------------------

export interface AuditFinding {
  telefono: string;
  categoria: AuditCategory;
  severidad: AuditSeverity;
  responsable: AuditOwner;
  cita: string;
  explicacion: string;
  como_salio: AuditChannel;
}

export interface AuditComment {
  telefono: string;
  tema: string;
  cita: string;
}

export interface AuditStructured {
  resumen: string;
  agendados: number;
  hallazgos: AuditFinding[];
  comentarios: AuditComment[];
  sugerencias: string[];
}

/** Numbers code computes itself (the model only supplies `agendados`). */
export interface AuditNumbers {
  leadsNuevos: number;
  conversaciones: number;
  agendados: number;
  aprobaciones: number;
  pendientes: number;
  latMedianaMin: number | null;
  latMaxMin: number | null;
}

export interface AuditCounts {
  critico: number;
  proceso: number;
  cosmetico: number;
  /** Findings owned by the team (equipo), any severity. */
  equipo: number;
}

// ---- parse + normalize -------------------------------------------------------

function oneLine(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return clip(v.replace(/\s+/g, " ").trim(), max);
}

function pick<T extends string>(v: unknown, allowed: readonly T[], dflt: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : dflt;
}

/** Phone as the transcript shows it (digits, or ig:/fb: ids). */
function cleanPhone(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim().replace(/^\+/, "");
  return /^[\w.:-]{6,64}$/.test(s) ? s : "";
}

/** Pull a JSON object out of the model's text (plain, or wrapped in prose / a fence). */
function extractJson(text: string): unknown {
  const t = text.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    /* fall through */
  }
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch {
    return null;
  }
}

/**
 * Pure. The model's text → a validated structure, or null when it is not a
 * usable report (the caller then logs the raw text). Enforces what the schema
 * cannot: string caps, ≤40 findings, ≤3 suggestions, one finding per chat per
 * category (first wins), no finding without a phone.
 */
export function parseAuditStructured(text: string): AuditStructured | null {
  const o = extractJson(text);
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  if (typeof r.resumen !== "string" && !Array.isArray(r.hallazgos)) return null;

  const seen = new Set<string>();
  const hallazgos: AuditFinding[] = [];
  for (const raw of Array.isArray(r.hallazgos) ? r.hallazgos : []) {
    if (!raw || typeof raw !== "object") continue;
    const h = raw as Record<string, unknown>;
    const telefono = cleanPhone(h.telefono);
    if (!telefono) continue;
    const f: AuditFinding = {
      telefono,
      categoria: pick(h.categoria, AUDIT_CATEGORIES, "otro"),
      severidad: pick(h.severidad, AUDIT_SEVERITIES, "proceso"),
      responsable: pick(h.responsable, AUDIT_OWNERS, "ninguno"),
      cita: oneLine(h.cita, CITA_MAX),
      explicacion: oneLine(h.explicacion, EXPLICACION_MAX),
      como_salio: pick(h.como_salio, AUDIT_CHANNELS, "desconocido"),
    };
    const key = `${f.telefono}|${f.categoria}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hallazgos.push(f);
    if (hallazgos.length >= MAX_FINDINGS) break;
  }

  const comentarios: AuditComment[] = [];
  for (const raw of Array.isArray(r.comentarios_clientes) ? r.comentarios_clientes : []) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const cita = oneLine(c.cita, CITA_MAX);
    if (!cita) continue;
    comentarios.push({ telefono: cleanPhone(c.telefono), tema: oneLine(c.tema, 60), cita });
    if (comentarios.length >= MAX_COMMENTS) break;
  }

  const sugerencias = (Array.isArray(r.sugerencias) ? r.sugerencias : [])
    .map((s) => oneLine(s, 300))
    .filter(Boolean)
    .slice(0, MAX_SUGGESTIONS);

  const ag = Number(r.agendados_detectados);
  return {
    resumen: oneLine(r.resumen, RESUMEN_MAX),
    agendados: Number.isFinite(ag) && ag >= 0 ? Math.floor(ag) : 0,
    hallazgos,
    comentarios,
    sugerencias,
  };
}

// ---- counts + history --------------------------------------------------------

export function countFindings(hs: readonly AuditFinding[]): AuditCounts {
  const c: AuditCounts = { critico: 0, proceso: 0, cosmetico: 0, equipo: 0 };
  for (const h of hs) {
    c[h.severidad]++;
    if (h.responsable === "equipo") c.equipo++;
  }
  return c;
}

/** Marker in the ops_log meta of a structured audit row (the history query filters on it). */
export const AUDIT_META_VERSION = 2;
const META_BUDGET = 7_500; // ops_log meta is capped at 8,000 chars (services/ops-log.ts)

/**
 * Pure. The ops_log meta of tonight's report row: version, CDMX date, counts
 * and as much of the structure as fits the meta cap (findings dropped from the
 * tail first — the full text is in the row's message anyway).
 */
export function auditLogMeta(date: string, s: AuditStructured, counts: AuditCounts, pinned: number): Record<string, unknown> {
  const base = { auditV: AUDIT_META_VERSION, date, counts, pinned, resumen: s.resumen, agendados: s.agendados };
  const full = { ...base, hallazgos: s.hallazgos, comentarios: s.comentarios, sugerencias: s.sugerencias };
  if (JSON.stringify(full).length <= META_BUDGET) return full;
  const hs = s.hallazgos.slice();
  while (hs.length) {
    hs.pop();
    const m = { ...base, hallazgos: hs, hallazgosOmitidos: s.hallazgos.length - hs.length };
    if (JSON.stringify(m).length <= META_BUDGET) return m;
  }
  return { ...base, hallazgosOmitidos: s.hallazgos.length };
}

/**
 * Pure. Average críticos over previous nights from stored audit metas
 * (newest first, ≤7 rows). Tonight's date is excluded (a retried run may have
 * logged a row already); one value per date; garbage is skipped. Null when
 * there is no history yet.
 */
export function criticosAverage(
  metas: readonly (string | null)[],
  today: string,
): { avg: number; nights: number } | null {
  const byDate = new Map<string, number>();
  for (const raw of metas) {
    if (!raw) continue;
    try {
      const m = JSON.parse(raw) as { auditV?: unknown; date?: unknown; counts?: { critico?: unknown } };
      if (m.auditV !== AUDIT_META_VERSION || typeof m.date !== "string" || m.date === today) continue;
      const n = Number(m.counts?.critico);
      if (!Number.isFinite(n) || n < 0 || byDate.has(m.date)) continue;
      byDate.set(m.date, n);
    } catch {
      /* skip */
    }
    if (byDate.size >= 7) break;
  }
  if (!byDate.size) return null;
  const vals = [...byDate.values()];
  return { avg: vals.reduce((a, b) => a + b, 0) / vals.length, nights: vals.length };
}

// ---- rendering ---------------------------------------------------------------

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "1 crítico · …" headline that replaces "🐛 N problemas". */
export function auditHeadline(c: AuditCounts, avg: { avg: number; nights: number } | null): string {
  const base = `🔴 ${plural(c.critico, "crítico", "críticos")} · 🟡 ${c.proceso} de proceso · ⚪ ${plural(c.cosmetico, "cosmético", "cosméticos")} · 👥 ${c.equipo} para el equipo`;
  if (!avg) return base;
  const v = Math.round(avg.avg * 10) / 10;
  return `${base} · promedio ${plural(avg.nights, "noche", "noches")}: ${String(v).replace(".", ",")} críticos`;
}

export function numbersLine(n: AuditNumbers): string {
  const lat =
    n.latMedianaMin === null
      ? ""
      : ` (mediana ${n.latMedianaMin} min, máx ${n.latMaxMin ?? n.latMedianaMin} min)`;
  const pend = n.pendientes ? `, ${n.pendientes} pendientes` : "";
  return `📊 Números: ${plural(n.leadsNuevos, "lead nuevo", "leads nuevos")} · ${plural(n.conversaciones, "conversación", "conversaciones")} · ${plural(n.agendados, "agendado", "agendados")} en las charlas · ${plural(n.aprobaciones, "aprobación", "aprobaciones")}${lat}${pend}`;
}

/** Pure. Approval latency stats (minutes) from resolved rows. */
export function approvalStats(
  rows: readonly { created_at: number; resolved_at: number | null }[],
): Pick<AuditNumbers, "aprobaciones" | "pendientes" | "latMedianaMin" | "latMaxMin"> {
  const lats = rows
    .filter((r) => r.resolved_at !== null && r.resolved_at >= r.created_at)
    .map((r) => Math.round(((r.resolved_at as number) - r.created_at) / 60))
    .sort((a, b) => a - b);
  const mid = lats.length ? lats[Math.floor((lats.length - 1) / 2)]! : null;
  return {
    aprobaciones: rows.length,
    pendientes: rows.filter((r) => r.resolved_at === null).length,
    latMedianaMin: mid,
    latMaxMin: lats.length ? lats[lats.length - 1]! : null,
  };
}

const SEVERITY_HEAD: Record<AuditSeverity, string> = {
  critico: "🔴 *Críticos*",
  proceso: "🟡 *De proceso*",
  cosmetico: "⚪ *Cosméticos*",
};

/**
 * Pure. The full report (ops_log row / Logs tab), Spanish, Slack-ready:
 * resumen, números, headline, then findings grouped by severity and owner,
 * customer comments, suggestions and the pins made.
 */
export function renderAuditReport(
  s: AuditStructured,
  numbers: AuditNumbers,
  avg: { avg: number; nights: number } | null,
  pinned: readonly string[] = [],
): string {
  const counts = countFindings(s.hallazgos);
  const out: string[] = [];
  out.push(`🧾 Resumen: ${s.resumen || "(sin resumen)"}`);
  out.push(numbersLine(numbers));
  out.push(auditHeadline(counts, avg));
  if (!s.hallazgos.length) {
    out.push("", "✅ Sin hallazgos que cumplan la barra de gravedad.");
  }
  for (const sev of AUDIT_SEVERITIES) {
    const ofSev = s.hallazgos.filter((h) => h.severidad === sev);
    if (!ofSev.length) continue;
    out.push("", `${SEVERITY_HEAD[sev]} (${ofSev.length})`);
    for (const owner of AUDIT_OWNERS) {
      const group = ofSev.filter((h) => h.responsable === owner);
      if (!group.length) continue;
      out.push(`_${OWNER_LABEL[owner]}_`);
      for (const h of group) {
        const cita = h.cita ? ` «${h.cita}»` : "";
        const why = h.explicacion ? ` — ${h.explicacion}` : "";
        out.push(`• ${h.telefono} · ${CATEGORY_LABEL[h.categoria]}:${cita}${why} (salió: ${CHANNEL_LABEL[h.como_salio]})`);
      }
    }
  }
  if (s.comentarios.length) {
    out.push("", "💬 *Comentarios de clientes* (retroalimentación, no son errores):");
    for (const c of s.comentarios) {
      out.push(`• ${c.telefono || "—"}${c.tema ? ` · ${c.tema}` : ""}: «${c.cita}»`);
    }
  }
  if (s.sugerencias.length) {
    out.push("", "💡 *Sugerencias:*");
    for (const x of s.sugerencias) out.push(`• ${x}`);
  }
  if (pinned.length) {
    out.push("", `📌 Fijados en «Esperando respuesta» para el equipo: ${pinned.join(", ")}`);
  }
  return out.join("\n");
}

/**
 * Pure. The ONE #evan-alerts message for a structured night: header, resumen,
 * números, the headline and the panel link.
 */
export function structuredSummaryMessage(
  header: string,
  s: AuditStructured,
  numbers: AuditNumbers,
  avg: { avg: number; nights: number } | null,
  logsUrl: string,
): string {
  const msg = [
    header,
    `🧾 Resumen: ${s.resumen || "(sin resumen)"}`,
    numbersLine(numbers),
    `${auditHeadline(countFindings(s.hallazgos), avg)} — <${logsUrl}|reporte completo en el panel>`,
  ].join("\n");
  return msg.length > 2800 ? `${clip(msg, 2799)}…` : msg;
}

// ---- staff pins --------------------------------------------------------------

export const AUDIT_PIN_MAX = 10;
export const AUDIT_PIN_BY = "auditor";
/** kv switch: "0" = the auditor never pins. Missing = on. */
export const AUDIT_PINS_SWITCH_KEY = "audit_pins_enabled";

export interface PinChatMsg {
  direction: string;
}

/**
 * Pure. Which chats the auditor pins into «Esperando respuesta»: findings the
 * team owns with category equipo_sin_responder, in the model's order, at most
 * AUDIT_PIN_MAX. A chat is skipped when the window has no lead message, when
 * a human message (panel send or WhatsApp app echo) came after the lead's last
 * message — the pin helpers would treat it as spent, and it is answered — when
 * the contact opted out, or when it is already pinned (the owner's note stays).
 */
export function selectAuditPins(
  findings: readonly AuditFinding[],
  chats: ReadonlyMap<string, readonly PinChatMsg[]>,
  statusByPhone: ReadonlyMap<string, string | null>,
  alreadyPinned: ReadonlySet<string>,
): { phone: string; note: string }[] {
  const out: { phone: string; note: string }[] = [];
  const taken = new Set<string>();
  for (const f of findings) {
    if (out.length >= AUDIT_PIN_MAX) break;
    if (f.responsable !== "equipo" || f.categoria !== "equipo_sin_responder") continue;
    if (taken.has(f.telefono) || alreadyPinned.has(f.telefono)) continue;
    if (statusByPhone.get(f.telefono) === "opted_out") continue;
    const msgs = chats.get(f.telefono);
    if (!msgs?.length) continue;
    let lastIn = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i]!.direction === "in") {
        lastIn = i;
        break;
      }
    }
    if (lastIn < 0) continue;
    if (msgs.slice(lastIn + 1).some((m) => m.direction === "out_human" || m.direction === "out_human_echo")) continue;
    taken.add(f.telefono);
    out.push({ phone: f.telefono, note: clip(`Auditor: ${f.explicacion || CATEGORY_LABEL[f.categoria]}`, 80) });
  }
  return out;
}
