// Contract tests for the COMPILED schedule (src/brain/slots.gen.ts), not the
// hand-authored fixtures in brain-slot.test.ts. These pin the slots the ads and
// intake.md actually promise, so a site-schedule recompile can't silently drop
// one. `npm test` runs `pretest` (CLIENT=md-condesa node tools/compile-kb.mjs)
// first, so SLOTS is always freshly generated here; running the compiled tests
// by hand needs `npm run build` first.
//
// Dates below are real 2026 calendar days:
//   2026-08-31 Mon · 2026-09-02 Wed · 2026-09-03 Thu · 2026-09-05 Sat
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateSlot } from "../src/brain/tools.js";
import { SLOTS } from "../src/brain/slots.gen.js";
import { CLIENT } from "../src/client.gen.js";

const MON = "2026-08-31";
const WED = "2026-09-02";
const THU = "2026-09-03";
const FRI = "2026-09-04";
const SAT = "2026-09-05";
const AUDIENCES = ["adult", "kid"];

// ---- Baby Fight Club: trial times, both audiences ------------------------
// intake.md: trials are mié 11:00 and sáb 14:00 ONLY; the member classes
// (mié 12:00, sáb 15:00) must never accept a trial booking. Parents train
// alongside the toddler, so the model labels the booking 'adult' about as often
// as 'kid' — both must validate (live incident 2026-08-18: every advertised
// baby slot was rejected and leads were told "ya quedó agendado" anyway).

test("SLOTS: baby trials bookable mié 13:00 + sáb 14:15, both audiences", () => {
  for (const aud of AUDIENCES) {
    assert.equal(validateSlot(WED, "13:00", aud, "baby", SLOTS).ok, true);
    assert.equal(validateSlot(WED, "11:00", aud, "baby", SLOTS).ok, false); // old hour (moved 2026-09-18)
    assert.equal(validateSlot(SAT, "14:15", aud, "baby", SLOTS).ok, true);
    assert.equal(validateSlot(SAT, "14:00", aud, "baby", SLOTS).ok, false); // old hour (moved 2026-12-03)
  }
});

test("SLOTS: baby member classes are NOT bookable as trials, either audience", () => {
  for (const aud of AUDIENCES) {
    assert.equal(validateSlot(WED, "12:00", aud, "baby", SLOTS).ok, false);
    assert.equal(validateSlot(SAT, "15:00", aud, "baby", SLOTS).ok, false);
    assert.equal(validateSlot(SAT, "15:45", aud, "baby", SLOTS).ok, false); // gone 2026-12-03
  }
});

// ---- Mini Muay Thai (3-5): same parent-participation trap ----------------

test("SLOTS: mini Muay Thai bookable under BOTH audiences", () => {
  for (const aud of AUDIENCES) {
    assert.equal(validateSlot(MON, "15:15", aud, "muay", SLOTS).ok, true);
    assert.equal(validateSlot(WED, "15:15", aud, "muay", SLOTS).ok, true);
    assert.equal(validateSlot(SAT, "13:15", aud, "muay", SLOTS).ok, true);
  }
});

// ---- Sparring hours: bookable again (owner policy, 2026-08-25) ------------
// The professor pulls first-timers aside for a mini-lesson while the group
// spars, so jue 6/7 pm and sáb 11 am take trials like any other class. No
// generated slot sets `trial: false` any more — the mechanism itself is still
// covered by the hand-authored fixtures in brain-slot.test.ts.

test("SLOTS: weekday Muay Thai sparring hours (mié 7, jue 18/19) are bookable", () => {
  for (const [date, time] of [
    [WED, "07:00"],
    [THU, "18:00"],
    [THU, "19:00"],
  ]) {
    const r = validateSlot(date, time, "adult", "muay", SLOTS);
    assert.equal(r.ok, true, `${date} ${time} should be bookable`);
  }
});

// Owner, 2026-10-03 (new poster): exactly two sparring sessions refuse trials.
test("SLOTS: sáb 11 Muay Thai sparring and mié 20 MMA sparring are closed to trials", () => {
  const closed = SLOTS.filter((s) => s.trial === false)
    .map((s) => `${s.weekday}|${s.time}|${s.discipline}|${s.audience}`)
    .sort();
  assert.deepEqual(closed, ["2|20:00|mma|adult", "5|11:00|muay|adult"]);
  const sat = validateSlot(SAT, "11:00", "adult", "muay", SLOTS);
  assert.equal(sat.ok, false);
  assert.match(sat.reason ?? "", /SPARRING/);
  assert.equal(validateSlot(WED, "20:00", "adult", "mma", SLOTS).ok, false);
  // The neighbours stay open: sáb 10 Muay Thai, mié 20 Jiu-Jitsu, sáb 11 Kids.
  assert.equal(validateSlot(SAT, "10:00", "adult", "muay", SLOTS).ok, true);
  assert.equal(validateSlot(WED, "20:00", "adult", "jiu", SLOTS).ok, true);
  assert.equal(validateSlot(SAT, "11:00", "kid", "jiu", SLOTS).ok, true);
});

// MMA Striking (lun–vie 9 am) is a Muay Thai class in practice: both keys book.
test("SLOTS: 9 am MMA Striking validates as mma AND muay, Mon–Fri", () => {
  for (const date of [MON, WED, FRI]) {
    assert.equal(validateSlot(date, "09:00", "adult", "mma", SLOTS).ok, true, `${date} mma`);
    assert.equal(validateSlot(date, "09:00", "adult", "muay", SLOTS).ok, true, `${date} muay`);
  }
});

test("SLOTS: Thu 18:00 Jiu-Jitsu still books alongside the Muay Thai hour", () => {
  assert.equal(validateSlot(THU, "18:00", "adult", "jiu", SLOTS).ok, true);
});

// ---- regression net: ordinary slots keep working -------------------------

test("SLOTS: everyday bookings still validate", () => {
  assert.equal(validateSlot(SAT, "09:00", "adult", "jiu", SLOTS).ok, true); // Fundamentos
  assert.equal(validateSlot(MON, "16:00", "kid", "muay", SLOTS).ok, true); // Muay Thai Kids
  assert.equal(validateSlot(MON, "07:00", "adult", "muay", SLOTS).ok, true);
  assert.equal(validateSlot(THU, "21:00", "adult", "box", SLOTS).ok, true);
});

// ---- shape ---------------------------------------------------------------

test("SLOTS: every entry is well-formed and uses a real service key", () => {
  const keys = new Set(CLIENT.services.map((s) => s.key));
  assert.ok(SLOTS.length > 0);
  for (const s of SLOTS) {
    assert.ok(keys.has(s.discipline), `unknown discipline '${s.discipline}'`);
    assert.ok(s.audience === "adult" || s.audience === "kid", `bad audience '${s.audience}'`);
    assert.match(s.time, /^\d{2}:\d{2}$/);
    assert.ok(s.weekday >= 0 && s.weekday <= 6, `bad weekday ${s.weekday}`);
  }
});

test("SLOTS: unknown discipline gets the self-defense corrective", () => {
  const r = validateSlot(SAT, "09:00", "adult", "defensa personal (mujeres)", SLOTS);
  assert.equal(r.ok, false);
  assert.match(r.reason ?? "", /not a bookable discipline/);
  // Owner policy 2026-08-25: route self-defense to all four disciplines.
  assert.match(r.reason ?? "", /foundations of MMA/);
  assert.match(r.reason ?? "", /jiu, muay, mma or box/);
});
