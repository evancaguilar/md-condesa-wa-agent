// "Me queda lejos" (owner review 2026-11-30): the reply is steered by a
// per-turn <context> line, not by a one-line slogan in the persona.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDistanceObjection, isObjection } from "../src/pipeline/decline.js";
import { buildContextBlock, distanceObjectionLines } from "../src/brain/prompt.js";
import type { Contact, ConvoContext, StoredMessage } from "../src/types.js";

const PHONE = "5215500000001";

function msg(direction: "in" | "out_bot", body: string): StoredMessage {
  return { wamid: `w${Math.random()}`, phone: PHONE, direction, body, ts: 0, meta: null } as StoredMessage;
}
function ctx(over: Partial<ConvoContext> = {}): ConvoContext {
  const contact = { phone: PHONE, name: null, lang: "es", status: "lead", qualification: null } as unknown as Contact;
  return {
    phone: PHONE, contact, history: [], nowCdmx: "2026-11-30T17:07:00-06:00", weekday: "lunes",
    windowOpen: true, trainingWheels: false, ...over,
  };
}

for (const s of [
  "Gracias. Me queda lejos",
  "me queda bastante lejos",
  "Me encantaría pero me queda muy retirado",
  "Estoy lejos en tlahuac, gracias",
  "vivo lejos",
  "no me queda cerca",
]) {
  test(`isDistanceObjection: ${s}`, () => {
    assert.equal(isDistanceObjection(s), true);
    assert.equal(isObjection(s), true);
  });
}

for (const s of [
  "¿Está muy lejos del metro?",
  "no me queda lejos",
  "está muy caro",
  "no me alcanza",
  "yo no soy de México",
  "no vivo en CDMX, me queda lejos",
  "Gracias",
]) {
  test(`isDistanceObjection stays false: ${s}`, () => assert.equal(isDistanceObjection(s), false));
}

test("price and out-of-town are still objections for the follow-up stop", () => {
  assert.equal(isObjection("está muy caro"), true);
  assert.equal(isObjection("yo no soy de México"), true);
});

// The conversation from the review, anonymised.
const THREAD: StoredMessage[] = [
  msg("in", "Hola! Quiero info de las clases en la mañana ☀️"),
  msg("out_bot", "Hola 🙌 En la mañana tenemos Jiu-Jitsu, Muay Thai y MMA. ¿Qué día y a qué hora te gustaría venir?"),
  msg("in", "Ubicación"),
  msg("out_bot", "Estamos en Av. México 49. ¿Te gustaría venir mañana martes a las 9 o 10 am?"),
  msg("in", "Gracias. Me queda lejos"),
];

test("replay: the distance line reaches the brain on the objection turn", () => {
  const lines = distanceObjectionLines(ctx({ history: THREAD }));
  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.ok(line.startsWith("objeción de distancia:"));
  assert.ok(line.includes("sábado o domingo"));
  assert.ok(line.includes("aunque la campaña"));
  assert.ok(line.includes("NO repitas el día ni la hora"));
  assert.ok(line.includes("lead_declined"));
  const block = buildContextBlock(
    ctx({
      history: THREAD,
      campaign: { name: "fw mañanas", info: "usando SOLO el horario matutino del KB" } as ConvoContext["campaign"],
    }),
  );
  assert.ok(block.includes("objeción de distancia:"));
});

test("only the lead's latest messages count", () => {
  assert.deepEqual(distanceObjectionLines(ctx({ history: THREAD.slice(0, 3) })), []);
  const movedOn = [...THREAD, msg("out_bot", "Entiendo 🙌 ¿Te late el sábado a las 9 am?"), msg("in", "va, el sábado")];
  assert.deepEqual(distanceObjectionLines(ctx({ history: movedOn })), []);
  // A burst: the objection and a courtesy line sent together.
  const burst = [...THREAD.slice(0, 4), msg("in", "Me queda lejos"), msg("in", "Gracias")];
  assert.equal(distanceObjectionLines(ctx({ history: burst })).length, 1);
});

test("said it again after the re-invite: goodbye only, no second offer", () => {
  const again = [...THREAD, msg("out_bot", "Entiendo 🙌 ¿Te late el sábado a las 9 am?"), msg("in", "no, de verdad me queda muy lejos")];
  const [line] = distanceObjectionLines(ctx({ history: again }));
  assert.ok(line);
  assert.ok(line.includes("despídete corto y cálido"));
  assert.ok(!line.includes("¿Te late el sábado"));
});

test("no line when a class is already booked, for questions, or out of town", () => {
  assert.deepEqual(
    distanceObjectionLines(ctx({ history: THREAD, recordedBooking: { ts: 0, trialDate: "2026-12-05" } as ConvoContext["recordedBooking"] })),
    [],
  );
  assert.deepEqual(distanceObjectionLines(ctx({ history: [msg("in", "¿Está muy lejos del metro?")] })), []);
  assert.deepEqual(distanceObjectionLines(ctx({ history: [msg("in", "yo no soy de México")] })), []);
  assert.ok(!buildContextBlock(ctx({ history: [msg("in", "hola")] })).includes("objeción de distancia"));
});
