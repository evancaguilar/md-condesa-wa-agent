// Nightly auditor v2 (2026-12-01): structured findings, deterministic report,
// severity counts + 7-night average, parse-failure fallback, staff pins, and
// the richer transcript (dates, sender tags, chat facts, overlay notes).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUDIT_CATEGORIES,
  AUDIT_OUTPUT_FORMAT,
  AUDIT_PIN_MAX,
  MAX_FINDINGS,
  approvalStats,
  auditHeadline,
  auditLogMeta,
  countFindings,
  criticosAverage,
  parseAuditStructured,
  renderAuditReport,
  selectAuditPins,
  structuredSummaryMessage,
  type AuditFinding,
  type AuditNumbers,
  type AuditStructured,
} from "../src/cron/audit-findings.js";
import {
  buildAuditSystem,
  cdmxStamp,
  chatHeaderFacts,
  compactTranscripts,
  matchApprovalsToMessages,
  outboundTags,
  runNightlyAudit,
  type AuditApprovalRow,
  type AuditMessageRow,
} from "../src/cron/nightly-audit.js";
import { cdmxToEpoch } from "../src/cron/time.js";

const A = "5215500000001";
const B = "5215500000002";
const C = "5215500000003";

function f(over: Partial<AuditFinding> = {}): AuditFinding {
  return {
    telefono: A,
    categoria: "dato_incorrecto",
    severidad: "critico",
    responsable: "bot",
    cita: "cita",
    explicacion: "explicación",
    como_salio: "respuesta_automatica",
    ...over,
  };
}

function structured(hs: AuditFinding[], over: Partial<AuditStructured> = {}): AuditStructured {
  return { resumen: "Día tranquilo.", agendados: 2, hallazgos: hs, comentarios: [], sugerencias: [], ...over };
}

const NUM: AuditNumbers = {
  leadsNuevos: 4,
  conversaciones: 10,
  agendados: 2,
  aprobaciones: 6,
  pendientes: 0,
  latMedianaMin: 5,
  latMaxMin: 40,
};

// ---- transcript: dates and sender tags ---------------------------------------

test("cdmxStamp: weekday + day + CDMX time tells Monday 00:48 from Tuesday 00:48", () => {
  assert.equal(cdmxStamp(cdmxToEpoch(2026, 11, 30, 0, 48, 0)), "lun 30 00:48");
  assert.equal(cdmxStamp(cdmxToEpoch(2026, 12, 1, 0, 48, 0)), "mar 01 00:48");
  assert.equal(cdmxStamp(cdmxToEpoch(2026, 12, 6, 23, 5, 0)), "dom 06 23:05");
  assert.equal(cdmxStamp(cdmxToEpoch(2026, 12, 2, 0, 0, 0)), "mié 02 00:00", "midnight is 00, never 24");
});

function row(phone: string, direction: string, body: string, ts: number, meta?: Record<string, unknown>): AuditMessageRow {
  return { phone, direction, body, ts, meta: meta ? JSON.stringify(meta) : null };
}

function appr(over: Partial<AuditApprovalRow>): AuditApprovalRow {
  return { id: 1, phone: A, draft: "borrador", final_text: null, status: "approved", created_at: 0, resolved_at: 0, ...over };
}

test("outboundTags: template, staff, follow-up flags, approvals and the reply/follow-up split", () => {
  const t0 = cdmxToEpoch(2026, 11, 30, 10, 0, 0);
  const rows: AuditMessageRow[] = [
    row(A, "in", "hola", t0),
    row(A, "out_bot", "¡Hola! ¿Te late el sábado 9:00?", t0 + 20, { type: "text" }),
    row(A, "out_bot", "[template:nudge_d2]", t0 + 3600 * 5, { type: "template", name: "nudge_d2" }),
    row(A, "out_bot", "Seguimos pendientes 🙂", t0 + 3600 * 6, { type: "text" }),
    row(A, "in", "¿cuánto cuesta?", t0 + 3600 * 7),
    row(A, "out_bot", "Dame un momento, lo reviso con el equipo", t0 + 3600 * 7 + 30, { type: "text", holding: 1 }),
    row(A, "out_bot", "Texto aprobado", t0 + 3600 * 8, { type: "text" }),
    row(A, "out_human", "Te llamo en 5", t0 + 3600 * 9, { type: "text", by: "staff1" }),
    row(A, "out_human_echo", "listo", t0 + 3600 * 9 + 60),
    row(A, "out_bot", "Hola de nuevo", t0 + 3600 * 10, { type: "text", aiFollowup: true }),
    row(A, "out_bot", "cuestionario", t0 + 3600 * 11, { type: "text", cuestionario: "v1" }),
  ];
  const approvals = [appr({ phone: A, draft: "Texto aprobado", status: "approved", resolved_at: t0 + 3600 * 8 - 3 })];
  assert.deepEqual(outboundTags(rows, approvals), [
    null,
    "respuesta auto",
    "plantilla:nudge_d2",
    "seguimiento auto",
    null,
    "línea de espera",
    "IA aprobada",
    "equipo:staff1",
    "equipo·app WhatsApp",
    "seguimiento IA",
    "cuestionario",
  ]);
});

test("outboundTags: a late bot answer to an unanswered lead message is a reply, not a follow-up", () => {
  const t0 = 1_800_000_000;
  const rows = [row(A, "in", "¿tienen estacionamiento?", t0), row(A, "out_bot", "Sí 🙌", t0 + 3600)];
  assert.deepEqual(outboundTags(rows), [null, "respuesta auto"]);
});

test("matchApprovalsToMessages: text match beats nearer rows; edited/auto_sent; one row per approval", () => {
  const t = 1_800_000_000;
  const rows: AuditMessageRow[] = [
    row(A, "out_bot", "otro texto", t + 1, { type: "text" }),
    row(A, "out_bot", "Texto final corregido", t + 40, { type: "text" }),
    row(B, "out_bot", "auto", t + 5, { type: "text" }),
    row(C, "out_bot", "[video]", t + 2, { type: "video" }),
    row(C, "out_bot", "muy tarde", t + 400, { type: "text" }),
  ];
  const m = matchApprovalsToMessages(rows, [
    appr({ id: 1, phone: A, draft: "borrador", final_text: "Texto  final\ncorregido", status: "edited", resolved_at: t }),
    appr({ id: 2, phone: B, draft: "distinto", status: "auto_sent", resolved_at: t }),
    appr({ id: 3, phone: C, draft: "nada", status: "approved", resolved_at: t }),
    appr({ id: 4, phone: A, draft: "x", status: "discarded", resolved_at: t }),
    appr({ id: 5, phone: A, draft: "y", status: "pending", resolved_at: null }),
  ]);
  assert.equal(m.get(1)?.id, 1, "whitespace-normalised text match");
  assert.equal(m.get(2)?.id, 2, "no text match → nearest plain text ≤90 s");
  assert.equal(m.has(0), false);
  assert.equal(m.has(3), false, "media rows are never time-matched");
  assert.equal(m.has(4), false, "outside the 5-min window");
  const tags = outboundTags(rows, [
    appr({ id: 1, phone: A, final_text: "Texto final corregido", status: "edited", resolved_at: t }),
    appr({ id: 2, phone: B, draft: "zzz", status: "auto_sent", resolved_at: t }),
  ]);
  assert.equal(tags[1], "IA editada");
  assert.equal(tags[2], "IA auto (sin revisión)");
});

test("compactTranscripts: dated lines, sender tags and the chat header facts", () => {
  const t = cdmxToEpoch(2026, 12, 1, 0, 48, 0);
  const out = compactTranscripts(
    [row(A, "in", "hola", t), row(A, "out_bot", "[template:bienvenida]", t + 60, { type: "template", name: "bienvenida" })],
    new Map([[A, "Lead A"]]),
    { chats: new Map([[A, { status: "lead", campaign: "Kids diciembre", declined: true, handoff: true }]]) },
  );
  assert.ok(out.startsWith(`## ${A} (Lead A) — lead · campaña: Kids diciembre · 🤝 pasado a una persona · 🛑 pidió no seguir`), out);
  assert.ok(out.includes("mar 01 00:48 LEAD: hola"), out);
  assert.ok(out.includes("mar 01 00:49 BOT[plantilla:bienvenida]: [template:bienvenida]"), out);
  assert.equal(chatHeaderFacts(undefined), "");
  assert.equal(chatHeaderFacts({ status: null, campaign: null, declined: false, handoff: false }), "");
});

test("buildAuditSystem: overlay notes ride next to the KB labelled as overriding; no length cap; deliberate list", () => {
  const sys = buildAuditSystem("KB_BASE", { overlay: "# NOTAS\n## Promo\nTexto promo", today: "2026-12-01" });
  assert.equal(sys.length, 2);
  assert.ok(sys[1]!.text.includes("KB_BASE"));
  assert.match(sys[1]!.text, /NOTAS EN VIVO DEL PANEL[^\n]*MANDAN/);
  assert.ok(sys[1]!.text.indexOf("Texto promo") > sys[1]!.text.indexOf("KB_BASE"));
  const rules = sys[0]!.text;
  assert.doesNotMatch(rules, /2500 caracteres/);
  assert.match(rules, /VACÍA es un resultado válido/);
  assert.match(rules, /Baby Fight Club es la excepción/);
  assert.match(rules, /línea de espera a alumnos/);
  assert.match(rules, /proponga día y hora/);
  assert.doesNotMatch(buildAuditSystem("KB", { overlay: "  " })[1]!.text, /NOTAS EN VIVO/);
});

// ---- schema + parse ------------------------------------------------------------

test("AUDIT_OUTPUT_FORMAT: every object closed and fully required; no unsupported constraints", () => {
  const walk = (s: unknown): void => {
    if (!s || typeof s !== "object") return;
    const o = s as Record<string, unknown>;
    for (const bad of ["maxItems", "minItems", "maxLength", "minLength", "minimum", "maximum"]) {
      assert.equal(o[bad], undefined, bad);
    }
    if (o.type === "object") {
      assert.equal(o.additionalProperties, false);
      assert.deepEqual([...(o.required as string[])].sort(), Object.keys(o.properties as object).sort());
    }
    for (const v of Object.values(o)) walk(v);
  };
  assert.equal(AUDIT_OUTPUT_FORMAT.type, "json_schema");
  walk(AUDIT_OUTPUT_FORMAT.schema);
  assert.equal(AUDIT_CATEGORIES.length, 17);
});

test("parseAuditStructured: normalises, dedupes per chat+category, caps, and tolerates prose around JSON", () => {
  const many = Array.from({ length: 60 }, (_, i) => ({
    telefono: `52155000${String(i).padStart(5, "0")}`,
    categoria: "duplicado",
    severidad: "cosmetico",
    responsable: "bot",
    cita: "x".repeat(500),
    explicacion: "y",
    como_salio: "plantilla",
  }));
  const raw = {
    resumen: "r".repeat(400),
    agendados_detectados: 3,
    hallazgos: [
      { telefono: `+${A}`, categoria: "horario_incorrecto", severidad: "critico", responsable: "bot", cita: "c", explicacion: "e", como_salio: "ia_aprobada" },
      { telefono: A, categoria: "horario_incorrecto", severidad: "proceso", responsable: "bot", cita: "dup", explicacion: "e", como_salio: "desconocido" },
      { telefono: A, categoria: "inventada", severidad: "grave", responsable: "x", cita: "c2", explicacion: "e2", como_salio: "?" },
      { telefono: "", categoria: "otro", severidad: "proceso", responsable: "bot", cita: "sin teléfono", explicacion: "", como_salio: "desconocido" },
      ...many,
    ],
    comentarios_clientes: [{ telefono: B, tema: "coach", cita: "El coach es muy bueno" }],
    sugerencias: ["a", "b", "c", "d"],
  };
  const s = parseAuditStructured("Aquí va:\n```json\n" + JSON.stringify(raw) + "\n```")!;
  assert.ok(s);
  assert.equal(s.resumen.length, 200);
  assert.equal(s.agendados, 3);
  assert.equal(s.hallazgos.length, MAX_FINDINGS);
  assert.deepEqual(s.hallazgos[0], { telefono: A, categoria: "horario_incorrecto", severidad: "critico", responsable: "bot", cita: "c", explicacion: "e", como_salio: "ia_aprobada" });
  assert.deepEqual(
    { c: s.hallazgos[1]!.categoria, s: s.hallazgos[1]!.severidad, r: s.hallazgos[1]!.responsable, w: s.hallazgos[1]!.como_salio },
    { c: "otro", s: "proceso", r: "ninguno", w: "desconocido" },
    "unknown enum values fall back instead of dropping the finding",
  );
  assert.equal(s.hallazgos[2]!.cita.length, 200);
  assert.equal(s.comentarios.length, 1);
  assert.deepEqual(s.sugerencias, ["a", "b", "c"]);
});

test("parseAuditStructured: prose, truncated JSON and arrays are not a report (fallback)", () => {
  assert.equal(parseAuditStructured("🧾 Resumen: todo bien\n📊 Números: 3 leads"), null);
  assert.equal(parseAuditStructured('{"resumen": "corte a la mit'), null);
  assert.equal(parseAuditStructured("[1,2]"), null);
  assert.equal(parseAuditStructured(""), null);
  assert.equal(parseAuditStructured('{"foo":1}'), null);
  const empty = parseAuditStructured('{"resumen":"Limpio","agendados_detectados":0,"hallazgos":[],"comentarios_clientes":[],"sugerencias":[]}');
  assert.deepEqual(empty, { resumen: "Limpio", agendados: 0, hallazgos: [], comentarios: [], sugerencias: [] });
});

// ---- counts, history, rendering --------------------------------------------------

test("countFindings + auditHeadline: severities, team count and the 7-night average", () => {
  const c = countFindings([
    f(),
    f({ telefono: B, severidad: "proceso", responsable: "equipo", categoria: "equipo_sin_responder" }),
    f({ telefono: C, severidad: "cosmetico", categoria: "duplicado" }),
    f({ telefono: C, severidad: "critico", responsable: "equipo", categoria: "error_del_equipo" }),
  ]);
  assert.deepEqual(c, { critico: 2, proceso: 1, cosmetico: 1, equipo: 2 });
  assert.equal(auditHeadline(c, null), "🔴 2 críticos · 🟡 1 de proceso · ⚪ 1 cosmético · 👥 2 para el equipo");
  assert.equal(
    auditHeadline({ critico: 1, proceso: 0, cosmetico: 0, equipo: 0 }, { avg: 2.25, nights: 4 }),
    "🔴 1 crítico · 🟡 0 de proceso · ⚪ 0 cosméticos · 👥 0 para el equipo · promedio 4 noches: 2,3 críticos",
  );
});

test("criticosAverage: one value per date, tonight excluded, ≤7 nights, junk skipped", () => {
  const m = (date: string, critico: number, v = 2): string => JSON.stringify({ auditV: v, date, counts: { critico } });
  const metas = [
    m("2026-12-01", 9), // tonight (a retried attempt's row) — excluded
    m("2026-11-30", 2),
    m("2026-11-30", 7), // duplicate row of the same night — first (newest) wins
    m("2026-11-29", 4),
    m("2026-11-28", 0),
    m("2026-11-27", 1, 1), // old format
    "not json",
    null,
  ];
  assert.deepEqual(criticosAverage(metas, "2026-12-01"), { avg: 2, nights: 3 });
  assert.equal(criticosAverage([], "2026-12-01"), null);
  const nine = Array.from({ length: 9 }, (_, i) => m(`2026-11-${String(10 + i).padStart(2, "0")}`, 1));
  assert.equal(criticosAverage(nine, "2026-12-01")!.nights, 7);
});

test("auditLogMeta: carries counts and fits the ops_log meta cap by dropping findings", () => {
  const big = structured(Array.from({ length: 40 }, (_, i) => f({ telefono: `52155${String(i).padStart(8, "0")}`, cita: "c".repeat(200), explicacion: "e".repeat(300) })));
  const meta = auditLogMeta("2026-12-01", big, countFindings(big.hallazgos), 0);
  assert.ok(JSON.stringify(meta).length <= 7500);
  assert.equal(meta.auditV, 2);
  assert.deepEqual(meta.counts, { critico: 40, proceso: 0, cosmetico: 0, equipo: 0 });
  assert.ok((meta.hallazgosOmitidos as number) > 0);
  // …and the average reads it back.
  assert.deepEqual(criticosAverage([JSON.stringify(meta)], "2026-12-02"), { avg: 40, nights: 1 });
  const small = auditLogMeta("2026-12-01", structured([f()]), countFindings([f()]), 1);
  assert.equal((small.hallazgos as unknown[]).length, 1);
  assert.equal(small.pinned, 1);
});

test("approvalStats: median / max latency in minutes and pending count", () => {
  assert.deepEqual(
    approvalStats([
      { created_at: 0, resolved_at: 60 },
      { created_at: 0, resolved_at: 600 },
      { created_at: 0, resolved_at: 3000 },
      { created_at: 0, resolved_at: null },
    ]),
    { aprobaciones: 4, pendientes: 1, latMedianaMin: 10, latMaxMin: 50 },
  );
  assert.deepEqual(approvalStats([]), { aprobaciones: 0, pendientes: 0, latMedianaMin: null, latMaxMin: null });
});

test("renderAuditReport: grouped by severity then owner; comments and suggestions apart; empty day", () => {
  const s = structured(
    [
      f({ telefono: B, severidad: "proceso", responsable: "equipo", categoria: "equipo_sin_responder", cita: "¿me llaman?", como_salio: "sin_mensaje" }),
      f({ telefono: A, cita: "el sábado a las 8pm", explicacion: "No hay clase a esa hora." }),
      f({ telefono: C, severidad: "cosmetico", categoria: "duplicado", como_salio: "plantilla" }),
      f({ telefono: C, severidad: "critico", responsable: "config", categoria: "promo_incorrecta" }),
    ],
    { comentarios: [{ telefono: B, tema: "coach", cita: "Me encantó la clase" }], sugerencias: ["Aclarar estacionamiento"] },
  );
  const out = renderAuditReport(s, NUM, { avg: 1, nights: 7 }, [B]);
  const lines = out.split("\n");
  assert.equal(lines[0], "🧾 Resumen: Día tranquilo.");
  assert.match(lines[1]!, /^📊 Números: 4 leads nuevos · 10 conversaciones · 2 agendados en las charlas · 6 aprobaciones \(mediana 5 min, máx 40 min\)$/);
  assert.equal(lines[2], "🔴 2 críticos · 🟡 1 de proceso · ⚪ 1 cosmético · 👥 1 para el equipo · promedio 7 noches: 1 críticos");
  const idx = (s2: string): number => out.indexOf(s2);
  assert.ok(idx("🔴 *Críticos* (2)") < idx("🟡 *De proceso* (1)") && idx("🟡 *De proceso*") < idx("⚪ *Cosméticos* (1)"));
  assert.ok(idx("_Bot_") < idx("_Configuración / KB_"), "owner order inside a severity");
  assert.ok(out.includes(`• ${A} · Dato incorrecto: «el sábado a las 8pm» — No hay clase a esa hora. (salió: respuesta automática)`), out);
  assert.ok(out.includes(`• ${B} · Equipo sin responder: «¿me llaman?»`) && out.includes("(salió: no salió mensaje)"));
  assert.ok(out.includes(`💬 *Comentarios de clientes* (retroalimentación, no son errores):\n• ${B} · coach: «Me encantó la clase»`));
  assert.ok(out.includes("💡 *Sugerencias:*\n• Aclarar estacionamiento"));
  assert.ok(out.includes(`📌 Fijados en «Esperando respuesta» para el equipo: ${B}`));
  assert.doesNotMatch(out, /🐛/);

  const clean = renderAuditReport(structured([]), NUM, null);
  assert.match(clean, /🔴 0 críticos · 🟡 0 de proceso · ⚪ 0 cosméticos · 👥 0 para el equipo\n\n✅ Sin hallazgos/);
});

test("structuredSummaryMessage: resumen, números, headline and the panel link — no detail", () => {
  const msg = structuredSummaryMessage("🌙 *Auditor nocturno*", structured([f(), f({ telefono: B, responsable: "equipo" })]), NUM, null, "https://x/admin#logs/audit");
  assert.deepEqual(msg.split("\n"), [
    "🌙 *Auditor nocturno*",
    "🧾 Resumen: Día tranquilo.",
    "📊 Números: 4 leads nuevos · 10 conversaciones · 2 agendados en las charlas · 6 aprobaciones (mediana 5 min, máx 40 min)",
    "🔴 2 críticos · 🟡 0 de proceso · ⚪ 0 cosméticos · 👥 1 para el equipo — <https://x/admin#logs/audit|reporte completo en el panel>",
  ]);
  assert.ok(!msg.includes(A));
});

// ---- pins --------------------------------------------------------------------

test("selectAuditPins: team-owned unanswered chats only; answered, opted-out, already pinned skipped; cap 10", () => {
  const D = "5215500000004";
  const E = "5215500000005";
  const chats = new Map<string, { direction: string }[]>([
    [A, [{ direction: "out_bot" }, { direction: "in" }, { direction: "out_bot" }]], // bot holding line after: still owed
    [B, [{ direction: "in" }, { direction: "out_human" }]], // a human answered
    [C, [{ direction: "in" }]], // opted out
    [D, [{ direction: "out_bot" }]], // no lead message in the window
    [E, [{ direction: "in" }, { direction: "out_human_echo" }, { direction: "in" }]], // lead wrote again after staff
  ]);
  const status = new Map<string, string | null>([[C, "opted_out"]]);
  const team = (telefono: string, explicacion = "Pidió que lo llamen y nadie respondió"): AuditFinding =>
    f({ telefono, responsable: "equipo", categoria: "equipo_sin_responder", severidad: "proceso", explicacion });
  const picks = selectAuditPins(
    [team(A), team(A), team(B), team(C), team(D), team(E), f({ telefono: E, responsable: "bot", categoria: "equipo_sin_responder" }), f({ telefono: A, responsable: "equipo", categoria: "error_del_equipo" })],
    chats,
    status,
    new Set(),
  );
  assert.deepEqual(picks.map((p) => p.phone), [A, E]);
  assert.equal(picks[0]!.note, "Auditor: Pidió que lo llamen y nadie respondió");
  assert.ok(picks.every((p) => p.note.startsWith("Auditor:") && p.note.length <= 80));
  assert.deepEqual(selectAuditPins([team(A)], chats, status, new Set([A])), [], "an existing pin (owner note) is kept");

  const lots = Array.from({ length: 15 }, (_, i) => `52155000100${String(i).padStart(2, "0")}`);
  const lotChats = new Map(lots.map((p) => [p, [{ direction: "in" }]]));
  assert.equal(selectAuditPins(lots.map((p) => team(p, "x".repeat(200))), lotChats, new Map(), new Set()).length, AUDIT_PIN_MAX);
});

// ---- IO: runNightlyAudit end to end with a fake D1 + fake API ----------------------

interface Call {
  sql: string;
  args: unknown[];
}

function fakeDb(opts: { msgs: AuditMessageRow[]; kv?: Record<string, string>; history?: string[] }) {
  const calls: Call[] = [];
  const kv = new Map(Object.entries(opts.kv ?? {}));
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) {
          args = a;
          return stmt;
        },
        async all() {
          calls.push({ sql, args });
          if (/FROM messages/.test(sql)) return { results: opts.msgs };
          if (/FROM contacts/.test(sql))
            return { results: [{ phone: A, name: "Lead A", status: "lead", campaign_id: 7, created_at: NOW - 3600 }] };
          if (/FROM campaigns/.test(sql)) return { results: [{ id: 7, name: "Kids diciembre" }] };
          if (/FROM kv WHERE key IN/.test(sql)) return { results: [] };
          if (/FROM kb_sections/.test(sql))
            return { results: [{ id: 1, title: "Promo vigente", content: "Promo de diciembre", sort: 1, enabled: 1 }] };
          if (/FROM ops_log/.test(sql)) return { results: (opts.history ?? []).map((meta) => ({ meta })) };
          return { results: [] };
        },
        async first() {
          calls.push({ sql, args });
          if (/FROM kv WHERE key = \?1/.test(sql)) {
            const v = kv.get(String(args[0]));
            return v === undefined ? null : { value: v };
          }
          return null;
        },
        async run() {
          calls.push({ sql, args });
          if (/INTO kv/.test(sql)) kv.set(String(args[0]), String(args[1]));
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
  return { db, calls, kv };
}

const NOW = cdmxToEpoch(2026, 12, 1, 5, 0, 0);

function apiReply(text: string, status = 200): Response {
  return new Response(
    status === 200
      ? JSON.stringify({ content: [{ type: "thinking", thinking: "" }, { type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } })
      : "bad schema",
    { status },
  );
}

function run(db: unknown, replies: Response[]) {
  const notes: { text: string; meta?: Record<string, unknown> }[] = [];
  const alerts: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const doFetch = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const r = replies.shift();
    if (!r) throw new Error("no more replies");
    return r;
  }) as unknown as typeof fetch;
  const p = runNightlyAudit({ DB: db, ANTHROPIC_API_KEY: "test" } as never, {
    postNote: async (_e, text, meta) => {
      notes.push({ text, ...(meta ? { meta } : {}) });
    },
    postAlert: async (_e, text) => {
      alerts.push(text);
    },
    kb: "KB",
    doFetch,
    now: NOW,
  });
  return { p, notes, alerts, bodies };
}

const MSGS: AuditMessageRow[] = [
  row(A, "in", "¿me pueden llamar para lo del reembolso?", NOW - 7200),
  row(A, "out_bot", "Le paso tu mensaje al equipo 🙌", NOW - 7190, { type: "text" }),
];

const GOOD = JSON.stringify({
  resumen: "Un reembolso sin respuesta del equipo.",
  agendados_detectados: 0,
  hallazgos: [
    { telefono: A, categoria: "equipo_sin_responder", severidad: "critico", responsable: "equipo", cita: "¿me pueden llamar para lo del reembolso?", explicacion: "Pidió reembolso y nadie lo llamó.", como_salio: "sin_mensaje" },
  ],
  comentarios_clientes: [],
  sugerencias: [],
});

test("runNightlyAudit: structured night → rendered report with meta, pin, one summary, format sent", async () => {
  const { db, calls, kv } = fakeDb({
    msgs: MSGS,
    history: [JSON.stringify({ auditV: 2, date: "2026-11-30", counts: { critico: 3 } })],
  });
  const r = run(db, [apiReply(GOOD)]);
  await r.p;
  // Request: adaptive thinking, medium effort, opus model, json_schema format, overlay in block 2.
  const body = r.bodies[0]!;
  assert.equal(body.model, "claude-opus-5-5");
  assert.deepEqual(body.thinking, { type: "adaptive" });
  const oc = body.output_config as { effort: string; format: { type: string } };
  assert.equal(oc.effort, "medium");
  assert.equal(oc.format.type, "json_schema");
  const sys = body.system as { text: string }[];
  assert.match(sys[1]!.text, /NOTAS EN VIVO[\s\S]*Promo de diciembre/);
  const user = (body.messages as { content: string }[])[0]!.content;
  assert.ok(user.includes(`## ${A} (Lead A) — lead · campaña: Kids diciembre`), user.slice(0, 400));
  assert.ok(user.includes("BOT[respuesta auto]: Le paso tu mensaje"), user);

  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0]!.text, /🔴 1 crítico · 🟡 0 de proceso · ⚪ 0 cosméticos · 👥 1 para el equipo · promedio 1 noche: 3 críticos/);
  assert.match(r.notes[0]!.text, /📊 Números: 1 lead nuevo · 1 conversación · 0 agendados/);
  assert.match(r.notes[0]!.text, /📌 Fijados/);
  assert.equal(r.notes[0]!.meta?.auditV, 2);
  assert.deepEqual(r.notes[0]!.meta?.counts, { critico: 1, proceso: 0, cosmetico: 0, equipo: 1 });
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0]!, /🔴 1 crítico[^\n]*reporte completo en el panel/);

  const pins = JSON.parse(kv.get("unanswered_pins")!) as { phone: string; note: string; by: string; at: number }[];
  assert.deepEqual(pins.map((p) => [p.phone, p.by, p.at]), [[A, "auditor", NOW]]);
  assert.match(pins[0]!.note, /^Auditor: /);
  // The history read is bounded (kind + ts range + LIMIT 7).
  const hist = calls.find((c) => /FROM ops_log/.test(c.sql))!;
  assert.match(hist.sql, /kind = 'audit' AND ts >= \?1 AND ts < \?2 .*LIMIT 7/);
});

test("runNightlyAudit: pins kill switch '0' pins nothing", async () => {
  const { db, kv } = fakeDb({ msgs: MSGS, kv: { audit_pins_enabled: "0" } });
  const r = run(db, [apiReply(GOOD)]);
  await r.p;
  assert.equal(kv.has("unanswered_pins"), false);
  assert.doesNotMatch(r.notes[0]!.text, /📌/);
});

test("runNightlyAudit: unparseable result → raw text logged and the legacy summary still goes out", async () => {
  const { db } = fakeDb({ msgs: MSGS });
  const raw = "🧾 Resumen: el modelo escribió prosa.\n📊 Números: 1 lead\n🐛 Problemas:\n- algo";
  const r = run(db, [apiReply(raw)]);
  await r.p;
  assert.equal(r.notes.length, 1);
  assert.ok(r.notes[0]!.text.includes("formato estructurado no disponible"));
  assert.ok(r.notes[0]!.text.includes("el modelo escribió prosa"));
  assert.equal(r.notes[0]!.meta, undefined);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0]!, /🧾 Resumen: el modelo escribió prosa\./);
  assert.match(r.alerts[0]!, /🐛 1 problema/);
});

test("runNightlyAudit: a 400 on the structured call retries once without the format", async () => {
  const { db } = fakeDb({ msgs: MSGS });
  // callAnthropic retries once internally, so the 400 is answered twice.
  const r = run(db, [apiReply("", 400), apiReply("", 400), apiReply(GOOD)]);
  await r.p;
  assert.equal(r.bodies.length, 3);
  assert.ok((r.bodies[0]!.output_config as Record<string, unknown>).format);
  assert.equal((r.bodies[2]!.output_config as Record<string, unknown>).format, undefined);
  assert.deepEqual(r.bodies[2]!.output_config, { effort: "medium" });
  assert.match(r.notes[0]!.text, /🔴 1 crítico/);
});

test("runNightlyAudit: a non-400 API failure still throws (the dispatcher retries)", async () => {
  const { db } = fakeDb({ msgs: MSGS });
  const r = run(db, [new Response("overloaded", { status: 529 }), new Response("overloaded", { status: 529 })]);
  await assert.rejects(() => r.p, /HTTP 529/);
  assert.equal(r.notes.length, 0);
});
