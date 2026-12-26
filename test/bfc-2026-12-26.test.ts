// Sat 2026-12-26: no Baby Fight Club (Evan, 2026-12-25). Three trials were
// booked for the 14:15 class; nothing may go out for it, the bot must not
// offer or book it, and every other Saturday class stays as it is.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CLIENT } from "../src/client.gen.js";
import { validateSlot } from "../src/brain/tools.js";
import { upcomingBandSlots } from "../src/cron/next-slot.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import { trialDayCheck } from "../src/services/trial-day-check.js";

const SAT = "2026-12-26";
const closed = CLIENT.closedDates ?? [];
const fri = cdmxToEpoch(2026, 12, 25, 20, 30);

test("the 14:15 Baby Fight Club trial does not run; the other Saturday trials do", () => {
  const v = trialDayCheck(cdmxToEpoch(2026, 12, 26, 14, 15), closed);
  assert.equal(v.runs, false);
  for (const [h, m] of [[9, 0], [10, 0], [11, 0], [12, 0], [13, 15], [14, 0]] as const) {
    assert.equal(trialDayCheck(cdmxToEpoch(2026, 12, 26, h, m), closed).runs, true, `${h}:${m}`);
  }
  // The next Saturday is an ordinary day.
  assert.equal(trialDayCheck(cdmxToEpoch(2027, 1, 2, 14, 15), closed).runs, true);
});

test("book_trial refuses Baby Fight Club that Saturday and accepts the next two classes", () => {
  for (const aud of ["kid", "adult"]) {
    assert.equal(validateSlot(SAT, "14:15", aud, "baby").ok, false, aud);
    assert.equal(validateSlot("2026-12-30", "13:00", aud, "baby").ok, true, aud);
    assert.equal(validateSlot("2027-01-02", "14:15", aud, "baby").ok, true, aud);
  }
  assert.equal(validateSlot(SAT, "10:00", "adult", "muay").ok, true);
  assert.equal(validateSlot(SAT, "11:00", "kid", "jiu").ok, true);
  assert.equal(validateSlot(SAT, "11:00", "adult", "muay").ok, false); // sparring
});

test("the next Baby Fight Club offered is Wed Dec 30, then Sat Jan 2", () => {
  const baby = upcomingBandSlots("baby", null, fri, 4, { ageMonths: 24 });
  assert.deepEqual(baby.slice(0, 2).map((s) => `${s.date} ${s.time}`), ["2026-12-30 13:00", "2027-01-02 14:15"]);
  const adults = upcomingBandSlots("adults", null, fri, 40).filter((s) => s.date === SAT);
  assert.deepEqual([...new Set(adults.map((s) => s.time))], ["09:00", "10:00", "12:00", "14:00"]);
});
