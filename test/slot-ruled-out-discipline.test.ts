// A discipline the reply names only to rule it out is not an offer
// (2026-12-01, replay suite: a correct Mini Muay Thai answer was held for a
// person because "no Jiu-Jitsu" was paired with the 3:15 pm hour).

import { test } from "node:test";
import assert from "node:assert/strict";
import { findSlotClaimIssues } from "../src/brain/slot-claims.js";

// Monday = 0 in the grid's weekday convention.
const MONDAY = 0;
const MINI = { band: "mini" as const, discipline: null, ageMonths: 54 };

test("«es Mini Muay Thai, no Jiu-Jitsu … miércoles 3:15 pm» is not a Jiu-Jitsu offer", () => {
  const reply =
    "A esa edad es Mini Muay Thai, no Jiu-Jitsu 🙌 Las clases son lunes y miércoles 3:15 pm, o sábado 1:15 pm. ¿Les late venir el miércoles? La niña a las 3:15 pm a Mini Muay Thai.";
  assert.deepEqual(findSlotClaimIssues(reply, MONDAY, MINI), []);
});

test("an actual Jiu-Jitsu offer at a Mini hour is still flagged", () => {
  const reply = "¡Claro! El miércoles a las 3:15 pm tenemos Jiu-Jitsu para su edad. ¿Les late?";
  assert.ok(findSlotClaimIssues(reply, MONDAY, MINI).length > 0);
});

test("«en vez de MMA» rules a discipline out; a later plain mention of it counts again", () => {
  const adults = { band: "adults" as const, discipline: null, ageMonths: null };
  // Tuesday 7 pm has Jiu-Jitsu and Muay Thai, no MMA: the offer is Jiu-Jitsu.
  const ok = "En vez de MMA, mañana martes a las 7 pm puedes probar Jiu-Jitsu 🙌";
  assert.deepEqual(findSlotClaimIssues(ok, MONDAY, adults), []);
  // MMA offered for real at an hour it does not run.
  const bad = "Mañana martes a las 7 pm tenemos MMA 🙌";
  assert.ok(findSlotClaimIssues(bad, MONDAY, adults).length > 0);
});
