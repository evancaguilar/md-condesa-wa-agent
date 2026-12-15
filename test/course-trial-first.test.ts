// Curso de Invierno — "trial first" (Evan, 2026-12-11: "only include price if
// they explicitly ask. otherwise the goal is free trial class").
//
// While the free day is bookable (phase `free_day`, through Saturday Dec 19),
// a course lead with no free day booked / taken is invited to a FREE regular
// class once the age is known; prices (with the page) only when the parent
// asks. kv switch `course_trial_first` (missing = on, "0" = off; needs the free
// day on). Every other case keeps the free-day behavior (test/course-free-day.test.ts).
//
//  1. config, switch, copy checks;
//  2. the track and the mode (switch off, first_hour, booked, no freeDay ⇒ off);
//  3. <curso> wording: trial first vs switch off vs first_hour vs booked;
//  4. the price-asked helper and the pure backstop;
//  5. the backstop wired in the brain (fake fetch): one rewrite, or untouched;
//  6. follow-ups: same-day / next-day text selection, the new stop, no price template;
//  7. end to end (SQLite): the kv switch reaches the cron;
//  8. printed for review.
// Neutral fixtures; fake CDMX clocks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  COURSE_KINDS,
  COURSE_TRIAL_FIRST_KEY,
  courseContextLines,
  courseCopyProblems,
  courseFollowupPlan,
  courseForCampaign,
  courseFreeDayLines,
  courseFreeDayOffered,
  courseNextDayText,
  courseNextDayTrialFirstText,
  coursePriceBackstop,
  coursePriceRetryInstruction,
  courseSameDayText,
  courseSameDayTrialFirstText,
  courseSendDecision,
  courseTemplateChoice,
  courseTrack,
  courseTrialFirstLines,
  courseTrialFirstMode,
  isCourseCopy,
  leadAskedCoursePrice,
  leadWantsToEnrol,
  pricesInText,
  spanishDateLabel,
  type CourseKind,
  type CourseMessage,
  type CourseTrack,
} from "../src/services/course.js";
import type { CourseConfig } from "../src/client-config.js";
import { courseLines } from "../src/brain/prompt.js";
import { createBrain } from "../src/brain/claude.js";
import { claimsCheckNote, type ClaimsCheckEvent } from "../src/brain/schedule-claims.js";
import { COURSE_STOP_LABEL } from "../src/cron/followup-gate.js";
import { armNudges, hasPendingApproval, loadFollowupState } from "../src/cron/nudges.js";
import { processCourseFollowup } from "../src/cron/course-followups.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { AirtablePort, Contact, ConvoContext, Env, StoredMessage } from "../src/types.js";

const PHONE = "5215500000089";
const CAMPAIGN = "Guerreros de Invierno";
const COURSE = courseForCampaign(CAMPAIGN)!;
const PAGE = "https://mdcondesa.com/curso-de-invierno/?utm_source=whatsapp&utm_medium=bot&utm_campaign=curso-invierno-2026";
const at = (day: number, h: number, m = 0, month = 12, year = 2026) => cdmxToEpoch(year, month, day, h, m, 0);
const lead = (body: string, ts: number): CourseMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): CourseMessage => ({ direction: "out_bot", body, ts });
const PREFILL = "Hola, quiero información del curso de invierno";
const ASK_AGE = "Hola, gracias por escribirnos. Nuestro Curso de Invierno es del 21 de diciembre al 6 de enero, de lunes a miércoles. Qué edad tiene tu hijo o hija?";
const PRICE_REPLY = `Para 8 años entra al grupo de 6 a 12. El curso completo de 9 am a 2 pm cuesta $7,970, o $4,970 con pronto pago hasta el 15 de diciembre. Aquí está todo: ${PAGE}`;
const APPROVED_SAME_DAY =
  "Hola Ana, por si les ayuda a decidir: antes de inscribirse al Curso de Invierno, tu peque puede venir un día gratis a una de nuestras clases regulares para conocer la academia, hasta el sábado 19 de diciembre. Si le gusta, ese mismo día pueden apartar su lugar. Te paso los horarios?";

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

function trackAt(now: number, over: { freeDayOn?: boolean; trialFirstOn?: boolean; freeDayUsed?: boolean } = {}): CourseTrack {
  return courseTrack({
    contact: contact(),
    campaignName: CAMPAIGN,
    recent: [],
    now,
    freeDayOn: over.freeDayOn ?? true,
    trialFirstOn: over.trialFirstOn ?? true,
    ...(over.freeDayUsed ? { freeDayUsed: true } : {}),
  })!;
}

// ---- 1. config, switch, copy ---------------------------------------------------------

test("config: the switch is registered; the trial-first copy passes the checks, has no price, names the last free day", () => {
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === COURSE_TRIAL_FIRST_KEY && s.key === "course_trial_first"));
  assert.deepEqual(courseCopyProblems(COURSE), []);
  const last = spanishDateLabel(COURSE.freeDay!.lastDay);
  for (const k of ["sameDayTrialFirst", "nextDayTrialFirst"] as const) {
    const t = COURSE.copy[k]!;
    assert.ok(t, k);
    assert.deepEqual(pricesInText(t), [], `${k}: no prices`);
    assert.doesNotMatch(t, /\$|precio|adult|¡|—/i, k);
    assert.ok(t.includes(`hasta el ${last}`), `${k} names ${last}`);
  }
  // Same day = Evan's approved wording, word for word.
  assert.equal(courseSameDayTrialFirstText(COURSE, "Ana"), APPROVED_SAME_DAY);
  assert.doesNotMatch(APPROVED_SAME_DAY, /https?:\/\//);
  const next = courseNextDayTrialFirstText(COURSE, "Ana")!;
  assert.ok(next.includes(PAGE), "the day-after text carries the page");
  assert.match(next, /fotos, videos, fechas/);
  assert.match(next, /día gratis a una de nuestras clases regulares/);
  // Both read as our own follow-ups (the drip's chat readers skip them).
  assert.equal(isCourseCopy(courseSameDayTrialFirstText(COURSE, "")), true);
  assert.equal(isCourseCopy(next), true);
  assert.equal(isCourseCopy(courseNextDayTrialFirstText(COURSE, "")), true);
});

// ---- 2. the track and the mode ---------------------------------------------------------

test("mode: only with both switches on, in the free_day phase, with no free day booked / taken", () => {
  assert.equal(courseTrialFirstMode(trackAt(at(10, 10))), true);
  assert.equal(courseTrialFirstMode(trackAt(at(19, 23, 59))), true, "the last free day itself (CDMX)");
  assert.equal(courseTrialFirstMode(trackAt(at(20, 0, 0))), false, "first_hour phase");
  assert.equal(courseTrialFirstMode(trackAt(at(22, 10))), false, "after both phases");
  assert.equal(courseTrialFirstMode(trackAt(at(10, 10), { trialFirstOn: false })), false, "switch off");
  assert.equal(courseTrialFirstMode(trackAt(at(10, 10), { freeDayOn: false })), false, "free day off: no effect");
  assert.equal(courseTrialFirstMode(trackAt(at(10, 10), { freeDayUsed: true })), false, "free day booked / taken");
  const { freeDay: _f, ...noFreeDay } = COURSE;
  const t = courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now: at(10, 10), freeDayOn: true, trialFirstOn: true, courses: [noFreeDay as CourseConfig] })!;
  assert.equal(courseTrialFirstMode(t), false, "no freeDay in config");
  // Pure default: absent = off.
  assert.equal(courseTrialFirstMode(courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now: at(10, 10), freeDayOn: true })), false);
  assert.equal(courseTrialFirstMode(null), false);
});

// ---- 3. <curso> ----------------------------------------------------------------------------

function turn(nowCdmx: string, over: Partial<ConvoContext> = {}): ConvoContext {
  return {
    phone: PHONE,
    contact: contact(),
    campaign: { name: CAMPAIGN, info: "" },
    history: hist([lead(PREFILL, at(10, 10)), bot(ASK_AGE, at(10, 10, 1)), lead("Tiene 8 años", at(10, 10, 5))]),
    nowCdmx,
    weekday: "jueves",
    windowOpen: true,
    trainingWheels: true,
    courseFreeDay: true,
    courseTrialFirst: true,
    ...over,
  };
}

test("<curso> trial first: the free regular class is the goal, real times on or before sábado 19, price only when asked", () => {
  const block = courseLines(turn("2026-12-10T10:00")).join("\n");
  assert.match(block, /La meta de este chat es que el niño o la niña venga GRATIS a una clase regular de la academia/);
  assert.match(block, /Si no sabes la edad del niño o la niña, pregúntala/);
  assert.match(block, /ofrece las 2 o 3 clases reales más próximas para su edad del horario regular, de la más cercana a la más lejana, todas a más tardar el sábado 19 de diciembre/);
  assert.match(block, /book_trial/);
  assert.match(block, /NO des precios ni mandes la página del curso/);
  assert.match(block, /Da precios SOLO si el papá o la mamá los pide/);
  assert.match(block, /manda la página del curso y cierra invitándolo igual a la clase gratis/);
  assert.match(block, /precio de pronto pago es hasta el martes 15 de diciembre/);
  assert.match(block, /no le pidas que venga antes a la clase gratis/);
  assert.match(block, /Baby Fight Club/);
  assert.match(block, /no preguntes dónde vive/);
  assert.match(block, /No ofrezcas clases de adultos/);
  assert.match(block, /Hermanos: cuando des precios/);
  assert.match(block, /Cierre: cuando quiera inscribirse, apartar o pagar, mándale la página/);
  assert.ok(block.includes(PAGE));
  // The prior free-day mode's lines never appear in trial first.
  assert.doesNotMatch(block, /Primero el curso/);
  assert.doesNotMatch(block, /nunca menciones un día gratis/i);
  assert.doesNotMatch(block, /antes de haberle dado los precios/);
  assert.doesNotMatch(block, /solo si duda o lo pide/);
  assert.doesNotMatch(block, /la primera vez que le des precios/);
  // After the early-price deadline the line about it is gone.
  assert.doesNotMatch(courseLines(turn("2026-12-16T10:00")).join("\n"), /pronto pago es hasta/);
});

test("<curso> switch off: exactly the free-day block of today", () => {
  const off = courseLines(turn("2026-12-10T10:00", { courseTrialFirst: false })).join("\n");
  assert.match(off, /Primero el curso, siempre/);
  assert.match(off, /solo si duda o lo pide/);
  assert.doesNotMatch(off, /La meta de este chat/);
  const absent = courseLines({ ...turn("2026-12-10T10:00"), courseTrialFirst: undefined }).join("\n");
  assert.equal(absent, off);
  // The same lines the free-day module renders for that track.
  assert.ok(off.includes(courseFreeDayLines(trackAt(at(10, 10), { trialFirstOn: false })).join("\n")));
  // Free day off: the trial-first switch has no effect (the pre-free-day block).
  const noFree = courseLines(turn("2026-12-10T10:00", { courseFreeDay: false })).join("\n");
  assert.match(noFree, /NO ofrezcas clase de prueba, día gratis ni clases de adultos/);
});

test("<curso> first_hour phase and a booked free day: unchanged (trial first is off for them)", () => {
  const firstHour = courseLines(turn("2026-12-20T10:00")).join("\n");
  assert.equal(firstHour, courseLines(turn("2026-12-20T10:00", { courseTrialFirst: false })).join("\n"));
  assert.match(firstHour, /la primera hora del curso es gratis/);
  assert.doesNotMatch(firstHour, /La meta de este chat/);
  const booked = { recordedBooking: { ts: at(9, 10), trialDate: "2026-12-12", trialTime: "11:00" } };
  const b = courseLines(turn("2026-12-10T10:00", booked)).join("\n");
  assert.equal(b, courseLines(turn("2026-12-10T10:00", { ...booked, courseTrialFirst: false })).join("\n"));
  assert.match(b, /ya tiene agendado \(o ya tomó\) su día gratis: no le ofrezcas otro/);
  const attended = courseLines(turn("2026-12-10T10:00", { offer: { stage: { stage: "attended" }, promos: [], promoLines: true, stageLine: true } } as Partial<ConvoContext>)).join("\n");
  assert.doesNotMatch(attended, /La meta de este chat/);
});

// ---- 4. the price-asked helper and the pure backstop ----------------------------------------

const ASKS = [
  "Costo",
  "Costos ubicación",
  "Cuál es el precio",
  "¿Cuánto cuesta?",
  "cuanto sale el curso",
  "Cuánto es?",
  "Qué inversión es?",
  "Precios porfa",
  "Formas de pago?",
  "Hay meses sin intereses?",
  "How much is it?",
  "What's the price?",
  "Me pasas costos y horarios",
  "Tienen algún descuento?",
];
const NOT_ASKS = [
  "8 años",
  "Dónde están",
  "Tiene 7 años y su hermana 5",
  "Qué horario tiene?",
  "Cuánto dura el curso?",
  "Cuánto tiempo es cada día?",
  "Ok gracias",
  "Lo voy a pensar",
  "Hola, quiero información del curso de invierno",
  "Qué días son?",
];
for (const m of ASKS) test(`price asked: «${m}»`, () => assert.equal(leadAskedCoursePrice([lead(m, 1)]), true));
for (const m of NOT_ASKS) test(`not a price ask: «${m}»`, () => assert.equal(leadAskedCoursePrice([lead(m, 1)]), false));

test("price asked: only the lead's own messages count; enrol intent is read apart", () => {
  assert.equal(leadAskedCoursePrice([bot("El precio es $4,970", 1), lead("Ok", 2)]), false);
  assert.equal(leadWantsToEnrol([lead("Quiero apartarle su lugar", 1)]), true);
  assert.equal(leadWantsToEnrol([lead("Cómo lo inscribo?", 1)]), true);
  assert.equal(leadWantsToEnrol([lead("Tiene 8 años", 1)]), false);
});

test("backstop (pure): a course price nobody asked for is caught; asked, enrol, switch off, first_hour, booked ⇒ untouched", () => {
  const reply = "A los 8 años entra al grupo de 6 a 12. El curso completo cuesta $7,970, o $4,970 con pronto pago.";
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05"), reply), [7970, 4970]);
  // No course price in the text: nothing.
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05"), "Puede venir gratis el sábado 12 a las 11 am. ¿Les queda?"), []);
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05"), "La inscripción regular es $999."), [], "not a course price");
  const asked = hist([lead(PREFILL, at(10, 10)), bot(ASK_AGE, at(10, 10, 1)), lead("8 años, cuánto cuesta?", at(10, 10, 5))]);
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05", { history: asked }), reply), []);
  const enrol = hist([lead(PREFILL, at(10, 10)), bot(ASK_AGE, at(10, 10, 1)), lead("Tiene 8, quiero inscribirlo", at(10, 10, 5))]);
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05", { history: enrol }), reply), []);
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05", { courseTrialFirst: false }), reply), []);
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05", { courseFreeDay: false }), reply), []);
  assert.deepEqual(coursePriceBackstop(turn("2026-12-20T10:05"), reply), [], "first_hour phase");
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05", { recordedBooking: { ts: 1, trialDate: "2026-12-12", trialTime: "11:00" } }), reply), []);
  assert.deepEqual(coursePriceBackstop(turn("2026-12-10T10:05", { campaign: { name: "Kids", info: "" } }), reply), [], "not a course lead");
});

test("backstop: the retry instruction names the last free day and asks for no prices", () => {
  const es = coursePriceRetryInstruction("es", "El curso cuesta $7,970", COURSE);
  assert.match(es, /^<revision_precio>/);
  assert.match(es, /SIN ningún precio ni cantidad en pesos/);
  assert.match(es, /GRATIS a una clase regular de su edad/);
  assert.match(es, /a más tardar el sábado 19 de diciembre/);
  assert.match(es, /<\/revision_precio>$/);
  assert.match(coursePriceRetryInstruction("en", "x", COURSE), /WITHOUT any price/);
});

// ---- 5. the backstop in the brain (fake fetch) -------------------------------------------------

const PRICED = "Perfecto, a los 8 años entra al grupo de 6 a 12. El curso completo de 9 am a 2 pm cuesta $7,970, o $4,970 con pronto pago. ¿Te paso la página?";
const INVITE = "Perfecto, a los 8 años entraría al grupo de 6 a 12 del curso. Antes de inscribirse puede venir gratis a conocer la academia: ¿le queda el sábado 12 a las 11 am en Jiu-Jitsu Kids?";

function sendTU(message: string) {
  return { type: "tool_use", id: `s${Math.random()}`, name: "send_reply", input: { message, language: "es", sureness: 90, awaiting_reply: true } };
}
const brainSend = (m: string) => ({ stop_reason: "tool_use", usage: { input_tokens: 100, output_tokens: 50 }, content: [sendTU(m)] });
const NO_CLAIMS = { stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: '{"claims":[]}' }] };

function harness(brain: unknown[]) {
  let bi = 0;
  const bodies: { model: string; messages: { content: unknown }[] }[] = [];
  const fetchImpl = (async (_u: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}");
    bodies.push(body);
    const step = /haiku/.test(body.model) ? NO_CLAIMS : brain[Math.min(bi++, brain.length - 1)];
    return { ok: true, status: 200, json: async () => step, text: async () => JSON.stringify(step) } as unknown as Response;
  }) as unknown as typeof fetch;
  const events: ClaimsCheckEvent[] = [];
  const airtable: AirtablePort = { bookTrial: async () => "recX" };
  const b = createBrain({
    apiKey: "k",
    kb: "KB",
    airtable,
    accrueUsage: async () => {},
    fetchImpl,
    onClaimsCheck: async (ev) => void events.push(ev),
    claimsCheckSwitches: async () => ({ claims: true, constraints: true }),
  });
  return { brain: b, events, brainCalls: () => bi, bodies };
}
const brainTurn = (over: Partial<ConvoContext> = {}) => turn("2026-12-10T10:06", over);

test("brain: an unasked course price → ONE rewrite with the instruction; the clean rewrite goes out; logged", async () => {
  const h = harness([brainSend(PRICED), brainSend(INVITE)]);
  const r = await h.brain.respond(brainTurn());
  assert.equal(h.brainCalls(), 2);
  assert.ok(r.action === "send" || r.action === "draft");
  if (r.action === "send" || r.action === "draft") assert.equal(r.message, INVITE);
  assert.deepEqual(h.events.map((e) => e.ending), ["price_fixed"]);
  assert.match(h.events[0]!.issues[0]!, /\$7,970, \$4,970/);
  assert.match(claimsCheckNote(h.events[0]!), /^💲 Curso: precio sin que lo pidieran/);
  const brainBodies = h.bodies.filter((b) => !/haiku/.test(b.model));
  const last = String(brainBodies[1]!.messages[brainBodies[1]!.messages.length - 1]!.content);
  assert.match(last, /<revision_precio>[\s\S]*<\/revision_precio>\s*$/);
});

test("brain: the rewrite still states a price → the ORIGINAL goes out as it is (not parked), logged", async () => {
  const h = harness([brainSend(PRICED), brainSend("Claro: el curso completo queda en $4,970 con pronto pago.")]);
  const r = await h.brain.respond(brainTurn());
  assert.equal(h.brainCalls(), 2);
  assert.equal(r.action, "send");
  if (r.action === "send") assert.equal(r.message, PRICED);
  assert.deepEqual(h.events.map((e) => e.ending), ["price_kept"]);
});

test("brain: price asked / switch off / first_hour ⇒ untouched (one brain call)", async () => {
  const asked = hist([lead(PREFILL, at(10, 10)), bot(ASK_AGE, at(10, 10, 1)), lead("Tiene 8 años. ¿Cuánto cuesta?", at(10, 10, 5))]);
  for (const over of [{ history: asked }, { courseTrialFirst: false }, { courseFreeDay: false }] as Partial<ConvoContext>[]) {
    const h = harness([brainSend(PRICED), brainSend(INVITE)]);
    const r = await h.brain.respond(brainTurn(over));
    assert.equal(h.brainCalls(), 1, JSON.stringify(Object.keys(over)));
    if (r.action === "send" || r.action === "draft") assert.equal(r.message, PRICED);
    assert.ok(!h.events.some((e) => e.ending.startsWith("price_")));
  }
  const h = harness([brainSend(PRICED), brainSend(INVITE)]);
  await h.brain.respond(turn("2026-12-20T10:06"));
  assert.equal(h.brainCalls(), 1, "first_hour phase");
});

// ---- 6. follow-ups ------------------------------------------------------------------------------

const decide = (kind: CourseKind, track: CourseTrack, recent: CourseMessage[], now: number, over: { deferred?: boolean; lastCourseSendTs?: number | null; bookingLive?: boolean } = {}) =>
  courseSendDecision({
    kind,
    track,
    name: "Ana",
    recent,
    now,
    deferred: over.deferred ?? false,
    lastCourseSendTs: over.lastCourseSendTs ?? null,
    lastInbound: now - 3 * 3600,
    ...(over.bookingLive !== undefined ? { bookingLive: over.bookingLive } : {}),
  });

test("same day (trial first): the free-class invitation even after prices / the page; stops once we offered the free day", () => {
  const now = at(10, 12);
  const tf = trackAt(now);
  const invite = { act: "send", text: APPROVED_SAME_DAY };
  assert.deepEqual(decide("course_same_day", tf, [lead(PREFILL, at(10, 9)), bot(ASK_AGE, at(10, 9, 1))], now), invite);
  // The page (and prices) were already sent: the invitation still goes (not `link_sent`).
  assert.deepEqual(decide("course_same_day", tf, [lead(PREFILL, at(10, 9)), bot(PRICE_REPLY, at(10, 9, 1))], now), invite);
  // The course's bonus month is not a free-day offer.
  assert.deepEqual(decide("course_same_day", tf, [bot("Con el curso completo te llevas un mes de clases gratis.", at(10, 9, 1))], now), invite);
  // We (bot or staff) already offered it: stop, labelled.
  for (const offer of [
    bot("Puede venir un día gratis a su clase regular. ¿Qué día les queda?", at(10, 9, 1)),
    { direction: "out_human", body: "Si quieren, lo traen a una clase de prueba sin costo.", ts: at(10, 9, 2) },
    bot(APPROVED_SAME_DAY, at(10, 9, 3)),
  ] as CourseMessage[]) {
    assert.deepEqual(decide("course_same_day", tf, [lead(PREFILL, at(10, 9)), offer], now), { act: "stop", reason: "free_day_offered" });
  }
  assert.equal(courseFreeDayOffered([lead("¿Tienen clase de prueba gratis?", 1)]), false, "the lead's own words do not count");
  assert.ok(COURSE_STOP_LABEL.course_free_day_offered);
  // Existing stops still apply.
  assert.deepEqual(decide("course_same_day", tf, [], now, { deferred: true }), { act: "stop", reason: "deferred" });
  assert.deepEqual(decide("course_same_day", tf, [], now, { lastCourseSendTs: now - 3600 }), { act: "stop", reason: "too_soon" });
  assert.deepEqual(decide("course_same_day", trackAt(now, { freeDayUsed: true }), [], now, { bookingLive: true }), { act: "stop", reason: "free_day_booked" });
  assert.deepEqual(decide("course_same_day", null as unknown as CourseTrack, [], now), { act: "stop", reason: "off_track" });
});

test("same day: switch off / first_hour / free day taken ⇒ today's behavior (page text, `link_sent`)", () => {
  const recentNoPage = [lead(PREFILL, at(10, 9)), bot(ASK_AGE, at(10, 9, 1))];
  const recentPage = [lead(PREFILL, at(10, 9)), bot(PRICE_REPLY, at(10, 9, 1))];
  for (const [track, now] of [
    [trackAt(at(10, 12), { trialFirstOn: false }), at(10, 12)],
    [trackAt(at(20, 12)), at(20, 12)],
    [trackAt(at(10, 12), { freeDayUsed: true }), at(10, 12)],
  ] as [CourseTrack, number][]) {
    assert.deepEqual(decide("course_same_day", track, recentNoPage, now), { act: "send", text: courseSameDayText(COURSE, "Ana", 96)! });
    assert.deepEqual(decide("course_same_day", track, recentPage, now), { act: "stop", reason: "link_sent" });
  }
});

test("next day (trial first): the page when not sent; else the invitation; else stop — never two near-identical messages", () => {
  const now = at(11, 8);
  const tf = trackAt(now);
  const page = courseNextDayTrialFirstText(COURSE, "Ana")!;
  assert.deepEqual(decide("course_next_day", tf, [lead(PREFILL, at(10, 10)), bot(ASK_AGE, at(10, 10, 1))], now), { act: "send", text: page });
  // Offer already made, no page yet: the page still goes (it is a different message).
  assert.deepEqual(decide("course_next_day", tf, [bot(APPROVED_SAME_DAY, at(10, 12))], now), { act: "send", text: page });
  // Page already sent, no free-day offer from us: the invitation.
  assert.deepEqual(decide("course_next_day", tf, [lead(PREFILL, at(10, 10)), bot(PRICE_REPLY, at(10, 10, 1))], now), { act: "send", text: APPROVED_SAME_DAY });
  // Page sent and the free day offered: stop, labelled.
  assert.deepEqual(
    decide("course_next_day", tf, [bot(PRICE_REPLY, at(10, 10, 1)), bot(APPROVED_SAME_DAY, at(10, 12))], now),
    { act: "stop", reason: "free_day_offered" },
  );
  for (const t of [page, APPROVED_SAME_DAY]) assert.deepEqual(pricesInText(t), []);
  // Switch off: today's next-day copy.
  const off = trackAt(now, { trialFirstOn: false });
  assert.deepEqual(decide("course_next_day", off, [bot(PRICE_REPLY, at(10, 10, 1))], now), { act: "send", text: courseNextDayText(COURSE, "Ana", 96, now, true) });
  assert.deepEqual(decide("course_next_day", off, [bot(ASK_AGE, at(10, 10, 1))], now), { act: "send", text: courseNextDayText(COURSE, "Ana", 96, now) });
  // Dated steps unchanged (the early-price reminder states prices: that is intended).
  assert.match((decide("course_early_price", tf, [], at(14, 11)) as { text: string }).text, /\$4,970/);
  assert.equal(decide("course_last_call", tf, [], at(18, 11)).act, "send");
});

test("closed window: trial first never turns the day-after step into the price template; other steps unchanged", () => {
  const base = { course: COURSE, now: at(11, 10), sentTemplates: [] as string[] };
  assert.deepEqual(courseTemplateChoice({ ...base, kind: "course_next_day", trialFirst: true }), { none: "free_form_only" });
  assert.deepEqual(courseTemplateChoice({ ...base, kind: "course_next_day" }), { key: "info", name: "curso_invierno_info_es" });
  assert.equal("key" in courseTemplateChoice({ ...base, kind: "course_early_price", trialFirst: true }), true);
  assert.equal("key" in courseTemplateChoice({ ...base, kind: "course_last_call", trialFirst: true }), true);
});

test("plan: the same kinds are armed as before (trial first changes the texts, not the schedule)", () => {
  const plan = courseFollowupPlan({ course: COURSE, lastInbound: at(10, 10), now: at(10, 10, 1), deferred: false, sent: [], phone: PHONE });
  assert.deepEqual(plan.map((r) => r.kind), [...COURSE_KINDS]);
});

// ---- 7. end to end (SQLite): the kv switch reaches the cron ------------------------------------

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
    raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`).run(`t${++seq}`, PHONE, m.direction, m.body, m.ts);
    if (m.direction === "in") raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(m.ts, PHONE);
  };
  const rows = () =>
    (raw.prepare(`SELECT kind FROM followups WHERE phone = ? AND status = 'scheduled' ORDER BY due_at, id`).all(PHONE) as { kind: string }[]).map((r) => r.kind);
  return { raw, env, say, rows };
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

test("end to end — kv missing: same day sends the invitation after a price reply; kv \"0\": today's `link_sent` stop", async () => {
  for (const [kv, expect] of [
    [null, "invite"],
    ["0", "link_sent"],
  ] as const) {
    const s = setup();
    if (kv !== null) s.raw.prepare(`INSERT INTO kv(key, value) VALUES('course_trial_first', ?)`).run(kv);
    s.say(lead(PREFILL, at(10, 10)));
    s.say(lead("Tiene 8 años, cuánto cuesta?", at(10, 10, 2)));
    s.say(bot(PRICE_REPLY, at(10, 10, 3)));
    await withClock(at(10, 10, 3), () => armNudges(s.env, PHONE));
    assert.deepEqual(s.rows(), [...COURSE_KINDS], "same kinds armed either way");
    const sent: string[] = [];
    const stops: string[] = [];
    const out = await withClock(at(10, 12, 2), () => processCourseFollowup(s.env, PHONE, "course_same_day", deps(sent, stops)));
    if (expect === "invite") {
      assert.equal(out, "sent");
      assert.equal(sent[0], APPROVED_SAME_DAY);
    } else {
      assert.equal(out, "cancelled");
      assert.deepEqual(stops, ["course_link_sent"]);
    }
  }
});

// ---- 8. printed for review ---------------------------------------------------------------------

test("trial-first <curso> lines and follow-up texts (printed for review)", () => {
  const lines = courseTrialFirstLines(trackAt(at(10, 10)), at(10, 10));
  assert.deepEqual(courseContextLines(trackAt(at(10, 10)), at(10, 10)), lines);
  console.log(
    [
      "",
      "── <curso> trial first (hasta el 19) ──",
      ...lines,
      "── course_same_day (trial first) ──",
      courseSameDayTrialFirstText(COURSE, "Ana"),
      "── course_next_day (trial first, sin página) ──",
      courseNextDayTrialFirstText(COURSE, "Ana"),
      "── reintento (precio sin pedirlo) ──",
      coursePriceRetryInstruction("es", PRICED, COURSE),
      "",
    ].join("\n"),
  );
  assert.ok(lines.length > 8);
});
