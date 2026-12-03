// Owner, 2026-12-03: Baby Fight Club Saturday trial moved 2:00 pm → 2:15 pm
// (the 2:15 class is Nivel 2 + trial; 3:00 pm Nivel 1 is enrolled-only; the
// old 3:45 pm class is gone). Wednesday 1 pm trial and Friday 12 pm Nivel 0
// are unchanged; adult Box stays Saturday 2 pm. Grid facts from slots.gen.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { validateSlot } from "../src/brain/tools.js";
import { SLOTS } from "../src/brain/slots.gen.js";
import { findSlotClaimIssues } from "../src/brain/slot-claims.js";
import { parseAllTimes } from "../src/services/booking-claims.js";
import { time12h } from "../src/cron/next-slot.js";

const SAT = "2026-12-05";
const SAT_WD = 5;
const THU_WD = 3;

test("BFC 2026-12-03: Saturday 14:15 baby trial books (both audiences); 14:00 and 15:00 do not", () => {
  for (const aud of ["kid", "adult"] as const) {
    assert.equal(validateSlot(SAT, "14:15", aud, "baby", SLOTS).ok, true, aud);
    assert.equal(validateSlot(SAT, "14:00", aud, "baby", SLOTS).ok, false, aud);
    assert.equal(validateSlot(SAT, "15:00", aud, "baby", SLOTS).ok, false, aud);
  }
  // Adult Box keeps its Saturday 2 pm.
  assert.equal(validateSlot(SAT, "14:00", "adult", "box", SLOTS).ok, true);
});

test("BFC 2026-12-03: 2:15 pm formats and parses", () => {
  assert.equal(time12h("14:15"), "2:15 pm");
  assert.deepEqual(parseAllTimes("el sábado a las 2:15 pm"), ["14:15"]);
});

test("BFC 2026-12-03: 'sábado a las 2:15 pm' passes for a baby lead", () => {
  for (const wd of [THU_WD, SAT_WD]) {
    const issues = findSlotClaimIssues(
      "¡Claro! 🙌 La clase de prueba de Baby Fight Club es el sábado a las 2:15 pm. ¿Les queda bien?",
      wd,
      { band: "baby", discipline: "baby" },
    );
    assert.deepEqual(issues.map((i) => i.note), []);
  }
});

test("BFC 2026-12-03: 'sábado a las 2 pm' Baby Fight Club is flagged", () => {
  const issues = findSlotClaimIssues(
    "¡Claro! 🙌 La clase de prueba de Baby Fight Club es el sábado a las 2 pm. ¿Les queda bien?",
    THU_WD,
    { band: "baby", discipline: "baby" },
  );
  assert.ok(issues.length > 0, JSON.stringify(issues));
});

import { scheduleImageOnFor } from "../src/services/schedule-image-core.js";
import { thinkingParam } from "../src/brain/claude.js";

test("schedule image: never for Baby Fight Club leads until it is redrawn", () => {
  assert.equal(scheduleImageOnFor(true, "baby"), false);
  assert.equal(scheduleImageOnFor(true, "adults"), true);
  assert.equal(scheduleImageOnFor(true, null), true);
  assert.equal(scheduleImageOnFor(false, "adults"), false);
});

test("thinkingParam: claude-opus-5-5 always thinks (disabled is a 400 there)", () => {
  assert.deepEqual(thinkingParam("claude-opus-5-5", undefined), { type: "adaptive" });
  assert.deepEqual(thinkingParam("claude-opus-5-5", { type: "disabled" }), { type: "adaptive" });
  assert.deepEqual(thinkingParam("claude-sonnet-5", undefined), { type: "disabled" });
});

test("schedule image: a baby lead is recognised from the text before the profile says so", () => {
  assert.equal(scheduleImageOnFor(true, null, "Hola, mi bebé tiene 2 años, ¿me mandas el horario?"), false);
  assert.equal(scheduleImageOnFor(true, "adults", "Le toca Baby Fight Club: miércoles 1 pm"), false);
  assert.equal(scheduleImageOnFor(true, null, "tiene 18 meses"), false);
  assert.equal(scheduleImageOnFor(true, null, "Quiero Muay Thai, salgo a las 8"), true);
  assert.equal(scheduleImageOnFor(true, null, "mi hijo tiene 12 años"), true);
});
