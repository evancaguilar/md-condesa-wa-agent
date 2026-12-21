// The parent's WhatsApp confirmation after the course page's paid signal
// (2026-12-15): recordCoursePaid queues ONE `course_paid_confirm` row per
// payment id; the cron sends it — free-form in an open 24 h window, else the
// APPROVED UTILITY template with {{1}} = the option.
//
//  1. pure: option text, the free-form text, queue plan, send decision;
//  2. kind lists: not a decline / hand-off / paid-cancel kind; switch listed;
//  3. end to end on SQLite: queue (once per payment, PRUEBA, switch, quiet
//     hours, unknown phone), send (text / template / not approved / already
//     sent / opt-out / failures).
// Neutral fixtures (5215500000001…); fake CDMX clocks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  COURSE_PAID_CONFIRM_KEY,
  COURSE_PAID_CONFIRM_WINDOW_MARGIN,
  COURSE_PAID_SIGNAL_KEY,
  courseForCampaign,
  coursePaidConfirmDecision,
  coursePaidConfirmPlan,
  coursePaidConfirmSentKey,
  coursePaidConfirmText,
  coursePaidOptionText,
  coursePaidTemplateParam,
  isTestCoursePayment,
  parseCoursePaidBody,
  parseCoursePaidConfirmNote,
} from "../src/services/course.js";
import {
  COURSE_PAID_CANCEL_KINDS,
  processCoursePaidConfirm,
  recordCoursePaid,
  type CoursePaidConfirmDeps,
  type CoursePaidDeps,
} from "../src/cron/course-followups.js";
import { DECLINE_KEPT_KINDS, isDeclineCancelKind } from "../src/pipeline/decline.js";
import { isHandoffHoldKind } from "../src/pipeline/handoff.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { WindowClosedError } from "../src/services/wa.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Env } from "../src/types.js";
import { coursePresaleSoldKey } from "../src/services/course.js";
import { coursePresaleSold } from "../src/cron/course-followups.js";
import { handleCourseSold } from "../src/routes/course-paid.js";
import type { TemplateCatalog } from "../src/services/blast-templates.js";

const PHONE = "5215500000001";
const OTHER = "5215500000002";
const COURSE = courseForCampaign("Guerreros de Invierno")!;
const CFG = COURSE.paidConfirm!;
const TEMPLATE = "curso_invierno_inscripcion_es";
const at = (day: number, h: number, m = 0) => cdmxToEpoch(2026, 12, day, h, m, 0);
const DAY = 86400;

const OWNER_TEXT_ONE =
  "¡Hola! Te escribimos de MD Condesa 🙌 Recibimos tu pago y tu inscripción al Curso de Invierno está confirmada: Curso completo 9 am – 2 pm.\n\n" +
  "¡Qué gusto que se sumen! 🥋 Nos emociona muchísimo recibirlos y estamos seguros de que tu peque la va a pasar increíble.\n\n" +
  "Dónde: Av. México 49, 1er piso, Col. Hipódromo, frente al Parque México.\n" +
  "Qué llevar: ropa deportiva, un snack, botella de agua y chanclas para ir al baño. Se entrena descalzo.\n\n" +
  "Muy pronto te mandamos más información por aquí. Si tienes cualquier duda, escríbenos.";

// ---- 1. pure -----------------------------------------------------------------------

test("config: course 0 carries the template name and the owner's text with both anchors", () => {
  assert.equal(CFG.template, TEMPLATE);
  assert.ok(CFG.text.includes(": {opcion}"), "the colon clause is droppable");
  assert.ok(CFG.text.includes("tu peque la va a pasar"), "the plural swap has its anchor");
});

test("option text: 1 kid, 2 kids, missing option", () => {
  assert.equal(coursePaidOptionText({ option: "Curso completo 9 am – 2 pm", children: 1 }), "Curso completo 9 am – 2 pm");
  assert.equal(coursePaidOptionText({ option: "Curso completo 9 am – 2 pm" }), "Curso completo 9 am – 2 pm");
  assert.equal(coursePaidOptionText({ option: "Una semana 9 am – 12 pm", children: 2 }), "Una semana 9 am – 12 pm, 2 niños");
  assert.equal(coursePaidOptionText({ children: 2 }), null);
  assert.equal(coursePaidOptionText({ option: "   " }), null);
  assert.equal(coursePaidTemplateParam(COURSE, { children: 3 }), "Curso de Invierno", "a template variable is never empty");
  assert.equal(coursePaidTemplateParam(COURSE, { option: "Un día 9 am – 2 pm", children: 3 }), "Un día 9 am – 2 pm, 3 niños");
});

test("free-form text: exactly the owner's wording for 1 kid; plural for 2+; no option drops the clause", () => {
  assert.equal(coursePaidConfirmText(CFG.text, { option: "Curso completo 9 am – 2 pm", children: 1 }), OWNER_TEXT_ONE);
  const two = coursePaidConfirmText(CFG.text, { option: "Curso completo 9 am – 2 pm", children: 2 });
  assert.ok(two.includes("confirmada: Curso completo 9 am – 2 pm, 2 niños."));
  assert.ok(two.includes("tus peques la van a pasar increíble."));
  assert.ok(!two.includes("tu peque la va"));
  const none = coursePaidConfirmText(CFG.text, {});
  assert.ok(none.includes("tu inscripción al Curso de Invierno está confirmada.\n\n"), none);
  assert.ok(!none.includes("{opcion}") && !none.includes(":."));
});

test("PRUEBA payments: recognised, never queued", () => {
  assert.equal(isTestCoursePayment("PRUEBA $10"), true);
  assert.equal(isTestCoursePayment("prueba interna"), true);
  assert.equal(isTestCoursePayment("Curso completo 9 am – 2 pm"), false);
  assert.equal(isTestCoursePayment(undefined), false);
  assert.deepEqual(coursePaidConfirmPlan({ course: COURSE, option: "PRUEBA $10", switchOn: true, now: at(15, 12) }), { act: "skip", reason: "test_payment" });
});

test("queue plan: due now by day, 08:00 CDMX in quiet hours, nothing when off / not configured", () => {
  assert.deepEqual(coursePaidConfirmPlan({ course: COURSE, option: "x", switchOn: true, now: at(15, 12) }), { act: "queue", dueAt: at(15, 12) });
  assert.deepEqual(coursePaidConfirmPlan({ course: COURSE, switchOn: true, now: at(15, 22, 40) }), { act: "queue", dueAt: at(16, 8) });
  assert.deepEqual(coursePaidConfirmPlan({ course: COURSE, switchOn: true, now: at(16, 3) }), { act: "queue", dueAt: at(16, 8) });
  assert.deepEqual(coursePaidConfirmPlan({ course: COURSE, switchOn: false, now: at(15, 12) }), { act: "skip", reason: "off" });
  const { paidConfirm: _p, ...bare } = COURSE;
  assert.deepEqual(coursePaidConfirmPlan({ course: bare, switchOn: true, now: at(15, 12) }), { act: "skip", reason: "no_config" });
});

const NOTE = { paymentId: "pay-001", courseKey: COURSE.key, option: "Curso completo 9 am – 2 pm", children: 1 };
const decide = (over: Partial<Parameters<typeof coursePaidConfirmDecision>[0]> = {}) =>
  coursePaidConfirmDecision({
    hasConfig: true,
    note: NOTE,
    switchOn: true,
    optedOut: false,
    alreadySent: false,
    contactExists: true,
    lastInbound: at(15, 11),
    now: at(15, 12),
    ...over,
  });

test("send decision: channel — open window ⇒ text, closed / near the end / no chat ⇒ template", () => {
  assert.deepEqual(decide(), { act: "text" });
  assert.deepEqual(decide({ lastInbound: at(14, 11) }), { act: "template" }, "25 h ago");
  assert.deepEqual(decide({ lastInbound: at(15, 12) - DAY + COURSE_PAID_CONFIRM_WINDOW_MARGIN - 60 }), { act: "template" }, "inside the margin");
  assert.deepEqual(decide({ lastInbound: at(15, 12) - DAY + COURSE_PAID_CONFIRM_WINDOW_MARGIN + 60 }), { act: "text" });
  assert.deepEqual(decide({ lastInbound: null }), { act: "template" }, "a chat that never wrote");
  assert.deepEqual(decide({ contactExists: false, lastInbound: null }), { act: "template" }, "no chat at all");
});

test("send decision: stops (switch, already sent, opt-out, PRUEBA, bad note, no config) and quiet hours ⇒ 08:00", () => {
  assert.deepEqual(decide({ switchOn: false }), { act: "stop", reason: "off" });
  assert.deepEqual(decide({ alreadySent: true }), { act: "stop", reason: "already_sent" });
  assert.deepEqual(decide({ optedOut: true }), { act: "stop", reason: "opted_out" });
  assert.deepEqual(decide({ note: { ...NOTE, option: "PRUEBA" } }), { act: "stop", reason: "test_payment" });
  assert.deepEqual(decide({ note: null }), { act: "stop", reason: "bad_note" });
  assert.deepEqual(decide({ hasConfig: false }), { act: "stop", reason: "no_config" });
  assert.deepEqual(decide({ now: at(15, 21, 45) }), { act: "wait", retryAt: at(16, 8) });
  assert.deepEqual(decide({ now: at(16, 7, 59), lastInbound: at(16, 7) }), { act: "wait", retryAt: at(16, 8) });
  // The shared quiet window (cron/quiet.ts): 21:00 on is quiet, 08:00 is not.
  assert.deepEqual(decide({ now: at(15, 20, 59) }), { act: "text" }, "20:59 is not quiet");
  assert.deepEqual(decide({ now: at(15, 21, 0) }), { act: "wait", retryAt: at(16, 8) });
  assert.deepEqual(decide({ now: at(16, 8, 0), lastInbound: at(16, 7) }), { act: "text" });
});

test("note: round trip and garbage", () => {
  assert.deepEqual(parseCoursePaidConfirmNote(JSON.stringify(NOTE)), NOTE);
  assert.equal(parseCoursePaidConfirmNote("{"), null);
  assert.equal(parseCoursePaidConfirmNote(JSON.stringify({ courseKey: "x" })), null);
  assert.equal(parseCoursePaidConfirmNote(null), null);
});

// ---- 2. kind lists + switch -----------------------------------------------------------

test("kind lists: a decline, a hand-off and the paid cancel leave the confirmation alone; switch is listed", () => {
  assert.equal(isDeclineCancelKind("course_paid_confirm"), false);
  assert.ok((DECLINE_KEPT_KINDS as readonly string[]).includes("course_paid_confirm"));
  assert.equal(isHandoffHoldKind("course_paid_confirm"), false);
  assert.ok(!COURSE_PAID_CANCEL_KINDS.includes("course_paid_confirm"));
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === COURSE_PAID_CONFIRM_KEY));
  assert.equal(COURSE_PAID_CONFIRM_KEY, "course_paid_confirm");
});

// ---- 3. end to end on SQLite ----------------------------------------------------------------

function sqliteDb(): { raw: DatabaseSync; db: D1Database } {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  for (const stmt of text.split(";").map((s) => s.trim()).filter(Boolean)) {
    try {
      raw.exec(stmt);
    } catch {
      /* ALTERs re-adding a column already in the CREATE */
    }
  }
  for (const sql of INDEX_SQL) raw.exec(sql);
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
      bind(...v: unknown[]) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        return (raw.prepare(sql).get(...(binds as never[])) ?? null) as T | null;
      },
      async run() {
        const r = raw.prepare(sql).run(...(binds as never[]));
        return { results: [], meta: { changes: Number(r.changes) } };
      },
      async all<T>() {
        return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} };
      },
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return { raw, db: { prepare: make } as unknown as D1Database };
}

function setup(opts: { lastInbound?: number | null; status?: string } = {}) {
  const { raw, db } = sqliteDb();
  raw
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, campaign_id, created_at, updated_at) VALUES(?, 'Ana', 'es', ?, NULL, ?, NULL, 0, 0)`,
    )
    .run(PHONE, opts.status ?? "lead", opts.lastInbound === undefined ? at(15, 11) : opts.lastInbound);
  const env = { DB: db } as unknown as Env;
  const rows = (phone = PHONE) =>
    raw.prepare(`SELECT kind, status, due_at, airtable_record_id, note FROM followups WHERE phone = ? ORDER BY id`).all(phone) as {
      kind: string;
      status: string;
      due_at: number;
      airtable_record_id: string;
      note: string | null;
    }[];
  const kv = (key: string) => (raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null;
  const notes: string[] = [];
  const deps: CoursePaidDeps = {
    async postNote(t) {
      notes.push(t);
    },
    async postTaskNote() {},
  };
  return { raw, env, rows, kv, notes, deps };
}

const input = (over: Record<string, unknown> = {}) => {
  const r = parseCoursePaidBody({
    phone: "55 0000 0001",
    courseKey: COURSE.key,
    paymentId: "pay-001",
    amount: 4970,
    option: "Curso completo 9 am – 2 pm",
    children: 1,
    ...over,
  });
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

test("queue: ONE row per payment id (pay:<id>), the repeat is a duplicate; the paid cancel spares it", async () => {
  const s = setup();
  s.raw.prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, 'course_next_day', ?, 'scheduled', 'course:x', 0)`).run(PHONE, at(16, 11));
  const r = await recordCoursePaid(s.env, input(), s.deps, at(15, 12));
  assert.deepEqual(r, { duplicate: false, applied: true, contact: true, cancelled: 1 }, "route response unchanged");
  const confirm = s.rows().filter((x) => x.kind === "course_paid_confirm");
  assert.equal(confirm.length, 1);
  assert.equal(confirm[0]!.status, "scheduled");
  assert.equal(confirm[0]!.due_at, at(15, 12));
  assert.equal(confirm[0]!.airtable_record_id, "pay:pay-001");
  assert.deepEqual(parseCoursePaidConfirmNote(confirm[0]!.note), NOTE);
  assert.deepEqual(await recordCoursePaid(s.env, input(), s.deps, at(15, 12, 5)), { duplicate: true });
  assert.equal(s.rows().filter((x) => x.kind === "course_paid_confirm").length, 1);
  // A second child paid apart: its own payment, its own confirmation.
  await recordCoursePaid(s.env, input({ paymentId: "pay-002" }), s.deps, at(15, 13));
  assert.equal(s.rows().filter((x) => x.kind === "course_paid_confirm").length, 2);
});

test("queue: PRUEBA, switch off ⇒ nothing; quiet hours ⇒ 08:00; unknown phone ⇒ row under the 521 shape; independent of `course_paid_signal`", async () => {
  const s = setup();
  await recordCoursePaid(s.env, input({ option: "PRUEBA pago de 10" }), s.deps, at(15, 12));
  assert.equal(s.rows().length, 0);
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(COURSE_PAID_CONFIRM_KEY);
  await recordCoursePaid(s.env, input({ paymentId: "pay-off" }), s.deps, at(15, 12));
  assert.equal(s.rows().length, 0);
  s.raw.prepare(`DELETE FROM kv WHERE key = ?`).run(COURSE_PAID_CONFIRM_KEY);

  await recordCoursePaid(s.env, input({ paymentId: "pay-night" }), s.deps, at(15, 22, 30));
  assert.equal(s.rows()[0]!.due_at, at(16, 8));

  const r = await recordCoursePaid(s.env, input({ phone: "55 0000 0002", paymentId: "pay-unknown" }), s.deps, at(15, 12));
  assert.equal((r as { contact: boolean }).contact, false);
  assert.equal(s.rows(OTHER).length, 1);
  assert.equal((s.raw.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE phone = ?`).get(OTHER) as { n: number }).n, 0, "no contact created");

  s.raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(COURSE_PAID_SIGNAL_KEY);
  await recordCoursePaid(s.env, input({ paymentId: "pay-signal-off" }), s.deps, at(15, 12));
  assert.ok(s.rows().some((x) => x.airtable_record_id === "pay:pay-signal-off"));
});

type Sent = { kind: "text" | "template"; phone: string; body?: string; name?: string; lang?: string; components?: unknown[] };

function sendDeps(
  sent: Sent[],
  notes: string[],
  over: { approved?: string | null; catalogOk?: boolean; text?: () => void; template?: () => void } = {},
): CoursePaidConfirmDeps {
  const catalog: TemplateCatalog = {
    ok: over.catalogOk ?? true,
    wabaId: "waba",
    templates:
      over.approved === null
        ? []
        : [{ name: TEMPLATE, language: "es", status: over.approved ?? "APPROVED", category: "UTILITY" } as TemplateCatalog["templates"][number]],
    error: over.catalogOk === false ? "boom" : null,
  };
  return {
    async sendText(_e, phone, body) {
      over.text?.();
      sent.push({ kind: "text", phone, body });
      return "wamid.t";
    },
    async sendTemplate(_e, phone, name, lang, components) {
      over.template?.();
      sent.push({ kind: "template", phone, name, lang, ...(components ? { components } : {}) });
      return "wamid.p";
    },
    isWindowClosed: (err) => err instanceof WindowClosedError,
    templateCatalog: async () => catalog,
    async postNote(t) {
      notes.push(t);
    },
  };
}

const NOTE_JSON = JSON.stringify(NOTE);

test("send: open window ⇒ the free-form text, once; a second run (retry) sends nothing", async () => {
  const s = setup();
  const sent: Sent[] = [];
  const notes: string[] = [];
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, sendDeps(sent, notes), at(15, 12)), "sent");
  assert.deepEqual(sent, [{ kind: "text", phone: PHONE, body: OWNER_TEXT_ONE }]);
  assert.ok(s.kv(coursePaidConfirmSentKey("pay-001")));
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, sendDeps(sent, notes), at(15, 12, 5)), "cancelled");
  assert.equal(sent.length, 1);
});

test("send: closed window ⇒ the template with {{1}} = option; 2 kids in the param; no chat ⇒ template too", async () => {
  const s = setup({ lastInbound: at(13, 10) });
  const sent: Sent[] = [];
  const notes: string[] = [];
  const two = JSON.stringify({ ...NOTE, children: 2 });
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, two, sendDeps(sent, notes), at(15, 12)), "sent");
  assert.deepEqual(sent, [
    {
      kind: "template",
      phone: PHONE,
      name: TEMPLATE,
      lang: "es",
      components: [{ type: "body", parameters: [{ type: "text", text: "Curso completo 9 am – 2 pm, 2 niños" }] }],
    },
  ]);
  const unknownNote = JSON.stringify({ ...NOTE, paymentId: "pay-unknown" });
  assert.equal(await processCoursePaidConfirm(s.env, OTHER, unknownNote, sendDeps(sent, notes), at(15, 12)), "sent");
  assert.equal(sent[1]!.kind, "template");
  assert.equal(sent[1]!.phone, OTHER);
  assert.deepEqual(notes, []);
});

test("send: the window closed between the check and the send ⇒ falls back to the template", async () => {
  const s = setup();
  const sent: Sent[] = [];
  const notes: string[] = [];
  const deps = sendDeps(sent, notes, {
    text: () => {
      throw new WindowClosedError(PHONE);
    },
  });
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, deps, at(15, 12)), "sent");
  assert.deepEqual(sent.map((x) => x.kind), ["template"]);
});

test("send: template not approved / not in the catalog / catalog unreadable / Meta 132001 ⇒ nothing sent, one ops note, no throw, claim released", async () => {
  for (const over of [{ approved: "PENDING" }, { approved: null }, { catalogOk: false }] as const) {
    const s = setup({ lastInbound: null });
    const sent: Sent[] = [];
    const notes: string[] = [];
    assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, sendDeps(sent, notes, over), at(15, 12)), "cancelled");
    assert.deepEqual(sent, []);
    assert.equal(notes.length, 1);
    assert.match(notes[0]!, /NO salió/);
    assert.doesNotMatch(notes[0]!, /5500000001/, "last 4 digits only");
    assert.equal(s.kv(coursePaidConfirmSentKey("pay-001")), null);
  }
  const s = setup({ lastInbound: null });
  const notes: string[] = [];
  const deps = sendDeps([], notes, {
    template: () => {
      throw new Error("WA send failed (404) [132001]: Template name does not exist in the translation");
    },
  });
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, deps, at(15, 12)), "cancelled");
  assert.equal(notes.length, 1);
});

test("send: switch off, quiet hours, opt-out, PRUEBA", async () => {
  const sent: Sent[] = [];
  const notes: string[] = [];
  let s = setup();
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(COURSE_PAID_CONFIRM_KEY);
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, sendDeps(sent, notes), at(15, 12)), "cancelled");
  s = setup();
  assert.deepEqual(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, sendDeps(sent, notes), at(15, 22)), { outcome: "deferred", retryAt: at(16, 8) });
  s = setup({ status: "opted_out" });
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, sendDeps(sent, notes), at(15, 12)), "skipped_optout");
  s = setup();
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, JSON.stringify({ ...NOTE, option: "PRUEBA" }), sendDeps(sent, notes), at(15, 12)), "cancelled");
  assert.deepEqual(sent, []);
  assert.equal(s.kv(coursePaidConfirmSentKey("pay-001")), null);
});

test("send: the family's `course_paid` marker and a decline marker do not stop it", async () => {
  const s = setup();
  await recordCoursePaid(s.env, input(), { async postNote() {}, async postTaskNote() {} }, at(15, 12));
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?)`).run(`declined:${PHONE}`, JSON.stringify({ ts: at(15, 11), reason: "no" }));
  const sent: Sent[] = [];
  const row = s.rows().find((x) => x.kind === "course_paid_confirm")!;
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, row.note, sendDeps(sent, []), at(15, 12, 5)), "sent");
  assert.equal(sent.length, 1);
});

test("send: Meta refused it (definite) ⇒ throws for a retry, claim released; an ambiguous failure ⇒ closed, claim kept, one note", async () => {
  let s = setup();
  const definite = sendDeps([], [], {
    text: () => {
      throw new Error("WA send failed (500) [131000]: Something went wrong");
    },
  });
  await assert.rejects(() => processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, definite, at(15, 12)), /WA send failed/);
  assert.equal(s.kv(coursePaidConfirmSentKey("pay-001")), null, "retry can send");

  s = setup();
  const notes: string[] = [];
  const ambiguous = sendDeps([], notes, {
    text: () => {
      throw new Error("D1_ERROR: database is locked");
    },
  });
  assert.equal(await processCoursePaidConfirm(s.env, PHONE, NOTE_JSON, ambiguous, at(15, 12)), "cancelled");
  assert.ok(s.kv(coursePaidConfirmSentKey("pay-001")), "never a second copy");
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /pudo no salir/);
});

// ---- presale places (2026-12-19): a payment during the presale counts its children --------------

test("presale count: a payment while the presale is live adds its children once; before, after and PRUEBA add nothing", async () => {
  const s = setup();
  const key = coursePresaleSoldKey(COURSE.key);
  // Before the presale (Dec 15): nothing.
  await recordCoursePaid(s.env, input({ paymentId: "pay-a" }), s.deps, at(15, 12));
  assert.equal(s.kv(key), null);
  // Saturday Dec 19: two children, then the same payment again (duplicate), then one child.
  await recordCoursePaid(s.env, input({ paymentId: "pay-b", children: 2 }), s.deps, at(19, 12));
  assert.equal(s.kv(key), "2");
  assert.deepEqual(await recordCoursePaid(s.env, input({ paymentId: "pay-b", children: 2 }), s.deps, at(19, 12, 1)), { duplicate: true });
  assert.equal(s.kv(key), "2");
  await recordCoursePaid(s.env, input({ paymentId: "pay-c" }), s.deps, at(20, 23));
  assert.equal(s.kv(key), "3");
  assert.equal(await coursePresaleSold(s.env, COURSE.key), 3);
  // A test payment and a Monday payment: not counted.
  await recordCoursePaid(s.env, input({ paymentId: "pay-d", option: "PRUEBA — Curso completo" }), s.deps, at(20, 12));
  await recordCoursePaid(s.env, input({ paymentId: "pay-e" }), s.deps, at(21, 9));
  assert.equal(s.kv(key), "3");
  // The public route: a count, 404 for a course it does not know, GET only.
  const sold = async (k: string) => (k === COURSE.key ? coursePresaleSold(s.env, k) : null);
  const ok = await handleCourseSold("GET", COURSE.key, sold);
  assert.deepEqual(await ok.json(), { ok: true, sold: 3 });
  assert.equal((await handleCourseSold("GET", "otro", sold)).status, 404);
  assert.equal((await handleCourseSold("POST", COURSE.key, sold)).status, 405);
});
