import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatNoShowWeeklyLine,
  isMondayCdmx,
  median,
  stepOfKind,
  summarizeNoShowChain,
  type LeadChain,
  type LeadMsg,
} from "../src/services/no-show-results.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";

const H = 3600;
// Fake clock: Monday 2026-12-07 08:00 CDMX.
const NOW = cdmxToEpoch(2026, 12, 7, 8, 0, 0);
const FROM = cdmxToEpoch(2026, 11, 30);
const TO = cdmxToEpoch(2026, 12, 7);
const OPTS = { from: FROM, to: TO, now: NOW, resultsAvailable: true };

const trial = (day: number, hour = 18): number => cdmxToEpoch(2026, 12, day, hour, 0, 0);
const at = (day: number, hour: number): number => cdmxToEpoch(2026, 12, day, hour, 0, 0);

function lead(over: Partial<LeadChain> & { trialAt: number }): LeadChain {
  return {
    variant: "adult",
    rows: [],
    ops: [],
    messages: [],
    rebookAt: null,
    rebookResult: null,
    studentNow: false,
    ...over,
  };
}
const out = (ts: number, body = "Hola, te esperábamos"): LeadMsg => ({ ts, direction: "out_bot", body });
const tpl = (ts: number, name: string): LeadMsg => ({ ts, direction: "out_bot", body: `[template:${name}]` });
const inb = (ts: number): LeadMsg => ({ ts, direction: "in", body: "ok" });

// A: adult, hoy free-form, d2 template (window closed), replied 3 h after d2,
// rebooked 5 days after the class, came to it.
function leadA(): LeadChain {
  const t = trial(1);
  return lead({
    trialAt: t,
    rows: [
      { step: "hoy", status: "sent", dueAt: t + 2 * H },
      { step: "d2", status: "sent", dueAt: at(3, 11) },
      { step: "d7", status: "scheduled", dueAt: at(8, 11) },
    ],
    messages: [inb(t - DAY), out(t + 2 * H + 300), tpl(at(3, 11) + 120, "no_show_d2_es"), inb(at(3, 14))],
    rebookAt: t + 5 * DAY,
    rebookResult: "attended",
  });
}

test("stepOfKind maps the legacy d3 touch to d2", () => {
  assert.equal(stepOfKind("no_show_hoy"), "hoy");
  assert.equal(stepOfKind("no_show_d3"), "d2");
  assert.equal(stepOfKind("no_show_d7"), "d7");
  assert.equal(stepOfKind("nudge_1h"), null);
});

test("per step counts: free-form vs template, pending, armed", () => {
  const s = summarizeNoShowChain([leadA()], OPTS);
  assert.equal(s.steps.hoy.all.sentFreeForm, 1);
  assert.equal(s.steps.hoy.all.sentTemplate, 0);
  assert.equal(s.steps.d2.all.sentTemplate, 1);
  assert.equal(s.steps.d2.all.sentFreeForm, 0);
  assert.equal(s.steps.d7.all.pending, 1);
  assert.equal(s.steps.d7.all.armed, 1);
  assert.equal(s.steps.d2.adult.sentTemplate, 1);
  assert.equal(s.steps.d2.kids.armed, 0);
});

test("outcomes go to the LAST chain message before the outcome", () => {
  const s = summarizeNoShowChain([leadA()], OPTS);
  // Reply 3 h after d2 -> d2, not hoy.
  assert.equal(s.steps.d2.all.outcomes.replied48h, 1);
  assert.equal(s.steps.hoy.all.outcomes.replied48h, 0);
  // Rebook 5 days after the class, after d2 and before d7 -> d2.
  assert.equal(s.steps.d2.all.outcomes.rebooked14d, 1);
  assert.equal(s.steps.d2.all.outcomes.showedAtRebook, 1);
  assert.equal(s.steps.d2.all.outcomes.signedUp, 0);
  assert.equal(s.totals.entered, 1);
  assert.equal(s.totals.receivedMessage, 1);
  assert.equal(s.totals.rebooked14d, 1);
  assert.equal(s.totals.rebookShare, 1);
  assert.equal(s.totals.medianHoursToRebook, 120);
});

test("a reply after 48 h with no newer chain message is not credited", () => {
  const t = trial(1);
  const l = lead({
    trialAt: t,
    rows: [
      { step: "hoy", status: "sent", dueAt: t + 2 * H },
      { step: "d2", status: "scheduled", dueAt: at(3, 11) },
    ],
    messages: [out(t + 2 * H + 60), inb(t + 2 * H + 49 * H)],
  });
  const s = summarizeNoShowChain([l], OPTS);
  assert.equal(s.totals.replied48h, 0);
  assert.equal(s.steps.hoy.all.outcomes.replied48h, 0);
});

test("template name decides the variant; contact band is the fallback", () => {
  const t = trial(2);
  const kids = lead({
    trialAt: t,
    variant: "adult", // contact said adult, but a kids template went out
    rows: [
      { step: "hoy", status: "cancelled", dueAt: t + 2 * H },
      { step: "d2", status: "sent", dueAt: at(4, 11) },
    ],
    messages: [tpl(at(4, 11) + 60, "no_show_d2_kids_es")],
  });
  const baby = lead({
    trialAt: trial(3),
    variant: "baby",
    rows: [{ step: "hoy", status: "sent", dueAt: trial(3) + 2 * H }],
    messages: [out(trial(3) + 2 * H + 10)],
  });
  const s = summarizeNoShowChain([kids, baby], OPTS);
  assert.equal(s.steps.d2.kids.sentTemplate, 1);
  assert.equal(s.steps.d2.adult.armed, 0);
  assert.equal(s.steps.hoy.baby.sentFreeForm, 1);
  assert.equal(s.steps.hoy.all.armed, 2);
});

test("skip and cancel reasons", () => {
  const t = trial(2);
  const paused = lead({
    trialAt: t,
    rows: [
      { step: "hoy", status: "cancelled", dueAt: t + 2 * H },
      { step: "d2", status: "sent", dueAt: at(4, 11) },
    ],
    ops: [{ step: "hoy", reason: "staff_pause" }],
    messages: [out(at(4, 11) + 5)],
  });
  const held = lead({
    trialAt: trial(3),
    rows: [{ step: "hoy", status: "cancelled", dueAt: trial(3) + 2 * H }],
    ops: [{ step: "hoy", reason: "held_no_mark" }],
  });
  // d2 cancelled, window closed (no inbound in the 24 h before due), nothing else known.
  const noTpl = lead({
    trialAt: trial(1),
    rows: [
      { step: "hoy", status: "sent", dueAt: trial(1) + 2 * H },
      { step: "d2", status: "cancelled", dueAt: at(3, 11) },
    ],
    messages: [inb(trial(1) - 3 * DAY), out(trial(1) + 2 * H + 30)],
  });
  // d2 cancelled but the lead wrote 2 h before it was due: window open, an ordinary stop.
  const stop = lead({
    trialAt: trial(1, 10),
    rows: [
      { step: "hoy", status: "sent", dueAt: trial(1, 10) + 2 * H },
      { step: "d2", status: "cancelled", dueAt: at(3, 11) },
    ],
    messages: [out(trial(1, 10) + 2 * H + 30), inb(at(3, 9))],
  });
  // d2 cancelled after the lead had already rebooked.
  const rebooked = lead({
    trialAt: trial(1, 9),
    rows: [
      { step: "hoy", status: "sent", dueAt: trial(1, 9) + 2 * H },
      { step: "d2", status: "cancelled", dueAt: at(3, 11) },
    ],
    messages: [out(trial(1, 9) + 2 * H + 30)],
    rebookAt: at(2, 12),
  });
  const optout = lead({
    trialAt: trial(4),
    rows: [
      { step: "hoy", status: "sent", dueAt: trial(4) + 2 * H },
      { step: "d2", status: "skipped_optout", dueAt: at(6, 11) },
    ],
    messages: [out(trial(4) + 2 * H + 30)],
  });
  const s = summarizeNoShowChain([paused, held, noTpl, stop, rebooked, optout], OPTS);
  assert.equal(s.steps.hoy.all.skipped["staff_pause"], 1);
  assert.equal(s.steps.hoy.all.skipped["held_no_mark"], 1);
  assert.equal(s.steps.d2.all.skipped["template_not_sent_inferred"], 1);
  assert.equal(s.steps.d2.all.cancelled["unknown_stop"], 1);
  assert.equal(s.steps.d2.all.cancelled["rebooked_before_due"], 1);
  assert.equal(s.steps.d2.all.optedOut, 1);
  assert.equal(s.totals.templatesNotSentInferred, 1);
  // held counts as entered (a no-show is evident) and got no message.
  assert.equal(s.totals.entered, 6);
  assert.equal(s.totals.receivedMessage, 5);
});

test("a stopped first touch with no d2/d7 is not a no-show", () => {
  const t = trial(2);
  const came = lead({ trialAt: t, rows: [{ step: "hoy", status: "cancelled", dueAt: t + 2 * H }], messages: [inb(t - H)] });
  const s = summarizeNoShowChain([came, leadA()], OPTS);
  assert.equal(s.totals.entered, 1);
  assert.equal(s.totals.stoppedBeforeFirstTouch, 1);
});

test("rebooked before any message is counted but not credited to a step; unmarked tracked", () => {
  const t = trial(1);
  const l = lead({
    trialAt: t,
    rows: [
      { step: "hoy", status: "scheduled", dueAt: t + 2 * H },
      { step: "d2", status: "scheduled", dueAt: at(3, 11) },
    ],
    rebookAt: t + H,
    rebookResult: "unmarked",
  });
  const s = summarizeNoShowChain([l], OPTS);
  assert.equal(s.totals.rebooked14d, 1);
  assert.equal(s.totals.rebookedBeforeAnyMessage, 1);
  assert.equal(s.totals.rebookedUnmarked, 1);
  assert.equal(s.steps.hoy.all.outcomes.rebooked14d, 0);
});

test("signed up = marker enrolled on the rebooked class; unreadable markers return null, not 0", () => {
  const a = { ...leadA(), rebookResult: "enrolled" as const };
  const s = summarizeNoShowChain([a], OPTS);
  assert.equal(s.steps.d2.all.outcomes.signedUp, 1);
  assert.equal(s.steps.d2.all.outcomes.showedAtRebook, 1);
  const n = summarizeNoShowChain([a], { ...OPTS, resultsAvailable: false });
  assert.equal(n.steps.d2.all.outcomes.signedUp, null);
  assert.equal(n.steps.d2.adult.outcomes.showedAtRebook, null);
  assert.ok(n.notMeasured.some((m) => m.outcome.includes("signedUp") && m.reason.length > 10));
  assert.ok(s.notMeasured.some((m) => m.outcome === "signedUpWithoutRebook"));
});

test("mature share only counts chains older than the 14-day rebook window", () => {
  const old = lead({
    trialAt: cdmxToEpoch(2026, 11, 10, 18),
    rows: [
      { step: "hoy", status: "sent", dueAt: cdmxToEpoch(2026, 11, 10, 20) },
      { step: "d2", status: "sent", dueAt: cdmxToEpoch(2026, 11, 12, 11) },
    ],
    messages: [out(cdmxToEpoch(2026, 11, 10, 20) + 10)],
    rebookAt: cdmxToEpoch(2026, 11, 12, 18),
  });
  const fresh = lead({ trialAt: trial(5), rows: [{ step: "d2", status: "scheduled", dueAt: at(7, 11) }] });
  const s = summarizeNoShowChain([old, fresh], OPTS);
  assert.equal(s.totals.entered, 2);
  assert.equal(s.totals.matureEntered, 1);
  assert.equal(s.totals.matureRebooked, 1);
  assert.equal(s.totals.rebookShareMature, 1);
  assert.equal(s.totals.rebookShare, 0.5);
});

test("median", () => {
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
});

test("weekly line: Spanish, compact, inferred templates marked with ~", () => {
  const base = summarizeNoShowChain([], OPTS).totals;
  assert.equal(formatNoShowWeeklyLine(base), "🔁 No-shows (7 días): ninguno entró a la cadena");
  const t = {
    ...base,
    entered: 31,
    receivedMessage: 24,
    replied48h: 6,
    rebooked14d: 3,
    rebookShare: 3 / 31,
    templatesNotSentInferred: 5,
  };
  assert.equal(
    formatNoShowWeeklyLine(t),
    "🔁 No-shows (7 días): 31 entraron a la cadena · 24 recibieron mensaje · 6 respondieron · 3 reagendaron (10%) · ~5 plantillas no enviadas",
  );
  assert.ok(!formatNoShowWeeklyLine({ ...t, templatesNotSentInferred: 0 }).includes("plantillas"));
});

test("isMondayCdmx uses the Mexico City date, not UTC", () => {
  assert.equal(isMondayCdmx(cdmxToEpoch(2026, 12, 7, 8)), true);
  assert.equal(isMondayCdmx(cdmxToEpoch(2026, 12, 8, 8)), false);
  // Sunday 23:30 CDMX is already Monday in UTC.
  assert.equal(isMondayCdmx(cdmxToEpoch(2026, 12, 6, 23, 30)), false);
  assert.equal(isMondayCdmx(cdmxToEpoch(2026, 12, 7, 0, 10)), true);
});
