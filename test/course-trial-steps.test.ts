// Curso de Invierno — the free hour the bot offers after the presale (Evan,
// 2026-12-21, relaunching the ad): the course on Wednesday Dec 23, then the
// regular afternoon kids classes, then Saturday Dec 26, then the course on
// Monday Dec 28. config `presale.trialSteps`. Neutral fixtures, fake clocks.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  courseContextLines,
  courseForCampaign,
  courseFreeClassBookable,
  courseFreeTrialSlotNeutral,
  coursePlaceConditionNeutral,
  coursePresaleTrialSteps,
  courseTrack,
  freeDayBookingError,
  type CourseMessage,
} from "../src/services/course.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import { CLIENT } from "../src/client.gen.js";
import { validateSlot } from "../src/brain/tools.js";
import { SLOTS } from "../src/brain/slots.gen.js";
import type { Contact } from "../src/types.js";

const CAMPAIGN = "Guerreros de Invierno";
const COURSE = courseForCampaign(CAMPAIGN)!;
const at = (day: number, h: number, m = 0) => cdmxToEpoch(2026, 12, day, h, m, 0);
const contact = () => ({ qualification: null }) as Pick<Contact, "qualification">;
const KIDS: CourseMessage[] = [
  { direction: "in", body: "GUERRERO", ts: at(22, 8) },
  { direction: "in", body: "Mi hijo tiene 8 años", ts: at(22, 8, 2) },
];
const trackAt = (now: number, extra: { presaleOn?: boolean; freeDayUsed?: boolean } = {}) =>
  courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: KIDS, now, freeDayOn: true, trialFirstOn: true, presaleOn: extra.presaleOn ?? true, ...(extra.freeDayUsed ? { freeDayUsed: true } : {}) });
const block = (now: number, extra = {}) => courseContextLines(trackAt(now, extra)!, now).join("\n");

test("steps: from Dec 22, expiring one by one, over once Monday's hour starts", () => {
  assert.equal(coursePresaleTrialSteps(COURSE, at(21, 23, 59)), null);
  assert.deepEqual(coursePresaleTrialSteps(COURSE, at(22, 9))!.regular, ["2026-12-22", "2026-12-23", "2026-12-26"]);
  assert.deepEqual(coursePresaleTrialSteps(COURSE, at(23, 8, 59))!.hours.map((h) => h.date), ["2026-12-23", "2026-12-28"]);
  assert.deepEqual(coursePresaleTrialSteps(COURSE, at(23, 9))!.hours.map((h) => h.date), ["2026-12-28"]);
  assert.deepEqual(coursePresaleTrialSteps(COURSE, at(27, 12))!.regular, []);
  assert.equal(coursePresaleTrialSteps(COURSE, at(28, 9)), null);
});

test("<curso>: offers the options in Evan's order, never books the course hour, still closes a ready parent", () => {
  const b = block(at(22, 9));
  const order = ["1) la primera hora del curso, gratis, el miércoles 23 de diciembre de 9:00 am a 10:00 am", "2) una clase regular gratis de su edad el martes 22 de diciembre o el miércoles 23 de diciembre", "3) una clase regular gratis de su edad el sábado 26 de diciembre", "4) la primera hora del curso, gratis, el lunes 28 de diciembre de 9:00 am a 10:00 am"];
  const pos = order.map((o) => b.indexOf(o));
  assert.ok(pos.every((p) => p >= 0), JSON.stringify(pos));
  assert.deepEqual([...pos].sort((x, y) => x - y), pos);
  assert.match(b, /una persona del equipo le escribe para confirmar/);
  assert.match(b, /no le pidas que pruebe antes/);
  assert.match(b, /\$7,970/);
  assert.doesNotMatch(b, /NO ofrezcas clase de prueba/);
});

test("<curso>: after Wednesday 9:00 Monday stays last; a booked free class is not repeated; after Monday no free class", () => {
  const wed = block(at(23, 12));
  assert.doesNotMatch(wed, /primera hora del curso, gratis, el miércoles 23/);
  assert.match(wed, /1\) una clase regular[^;]*miércoles 23 de diciembre[^;]*; 2\) [^;]*sábado 26 de diciembre[^;]*; 3\) [^;]*lunes 28/);
  assert.match(block(at(22, 9), { freeDayUsed: true }), /no le ofrezcas otra/);
  assert.match(block(at(28, 9)), /NO ofrezcas clase de prueba/);
});

test("book_trial: only the regular dates, once; the course hour goes to a person", () => {
  const t = trackAt(at(22, 9));
  for (const d of ["2026-12-22", "2026-12-23", "2026-12-26"]) assert.equal(freeDayBookingError(t, d), null, d);
  for (const d of ["2026-12-24", "2026-12-25", "2026-12-28", "2027-01-04"]) assert.match(freeDayBookingError(t, d)!, /una persona del equipo/, d);
  assert.match(freeDayBookingError(trackAt(at(22, 9), { freeDayUsed: true }), "2026-12-26")!, /already has/);
  assert.equal(courseFreeClassBookable(t), true);
  assert.equal(courseFreeClassBookable(trackAt(at(28, 9))), false);
});

test("the kids and teens classes the ladder counts on are in the grid (Tue, Wed, Sat for kids)", () => {
  for (const wd of [1, 2, 5]) assert.ok(SLOTS.some((s) => s.weekday === wd && s.group === "kids"), String(wd));
});

test("switch off: no steps", () => {
  assert.equal(trackAt(at(22, 9), { presaleOn: false })?.presaleTrialSteps, undefined);
});

test("guards: the course hours are not judged as regular classes; other hours still are", () => {
  const ctx = { contact: contact(), campaign: { name: CAMPAIGN }, history: KIDS, nowCdmx: "2026-12-22T09:00", courseFreeDay: true, coursePresale: true };
  assert.doesNotMatch(courseFreeTrialSlotNeutral(ctx, "Puede venir el miércoles a las 9 am"), /mi[eé]rcoles/);
  assert.doesNotMatch(courseFreeTrialSlotNeutral(ctx, "Puede venir el lunes a las 9 am"), /lunes/);
  assert.match(courseFreeTrialSlotNeutral(ctx, "Puede venir el miércoles a las 7 pm"), /miércoles/);
  assert.doesNotMatch(coursePlaceConditionNeutral(ctx, "El miércoles 23, si todavía queda lugar"), /queda lugar/);
});

test("holiday closures (Evan, 2026-12-21): Dec 24, 25, 31 and Jan 1 are closed; the trial dates and course days are not", () => {
  const closed = new Set((CLIENT.closedDates ?? []).filter((c) => !c.mode).map((c) => c.date));
  for (const d of ["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01"]) assert.ok(closed.has(d), d);
  const t = COURSE.presale!.trialSteps!;
  for (const d of [...t.regular, ...t.hours.map((h) => h.date), ...COURSE.sessions!.dates]) assert.ok(!closed.has(d), d);
  assert.equal(validateSlot("2026-12-24", "17:00", "kid", "jiu").ok, false);
  assert.equal(validateSlot("2026-12-23", "17:00", "kid", "jiu").ok, true);
});
