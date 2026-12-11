// Curso de Invierno sales follow-ups (2026-12-08). Measured Dec 5–8 on 122
// course leads, 0 sign-ups: the class-grid claims check judged the course's
// hours against the kids grid (106 events), no course follow-up reached a
// parent once the 24 h window closed, nothing ever sent the landing page, and
// the Dec 14 reminder was due for every lead in the same minute.
//
//  1. timing: same day (never at night), per-phone spread of the dated rows, last call;
//  2. copy: {link}, regular prices after the deadline, our own copy recognised;
//  3. closed window: template choice, caps (4 total, 2 templates, no repeat),
//     approval, per-tick / per-day / hours pacing — pure and end to end on SQLite;
//  4. template seeding inputs;
//  5. claims check / schedule image / enrol block / <curso> lines for a course lead;
//  6. a «Quiero apartar lugar» tap reaches the brain as ordinary text.
// Neutral fixtures; fake CDMX clocks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  COURSE_KINDS,
  COURSE_MAX_TEMPLATES_PER_LEAD,
  COURSE_TEMPLATES_PER_DAY,
  COURSE_TEMPLATES_PER_TICK,
  courseClosedWindowVerdict,
  courseContextLines,
  courseCopyProblems,
  courseEarlyPriceText,
  courseEarlyReminderDue,
  courseFollowupPlan,
  courseForCampaign,
  courseLastCallDue,
  courseLastCallText,
  courseLink,
  courseNextDayText,
  courseSameDayDue,
  courseSameDayText,
  courseSendDecision,
  courseTemplateChoice,
  courseTemplateDayKey,
  courseTemplatesSentKey,
  courseTemplateTiming,
  isCourseCopy,
  isCourseLead,
  nextCdmx9am,
  parseSentTemplates,
  phoneSpreadMinutes,
  skipClaimsForCourse,
  type CourseMessage,
} from "../src/services/course.js";
import type { CourseConfig } from "../src/client-config.js";
import { processCourseFollowup } from "../src/cron/course-followups.js";
import { hasPendingApproval, loadFollowupState } from "../src/cron/nudges.js";
import { courseTemplateInputs, courseTemplateProblems } from "../src/cron/template-seed-course.js";
import { COURSE_STOP_LABEL } from "../src/cron/followup-gate.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { buildContextBlock, scheduleImageLines } from "../src/brain/prompt.js";
import { OPT_OUT_FOOTER, handoffButtonFor, isOptOutButton } from "../src/pipeline/promo-button.js";
import { classifyReminderReply } from "../src/pipeline/reminder-reply.js";
import { ackGate } from "../src/pipeline/ack-gate.js";
import { isDeclineCancelKind } from "../src/pipeline/decline.js";
import { isHandoffHoldKind } from "../src/pipeline/handoff.js";
import { CEILING_ENFORCED_KINDS } from "../src/cron/send-ceiling.js";
import type { TemplateCatalog } from "../src/services/blast-templates.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxParts, cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { Contact, ConvoContext, Env, StoredMessage } from "../src/types.js";

const H = 3600;
const PHONE = "5215500000088";
const CAMPAIGN = "Guerreros de Invierno";
const at = (day: number, h: number, m = 0, month = 12, year = 2026) => cdmxToEpoch(year, month, day, h, m, 0);
const COURSE = courseForCampaign(CAMPAIGN)!;
const lead = (body: string, ts: number): CourseMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): CourseMessage => ({ direction: "out_bot", body, ts });
const minuteOfDay = (t: number) => {
  const p = cdmxParts(t);
  return p.hour * 60 + p.minute;
};

// ---- 1. timing -----------------------------------------------------------------

test("same day: 2 h after the last message, only when that lands 08:00–21:00 CDMX (never at night)", () => {
  assert.equal(courseSameDayDue(at(7, 10), at(7, 10, 1)), at(7, 12));
  assert.equal(courseSameDayDue(at(7, 18, 59), at(7, 19)), at(7, 20, 59));
  assert.equal(courseSameDayDue(at(7, 19), at(7, 19, 1)), null, "21:00 is night");
  assert.equal(courseSameDayDue(at(7, 22), at(7, 22, 1)), null);
  assert.equal(courseSameDayDue(at(8, 1), at(8, 1, 1)), null, "03:00");
  assert.equal(courseSameDayDue(at(8, 5, 59), at(8, 6)), null, "07:59");
  assert.equal(courseSameDayDue(at(8, 6), at(8, 6, 1)), at(8, 8));
  // A night message: no same-day row at all, the day-after one covers it.
  const plan = courseFollowupPlan({ course: COURSE, lastInbound: at(7, 22), now: at(7, 22, 1), deferred: false, sent: [], phone: PHONE });
  assert.ok(!plan.some((r) => r.kind === "course_same_day"), JSON.stringify(plan));
  assert.ok(plan.some((r) => r.kind === "course_next_day"));
});

test("dated rows: 11:00 + a stable per-phone offset (0–5 h), different per phone, never one burst", () => {
  const phones = Array.from({ length: 300 }, (_, i) => `52155${String(10000000 + i * 7919).padStart(8, "0")}`);
  const dues = phones.map((p) => courseEarlyReminderDue(COURSE, at(7, 10), p)!);
  for (const d of dues) {
    assert.equal(cdmxParts(d).day, 14);
    const m = minuteOfDay(d);
    assert.ok(m >= 11 * 60 && m < 16 * 60, `${m} outside 11:00–16:00`);
  }
  // Spread: no minute carries more than a handful of leads.
  const perMinute = new Map<number, number>();
  for (const d of dues) perMinute.set(d, (perMinute.get(d) ?? 0) + 1);
  // 300 phones over 300 minutes: ~190 distinct minutes expected for a uniform hash.
  assert.ok(perMinute.size > 150, `only ${perMinute.size} distinct minutes for 300 phones`);
  assert.ok(Math.max(...perMinute.values()) <= 5);
  // Stable, and two phones differ.
  assert.equal(phoneSpreadMinutes(PHONE), phoneSpreadMinutes(PHONE));
  assert.notEqual(phoneSpreadMinutes("5215500000001"), phoneSpreadMinutes("5215500000002"));
  assert.equal(phoneSpreadMinutes(""), 0);
  // The deadline-day fallback and the last call use the same slot.
  const off = phoneSpreadMinutes(PHONE) * 60;
  assert.equal(courseEarlyReminderDue(COURSE, at(14, 17), PHONE), at(15, 11) + off);
  assert.equal(courseLastCallDue(COURSE, at(7, 10), PHONE), at(18, 11) + off, "3 days before Dec 21");
  assert.equal(courseLastCallDue(COURSE, at(18, 11) + off + 60, PHONE), null, "not armed once the moment passed");
});

test("caps: at most 4 course follow-ups (each kind once); the plan never re-arms a sent kind", () => {
  assert.equal(COURSE_KINDS.length, 4);
  const plan = courseFollowupPlan({ course: COURSE, lastInbound: at(7, 10), now: at(7, 10, 1), deferred: false, sent: [], phone: PHONE });
  assert.deepEqual(plan.map((r) => r.kind), ["course_same_day", "course_next_day", "course_early_price", "course_last_call"]);
  // Spaced: consecutive rows ≥ 18 h apart (same_day at +2 h, next_day at +22 h).
  for (let i = 1; i < plan.length; i++) assert.ok(plan[i]!.dueAt - plan[i - 1]!.dueAt >= 18 * H);
  for (const sentOne of COURSE_KINDS) {
    const p = courseFollowupPlan({ course: COURSE, lastInbound: at(8, 10), now: at(8, 10, 1), deferred: false, sent: [sentOne], phone: PHONE });
    assert.ok(!p.some((r) => r.kind === sentOne), sentOne);
  }
  for (const k of COURSE_KINDS) {
    assert.equal(isDeclineCancelKind(k), true, k);
    assert.equal(isHandoffHoldKind(k), true, k);
    assert.ok(CEILING_ENFORCED_KINDS.includes(k), k);
  }
});

// ---- 2. copy ---------------------------------------------------------------------

test("copy: the page link with utm, regular prices after Dec 15, the last call, our own texts recognised", () => {
  assert.equal(courseLink(COURSE), "https://mdcondesa.com/curso-de-invierno/?utm_source=whatsapp&utm_medium=bot&utm_campaign=curso-invierno-2026");
  assert.deepEqual(courseCopyProblems(COURSE), []);
  assert.deepEqual(courseCopyProblems({ ...COURSE, landingUrl: undefined }).length > 0, true, "{link} needs a page");
  const sameNo = courseSameDayText(COURSE, "Ana", null)!;
  const sameGroup = courseSameDayText(COURSE, "", 96)!;
  assert.match(sameNo, /^Hola Ana, te dejo la página del Curso de Invierno .*utm_medium=bot.* Qué edad tiene tu hijo o hija\?$/);
  assert.match(sameGroup, /10% de descuento\. Qué duda te resuelvo\?$/);
  const early = courseNextDayText(COURSE, "", 96, at(15, 20));
  const regular = courseNextDayText(COURSE, "", 96, at(16, 9));
  assert.match(early, /\$4,970 .*\$3,470 .*pronto pago hasta el 15 de diciembre.*\$1,550.*\$650/);
  assert.match(regular, /\$7,970 .*\$5,470.*\$1,970.*\$800/);
  assert.doesNotMatch(regular, /pronto pago/);
  assert.match(courseLastCallText(COURSE, "Ana", at(18, 11))!, /^Hola Ana, el Curso de Invierno empieza este lunes 21 de diciembre\./);
  assert.equal(courseLastCallText(COURSE, "", at(20, 23, 59)) !== null, true);
  assert.equal(courseLastCallText(COURSE, "", at(21, 8)), null, "the course started");
  const all = [sameNo, sameGroup, early, regular, courseNextDayText(COURSE, "", null), courseEarlyPriceText(COURSE, "", at(14, 11))!, courseLastCallText(COURSE, "", at(18, 11))!];
  for (const t of all) {
    assert.equal(isCourseCopy(t), true, t);
    assert.doesNotMatch(t, /\{|prueba|gratis|adult|¿|¡|—/i, t);
  }
});

test("send decision: same day stops once the page is in the chat; last call waits out the gap, stops once started", () => {
  const track = { course: COURSE, ageMonths: null };
  const d = (over: Partial<Parameters<typeof courseSendDecision>[0]>) =>
    courseSendDecision({ kind: "course_same_day", track, name: "", recent: [], now: at(7, 12), deferred: false, lastCourseSendTs: null, lastInbound: at(7, 10), ...over });
  assert.equal(d({}).act, "send");
  assert.deepEqual(d({ recent: [bot("Aquí está todo: https://mdcondesa.com/curso-de-invierno/?utm_source=whatsapp", at(7, 10, 1))] }), {
    act: "stop",
    reason: "link_sent",
  });
  assert.deepEqual(d({ deferred: true }), { act: "stop", reason: "deferred" });
  const lc = (over: Partial<Parameters<typeof courseSendDecision>[0]>) => d({ kind: "course_last_call", now: at(18, 12), lastInbound: at(10, 9), ...over });
  assert.equal(lc({}).act, "send");
  assert.deepEqual(lc({ lastCourseSendTs: at(18, 8) }), { act: "wait", retryAt: at(19, 2) });
  assert.deepEqual(lc({ now: at(21, 9) }), { act: "stop", reason: "started" });
});

// ---- 3. closed window: templates --------------------------------------------------

test("template choice: next_day → info until Dec 15, dates after; early_price → earlyPrice; last_call → dates; same_day never", () => {
  const c = (kind: (typeof COURSE_KINDS)[number], now: number, sentTemplates: string[] = []) => courseTemplateChoice({ kind, course: COURSE, now, sentTemplates });
  assert.deepEqual(c("course_next_day", at(15, 20)), { key: "info", name: "curso_invierno_info_es" });
  assert.deepEqual(c("course_next_day", at(16, 9)), { key: "dates", name: "curso_invierno_fechas_es" });
  assert.deepEqual(c("course_early_price", at(14, 11)), { key: "earlyPrice", name: "curso_invierno_pronto_pago_es" });
  assert.deepEqual(c("course_last_call", at(18, 11)), { key: "dates", name: "curso_invierno_fechas_es" });
  assert.deepEqual(c("course_same_day", at(7, 12)), { none: "free_form_only" });
  // Never the same template twice; at most 2 per lead.
  assert.deepEqual(c("course_last_call", at(18, 11), ["dates"]), { none: "template_repeat" });
  assert.equal(COURSE_MAX_TEMPLATES_PER_LEAD, 2);
  assert.deepEqual(c("course_last_call", at(18, 11), ["info", "earlyPrice"]), { none: "template_cap" });
});

test("closed window verdict: the template only when Meta shows it APPROVED; otherwise a soft stop", () => {
  const choice = { key: "earlyPrice" as const, name: "curso_invierno_pronto_pago_es" };
  const v = (over: Partial<Parameters<typeof courseClosedWindowVerdict>[0]>) =>
    courseClosedWindowVerdict({ choice, templatesOn: true, status: "APPROVED", catalogOk: true, ...over });
  assert.deepEqual(v({}), { act: "template", key: "earlyPrice", name: "curso_invierno_pronto_pago_es" });
  assert.deepEqual(v({ status: "PENDING" }), { act: "stop", reason: "template_pending" });
  assert.deepEqual(v({ status: "REJECTED" }), { act: "stop", reason: "template_pending" });
  assert.deepEqual(v({ status: null }), { act: "stop", reason: "template_pending" });
  assert.deepEqual(v({ catalogOk: false, status: null }), { act: "stop", reason: "template_unavailable" });
  assert.deepEqual(v({ templatesOn: false }), { act: "stop", reason: "window_closed" });
  assert.deepEqual(v({ choice: { none: "free_form_only" } }), { act: "stop", reason: "window_closed" });
  assert.deepEqual(v({ choice: { none: "template_cap" } }), { act: "stop", reason: "template_cap" });
  for (const r of ["window_closed", "template_cap", "template_pending", "template_unavailable", "link_sent", "started"]) {
    assert.ok(COURSE_STOP_LABEL[`course_${r}`], r);
  }
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === "course_templates"));
});

test("template pacing: 09:00–20:30 CDMX only, ≤ 6 per tick (+5 min), per-day counter key by CDMX date", () => {
  assert.deepEqual(courseTemplateTiming(at(14, 11), 0), { ok: true });
  assert.deepEqual(courseTemplateTiming(at(14, 8, 59), 0), { ok: false, why: "hours", retryAt: at(14, 9) });
  assert.deepEqual(courseTemplateTiming(at(14, 20, 30), 0), { ok: false, why: "hours", retryAt: at(15, 9) });
  assert.deepEqual(courseTemplateTiming(at(14, 20, 29), 5), { ok: true });
  assert.equal(COURSE_TEMPLATES_PER_TICK, 6);
  assert.deepEqual(courseTemplateTiming(at(14, 11), 6), { ok: false, why: "tick", retryAt: at(14, 11, 5) });
  assert.equal(COURSE_TEMPLATES_PER_DAY, 150);
  assert.equal(courseTemplateDayKey(at(14, 23, 59)), "course_tpl_day:2026-12-14");
  assert.equal(courseTemplateDayKey(at(15, 0, 1)), "course_tpl_day:2026-12-15");
  assert.equal(nextCdmx9am(at(31, 22)), cdmxToEpoch(2027, 1, 1, 9, 0, 0));
  assert.deepEqual(parseSentTemplates("garbage"), []);
});

// ---- SQLite harness (same shape as test/course-invierno-2026-12-07.test.ts) ----------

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

async function withClock<T>(now: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => now * 1000;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

/** A course lead whose last message was on Dec 8 at 10:00 (window closed from Dec 9 10:00). */
function setup(phones: string[] = [PHONE]) {
  const { raw, db } = sqliteDb();
  raw
    .prepare(`INSERT INTO campaigns(id, name, trigger_phrase, trigger_norm, info, status, created_at, updated_at) VALUES(1, ?, 'x', 'x', '', 'active', 0, 0)`)
    .run(CAMPAIGN);
  for (const p of phones) {
    raw
      .prepare(`INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, campaign_id, created_at, updated_at) VALUES(?, 'Ana', 'es', 'lead', NULL, ?, 1, 0, 0)`)
      .run(p, at(8, 10));
    raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, 'in', 'Hola, quiero información del curso de invierno', ?)`).run(`m-${p}`, p, at(8, 10));
  }
  return { raw, env: { DB: db, WA_WABA_ID: "waba" } as unknown as Env };
}

function catalog(status: string | null, ok = true): TemplateCatalog {
  const names = ["curso_invierno_info_es", "curso_invierno_pronto_pago_es", "curso_invierno_fechas_es"];
  return {
    ok,
    wabaId: "waba",
    error: ok ? null : "Graph 500",
    templates: status
      ? names.map((name) => ({ id: name, name, language: "es", status, category: "MARKETING", headerFormat: null, headerText: null, headerVars: 0, body: "", bodyVars: 0, footer: null, buttons: [], rejectedReason: null }))
      : [],
  };
}

function deps(opts: { status?: string | null; catalogOk?: boolean; sendTemplateError?: string } = {}) {
  const texts: string[] = [];
  const templates: { phone: string; name: string; lang: string; components: unknown[] | undefined }[] = [];
  const stops: string[] = [];
  let catalogReads = 0;
  const tick = { sent: 0 };
  return {
    texts,
    templates,
    stops,
    tick,
    reads: () => catalogReads,
    d: {
      async sendText(_e: Env, _p: string, body: string) {
        texts.push(body);
        return "wamid";
      },
      isWindowClosed: () => true,
      async sendTemplate(_e: Env, phone: string, name: string, lang: string, components?: unknown[]) {
        if (opts.sendTemplateError) throw new Error(opts.sendTemplateError);
        templates.push({ phone, name, lang, components });
        return "wamid";
      },
      async templateCatalog() {
        catalogReads++;
        return catalog(opts.status === undefined ? "APPROVED" : opts.status, opts.catalogOk ?? true);
      },
      templateTick: tick,
      loadState: loadFollowupState,
      pendingApproval: hasPendingApproval,
      onStop: (r: string) => void stops.push(r),
    },
  };
}

test("end to end — window closed + APPROVED: the template goes (no free-form), is recorded, and never repeats", async () => {
  const s = setup();
  // The pre-trial-first template path (2026-12-11: with `course_trial_first` on,
  // the day-after step never becomes a price template; test/course-trial-first.test.ts).
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES('course_trial_first', '0')`).run();
  const x = deps();
  await withClock(at(14, 12), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", x.d), "sent");
  });
  assert.deepEqual(x.texts, [], "no free-form attempt on a known-closed window");
  assert.deepEqual(x.templates, [{ phone: PHONE, name: "curso_invierno_pronto_pago_es", lang: "es", components: [] }]);
  assert.deepEqual(parseSentTemplates(s.raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(courseTemplatesSentKey(COURSE, PHONE))?.value as string), [
    "earlyPrice",
  ]);
  assert.equal((s.raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(courseTemplateDayKey(at(14, 12))) as { value: string }).value, "1");
  // Last call on the 18th: a second template (dates) is allowed…
  s.raw.prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, 'course_early_price', ?, 'sent', 'course:invierno-2026', 0)`).run(PHONE, at(14, 12));
  await withClock(at(18, 12), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_last_call", x.d), "sent");
  });
  assert.equal(x.templates[1]!.name, "curso_invierno_fechas_es");
  // …and a third one never (2 per lead).
  await withClock(at(19, 12), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_next_day", x.d), "cancelled");
  });
  assert.equal(x.templates.length, 2);
  assert.deepEqual(x.stops, ["course_template_cap"]);
});

test("end to end — window closed, template not approved (or unknown to Meta): the row closes softly", async () => {
  for (const [status, want] of [
    ["PENDING", "course_template_pending"],
    [null, "course_template_pending"],
  ] as const) {
    const s = setup();
    const x = deps({ status });
    await withClock(at(14, 12), async () => {
      assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", x.d), "cancelled");
    });
    assert.deepEqual([x.templates, x.stops], [[], [want]]);
  }
  // Catalog said APPROVED but the send says 132001 (gone): soft stop, the day slot is given back.
  {
    const s = setup();
    const x = deps({ sendTemplateError: "Graph 404 [132001]: Template name does not exist in the translation" });
    await withClock(at(14, 12), async () => {
      assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", x.d), "cancelled");
    });
    assert.deepEqual(x.stops, ["course_template_pending"]);
    assert.equal((s.raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(courseTemplateDayKey(at(14, 12))) as { value: string }).value, "0");
  }
  // Switch off: back to the old behaviour (closed window = no message).
  {
    const s = setup();
    s.raw.prepare(`INSERT INTO kv(key, value) VALUES('course_templates', '0')`).run();
    const x = deps();
    await withClock(at(14, 12), async () => {
      assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", x.d), "cancelled");
    });
    assert.deepEqual([x.templates, x.stops, x.reads()], [[], ["course_window_closed"], 0]);
  }
  // same_day is free-form only: a closed window never becomes a template.
  {
    const s = setup();
    const x = deps();
    s.raw.prepare(`UPDATE contacts SET last_inbound_at = ?`).run(at(13, 9)); // window closed at 09:00 on the 14th
    await withClock(at(14, 12), async () => {
      assert.equal(await processCourseFollowup(s.env, PHONE, "course_same_day", x.d), "cancelled");
    });
    assert.deepEqual([x.texts, x.templates, x.stops], [[], [], ["course_window_closed"]]);
  }
});

test("end to end — window open: free-form text with the page, never a template", async () => {
  const s = setup();
  s.raw.prepare(`UPDATE contacts SET last_inbound_at = ?`).run(at(14, 9));
  const x = deps();
  x.d.isWindowClosed = () => false;
  await withClock(at(14, 11, 30), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", x.d), "sent");
  });
  assert.equal(x.templates.length, 0);
  assert.match(x.texts[0]!, /mañana es el último día.*utm_medium=bot/);
});

test("end to end — pacing: 6 templates per tick (one catalog read), the 7th +5 min; over 150 a day → 09:00 tomorrow; before 09:00 → 09:00", async () => {
  const phones = Array.from({ length: 7 }, (_, i) => `52155000001${i}0`);
  const s = setup(phones);
  const x = deps();
  const outcomes = await withClock(at(14, 12), async () => {
    const out = [];
    for (const p of phones) out.push(await processCourseFollowup(s.env, p, "course_early_price", x.d));
    return out;
  });
  assert.deepEqual(outcomes.slice(0, 6), Array(6).fill("sent"));
  assert.deepEqual(outcomes[6], { outcome: "deferred", retryAt: at(14, 12, 5) });
  assert.equal(x.reads(), 1, "the catalog is read once per tick");
  // Day cap reached.
  {
    const s2 = setup();
    s2.raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '150')`).run(courseTemplateDayKey(at(14, 12)));
    const y = deps();
    await withClock(at(14, 12), async () => {
      assert.deepEqual(await processCourseFollowup(s2.env, PHONE, "course_early_price", y.d), { outcome: "deferred", retryAt: at(15, 9) });
    });
    assert.equal(y.templates.length, 0);
  }
  // Outside 09:00–20:30.
  {
    const s3 = setup();
    const z = deps();
    await withClock(at(15, 8, 30), async () => {
      assert.deepEqual(await processCourseFollowup(s3.env, PHONE, "course_early_price", z.d), { outcome: "deferred", retryAt: at(15, 9) });
    });
  }
});

// ---- 4. template seeding ------------------------------------------------------------

test("seed inputs: three Spanish MARKETING templates, valid for Meta, prices from config, opt-out + page button", () => {
  const inputs = courseTemplateInputs(at(8, 10));
  assert.deepEqual(inputs.map((i) => i.name), ["curso_invierno_info_es", "curso_invierno_pronto_pago_es", "curso_invierno_fechas_es"]);
  for (const i of inputs) {
    assert.equal(i.language, "es");
    assert.equal(i.category, "MARKETING");
    assert.equal(i.footer, OPT_OUT_FOOTER.es);
    assert.deepEqual(courseTemplateProblems(i, COURSE.prices), [], i.name);
    assert.ok(i.body.length <= 1024);
    assert.ok(!i.body.includes("{{"));
    assert.deepEqual(i.buttons, [
      { type: "QUICK_REPLY", text: "Quiero apartar lugar" },
      { type: "QUICK_REPLY", text: "No recibir mensajes" },
      { type: "URL", text: "Ver el curso", url: "https://mdcondesa.com/curso-de-invierno/?utm_source=whatsapp&utm_medium=template&utm_campaign=curso-invierno-2026" },
    ]);
  }
  // The checker catches what Meta would refuse.
  const bad = { ...inputs[0]!, body: "Cuesta $9,999 {{1}}", buttons: [{ type: "QUICK_REPLY" as const, text: "Un botón con un texto demasiado largo" }] };
  assert.equal(courseTemplateProblems(bad, COURSE.prices).length, 4);
  // A finished course submits nothing.
  assert.deepEqual(courseTemplateInputs(at(7, 10, 0, 1, 2027)), []);
});

// ---- 5. the brain and the claims check -------------------------------------------------

test("claims check: course hours skip the grid for a live course lead; trial talk, other campaigns and a finished course do not", () => {
  const now = at(8, 10);
  assert.equal(skipClaimsForCourse(CAMPAIGN, "Son 9 días de lunes a miércoles, de 9 am a 2 pm o de 9 am a 12 pm.", now), true);
  assert.equal(skipClaimsForCourse("Curso de Invierno 2026", "La semana del 21 al 23 de diciembre de 9 am a 12 pm cuesta $1,550.", now), true);
  assert.equal(skipClaimsForCourse(CAMPAIGN, "Claro, su clase de prueba de Kids puede ser el lunes a las 4 pm.", now), false);
  assert.equal(skipClaimsForCourse(CAMPAIGN, "Tu día gratis puede ser mañana a las 5 pm.", now), false);
  assert.equal(skipClaimsForCourse("Kids", "Lunes a miércoles de 9 am a 2 pm.", now), false);
  assert.equal(skipClaimsForCourse(null, "Lunes a miércoles de 9 am a 2 pm.", now), false);
  assert.equal(skipClaimsForCourse(CAMPAIGN, "Lunes a miércoles de 9 am a 2 pm.", at(7, 10, 0, 1, 2027)), false);
  assert.equal(isCourseLead(CAMPAIGN, now), true);
});

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: null,
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: 1,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}
const msg = (body: string, direction: "in" | "out_bot" = "in", ts = 0): StoredMessage => ({ wamid: body, phone: PHONE, direction, body, ts, meta: null });

test("schedule image off and no trial-first enrol block for a course lead; the <curso> block carries page, siblings, MSI and the close", () => {
  const history = [msg("¿Qué horario tienen?")];
  const base = { history, nowCdmx: "2026-12-08T11:00", contact: contact() };
  const course = scheduleImageLines({ ...base, campaign: { name: CAMPAIGN, info: "" } });
  assert.equal(course.length, 1);
  assert.match(course[0]!, /DESACTIVADA/);
  assert.deepEqual(scheduleImageLines({ ...base, campaign: { name: "Kids", info: "" } }), []);

  const ctx = (campaign: string): ConvoContext => ({
    phone: PHONE,
    contact: contact(),
    history: [msg("Hola, info del curso"), msg("Tiene 9 años", "in"), msg("Quiero inscribirlo, ¿cómo pago?")],
    nowCdmx: "2026-12-08T11:00:00-06:00",
    weekday: "martes",
    windowOpen: true,
    trainingWheels: true,
    campaign: { name: campaign, info: "curso" },
  });
  const courseBlock = buildContextBlock(ctx(CAMPAIGN));
  assert.ok(!courseBlock.includes("<quiere_inscribirse>"), "the course has its own close");
  assert.match(courseBlock, /<curso>[\s\S]*mdcondesa\.com\/curso-de-invierno[\s\S]*<\/curso>/);
  assert.ok(buildContextBlock(ctx("Muay Thai")).includes("<quiere_inscribirse>"));

  const lines = courseContextLines({ course: COURSE, ageMonths: 108 }).join("\n");
  assert.match(lines, /https:\/\/mdcondesa\.com\/curso-de-invierno\/\?utm_source=whatsapp&utm_medium=bot&utm_campaign=curso-invierno-2026/);
  assert.match(lines, /fotos|compartir en casa/);
  assert.match(lines, /10% de descuento/);
  assert.match(lines, /× 90 \/ 100/);
  assert.match(lines, /3 meses sin intereses/);
  assert.match(lines, /Nunca digas cuántos quedan/);
  const person = courseContextLines({ course: { ...COURSE, payOnline: false } as CourseConfig, ageMonths: 108 }).join("\n");
  assert.match(person, /una persona del equipo le escribe en unos minutos con el link de pago/);
  const online = courseContextLines({ course: { ...COURSE, payOnline: true } as CourseConfig, ageMonths: 108 }).join("\n");
  assert.match(online, /apartar y pagar en línea/);
  assert.doesNotMatch(online, /link de pago/);
});

// ---- 6. «Quiero apartar lugar» -------------------------------------------------------------

test("a «Quiero apartar lugar» tap on a course template is ordinary inbound text: no promo hand-off, no opt-out, no reminder reply, a brain turn", () => {
  const recent = [{ direction: "out_bot", ts: at(14, 12), body: "[template:curso_invierno_pronto_pago_es]" }];
  assert.equal(handoffButtonFor("button", "Quiero apartar lugar", recent), null);
  assert.equal(isOptOutButton("button", "Quiero apartar lugar", recent), false);
  assert.equal(isOptOutButton("button", "No recibir mensajes", recent), true, "the opt-out quick reply is a baja on any template");
  assert.equal(classifyReminderReply({ body: "Quiero apartar lugar", kind: "button", reminders: [], now: at(14, 13) }), null);
  assert.deepEqual(ackGate({ history: [], newestKind: "button" }), { skip: false, why: "button" });
  void DAY;
});
