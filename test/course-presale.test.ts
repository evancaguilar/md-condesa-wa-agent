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

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  COURSE_PRESALE_KEY,
  courseContextLines,
  courseCopyProblems,
  courseForCampaign,
  coursePresalePhase,
  coursePresalePrices,
  coursePresaleText,
  presaleSeatsLeft,
  seatsPhrase,
  courseSendDecision,
  courseTrack,
  courseTrialFirstMode,
  freeDayBookingError,
  pricesInText,
  type CourseKind,
  type CourseMessage,
} from "../src/services/course.js";
import type { CourseConfig } from "../src/client-config.js";
import { courseLines } from "../src/brain/prompt.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Contact } from "../src/types.js";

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
  assert.match(live, /no free classes for Curso de Invierno leads any more/);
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
