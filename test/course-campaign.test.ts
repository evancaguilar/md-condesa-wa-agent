// Paid-course campaigns (ported 2026-12-08 from the unshipped 2026-12-05 work,
// "Curso de Invierno 2026"): a paid course sold by people, with its own dates
// and hours in the campaign info. Its leads are parents, the class-grid claims
// check does not judge the course's hours, and no trial-class machinery speaks
// to them. Keyed on the course config (client.mjs `courses`, services/course.ts)
// instead of the 2026-12-05 name regex.

import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyProgram } from "../src/cron/nudge-copy.js";
import { isCourseLead, skipClaimsForCourse } from "../src/services/course.js";
import { scheduleImageLines } from "../src/brain/prompt.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Contact, StoredMessage } from "../src/types.js";

const NOW = cdmxToEpoch(2026, 12, 7, 11, 0, 0);

test("isCourseLead: campaigns the course config matches, only while the course runs", () => {
  for (const n of ["Curso de Invierno 2026", "Guerreros de Invierno", "Campamento de invierno — Guerreros"]) {
    assert.equal(isCourseLead(n, NOW), true, n);
  }
  for (const n of [null, undefined, "", "Kids", "fw mma (anuncios generales)", "Blindaje 8", "Reto Gladiador", "mañanas (promo $999)", "Sitio web"]) {
    assert.equal(isCourseLead(n, NOW), false, String(n));
  }
  assert.equal(isCourseLead("Curso de Invierno 2026", cdmxToEpoch(2027, 1, 7, 9, 0, 0)), false, "after the last day");
});

test("classifyProgram: a course lead with no stored age is a parent (kids), never an adult student", () => {
  assert.equal(classifyProgram(null, "Curso de Invierno 2026"), "kids");
  // The stored qualification still wins over the campaign guess.
  const teen = { qualification: JSON.stringify({ child_age_months: 14 * 12 }) } as Contact;
  assert.notEqual(classifyProgram(teen, "Curso de Invierno 2026"), "adults");
  assert.equal(classifyProgram(null, "fw mma (anuncios generales)"), "adults");
});

test("skipClaimsForCourse: course dates and hours skip the grid; trial-class talk does not", () => {
  const C = "Curso de Invierno 2026";
  assert.equal(skipClaimsForCourse(C, "Son 3 semanas, de lunes a miércoles. Hay dos horarios: de 9 am a 2 pm o de 9 am a 12 pm.", NOW), true);
  assert.equal(skipClaimsForCourse(C, "La semana del 21 al 23 de diciembre de 9 am a 12 pm cuesta $1,550.", NOW), true);
  // The chat moved on to the regular classes: the grid is the truth again.
  assert.equal(skipClaimsForCourse(C, "Claro, su clase de prueba de Kids puede ser el lunes a las 4 pm.", NOW), false);
  // The bonus month is the course's own offer, not trial talk.
  assert.equal(skipClaimsForCourse(C, "El curso completo de 9 am a 2 pm queda en $4,970. Incluye la playera, un certificado y un mes de clases gratis para él y otro para ti.", NOW), true);
  assert.equal(skipClaimsForCourse(C, "Incluye un mes de clases gratis. Y si quieren, su clase de prueba gratis es hoy a las 4 pm.", NOW), false);
  assert.equal(skipClaimsForCourse(C, "Tu día gratis puede ser mañana a las 5 pm.", NOW), false);
  // Any other campaign is always checked.
  assert.equal(skipClaimsForCourse("Kids", "Lunes a miércoles de 9 am a 2 pm.", NOW), false);
  assert.equal(skipClaimsForCourse(null, "Lunes a miércoles de 9 am a 2 pm.", NOW), false);
});

test("schedule image: off for a course lead (the image is the regular class grid)", () => {
  const history = [{ direction: "in", body: "¿Qué horario tienen?", ts: 1 }] as StoredMessage[];
  const base = { history, nowCdmx: "2026-12-07T11:00", contact: { qualification: null } as Contact };
  const course = scheduleImageLines({ ...base, campaign: { name: "Curso de Invierno 2026", info: "" } });
  assert.equal(course.length, 1);
  assert.match(course[0]!, /DESACTIVADA/);
  assert.deepEqual(scheduleImageLines({ ...base, campaign: { name: "Kids", info: "" } }), []);
});
