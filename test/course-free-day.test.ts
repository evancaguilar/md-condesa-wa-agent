// Curso de Invierno — the free day in regular classes (2026-12-08, Evan).
//
// A hesitant course lead may come one free day to the REGULAR classes for the
// child's age, through Saturday Dec 19 (config `freeDay.lastDay`); from Dec 20
// until the course starts, the first hour of Monday Dec 21 is free instead (no
// booking, a person confirms). kv switch `course_free_day` (missing = on).
//
//  1. track: a trial ask keeps the course track with the free day on; exits as before when off / not configured;
//  2. <curso> wording before the cutoff, after it, switch off; residents rule skipped only for the course free day;
//  3. book_trial: refused after the cutoff, allowed on the cutoff day (fake CDMX clock); Slack tag;
//  4. day-after follow-up: free-day copy only after prices and before the cutoff; copy passes the checks;
//  5. a booked free day stops the chat-timed course steps, never the dated ones (pure + SQLite end to end);
//  6. mixed replies: a regular class is judged, the course's own sessions are not (claims check + slot guard);
//  7. after the class: the course text instead of the membership pitch.
// Neutral fixtures; fake CDMX clocks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  COURSE_FREE_DAY_KEY,
  courseContextLines,
  courseCopyProblems,
  courseExit,
  courseForCampaign,
  courseFollowupPlan,
  courseFreeDayPhase,
  courseNeutralText,
  courseNextDayText,
  coursePostClassText,
  courseSendDecision,
  courseTrack,
  dropCourseSessionClaims,
  freeDayBookingError,
  isCourseCopy,
  isCourseSessionClaim,
  spanishDateLabel,
  type CourseMessage,
  type CourseTrack,
} from "../src/services/course.js";
import type { CourseConfig } from "../src/client-config.js";
import { courseLines, buildContextBlock } from "../src/brain/prompt.js";
import { guardUnverifiedSlotClaim, handleBookTrial } from "../src/brain/claude.js";
import { judgeClaims } from "../src/brain/claims-check.js";
import type { ClassClaim } from "../src/brain/schedule-claims.js";
import { conversationGate, COURSE_STOP_LABEL } from "../src/cron/followup-gate.js";
import { armNudges, hasPendingApproval, loadFollowupState } from "../src/cron/nudges.js";
import { processCourseFollowup } from "../src/cron/course-followups.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { promisesHumanContact } from "../src/pipeline/handoff.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { BrainResult, Contact, ConvoContext, Env, StoredMessage } from "../src/types.js";

const PHONE = "5215500000088";
const FOREIGN = "447700000000";
const CAMPAIGN = "Guerreros de Invierno";
const COURSE = courseForCampaign(CAMPAIGN)!;
const at = (day: number, h: number, m = 0, month = 12, year = 2026) => cdmxToEpoch(year, month, day, h, m, 0);
const lead = (body: string, ts: number): CourseMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): CourseMessage => ({ direction: "out_bot", body, ts });
const PREFILL = "Hola, quiero información del curso de invierno";
const PRICE_REPLY =
  "Para 8 años entra al grupo de 6 a 12. El curso completo de 9 am a 2 pm cuesta $7,970, o $4,970 con pronto pago hasta el 15 de diciembre. Aquí está todo: https://mdcondesa.com/curso-de-invierno/?utm_source=whatsapp&utm_medium=bot&utm_campaign=curso-invierno-2026";

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: "Ana",
    lang: "es",
    status: "lead",
    qualification: JSON.stringify({ child_age_months: 96 }),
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
const hist = (msgs: CourseMessage[]): StoredMessage[] =>
  msgs.map((m, i) => ({ wamid: `w${i}`, phone: PHONE, direction: m.direction as StoredMessage["direction"], body: m.body ?? "", ts: m.ts, meta: null }));

// ---- 1. the track -----------------------------------------------------------------

test("config: the free day and the course sessions come from client.mjs", () => {
  assert.deepEqual(COURSE.freeDay, { lastDay: "2026-12-19", firstHourFree: { date: "2026-12-21", from: "09:00", until: "10:00" } });
  assert.equal(COURSE.sessions!.dates.length, 9);
  assert.equal(spanishDateLabel(COURSE.freeDay!.lastDay), "sábado 19 de diciembre");
  assert.equal(spanishDateLabel(COURSE.freeDay!.firstHourFree!.date), "lunes 21 de diciembre");
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === COURSE_FREE_DAY_KEY));
});

test("phase: free day through Saturday Dec 19 (CDMX), first hour until Monday Dec 21 10:00, then none", () => {
  assert.equal(courseFreeDayPhase(COURSE, at(8, 12)), "free_day");
  assert.equal(courseFreeDayPhase(COURSE, at(19, 23, 59)), "free_day");
  assert.equal(courseFreeDayPhase(COURSE, at(20, 0, 0)), "first_hour");
  assert.equal(courseFreeDayPhase(COURSE, at(21, 9, 59)), "first_hour");
  assert.equal(courseFreeDayPhase(COURSE, at(21, 10, 0)), null);
  const { freeDay: _f, ...noFreeDay } = COURSE;
  assert.equal(courseFreeDayPhase(noFreeDay as CourseConfig, at(8, 12)), null);
});

test("track: a trial ask keeps the course track with the free day on; exits as before when off or not configured", () => {
  const recent = [lead(PREFILL, at(8, 10)), bot(PRICE_REPLY, at(8, 10, 1)), lead("¿Tienen clase de prueba gratis?", at(8, 10, 5))];
  const base = { contact: contact(), campaignName: CAMPAIGN, recent, now: at(8, 10, 6) };
  const on = courseTrack({ ...base, freeDayOn: true })!;
  assert.ok(on, "still on the course track");
  assert.equal(on.freeDay, "free_day");
  assert.equal(on.freeDayOn, true);
  assert.equal(courseTrack({ ...base, freeDayOn: false }), null, "switch off: exits");
  assert.equal(courseTrack(base), null, "not passed (pure default): exits");
  const { freeDay: _f, ...noFreeDay } = COURSE;
  assert.equal(courseTrack({ ...base, freeDayOn: true, courses: [noFreeDay as CourseConfig] }), null, "no freeDay in config: exits");
  assert.equal(courseExit(contact(), recent, COURSE), "asked_trial");
  assert.equal(courseExit(contact(), recent, COURSE, { keepOnTrialAsk: true }), null);
  // Adult classes and under-age still leave the track.
  const adult = [...recent, lead("¿Y tienen clases para adultos?", at(8, 10, 7))];
  assert.equal(courseTrack({ ...base, recent: adult, freeDayOn: true }), null);
  const baby = contact({ qualification: JSON.stringify({ child_age_months: 24 }) });
  assert.equal(courseTrack({ ...base, contact: baby, freeDayOn: true }), null);
});

test("drip gate: a course lead who asked for a trial gets no free-trial nudge while the free day is on", () => {
  const recent = [lead(PREFILL, at(8, 10)), bot(PRICE_REPLY, at(8, 10, 1)), lead("¿Puede venir a una clase de prueba?", at(8, 10, 5))];
  const g = (courseFreeDay?: boolean) =>
    conversationGate({
      contact: contact(),
      campaignName: CAMPAIGN,
      recent,
      handoffMarker: null,
      step: { day1: true, isFinal: false },
      now: at(8, 12),
      ...(courseFreeDay !== undefined ? { courseFreeDay } : {}),
    });
  assert.deepEqual(g(true), { verdict: "stop", reason: "course_lead" });
  const off = g(false);
  assert.ok(!(off.verdict === "stop" && off.reason === "course_lead"), "switch off: the drip takes over as before");
  const absent = g();
  assert.ok(!(absent.verdict === "stop" && absent.reason === "course_lead"));
});

// ---- 2. the brain's <curso> block -----------------------------------------------------

function turn(nowCdmx: string, over: Partial<ConvoContext> = {}): ConvoContext {
  return {
    phone: PHONE,
    contact: contact(),
    campaign: { name: CAMPAIGN, info: "" },
    history: hist([lead(PREFILL, at(8, 10)), bot(PRICE_REPLY, at(8, 10, 1)), lead("Lo voy a pensar, no conozco la academia", at(8, 10, 5))]),
    nowCdmx,
    weekday: "martes",
    windowOpen: true,
    trainingWheels: true,
    courseFreeDay: true,
    ...over,
  };
}

test("<curso>: before the cutoff — course first, the free day only on hesitation, until sábado 19, book_trial, open to all", () => {
  const block = courseLines(turn("2026-12-10T10:00")).join("\n");
  assert.match(block, /Primero el curso, siempre/);
  assert.match(block, /Nunca menciones un día gratis ni una clase de prueba en el primer mensaje ni antes de haberle dado los precios/);
  assert.match(block, /solo si duda o lo pide/);
  assert.match(block, /UN día gratis a nuestras clases regulares, a la clase de su edad/);
  assert.match(block, /hasta el sábado 19 de diciembre/);
  assert.match(block, /book_trial/);
  assert.match(block, /ese mismo día puede apartar su lugar del curso en recepción o en la página/);
  assert.match(block, /no preguntes dónde vive/);
  assert.match(block, /viva o no en la Ciudad de México/);
  assert.match(block, /No ofrezcas clases de adultos/);
  assert.doesNotMatch(block, /NO ofrezcas clase de prueba, día gratis/);
  assert.doesNotMatch(block, /primera hora/);
});

test("<curso>: after the cutoff — the first hour of lunes 21, no book_trial, a person confirms", () => {
  const block = courseLines(turn("2026-12-20T10:00")).join("\n");
  assert.match(block, /terminó el sábado 19 de diciembre/);
  assert.match(block, /la primera hora del curso es gratis, el lunes 21 de diciembre de 9:00 am a 10:00 am/);
  assert.match(block, /No llames book_trial/);
  assert.match(block, /escalation_reason "primera hora gratis Curso de Invierno"/);
  assert.match(block, /Primero el curso, siempre/);
  // The promised contact is a phrase the hand-off detector knows (pipeline/handoff.ts).
  assert.equal(promisesHumanContact("Los esperamos el lunes 21 a las 9 am. Una persona del equipo le escribe para confirmar."), true);
});

test("<curso>: switch off with no trial ask keeps today's wording exactly", () => {
  const h = hist([lead(PREFILL, at(8, 10)), bot(PRICE_REPLY, at(8, 10, 1)), lead("Gracias, lo veo", at(8, 10, 5))]);
  const off = courseLines(turn("2026-12-10T10:00", { courseFreeDay: false, history: h })).join("\n");
  assert.match(off, /NO ofrezcas clase de prueba, día gratis ni clases de adultos/);
  const absent = courseLines({ ...turn("2026-12-10T10:00", { history: h }), courseFreeDay: undefined }).join("\n");
  assert.equal(absent, off);
  // A trial ask with the switch off: no block at all (off the track), as before.
  const ask = hist([lead(PREFILL, at(8, 10)), lead("¿Tienen clase de prueba?", at(8, 10, 5))]);
  assert.deepEqual(courseLines(turn("2026-12-10T10:00", { courseFreeDay: false, history: ask })), []);
  assert.ok(courseLines(turn("2026-12-10T10:00", { history: ask })).length > 0, "switch on: the block stays");
});

test("<curso>: a lead with a booked free day is not offered another", () => {
  const block = courseLines(turn("2026-12-10T10:00", { recordedBooking: { ts: at(9, 10), trialDate: "2026-12-12", trialTime: "11:00" } })).join("\n");
  assert.match(block, /ya tiene agendado \(o ya tomó\) su día gratis: no le ofrezcas otro/);
  assert.doesNotMatch(block, /UN día gratis a nuestras clases regulares/);
});

test("<curso>: switch off + hesitation only — the old block (hesitation is not a trial ask)", () => {
  const off = courseLines(turn("2026-12-10T10:00", { courseFreeDay: false })).join("\n");
  assert.match(off, /NO ofrezcas clase de prueba, día gratis ni clases de adultos/);
});

test("residents rule: skipped for a course lead's free day, kept for everyone else", () => {
  const foreign = {
    phone: FOREIGN,
    contact: contact({ phone: FOREIGN, lang: "en" as const }),
  };
  const course = buildContextBlock(turn("2026-12-10T10:00", foreign));
  assert.doesNotMatch(course, /residencia:/);
  const regular = buildContextBlock(turn("2026-12-10T10:00", { ...foreign, campaign: { name: "Kids", info: "" } }));
  assert.match(regular, /residencia: SIN CONFIRMAR/);
  // Switch off: the course lead is back under the residents rule.
  assert.match(buildContextBlock(turn("2026-12-10T10:00", { ...foreign, courseFreeDay: false })), /residencia: SIN CONFIRMAR/);
});

// ---- 3. book_trial ------------------------------------------------------------------

const tu = (i: Record<string, unknown>) => ({ type: "tool_use" as const, id: "t1", name: "book_trial", input: i });
const KID = { name: "Ana", child_name: "Leo", child_age: 8, discipline: "jiu", audience: "kid", trial_time: "11:00" };

test("book_trial: refused after sábado 19, allowed on the cutoff day itself (CDMX); the FYI is tagged", async () => {
  const booked: unknown[] = [];
  const airtable = { bookTrial: async (i: unknown) => (booked.push(i), "recF") };
  const c = turn("2026-12-10T10:00", {
    history: hist([
      lead(PREFILL, at(8, 10)),
      bot(PRICE_REPLY, at(8, 10, 1)),
      lead("Está caro, ¿puede probar primero?", at(10, 9, 50)),
      bot("Claro, puede venir un día gratis a su clase de Jiu-Jitsu Kids. ¿Le queda el sábado 19 a las 11 am?", at(10, 9, 52)),
      lead("Sí, el sábado 19", at(10, 9, 58)),
    ]),
  });
  // Saturday Dec 19, 11:00 Jiu-Jitsu Kids — the last free day.
  const ok = await handleBookTrial(airtable, c, tu({ ...KID, trial_date: "2026-12-19", trial_weekday: "sab", followup_message: "Listo, Leo queda el sábado 19 a las 11 am." }));
  assert.equal(ok.result.is_error, undefined, String(ok.result.content));
  assert.equal(ok.booking!.input.course, "Curso de Invierno");
  // Monday Dec 21, 16:00 Muay Thai Kids: after the cutoff.
  const late = await handleBookTrial(
    airtable,
    turn("2026-12-10T10:00", {
      history: hist([lead(PREFILL, at(8, 10)), bot(PRICE_REPLY, at(8, 10, 1)), lead("¿Puede ir a una clase gratis el lunes 21 a las 4?", at(10, 9, 58))]),
    }),
    tu({ ...KID, discipline: "muay", trial_time: "16:00", trial_date: "2026-12-21", trial_weekday: "lun", followup_message: "Listo." }),
  );
  assert.equal(late.result.is_error, true);
  assert.match(String(late.result.content), /only until sábado 19 de diciembre \(2026-12-19\)/);
  assert.equal(booked.length, 1);
  // Booking on the cutoff day itself, at 23:00 CDMX, is still the free-day phase (no clock rollover by UTC).
  assert.equal(freeDayBookingError(courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now: at(19, 23), freeDayOn: true }), "2026-12-19"), null);
  // From Sunday Dec 20 (CDMX): nothing is booked; the first hour is the offer.
  const after = freeDayBookingError(courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now: at(20, 0, 30), freeDayOn: true }), "2026-12-22")!;
  assert.match(after, /ended on sábado 19 de diciembre/);
  assert.match(after, /lunes 21 de diciembre from 9:00 am to 10:00 am/);
  assert.match(after, /escalation_reason "primera hora gratis Curso de Invierno"/);
  // Switch off: no course rule (the regular booking path).
  assert.equal(freeDayBookingError(courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now: at(10, 10) }), "2026-12-21"), null);
  const off = await handleBookTrial(airtable, turn("2026-12-10T10:00", { courseFreeDay: false }), tu({ ...KID, trial_date: "2026-12-19", trial_weekday: "sab", followup_message: "Listo." }));
  assert.equal(off.booking?.input.course, undefined);
});

test("book_trial: the residents rule does not apply to a course lead's free day; it still does for a regular lead", async () => {
  const airtable = { bookTrial: async () => "recR" };
  const foreign = {
    phone: FOREIGN,
    contact: contact({ phone: FOREIGN, lang: "en" as const }),
    history: hist([
      lead("Hi, info about the winter course please", at(8, 10)),
      bot(PRICE_REPLY, at(8, 10, 1)),
      lead("Can he try a free class first?", at(10, 9, 50)),
      bot("Sure, he can come one free day to the Kids Jiu-Jitsu class. Does Saturday the 12th at 11 am work?", at(10, 9, 52)),
      lead("Yes, Saturday 12 works", at(10, 9, 58)),
    ]),
  };
  const BOOK = { ...KID, trial_date: "2026-12-12", trial_weekday: "sab", followup_message: "Done, Leo is booked for Saturday at 11 am." };
  const course = await handleBookTrial(airtable, turn("2026-12-10T10:00", foreign), tu(BOOK));
  assert.equal(course.result.is_error, undefined, String(course.result.content));
  assert.equal(course.booking!.input.visitor, undefined);
  assert.equal(course.booking!.input.resident, undefined);
  const regular = await handleBookTrial(airtable, turn("2026-12-10T10:00", { ...foreign, campaign: { name: "Kids", info: "" } }), tu(BOOK));
  assert.equal(regular.result.is_error, true);
  assert.match(String(regular.result.content), /Mexico City/);
});

// ---- 4. the day-after follow-up --------------------------------------------------------

test("copy: the free-day texts pass the price/placeholder checks, name the configured last day, read as our own copy", () => {
  assert.deepEqual(courseCopyProblems(COURSE), []);
  const t = courseNextDayText(COURSE, "Ana", 96, at(10, 10), true);
  assert.match(t, /^Hola Ana, por si les ayuda a decidir: antes de inscribirse al Curso de Invierno,/);
  assert.ok(t.includes(`hasta el ${spanishDateLabel(COURSE.freeDay!.lastDay)}`), t);
  // This text only goes to a lead who already has the course page: it carries no link.
  assert.doesNotMatch(t, /https?:\/\//);
  assert.doesNotMatch(t, /\{|adult|¡|—/i);
  assert.equal(isCourseCopy(t), true);
  for (const k of ["afterFreeDay", "afterFreeDayFollowup"] as const) {
    assert.ok(COURSE.copy[k]!.includes("{link}"), k);
    assert.doesNotMatch(COURSE.copy[k]!, /\$/, k);
  }
});

function trackAt(now: number, over: Partial<CourseTrack> = {}): CourseTrack {
  return { ...courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now, freeDayOn: true })!, ...over };
}

test("next day: the free-day copy only once prices were given, only before the cutoff, never after a free day is booked", () => {
  const d = (track: CourseTrack, recent: CourseMessage[], now: number) =>
    courseSendDecision({ kind: "course_next_day", track, name: "Ana", recent, now, deferred: false, lastCourseSendTs: null, lastInbound: now - 22 * 3600 });
  const withPrices = [lead(PREFILL, at(9, 10)), bot(PRICE_REPLY, at(9, 10, 1))];
  const priceOnly = [lead(PREFILL, at(9, 10)), bot("El curso completo cuesta $7,970 o $4,970 con pronto pago.", at(9, 10, 1))];
  const noPrices = [lead(PREFILL, at(9, 10)), bot("Hola, qué edad tiene tu hijo o hija?", at(9, 10, 1))];
  const free = courseNextDayText(COURSE, "Ana", 96, at(10, 8), true);
  assert.deepEqual(d(trackAt(at(10, 8)), withPrices, at(10, 8)), { act: "send", text: free });
  assert.deepEqual(d(trackAt(at(10, 8)), priceOnly, at(10, 8)), { act: "send", text: free });
  // No prices yet: the current copy, unchanged.
  assert.deepEqual(d(trackAt(at(10, 8)), noPrices, at(10, 8)), { act: "send", text: courseNextDayText(COURSE, "Ana", 96, at(10, 8)) });
  // After the cutoff: the current copy.
  assert.deepEqual(d(trackAt(at(20, 9)), withPrices, at(20, 9)), { act: "send", text: courseNextDayText(COURSE, "Ana", 96, at(20, 9)) });
  // A free day already booked / taken: the current copy.
  assert.deepEqual(d(trackAt(at(10, 8), { freeDayUsed: true }), withPrices, at(10, 8)), { act: "send", text: courseNextDayText(COURSE, "Ana", 96, at(10, 8)) });
  // Switch off (no freeDay on the track): the current copy.
  const offTrack = courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now: at(10, 8) })!;
  assert.deepEqual(d(offTrack, withPrices, at(10, 8)), { act: "send", text: courseNextDayText(COURSE, "Ana", 96, at(10, 8)) });
});

// ---- 5. a booked free day ----------------------------------------------------------------

test("booked free day: while the class is ahead every course step stops (labelled; 2026-12-15 the dated ones too); after it the dated ones go; the plan arms only dated rows", () => {
  const d = (kind: "course_same_day" | "course_next_day" | "course_early_price" | "course_last_call", now: number, bookingLive: boolean) =>
    courseSendDecision({ kind, track: trackAt(now, { freeDayUsed: true }), name: "", recent: [], now, deferred: false, lastCourseSendTs: null, lastInbound: at(9, 10), bookingLive });
  assert.deepEqual(d("course_same_day", at(10, 12), true), { act: "stop", reason: "free_day_booked" });
  assert.deepEqual(d("course_next_day", at(10, 12), true), { act: "stop", reason: "free_day_booked" });
  assert.deepEqual(d("course_early_price", at(14, 11), true), { act: "stop", reason: "free_day_booked" });
  assert.deepEqual(d("course_last_call", at(18, 11), true), { act: "stop", reason: "free_day_booked" });
  assert.equal(d("course_early_price", at(14, 11), false).act, "send", "class already happened: the dated step goes");
  assert.equal(d("course_last_call", at(18, 11), false).act, "send");
  assert.equal(d("course_next_day", at(10, 12), false).act, "send", "no live booking: unchanged");
  assert.ok(COURSE_STOP_LABEL.course_free_day_booked);
  const plan = courseFollowupPlan({ course: COURSE, lastInbound: at(9, 10), now: at(9, 10, 1), deferred: false, sent: [], phone: PHONE, booked: true });
  assert.deepEqual(plan.map((r) => r.kind), ["course_early_price", "course_last_call"]);
});

// SQLite end to end (same harness as test/course-invierno-2026-12-07.test.ts).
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
async function withClock(now: number, fn: () => Promise<void>): Promise<void> {
  const real = Date.now;
  Date.now = () => now * 1000;
  try {
    await fn();
  } finally {
    Date.now = real;
  }
}
let seq = 0;
function setup() {
  const { raw, db } = sqliteDb();
  raw
    .prepare(`INSERT INTO campaigns(id, name, trigger_phrase, trigger_norm, info, status, created_at, updated_at) VALUES(1, ?, ?, ?, '', 'active', 0, 0)`)
    .run(CAMPAIGN, PREFILL, PREFILL.toLowerCase());
  raw
    .prepare(`INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, campaign_id, created_at, updated_at) VALUES(?, 'Ana', 'es', 'lead', NULL, NULL, 1, 0, 0)`)
    .run(PHONE);
  const env = { DB: db } as unknown as Env;
  const say = (m: CourseMessage) => {
    raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`).run(`f${++seq}`, PHONE, m.direction, m.body, m.ts);
    if (m.direction === "in") {
      raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(m.ts, PHONE);
      raw.prepare(`UPDATE followups SET status = 'cancelled' WHERE phone = ? AND status = 'scheduled' AND (kind LIKE 'nudge_%' OR kind LIKE 'course_%')`).run(PHONE);
    }
  };
  const botSays = async (body: string, ts: number) => {
    say(bot(body, ts));
    await withClock(ts, () => armNudges(env, PHONE));
  };
  const rows = () =>
    (raw.prepare(`SELECT kind FROM followups WHERE phone = ? AND status = 'scheduled' ORDER BY due_at, id`).all(PHONE) as { kind: string }[]).map((r) => r.kind);
  const book = (dueAt: number) =>
    raw
      .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, 'day_before', ?, 'scheduled', 'recBOOK', 0)`)
      .run(PHONE, dueAt);
  return { raw, env, say, botSays, rows, book };
}
const deps = (sent: string[], stops: string[]) => ({
  async sendText(_e: Env, _p: string, body: string) {
    sent.push(body);
    return "wamid";
  },
  isWindowClosed: () => false,
  loadState: loadFollowupState,
  pendingApproval: hasPendingApproval,
  onStop: (r: string) => void stops.push(r),
});

test("end to end — a trial ask keeps the course follow-ups (no drip); switch off ⇒ the drip as before", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(9, 10)));
  await s.botSays(PRICE_REPLY, at(9, 10, 1));
  s.say(lead("¿Puede venir a una clase de prueba gratis primero?", at(9, 10, 5)));
  await s.botSays("Claro, puede venir un día gratis a su clase de Jiu-Jitsu Kids. ¿Le queda el sábado 12 a las 11 am?", at(9, 10, 6));
  assert.ok(s.rows().every((k) => k.startsWith("course_")), s.rows().join());
  assert.ok(s.rows().includes("course_next_day"));

  const o = setup();
  o.raw.prepare(`INSERT INTO kv(key, value) VALUES('course_free_day', '0')`).run();
  o.say(lead(PREFILL, at(9, 10)));
  await o.botSays(PRICE_REPLY, at(9, 10, 1));
  o.say(lead("¿Puede venir a una clase de prueba gratis primero?", at(9, 10, 5)));
  await o.botSays("Claro, tenemos clase de prueba de Jiu-Jitsu Kids.", at(9, 10, 6));
  assert.ok(!o.rows().some((k) => k.startsWith("course_")), o.rows().join());
});

test("end to end — a booked free day: only the dated course steps are armed; every course row stops while the class is ahead; dated ones send after it", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(9, 10)));
  await s.botSays(PRICE_REPLY, at(9, 10, 1));
  s.say(lead("Está caro y no conozco la academia", at(9, 10, 5)));
  await s.botSays("Si quieren conocernos, puede venir un día gratis a su clase regular. ¿Qué día les queda?", at(9, 10, 6));
  assert.ok(s.rows().includes("course_next_day"));
  // The parent books (Saturday Dec 12): the booking reminder row exists; the confirmation reply re-arms.
  s.say(lead("El sábado 12 a las 11", at(9, 10, 8)));
  s.book(at(11, 18));
  await s.botSays("Listo, queda el sábado 12 a las 11 am. Si le gusta, ese día puede apartar su lugar del curso.", at(9, 10, 9));
  assert.deepEqual(s.rows(), ["day_before", "course_early_price", "course_last_call"]);

  // A chat-timed row armed before the booking reaches send time: stopped, labelled.
  s.raw.prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, 'course_next_day', ?, 'scheduled', 'course:x', 0)`).run(PHONE, at(10, 8));
  const sent: string[] = [];
  const stops: string[] = [];
  await withClock(at(10, 8), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_next_day", deps(sent, stops)), "cancelled");
  });
  assert.deepEqual(stops, ["course_free_day_booked"]);
  // The dated one while the class is still ahead (its reminder row is still scheduled): closed, same label.
  s.raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(at(9, 10, 8), PHONE);
  await withClock(at(11, 11), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", deps(sent, stops)), "cancelled");
  });
  assert.deepEqual(stops, ["course_free_day_booked", "course_free_day_booked"]);
  assert.equal(sent.length, 0);
  // After the class (the reminder went out): the dated one goes (window open: the parent wrote on the 13th).
  s.raw.prepare(`UPDATE followups SET status = 'sent' WHERE phone = ? AND kind = 'day_before'`).run(PHONE);
  s.raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(at(13, 12), PHONE);
  await withClock(at(14, 11), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", deps(sent, stops)), "sent");
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /pronto pago/);

  // Switch off: the booking stops every course step, as before.
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES('course_free_day', '0')`).run();
  const stops2: string[] = [];
  await withClock(at(15, 11), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", deps([], stops2)), "cancelled");
  });
  assert.deepEqual(stops2, ["booked_before"]);
});

// ---- 6. mixed replies ---------------------------------------------------------------------

const claim = (over: Partial<ClassClaim>): ClassClaim => ({
  type: "class",
  quote: "",
  days: [],
  time: null,
  ampmExplicit: true,
  partOfDay: null,
  disciplines: [],
  sequence: false,
  group: null,
  polarity: "exists",
  exclusive: false,
  noTrial: false,
  ...over,
});

test("claims check: a regular class next to the course's sessions — the class is judged, the course sessions are not", () => {
  const regularOk = claim({ quote: "sábado 12 a las 11 am Jiu-Jitsu Kids", days: [{ kind: "date", ymd: "2026-12-12" }], time: "11:00", disciplines: ["jiu"], group: "kids" });
  const regularBad = claim({ quote: "sábado 12 a las 5 pm Jiu-Jitsu Kids", days: [{ kind: "date", ymd: "2026-12-12" }], time: "17:00", disciplines: ["jiu"], group: "kids" });
  const courseWeekdays = claim({ quote: "de lunes a miércoles de 9 am a 2 pm", days: [0, 1, 2].map((w) => ({ kind: "weekday" as const, weekday: w })), time: "09:00" });
  const courseDates = claim({ quote: "21 al 23 de diciembre", days: ["2026-12-21", "2026-12-22", "2026-12-23"].map((ymd) => ({ kind: "date" as const, ymd })), time: "09:00" });
  const courseNoDay = claim({ quote: "de 9 am a 12 pm", time: "09:00" });
  const firstHour = claim({ quote: "lunes 21 a las 9", days: [{ kind: "date", ymd: "2026-12-21" }], time: "09:00" });
  const notThu = claim({ quote: "No hay curso de jueves a domingo", days: [3, 4, 5, 6].map((w) => ({ kind: "weekday" as const, weekday: w })), polarity: "not_exists" });
  for (const c of [courseWeekdays, courseDates, courseNoDay, firstHour, notThu]) assert.equal(isCourseSessionClaim(c, COURSE), true, c.quote);
  assert.equal(isCourseSessionClaim(regularOk, COURSE), false);
  assert.equal(isCourseSessionClaim(regularBad, COURSE), false);

  const input = (campaign: string, text: string) => ({ nowCdmx: "2026-12-10T10:00", contact: contact(), campaign: { name: campaign }, text });
  const mixed = [regularOk, courseWeekdays, courseDates, courseNoDay, firstHour, notThu];
  assert.deepEqual(judgeClaims(mixed, input(CAMPAIGN, "mixed")), [], "course lead: only the regular class is judged, and it exists");
  assert.ok(judgeClaims([...mixed, regularBad], input(CAMPAIGN, "mixed")).length > 0, "a wrong regular class is still caught");
  assert.deepEqual(dropCourseSessionClaims(mixed, CAMPAIGN, at(10, 10)), [regularOk]);
  // Any other campaign: nothing dropped.
  assert.equal(dropCourseSessionClaims(mixed, "Kids", at(10, 10)).length, mixed.length);
  assert.deepEqual(judgeClaims([firstHour], input(CAMPAIGN, "first hour")), [], "the first-hour reply is not parked");
});

const send = (message: string): BrainResult => ({ action: "send", message, language: "es", confidence: "high", awaitingReply: true }) as BrainResult;
const THU = { nowCdmx: "2026-12-10T10:00", contact: contact(), campaign: { name: CAMPAIGN, info: "" } };

test("slot guard: the mixed reply goes out; a wrong regular class in it is still held; the first-hour reply goes out", () => {
  const mixed =
    "Claro, para conocernos puede venir un día gratis a su clase de Jiu-Jitsu Kids el sábado 12 a las 11 am. Si le gusta, ese día aparta su lugar del curso: es de lunes a miércoles, de 9 am a 2 pm o de 9 am a 12 pm, del 21 al 23 y del 28 al 30 de diciembre y del 4 al 6 de enero.";
  assert.equal(guardUnverifiedSlotClaim(send(mixed), THU).action, "send");
  const wrong = mixed.replace("a las 11 am", "a las 5 pm");
  assert.equal(guardUnverifiedSlotClaim(send(wrong), THU).action, "draft");
  const firstHour =
    "Ya no hay día gratis en clases regulares, pero la primera hora del curso es gratis: los esperamos el lunes 21 de diciembre a las 9 am. Una persona del equipo te escribe para confirmar.";
  assert.equal(guardUnverifiedSlotClaim(send(firstHour), { ...THU, nowCdmx: "2026-12-20T10:00" }).action, "send");
  const short = "Su día gratis ya pasó, pero el lunes 21 a las 9 puede venir a la primera hora del curso sin costo.";
  assert.equal(guardUnverifiedSlotClaim(send(short), { ...THU, nowCdmx: "2026-12-20T10:00" }).action, "send");
});

test("courseNeutralText: blanks the course's spans, dates and weekday range; keeps the regular class", () => {
  const t = courseNeutralText("Su clase de Kids es el sábado 12 a las 11 am. El curso: de lunes a miércoles de 9 am a 2 pm, del 21 al 23 de diciembre y el lunes 21 a las 9.", COURSE);
  assert.match(t, /sábado 12 a las 11 am/);
  assert.doesNotMatch(t, /9 am a 2 pm|lunes a miércoles|21 al 23|lunes 21/);
  // A regular hour list with "a las 4 y 5 pm" is never mistaken for a date range.
  assert.match(courseNeutralText("Hay clase a las 4 y 5 pm el martes.", COURSE), /a las 4 y 5 pm/);
  assert.match(courseNeutralText("Hay Muay Thai de 4 a 5 pm.", COURSE), /de 4 a 5 pm/);
});

// ---- 7. after the class ---------------------------------------------------------------------

test("after the class: the course text replaces the membership pitch (d0, d3) only with the free day on", () => {
  const track = trackAt(at(19, 15), { freeDayUsed: true });
  const d0 = coursePostClassText(track, "post_trial_d0", "Ana")!;
  assert.match(d0, /^Hola Ana, qué gusto que vinieron a conocer la academia\./);
  assert.match(d0, /Curso de Invierno.*utm_medium=bot/);
  const d3 = coursePostClassText(trackAt(at(22, 11)), "post_trial_d3", "")!;
  assert.match(d3, /^Hola, te escribo para seguir con el Curso de Invierno\./);
  assert.equal(coursePostClassText(track, "post_trial_d6", "Ana"), null, "the goodbye stays as it is");
  assert.equal(coursePostClassText(track, "no_show_hoy", "Ana"), null);
  const off = courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now: at(19, 15) })!;
  assert.equal(coursePostClassText(off, "post_trial_d0", "Ana"), null, "switch off: the regular copy");
  assert.equal(coursePostClassText(null, "post_trial_d0", "Ana"), null);
});

test("<curso> lines for each phase (printed for review)", () => {
  const before = courseContextLines(trackAt(at(10, 10)));
  const after = courseContextLines(trackAt(at(20, 10)));
  console.log(["", "── <curso> hasta el 19 ──", ...before, "── <curso> 20–21 dic ──", ...after, "── course_next_day (día gratis) ──", courseNextDayText(COURSE, "Ana", 96, at(10, 8), true), ""].join("\n"));
  assert.ok(before.length > 3 && after.length > 3);
});
