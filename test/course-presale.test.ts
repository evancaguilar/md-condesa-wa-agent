// Curso de Invierno — presale of the last weekend (Evan, 2026-12-19: the bot
// offered a course lead a free regular class on Monday Dec 21, the day the
// course starts).
//
// From `presale.from` (Sat Dec 19) a course lead gets no free class of any
// kind. Through `presale.until` (Sun Dec 20): 20% off the regular price,
// "quedan 5 lugares", the first-day guarantee. From Monday Dec 21: the regular
// price. kv switch `course_presale` (missing = on, "0" = off: the free-day /
// trial-first behavior of test/course-free-day.test.ts and course-trial-first.test.ts).
// Neutral fixtures; fake CDMX clocks.
//
// Same day, afternoon (Evan): one exception, config `presale.freeTrialDay`.
// Until Monday Dec 21 at 9:00 a parent who ASKS to try first may bring the
// child that Monday for a free trial day of the course, only if a place is
// left (a person confirms, nothing is booked); enrolling after it is the
// regular price. The bot never offers it on its own.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  COURSE_PRESALE_KEY,
  courseContextLines,
  courseCopyProblems,
  courseForCampaign,
  courseFreeTrialSlotNeutral,
  coursePlaceConditionNeutral,
  coursePresaleFreeTrialDay,
  coursePresaleFreeTrialLine,
  coursePresalePhase,
  coursePresalePrices,
  coursePresaleText,
  presaleSeatsLeft,
  seatsPhrase,
  courseSendDecision,
  courseTrack,
  courseTrialFirstMode,
  freeDayBookingError,
  isCourseSessionClaim,
  pricesInText,
  type CourseKind,
  type CourseMessage,
} from "../src/services/course.js";
import type { CourseConfig } from "../src/client-config.js";
import { courseLines } from "../src/brain/prompt.js";
import { factGuardIssues, guardTrace, sendResult } from "../src/brain/claude.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Contact, ConvoContext, StoredMessage } from "../src/types.js";
import type { ClassClaim } from "../src/brain/schedule-claims.js";

const CAMPAIGN = "Guerreros de Invierno";
const COURSE = courseForCampaign(CAMPAIGN)!;
const at = (day: number, h: number, m = 0) => cdmxToEpoch(2026, 12, day, h, m, 0);
const contact = () => ({ qualification: null }) as Pick<Contact, "qualification">;
const lead = (body: string, ts: number): CourseMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): CourseMessage => ({ direction: "out", body, ts });
const KIDS = [lead("Hola! Quiero info del Curso de Invierno GUERRERO", at(19, 10)), lead("Mi hijo tiene 8 años", at(19, 10, 2))];
const trackAt = (now: number, extra: { presaleOn?: boolean; freeDayUsed?: boolean; recent?: CourseMessage[] } = {}) =>
  courseTrack({
    contact: contact(),
    campaignName: CAMPAIGN,
    recent: extra.recent ?? KIDS,
    now,
    freeDayOn: true,
    trialFirstOn: true,
    presaleOn: extra.presaleOn ?? true,
    ...(extra.freeDayUsed ? { freeDayUsed: true } : {}),
  });

test("config: presale prices are the regular ones minus 20%, listed in prices, and the copy matches", () => {
  const p = COURSE.presale!;
  assert.deepEqual([p.from, p.until, p.pct, p.seatsLeft], ["2026-12-19", "2026-12-20", 20, 5]);
  assert.deepEqual(coursePresalePrices(COURSE), [6376, 4376, 2376, 1576, 920, 640]);
  for (const n of coursePresalePrices(COURSE)) assert.ok(COURSE.prices.includes(n), `${n} in prices`);
  for (const k of ["full", "week", "day"] as const) {
    assert.ok(COURSE.prices.includes(p.regular[k].long) && COURSE.prices.includes(p.regular[k].short));
  }
  assert.deepEqual(courseCopyProblems(COURSE), []);
  const text = coursePresaleText(COURSE, "Ana")!;
  assert.match(text, /^Hola Ana, /);
  assert.match(text, new RegExp(`quedan ${p.seatsLeft} lugares`));
  assert.match(text, new RegExp(`${p.pct}% menos`));
  assert.deepEqual(pricesInText(text), [6376, 4376]);
  assert.doesNotMatch(text, /gratis|prueba/i);
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === COURSE_PRESALE_KEY));
});

test("phase: nothing before Saturday Dec 19, live through Sunday Dec 20, over from Monday Dec 21", () => {
  assert.equal(coursePresalePhase(COURSE, at(18, 23, 59)), null);
  assert.equal(coursePresalePhase(COURSE, at(19, 0)), "live");
  assert.equal(coursePresalePhase(COURSE, at(20, 23, 59)), "live");
  assert.equal(coursePresalePhase(COURSE, at(21, 0)), "over");
  const { presale: _drop, ...noPresale } = COURSE;
  assert.equal(coursePresalePhase(noPresale as CourseConfig, at(19, 12)), null);
});

test("track: the presale replaces the free day and trial first; switch off or before the start = as before", () => {
  const live = trackAt(at(19, 12))!;
  assert.equal(live.presale, "live");
  assert.equal(live.freeDay, undefined);
  assert.equal(courseTrialFirstMode(live), false);
  // Sunday would be the «first hour free» phase: not with the presale.
  assert.equal(trackAt(at(20, 12))!.freeDay, undefined);
  assert.equal(trackAt(at(21, 8))!.presale, "over");
  assert.equal(trackAt(at(21, 8))!.freeDay, undefined);
  // Switch off: today's behavior.
  const off = trackAt(at(19, 12), { presaleOn: false })!;
  assert.equal(off.presale, undefined);
  assert.equal(off.freeDay, "free_day");
  assert.equal(courseTrialFirstMode(off), true);
  assert.equal(trackAt(at(20, 12), { presaleOn: false })!.freeDay, "first_hour");
  // Before the presale starts: untouched.
  assert.equal(trackAt(at(18, 12))!.presale, undefined);
  // A trial ask keeps the lead on the course track (answered with the guarantee).
  const asked = trackAt(at(19, 12), { recent: [...KIDS, lead("Puede ir a una clase de prueba?", at(19, 11))] });
  assert.equal(asked?.presale, "live");
});

test("<curso> live: no free class, presale and regular prices, 5 places, the guarantee; the page or a person closes", () => {
  // The page not charging the presale price: a person sends the payment link.
  const byHand = { ...COURSE, presale: { ...COURSE.presale!, payOnline: false } };
  const block = courseContextLines({ ...trackAt(at(19, 12))!, course: byHand }, at(19, 12)).join("\n");
  assert.match(block, /^<curso>/);
  assert.match(block, /NO ofrezcas clase de prueba, clase gratis, día gratis ni primera hora gratis, y no llames book_trial/);
  assert.match(block, /Preventa, hasta el domingo 20 de diciembre: 20% menos que el precio normal/);
  assert.match(block, /curso completo \$6,376 o \$4,376; una semana \$2,376 o \$1,576; un día \$920 o \$640/);
  assert.match(block, /Precio normal: curso completo \$7,970 o \$5,470/);
  assert.match(block, /Desde el lunes 21 de diciembre se paga el precio normal/);
  assert.match(block, /Lugares: quedan 5 lugares\. Dilo una sola vez/);
  assert.match(block, /Garantía del primer día: .*le devolvemos el 100%/);
  assert.match(block, /una persona del equipo le escribe en unos minutos con la liga de pago/);
  assert.match(block, /escalation_reason "preventa Curso de Invierno"/);
  assert.match(block, /La página muestra el precio normal/);
  // Every price in the block is one the config lists; none is the ended early price.
  const early = [4970, 3470, 2250, 1550, 950, 650];
  for (const n of pricesInText(block)) {
    assert.ok(COURSE.prices.includes(n), `${n} listed`);
    assert.ok(!early.includes(n), `${n} is an early price`);
  }
  assert.doesNotMatch(block, /a más tardar el sábado 19|Agéndala con book_trial|primera hora del curso es gratis/);
  // As shipped: the page charges the presale price itself, so the page is the close.
  assert.equal(COURSE.presale!.payOnline, true);
  const paidOnline = courseContextLines(trackAt(at(19, 12))!, at(19, 12)).join("\n");
  assert.match(paidOnline, /mdcondesa\.com\/curso-de-invierno\//);
  assert.match(paidOnline, /ahí puede apartar y pagar en línea con el precio de preventa/);
  assert.doesNotMatch(paidOnline, /liga de pago/);
});

test("<curso> through the brain context: the switch decides (absent = off)", () => {
  const ctx = {
    contact: contact() as Contact,
    campaign: { name: CAMPAIGN } as never,
    history: KIDS as never,
    nowCdmx: "2026-12-19T12:00",
    courseGate: true,
    coursePaid: [],
    courseFreeDay: true,
    courseTrialFirst: true,
  };
  assert.match(courseLines({ ...ctx, coursePresale: true }).join("\n"), /Preventa, hasta el domingo 20 de diciembre/);
  const off = courseLines(ctx).join("\n");
  assert.doesNotMatch(off, /Preventa/);
  assert.match(off, /venga GRATIS a una clase regular/);
});

test("<curso> over (Monday on): still no free class, regular price, no presale price", () => {
  const block = courseContextLines(trackAt(at(21, 8))!, at(21, 8)).join("\n");
  assert.match(block, /NO ofrezcas clase de prueba, clase gratis, día gratis ni primera hora gratis/);
  assert.match(block, /La preventa terminó el domingo 20 de diciembre: ahora aplica el precio normal \(curso completo \$7,970 o \$5,470/);
  assert.match(block, /Garantía del primer día/);
  for (const n of coursePresalePrices(COURSE)) assert.ok(!pricesInText(block).includes(n), `${n} not offered`);
  assert.doesNotMatch(block, /primera hora del curso es gratis/);
});

test("book_trial: refused for a course lead once the presale started; untouched with the switch off", () => {
  const live = freeDayBookingError(trackAt(at(19, 12)), "2026-12-21")!;
  assert.match(live, /nothing is booked with book_trial for Curso de Invierno leads/);
  assert.match(live, /presale price \(20% off, until domingo 20 de diciembre\)/);
  assert.match(live, /first-day guarantee/);
  const over = freeDayBookingError(trackAt(at(21, 8)), "2026-12-22")!;
  assert.match(over, /regular price/);
  assert.doesNotMatch(over, /first hour/);
  assert.equal(freeDayBookingError(trackAt(at(19, 12), { presaleOn: false }), "2026-12-19"), null);
});

test("follow-ups: the chat-timed steps carry the presale once; never a free-class invitation", () => {
  const text = coursePresaleText(COURSE, "Ana")!;
  const d = (kind: CourseKind, now: number, recent: CourseMessage[], lastCourseSendTs: number | null = null) =>
    courseSendDecision({ kind, track: trackAt(now, { recent }), name: "Ana", recent, now, deferred: false, lastCourseSendTs, lastInbound: now - 2 * 3600 });
  assert.deepEqual(d("course_same_day", at(19, 13), KIDS), { act: "send", text });
  assert.deepEqual(d("course_next_day", at(20, 9), KIDS), { act: "send", text });
  // Already told (bot reply, staff or the same-day step): not again.
  const told = [...KIDS, bot("Este fin de semana hay precio de preventa, 20% menos.", at(19, 11))];
  assert.deepEqual(d("course_same_day", at(19, 13), told), { act: "stop", reason: "already_said" });
  assert.deepEqual(d("course_next_day", at(20, 9), [...KIDS, bot(text, at(19, 13))], at(19, 13)), { act: "stop", reason: "already_said" });
  // Monday: the presale text never goes; the regular-price copy does.
  const monday = d("course_next_day", at(21, 9), KIDS);
  assert.equal(monday.act, "send");
  assert.doesNotMatch((monday as { text: string }).text, /preventa|gratis/i);
  // Switch off on Saturday: the trial-first invitation, as before.
  const off = courseSendDecision({
    kind: "course_same_day",
    track: trackAt(at(19, 13), { presaleOn: false }),
    name: "Ana",
    recent: KIDS,
    now: at(19, 13),
    deferred: false,
    lastCourseSendTs: null,
    lastInbound: at(19, 11),
  });
  assert.match((off as { text: string }).text, /día gratis/);
});

test("places count down with the children paid since the presale started; at zero the bot names no number", () => {
  assert.equal(presaleSeatsLeft(COURSE), 5);
  assert.equal(presaleSeatsLeft(COURSE, 2), 3);
  assert.equal(presaleSeatsLeft(COURSE, 4), 1);
  assert.equal(presaleSeatsLeft(COURSE, 5), null);
  assert.equal(presaleSeatsLeft(COURSE, 9), null);
  assert.equal(seatsPhrase(1), "queda 1 lugar");
  // The follow-up text.
  assert.match(coursePresaleText(COURSE, "", 0)!, /empieza este lunes 21 de diciembre y quedan 5 lugares\. Este fin/);
  assert.match(coursePresaleText(COURSE, "", 3)!, /y quedan 2 lugares\./);
  assert.match(coursePresaleText(COURSE, "", 4)!, /y queda 1 lugar\./);
  const none = coursePresaleText(COURSE, "", 5)!;
  assert.match(none, /empieza este lunes 21 de diciembre\. Este fin/);
  assert.doesNotMatch(none, /quedan? \d|\{/);
  // The <curso> block and the follow-up decision read the track's count.
  const track = (sold: number) => courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: KIDS, now: at(19, 12), freeDayOn: true, presaleOn: true, presaleSold: sold })!;
  assert.match(courseContextLines(track(3), at(19, 12)).join("\n"), /Lugares: quedan 2 lugares\./);
  const zero = courseContextLines(track(5), at(19, 12)).join("\n");
  assert.match(zero, /No digas cuántos lugares quedan ni que el curso está lleno/);
  assert.doesNotMatch(zero, /quedan \d|queda 1/);
  const sent = courseSendDecision({ kind: "course_same_day", track: track(3), name: "", recent: KIDS, now: at(19, 13), deferred: false, lastCourseSendTs: null, lastInbound: at(19, 11) });
  assert.match((sent as { text: string }).text, /quedan 2 lugares/);
  // Through the brain context.
  const ctx = { contact: contact() as Contact, campaign: { name: CAMPAIGN } as never, history: KIDS as never, nowCdmx: "2026-12-19T12:00", courseGate: true, coursePaid: [], coursePresale: true, coursePresaleSold: 1 };
  assert.match(courseLines(ctx).join("\n"), /Lugares: quedan 4 lugares\./);
});

// ---- the free trial day (config presale.freeTrialDay) --------------------------------

/** The shipped course without the free-trial-day key. */
const NO_KEY: CourseConfig = (() => {
  const { freeTrialDay: _drop, ...presale } = COURSE.presale!;
  return { ...COURSE, presale };
})();
const trackOf = (course: CourseConfig, now: number, extra: { presaleOn?: boolean; freeDayUsed?: boolean } = {}) =>
  courseTrack({
    contact: contact(),
    campaignName: CAMPAIGN,
    recent: KIDS,
    now,
    courses: [course],
    freeDayOn: true,
    trialFirstOn: true,
    presaleOn: extra.presaleOn ?? true,
    ...(extra.freeDayUsed ? { freeDayUsed: true } : {}),
  })!;
const blockOf = (course: CourseConfig, now: number) => courseContextLines(trackOf(course, now), now).join("\n");
const LEGACY_NO_FREE =
  /y no llames book_trial: ya no hay para el Curso de Invierno\. Si pide probar antes de decidir, o una clase de prueba o gratis, la respuesta es la garantía del primer día \(abajo\)/;

test("free trial day: until Monday Dec 21 at 9:00, in both presale phases; never without the key, the presale or the switch", () => {
  assert.deepEqual(COURSE.presale!.freeTrialDay, { date: "2026-12-21", from: "09:00" });
  // The day is a day of the course and the hour is when it starts.
  assert.ok(COURSE.sessions!.dates.includes(COURSE.presale!.freeTrialDay!.date));
  assert.ok(COURSE.sessions!.times.some((t) => t.from === COURSE.presale!.freeTrialDay!.from));
  assert.deepEqual(coursePresaleFreeTrialDay(COURSE, at(19, 12)), { date: "2026-12-21", from: "09:00" });
  assert.deepEqual(coursePresaleFreeTrialDay(COURSE, at(21, 8, 59)), { date: "2026-12-21", from: "09:00" });
  assert.equal(coursePresaleFreeTrialDay(COURSE, at(21, 9)), null);
  assert.equal(coursePresaleFreeTrialDay(COURSE, at(22, 12)), null);
  assert.equal(coursePresaleFreeTrialDay(NO_KEY, at(19, 12)), null);
  // On the track: live (Sat, Sun) and over (Mon before 9:00); gone at 9:00.
  assert.deepEqual([trackAt(at(19, 12))!.presale, trackAt(at(19, 12))!.presaleFreeTrialDay?.date], ["live", "2026-12-21"]);
  assert.deepEqual([trackAt(at(20, 21))!.presale, trackAt(at(20, 21))!.presaleFreeTrialDay?.date], ["live", "2026-12-21"]);
  assert.deepEqual([trackAt(at(21, 8, 59))!.presale, trackAt(at(21, 8, 59))!.presaleFreeTrialDay?.date], ["over", "2026-12-21"]);
  assert.deepEqual([trackAt(at(21, 9))!.presale, trackAt(at(21, 9))!.presaleFreeTrialDay], ["over", undefined]);
  // Switch off, before the presale, no key: nothing.
  assert.equal(trackAt(at(19, 12), { presaleOn: false })!.presaleFreeTrialDay, undefined);
  assert.equal(trackAt(at(18, 12))!.presaleFreeTrialDay, undefined);
  assert.equal(trackOf(NO_KEY, at(19, 12)).presaleFreeTrialDay, undefined);
  // A family that paid: the paid track carries no presale and no free day.
  const paid = courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: KIDS, now: at(19, 12), presaleOn: true, paid: [{ courseKey: COURSE.key } as never] })!;
  assert.ok(paid.paid);
  assert.equal(paid.presaleFreeTrialDay, undefined);
  assert.equal(coursePresaleFreeTrialLine({ ...trackAt(at(19, 12))!, paid: paid.paid! }), null);
});

test("<curso> live with the free trial day: the presale still leads; the free Monday only on the parent's ask, no booking, no promise", () => {
  const block = blockOf(COURSE, at(19, 15));
  const lines = block.split("\n");
  // The goal and the first offer are unchanged.
  assert.match(lines[1]!, /Tu meta es que aparte su lugar ya, con el precio de preventa\.$/);
  assert.match(block, /Ya con la edad, en la MISMA respuesta: a qué grupo entra, el precio de preventa/);
  assert.match(block, /Preventa, hasta el domingo 20 de diciembre: 20% menos que el precio normal/);
  // Still no free class on the bot's initiative and no book_trial.
  assert.match(block, /NO ofrezcas clase de prueba, clase gratis, día gratis ni primera hora gratis, y no llames book_trial: para el Curso de Invierno ya no hay clases gratis en el horario regular\./);
  assert.match(block, /La única excepción es la primera hora gratis del lunes 21 de diciembre \(abajo\), y solo si el papá o la mamá lo pide: tú no lo ofrezcas\./);
  assert.doesNotMatch(block, LEGACY_NO_FREE);
  // The exception: one line, right after the "no free class" rule and before the presale prices.
  const i = lines.findIndex((l) => l.startsWith("- Primera hora gratis el lunes 21 de diciembre, SOLO si lo pide:"));
  assert.equal(i, 3);
  assert.match(lines[2]!, /^- NO ofrezcas clase de prueba/);
  assert.match(lines[4]!, /^- Preventa, hasta el/);
  const line = lines[i]!;
  assert.equal(line, coursePresaleFreeTrialLine(trackAt(at(19, 15))!));
  assert.match(line, /pide probar antes de decidir, pide una clase o un día de prueba o gratis, o escribe o toca «Día gratis el lunes»/);
  assert.match(line, /puede venir el lunes 21 de diciembre a las 9:00 am a probar gratis la primera hora del curso, solo si todavía queda lugar/);
  assert.match(line, /una persona del equipo le escribe para confirmar si hay espacio \(esa frase le pasa el chat al equipo; pon escalation_reason "día gratis lunes Curso de Invierno"\)/);
  assert.match(line, /No llames book_trial\. No le asegures el lugar/);
  assert.match(line, /si se inscribe después de ese día paga el precio normal, sin el descuento de preventa, y que por eso lo más seguro es apartar ya con el precio de preventa y la garantía del primer día\./);
  assert.doesNotMatch(line, /Aplica aunque/);
  // It adds no price and no free REGULAR class.
  assert.deepEqual(pricesInText(line), []);
  assert.doesNotMatch(block, /Agéndal[ao] con book_trial|primera hora del curso es gratis|clases regulares, a la clase de su edad/);
  // Sunday night: the same. A lead who already took a free class: said so.
  assert.equal(blockOf(COURSE, at(20, 21)).split("\n")[3], line);
  assert.match(coursePresaleFreeTrialLine(trackAt(at(19, 15), { freeDayUsed: true })!)!, /Aplica aunque ya tenga agendada o haya tomado una clase gratis\.$/);
  // Through the brain context (the switch on).
  const ctx = { contact: contact() as Contact, campaign: { name: CAMPAIGN } as never, history: KIDS as never, nowCdmx: "2026-12-19T15:00", courseGate: true, coursePaid: [], courseFreeDay: true, courseTrialFirst: true };
  assert.ok(courseLines({ ...ctx, coursePresale: true }).includes(line));
  assert.doesNotMatch(courseLines(ctx).join("\n"), /Primera hora gratis el lunes/);
});

test("<curso> over, Monday before 9:00: the free trial day on the ask, at the regular price; no presale price", () => {
  const block = blockOf(COURSE, at(21, 8));
  const lines = block.split("\n");
  assert.match(lines[2]!, /^- NO ofrezcas clase de prueba, clase gratis, día gratis ni primera hora gratis, y no llames book_trial: para el Curso de Invierno ya no hay clases gratis en el horario regular\./);
  const line = lines[3]!;
  assert.match(line, /^- Primera hora gratis el lunes 21 de diciembre, SOLO si lo pide:/);
  assert.match(line, /solo si todavía queda lugar, y que una persona del equipo le escribe para confirmar si hay espacio/);
  assert.match(line, /escalation_reason "día gratis lunes Curso de Invierno"/);
  assert.match(line, /No llames book_trial\./);
  assert.match(line, /si se inscribe es al precio normal \(la preventa ya terminó\) y que con la garantía del primer día puede inscribirse ya sin riesgo\./);
  assert.doesNotMatch(line, /precio de preventa y la garantía|apartar ya con el precio de preventa/);
  assert.match(lines[4]!, /^- La preventa terminó el domingo 20 de diciembre: ahora aplica el precio normal/);
  for (const n of coursePresalePrices(COURSE)) assert.ok(!pricesInText(block).includes(n), `${n} not offered`);
});

test("<curso> after Monday 9:00, and without the key: exactly the block of before (no free class of any kind)", () => {
  // From 9:00 on Monday the block is the one a config without the key gives.
  // (Dec 22 – Dec 28 9:00 is the offered free hour: test/course-trial-steps.test.ts.)
  for (const now of [at(21, 9), at(21, 10), at(28, 9), at(28, 12)]) {
    const block = blockOf(COURSE, now);
    assert.equal(block, blockOf(NO_KEY, now));
    assert.match(block, LEGACY_NO_FREE);
    assert.doesNotMatch(block, /Día de prueba gratis|única excepción|día gratis lunes/);
  }
  // Without the key, during the presale weekend and on Monday before 9:00: the same old rule.
  for (const now of [at(19, 15), at(20, 21), at(21, 8)]) {
    const block = blockOf(NO_KEY, now);
    assert.match(block, LEGACY_NO_FREE);
    assert.doesNotMatch(block, /Día de prueba gratis|única excepción|día gratis lunes/);
    assert.equal(coursePresaleFreeTrialLine(trackOf(NO_KEY, now)), null);
  }
  // The key changes only those two lines of the live block.
  const withKey = blockOf(COURSE, at(19, 15)).split("\n");
  const without = blockOf(NO_KEY, at(19, 15)).split("\n");
  assert.equal(withKey.length, without.length + 1);
  assert.deepEqual([...withKey.slice(0, 2), ...withKey.slice(4)], [...without.slice(0, 2), ...without.slice(3)]);
});

test("book_trial with the free trial day: still refused; the model is told the free Monday, the hand-off and the price after", () => {
  const live = freeDayBookingError(trackAt(at(19, 15)), "2026-12-21")!;
  assert.match(live, /^nothing is booked with book_trial for Curso de Invierno leads: there are no free classes in the regular schedule for them\. Do not book any class and do not call book_trial again for this lead\./);
  assert.match(live, /If the parent asked to try first, or for a free or trial class or day: tell them the child can come on lunes 21 de diciembre at 9:00 am to try the opening hour of the course for free \(«la primera hora del curso»\) ONLY if a place is still left \(«solo si todavía queda lugar»\)/);
  assert.match(live, /«una persona del equipo te escribe para confirmar» — that phrase hands the chat to the team\); set escalation_reason "día gratis lunes Curso de Invierno"/);
  assert.match(live, /Do not promise the place/);
  assert.match(live, /if they enrol after that day it is the regular price, without the presale discount, so reserving now at the presale price \(20% off, until domingo 20 de diciembre\) with the first-day guarantee .* is the safer option/);
  assert.match(live, /End with send_reply\.$/);
  assert.doesNotMatch(live, /any more|first hour/);
  // Whatever date the model asked for: nothing is booked.
  assert.equal(freeDayBookingError(trackAt(at(19, 15)), "2026-12-19"), live);
  // Monday before 9:00 (presale over): the same offer, the regular price.
  const over = freeDayBookingError(trackAt(at(21, 8)), "2026-12-21")!;
  assert.match(over, /can come on lunes 21 de diciembre at 9:00 am to try the opening hour of the course for free \(«la primera hora del curso»\) ONLY if a place is still left/);
  assert.match(over, /if they enrol it is the regular price \(the presale ended\), and that with the first-day guarantee .* they can enrol now without risk/);
  assert.doesNotMatch(over, /presale price|safer option|first hour/);
  // From Monday 9:00, and without the key: the text of before.
  const LEGACY = /^there are no free classes for Curso de Invierno leads any more\. Do not book any class and do not call book_trial again for this lead\./;
  for (const now of [at(21, 9), at(28, 12)]) {
    const after = freeDayBookingError(trackAt(now), "2026-12-22")!;
    assert.match(after, LEGACY);
    assert.match(after, /Invite them to reserve the course place at the regular price\./);
    assert.equal(after, freeDayBookingError(trackOf(NO_KEY, now), "2026-12-22"));
    assert.doesNotMatch(after, /free trial day|día gratis/);
  }
  const noKeyLive = freeDayBookingError(trackOf(NO_KEY, at(19, 15)), "2026-12-21")!;
  assert.match(noKeyLive, LEGACY);
  assert.match(noKeyLive, /presale price \(20% off, until domingo 20 de diciembre\)/);
  assert.doesNotMatch(noKeyLive, /free trial day|día gratis/);
  // Switch off: the free-day rules of before the presale (not this exception).
  assert.equal(freeDayBookingError(trackAt(at(19, 15), { presaleOn: false }), "2026-12-19"), null);
});

// ---- the outgoing guards and the free-trial-day reply ----------------------------------

const PHONE = "5215500000002";
const FREE_MONDAY_REPLY =
  "Claro que sí 🙌 Tu peque puede venir el lunes 21 de diciembre a las 9:00 am a probar gratis la primera hora del curso, solo si todavía queda lugar. Una persona del equipo te escribe para confirmar si hay espacio. " +
  "Ojo: si se inscribe después de ese día paga el precio normal, sin el descuento de preventa. Por eso lo más seguro es apartar ya con el precio de preventa y la garantía del primer día: si después del primer día no quiere seguir, te devolvemos el 100%.";

function turnCtx(nowCdmx: string, over: Partial<ConvoContext> = {}): ConvoContext {
  const now = cdmxToEpoch(2026, 12, Number(nowCdmx.slice(8, 10)), Number(nowCdmx.slice(11, 13)), Number(nowCdmx.slice(14, 16)), 0);
  const msg = (body: string, ago: number): StoredMessage => ({ wamid: `w${ago}`, phone: PHONE, direction: "in", body, ts: now - ago, meta: null }) as StoredMessage;
  return {
    phone: PHONE,
    contact: {
      phone: PHONE,
      name: null,
      lang: "es",
      status: "lead",
      qualification: JSON.stringify({ program: "kids", audience: "kid", child_age_months: 96 }),
      human_override_until: null,
      last_inbound_at: null,
      campaign_id: 1,
      ad_ref: null,
      airtable_lead_id: null,
      created_at: 0,
      updated_at: 0,
    } as Contact,
    campaign: { name: CAMPAIGN, info: "" },
    history: [msg("Hola! Quiero info del Curso de Invierno GUERRERO", 600), msg("Mi hijo tiene 8 años", 480), msg("Día gratis el lunes", 60)],
    nowCdmx,
    weekday: "sábado",
    windowOpen: true,
    trainingWheels: false,
    courseGate: true,
    coursePaid: [],
    courseFreeDay: true,
    courseTrialFirst: true,
    coursePresale: true,
    ...over,
  } as ConvoContext;
}
const reply = (message: string) =>
  sendResult({ type: "tool_use" as const, id: "s1", name: "send_reply", input: { message, language: "es", sureness: 90, awaiting_reply: true } });

test("guards: the free-trial-day reply passes with its place condition; a place CLAIM is still held", () => {
  const sat = turnCtx("2026-12-19T15:00");
  const ok = guardTrace(sat, reply(FREE_MONDAY_REPLY));
  assert.deepEqual(ok.copyNotes, []);
  assert.equal(ok.bookingGuard, false);
  assert.equal(ok.result.action, "send");
  // Other ways to say the condition.
  for (const cond of ["siempre que haya lugar", "si aún quedan lugares", "si para entonces todavía hay cupo", "si ese día queda algún lugar disponible", "en caso de que quede lugar"]) {
    const text = FREE_MONDAY_REPLY.replace("solo si todavía queda lugar", cond);
    assert.deepEqual(factGuardIssues(text, sat), [], cond);
  }
  // Monday before 9:00 (presale over): the same.
  assert.deepEqual(factGuardIssues(FREE_MONDAY_REPLY, turnCtx("2026-12-21T08:00")), []);
  // A claim that there is, or is not, a place: held as before.
  for (const claim of [
    "Tu peque puede venir el lunes 21 de diciembre a las 9:00 am a un día de prueba gratis del curso. Todavía hay lugar 🙌",
    "Tu peque puede venir el lunes 21 de diciembre a las 9:00 am, solo si todavía queda lugar. Por ahora sí tenemos lugar.",
    "Para el día de prueba del lunes ya no hay lugar.",
    "Quedan pocos lugares para el lunes, apúrate.",
  ]) {
    const notes = factGuardIssues(claim, sat);
    assert.equal(notes.length, 1, claim);
    assert.match(notes[0]!, /^⚠️ Cupo/);
  }
  // A promise of the place is a booking claim: held by the booking guard.
  const promised = guardTrace(sat, reply("¡Listo! Te esperamos el lunes 21 de diciembre a las 9:00 am en el día de prueba gratis del curso 🙌"));
  assert.equal(promised.bookingGuard, true);
});

test("guards: the place condition is excused only for that lead, that day and while the free trial day applies", () => {
  const sat = turnCtx("2026-12-19T15:00");
  const held = (text: string, c: ConvoContext) => {
    const notes = factGuardIssues(text, c);
    assert.equal(notes.length, 1, `${c.nowCdmx}: ${text}`);
    assert.match(notes[0]!, /^⚠️ Cupo: el mensaje dice «todavía queda lugar»/);
  };
  // From Monday 9:00: no exception.
  held(FREE_MONDAY_REPLY, turnCtx("2026-12-21T09:00"));
  held(FREE_MONDAY_REPLY, turnCtx("2026-12-28T12:00"));
  // The presale switch off, a family that paid, a lead of no course campaign.
  held(FREE_MONDAY_REPLY, turnCtx("2026-12-19T15:00", { coursePresale: false }));
  held(FREE_MONDAY_REPLY, turnCtx("2026-12-19T15:00", { coursePaid: [{ courseKey: COURSE.key } as never] }));
  const { campaign: _c, ...noCampaign } = sat;
  held(FREE_MONDAY_REPLY, noCampaign as ConvoContext);
  // A caller that does not carry the course fields (absent = no exception).
  held(FREE_MONDAY_REPLY, { nowCdmx: sat.nowCdmx, contact: sat.contact, campaign: sat.campaign, history: sat.history } as ConvoContext);
  // A reply that does not name that Monday: the condition is not excused.
  const other = "Tu peque puede venir mañana a las 5 pm a la clase de niños, solo si todavía queda lugar.";
  held(other, sat);
  assert.equal(coursePlaceConditionNeutral(sat, other), other);
  // The neutral text drops only the condition.
  assert.equal(coursePlaceConditionNeutral(sat, "El lunes 21 de diciembre, solo si todavía queda lugar. Hay lugar."), "El lunes 21 de diciembre, solo  . Hay lugar.");
});

test("guards: «el lunes a las 9 am» of the free trial day is not judged as a regular Kids class; any other slot still is", () => {
  const sat = turnCtx("2026-12-19T15:00");
  // The button's own words, no day of the month: the slot guard used to answer
  // "lunes 9:00 am no existe para Kids" and name the regular Monday classes.
  const SHORT = "Claro 🙌 Tu peque puede venir el lunes a las 9 am a un día gratis del curso, solo si todavía queda lugar. Una persona del equipo te escribe para confirmar.";
  for (const text of [SHORT, SHORT.replace("un día gratis del curso", "una clase de prueba gratis del curso"), SHORT.replace("a las 9 am", "a partir de las 9:00 am"), SHORT.replace("a las 9 am", "9 am")]) {
    const t = guardTrace(sat, reply(text));
    assert.deepEqual(t.copyNotes, [], text);
    assert.equal(t.result.action, "send");
  }
  assert.equal(courseFreeTrialSlotNeutral(sat, "Ven el lunes a las 9 am o el lunes a las 10 am."), "Ven el   o el lunes a las 10 am.");
  // Another hour that Monday, or another day at 9: still held.
  const held = (text: string, c: ConvoContext) => {
    const t = guardTrace(c, reply(text));
    assert.equal(t.result.action, "draft", `${c.nowCdmx}: ${text}`);
    assert.match(t.copyNotes.join(" "), /Horario que no existe para este lead/);
  };
  held(SHORT.replace("a las 9 am", "a las 10 am"), sat);
  held(SHORT.replace("el lunes a las 9 am", "el martes a las 9 am"), sat);
  // The same reply when the free trial day does not apply: held as before.
  held(SHORT, turnCtx("2026-12-21T09:00"));
  held(SHORT, turnCtx("2026-12-19T15:00", { coursePresale: false }));
  held(SHORT, turnCtx("2026-12-19T15:00", { coursePaid: [{ courseKey: COURSE.key } as never] }));
  assert.equal(courseFreeTrialSlotNeutral(turnCtx("2026-12-21T09:00"), SHORT), SHORT);
  // The claims check (the model-read one) already takes that Monday at 9:00 as the course's own session.
  const claim: ClassClaim = {
    type: "class",
    quote: "el lunes a las 9 am a un día gratis",
    days: [{ kind: "weekday", weekday: 0 }],
    time: "09:00",
    ampmExplicit: true,
    partOfDay: null,
    disciplines: [],
    sequence: false,
    group: "kids",
    polarity: "exists",
    exclusive: false,
    noTrial: false,
  };
  assert.equal(isCourseSessionClaim(claim, COURSE), true);
  assert.equal(isCourseSessionClaim({ ...claim, days: [{ kind: "date", ymd: "2026-12-21" }] }, COURSE), true);
});
