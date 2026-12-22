// Hand-off hold (2026-11-30): a "you haven't booked your free class" nudge never
// goes to a lead whose chat moved past that point. Pure rules
// (src/pipeline/handoff.ts), then the real conversation of one lead replayed
// on in-memory SQLite (node:sqlite) behind the D1 surface with a fake CDMX
// clock: arm time, the day-1 send, the extended send, the panel reset.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  HANDOFF_HOLD_KINDS,
  HANDOFF_HOLD_SECONDS,
  asksPrivateClass,
  chatStop,
  encodeHandoffMarker,
  handoffKey,
  handoffLive,
  handoffNote,
  isHandoffHoldKind,
  parseHandoffMarker,
  PROMISE_TASK_REUSE_SEC,
  parsePromiseTask,
  promiseSentence,
  promiseTaskPlan,
  promiseTaskText,
  promiseWho,
  promisesHumanContact,
  routeHandoffSource,
  scheduleDoesNotFit,
  type ChatMessage,
} from "../src/pipeline/handoff.js";
import { applyHandoff, clearHandoff, getHandoffMarker, handoffCancelSql } from "../src/services/handoff-hold.js";
import { ALL_NUDGE_KINDS, armNudges, processExtendedNudge, processNudge, withChatStop } from "../src/cron/nudges.js";
import { EMPTY_FACTS, isOwnNudge } from "../src/cron/nudge-context.js";
import { FULL_CHAIN_POLICY } from "../src/cron/nudge-policy.js";
import { HOLDING_LINE, classifyEscalation, escalationNeedsTask } from "../src/services/slack-timeouts.js";
import { HOLDING_LINE_EN } from "../src/services/holding-line.js";
import { handoffAckTexts } from "../src/pipeline/promo-button.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { Env } from "../src/types.js";

const PHONE = "5215512345678";
const H = 3600;

// ---- the bot's promise -------------------------------------------------------

for (const s of [
  // the two real messages (2026-11-30)
  "¡Claro que sí! 🙌 Sí damos clases privadas, justo pensadas para horarios como el tuyo. Nuestro gerente de ventas te va a contactar para ayudarte personalmente y ver la mejor opción para tu hijo.",
  "¡Con gusto! 🙌 En breve te contacta nuestro equipo para lo de las clases privadas.",
  // the persona's wording
  "¡Claro! 🙌 Sí damos clases privadas. Nuestro gerente de ventas te va a contactar para ayudarte personalmente.",
  "En un momento te escribe alguien del equipo 🙌",
  "Un asesor te contacta hoy mismo.",
  "Un asesor les va a escribir para ver los detalles",
  "Te paso con un asesor para lo del pago.",
  "Ya le pasé tus datos al gerente de ventas.",
  "Nuestro equipo se va a comunicar contigo mañana.",
  "Nos pondremos en contacto contigo en cuanto tengamos el horario.",
  "Te marcamos en un ratito para platicarlo",
  "Te va a contactar nuestro gerente de ventas.",
  "Our sales manager will reach out to you shortly.",
  "Someone from our team will message you today.",
  "We'll get in touch tomorrow!",
]) {
  test(`promisesHumanContact: ${s.slice(0, 60)}`, () => assert.equal(promisesHumanContact(s), true));
}

for (const s of [
  HOLDING_LINE,
  HOLDING_LINE_EN,
  "¿Quieres que te contacte un asesor?",
  "¿Te late venir hoy a las 4 pm? Prueban Muay Thai y luego Jiu-Jitsu a las 5 pm.",
  "Ya le pasé al coach que buscas bajar de peso 💪 Mañana te espera a las 7 pm.",
  "El coach te va a recibir en recepción 10 minutos antes.",
  "Si prefieres otro horario, escríbenos aquí.",
  "¡Hola! Veo que todavía no has agendado el día gratuito de tu peque 🙂\nLes puedo apartar lugar en Jiu-Jitsu el sábado a las 11:00 am (y Muay Thai a las 12:00 pm) — ¿les late?",
  "Nuestro equipo de coaches tiene más de 10 años de experiencia.",
  "Estamos en Av. México 49, 1er piso, Condesa.",
  "",
]) {
  test(`promisesHumanContact stays false: ${s.slice(0, 60)}`, () => assert.equal(promisesHumanContact(s), false));
}

test("the promo hand-off acks count as a promise (a person answers those taps)", () => {
  const acks = handoffAckTexts();
  assert.ok(acks.length > 0);
  for (const a of acks.filter((t) => /equipo|team/i.test(t))) assert.equal(promisesHumanContact(a), true, a);
});

// ---- the lead's own words ----------------------------------------------------

for (const s of [
  "Me gustaría que fuera ambos, en realidad me interesa más para el. \nTienen clases privadas?\nTengo horarios complicados y me gustaría más poder adaptar algún profesor para el.",
  "¿Dan clases particulares?",
  "Busco un profesor particular para mi hijo",
  "Quiero entrenamiento personal",
  "Cuánto cuesta una clase privada?",
  "do you offer private lessons?",
  "I'd prefer one-on-one",
]) {
  test(`asksPrivateClass: ${s.slice(0, 50)}`, () => assert.equal(asksPrivateClass(s), true));
}
for (const s of ["No quiero clases privadas, prefiero el grupo", "Quiero la clase de prueba", "¿Las clases son personalizadas?", "Hola", ""]) {
  test(`asksPrivateClass stays false: ${s.slice(0, 50)}`, () => assert.equal(asksPrivateClass(s), false));
}

for (const s of [
  "Tengo horarios complicados y me gustaría más poder adaptar algún profesor para el.",
  "La verdad no me acomodan los horarios",
  "Los horarios no me quedan",
  "Ningún horario me queda, gracias",
  "No puedo en ninguno de sus horarios",
  "Mi horario es muy variable",
  "Those times don't work for me",
]) {
  test(`scheduleDoesNotFit: ${s.slice(0, 50)}`, () => assert.equal(scheduleDoesNotFit(s), true));
}
for (const s of [
  "Hoy no puedo",
  "Es que yo salgo de mi trabajo a las 5",
  "Más tarde no tienen clases?",
  "¿No les quedan horarios en la tarde?",
  "El sábado no me queda",
  "¿Qué horarios tienen?",
]) {
  test(`scheduleDoesNotFit stays false (a slot constraint or a question): ${s}`, () => assert.equal(scheduleDoesNotFit(s), false));
}

// ---- marker ------------------------------------------------------------------

test("marker: encode / parse / live for 7 days / cleared is not live / garbage is no marker", () => {
  const raw = encodeHandoffMarker({ ts: 1000, source: "promise", text: "x".repeat(400) });
  const m = parseHandoffMarker(raw);
  assert.deepEqual(m, { ts: 1000, source: "promise", text: "x".repeat(160) });
  assert.equal(handoffLive(m, 1000 + HANDOFF_HOLD_SECONDS - 1), true);
  assert.equal(handoffLive(m, 1000 + HANDOFF_HOLD_SECONDS), false);
  assert.equal(handoffLive(parseHandoffMarker(encodeHandoffMarker({ ts: 1000, source: "task", cleared: true })), 1001), false);
  assert.equal(parseHandoffMarker(null), null);
  assert.equal(parseHandoffMarker("not json"), null);
  assert.equal(parseHandoffMarker('{"ts":"x"}'), null);
  assert.equal(handoffKey(PHONE), `handoff:${PHONE}`);
});

test("hold kinds = every nudge kind, and nothing that follows a booked class or a human's decision", () => {
  for (const k of ALL_NUDGE_KINDS) assert.equal(isHandoffHoldKind(k), true, k);
  // …plus the paid-course follow-ups (services/course.ts), which chase the same way.
  assert.deepEqual(
    [...HANDOFF_HOLD_KINDS].sort(),
    [...new Set([...ALL_NUDGE_KINDS, "nudge_6h", "course_same_day", "course_next_day", "course_early_price", "course_last_call"])].sort(),
  );
  for (const k of ["trial_confirm", "day_before", "same_day", "no_show_hoy", "post_trial_d2", "custom", "staff_later", "blast", "student_kit"]) {
    assert.equal(isHandoffHoldKind(k), false, k);
  }
});

test("routeHandoffSource: escalate / task-kind draft / promised contact set it; a plain reply, a booking, a complaint or an opt-out do not", () => {
  const kind = (reason: string) => classifyEscalation(reason);
  const src = (action: string, reason: string | null, message?: string) =>
    routeHandoffSource({
      action,
      escalationKind: reason ? kind(reason) : null,
      needsTask: escalationNeedsTask(reason ? kind(reason) : null),
      ...(message !== undefined ? { message } : {}),
    });
  assert.equal(src("escalate", "quiere inscribir a un menor"), "escalation");
  assert.equal(src("draft", "clase_privada: pide clases privadas para su hijo", "Sí damos clases privadas."), "task");
  assert.equal(src("draft", "visitante de fuera, pregunta por pase de día", "Te confirmo en un momento"), "task");
  // The lead-A turn: the model left escalation_reason EMPTY — the text alone sets it.
  assert.equal(src("draft", null, "Sí damos clases privadas. Nuestro gerente de ventas te va a contactar."), "promise");
  assert.equal(src("send", null, "¡Con gusto! 🙌 En breve te contacta nuestro equipo para lo de las clases privadas."), "promise");
  assert.equal(src("send", null, "¿Te late venir hoy a las 4 pm?"), null);
  assert.equal(src("draft", "duda de horario", "Tenemos Muay Thai a las 7 pm"), null);
  assert.equal(src("book", null, "Listo, te esperamos"), null);
  // A complaint is the declined stop's business; an opt-out is a baja.
  assert.equal(src("escalate", "complaint: está molesto"), null);
  assert.equal(src("draft", "opt_out", "ok"), null);
});

test("notes: one ops line per hold", () => {
  assert.match(handoffNote(PHONE, "promise", 2), /quedó en manos del equipo .*prometió.*2 envío\(s\) pendientes cancelados.*Reactivar seguimiento/);
  assert.doesNotMatch(handoffNote(PHONE, "task", 0), /pendientes cancelados/);
});

// ---- the 🤝 promise task (2026-12-21) ----------------------------------------

test("promise task: names the lead, quotes the promising sentence, says how it ends", () => {
  const long =
    "¡Claro, lo tengo presente! 🙌 Para ella serían solo los sábados: 11 am Jiu-Jitsu Kids y 12 pm Muay Thai Kids.\n\n" +
    "Tenemos varias opciones de planes según cuántas clases por semana tome, y justo por eso preferimos platicarlo contigo para recomendarte el que mejor le quede. " +
    "La persona del equipo que te va a escribir te lo explica y te ayuda a agendar su primer sábado 💪";
  assert.ok(promisesHumanContact(long));
  assert.match(promiseSentence(long), /^La persona del equipo que te va a escribir/);
  const t = promiseTaskText({ who: promiseWho("Lead Uno", PHONE), promise: long, leadSaid: "Si, pero sería para entrando el año", chatUrl: "https://x/admin#chats/1" });
  assert.match(t, /^<!here> 🤝 \*Hay que escribirle a Lead Uno · 5215512345678\* — el bot le dijo que alguien del equipo le escribe:/);
  assert.match(t, /> La persona del equipo que te va a escribir/);
  assert.match(t, /Lo último que escribió: «Si, pero sería para entrando el año»/);
  assert.match(t, /<https:\/\/x\/admin#chats\/1\|💬 Abrir chat>/);
  assert.match(t, /Esperando respuesta.*hasta que alguien le escriba por WhatsApp o marque «Ya lo atendí»/);
  assert.doesNotMatch(t, /borrador/);
  // A second promise edits the card: no new @here; a claimed card keeps its owner.
  const again = promiseTaskText({ who: PHONE, promise: "Una persona del equipo te escribe.", leadSaid: "", chatUrl: null, again: true });
  assert.match(again, /^🤝 \*Hay que escribirle a 5215512345678\* — el bot le volvió a decir/);
  assert.doesNotMatch(again, /<!here>|Lo último/);
  assert.match(
    promiseTaskText({ who: PHONE, promise: "Te escribe alguien del equipo.", leadSaid: "", chatUrl: null, again: true, claimedBy: "fer" }),
    /^🙋 \*fer le escribe a 5215512345678\*/,
  );
  assert.equal(promiseWho("  ", PHONE), PHONE);
});

test("promise task: one card per phone within 24 h, garbage state = a fresh card", () => {
  const t0 = 1_800_000_000;
  assert.equal(promiseTaskPlan(null, t0), "post");
  const open = parsePromiseTask(JSON.stringify({ ts: "123.45", at: t0 }));
  assert.deepEqual(open, { ts: "123.45", at: t0 });
  assert.equal(promiseTaskPlan(open, t0 + 3600), "update");
  assert.equal(promiseTaskPlan(open, t0 + PROMISE_TASK_REUSE_SEC), "post");
  assert.equal(parsePromiseTask("{nope"), null);
  assert.equal(parsePromiseTask(JSON.stringify({ at: t0 })), null);
  assert.deepEqual(parsePromiseTask(JSON.stringify({ ts: "1.2", at: t0, claimedBy: "fer", claimedAt: t0 + 5 })), {
    ts: "1.2",
    at: t0,
    claimedBy: "fer",
    claimedAt: t0 + 5,
  });
});

// ---- the conversation (lead A, 2026-11-30 CDMX) ---------------------------

const at = (h: number, m: number, s = 0) => cdmxToEpoch(2026, 11, 30, h, m, s);

const NUDGE_SENT =
  "¡Hola! Veo que todavía no has agendado el día gratuito de tu peque 🙂\nLes puedo apartar lugar en Jiu-Jitsu el sábado a las 11:00 am (y Muay Thai a las 12:00 pm) — ¿les late? Si prefieren otro horario: https://mdcondesa.com/clase-prueba-ninos/";

/** The thread exactly as D1 holds it (bodies as stored; the nudge left out). */
const THREAD_A: ChatMessage[] = [
  { direction: "in", ts: at(11, 49, 33), body: "Hola! Quiero info de las clases de MMA 🥊" },
  { direction: "out_bot", ts: at(11, 49, 36), body: "Hola 🙌 Gracias por escribir a MD Condesa. MMA es lo que ves en la UFC… Tu primera clase es gratis. ¿Qué día te gustaría venir a probar?" },
  { direction: "in", ts: at(11, 50, 14), body: "Es para 2 personas, un adulto y un niño.\nMe gustaría informes de horarios, ubicación y costos por favor" },
  { direction: "out_bot", ts: at(11, 50, 31), body: "¡Con gusto! 🙌 Estamos en Av. México 49, 1er piso, Condesa (junto al Parque México). \n\nPara armarles el horario correcto, ¿qué edad tiene el niño?" },
  { direction: "in", ts: at(11, 51, 10), body: "El tiene 10" },
  { direction: "out_bot", ts: at(11, 51, 25), body: "Perfecto 🙌 Con 10 años le toca el grupo Kids: Muay Thai y Jiu-Jitsu.\n\n¿Les late venir hoy a las 4 pm? Prueban Muay Thai y luego Jiu-Jitsu a las 5 pm." },
  { direction: "in", ts: at(11, 53, 43), body: "Más tarde no tienen clases?" },
  { direction: "in", ts: at(11, 58, 13), body: "Es que yo salgo de mi trabajo a las 5" },
  { direction: "out_bot", ts: at(12, 12, 1), body: "La última clase Kids es de 5 a 6 pm — ¿no podrían llegar poquito después de las 5? \n\nSi no les late, otra opción: vienes tú sola hoy a las 6 o 7 pm." },
  { direction: "in", ts: at(12, 40, 28), body: "Me gustaría que fuera ambos, en realidad me interesa más para el. \nTienen clases privadas?\nTengo horarios complicados y me gustaría más poder adaptar algún profesor para el." },
  { direction: "out_bot", ts: at(12, 56, 0), body: "¡Claro que sí! 🙌 Sí damos clases privadas, justo pensadas para horarios como el tuyo. Nuestro gerente de ventas te va a contactar para ayudarte personalmente y ver la mejor opción para tu hijo." },
  { direction: "in", ts: at(12, 56, 26), body: "Perfecto, muchas gracias!" },
  { direction: "out_bot", ts: at(12, 56, 41), body: "¡Con gusto! 🙌 En breve te contacta nuestro equipo para lo de las clases privadas." },
];
/** When the nudge row came due / the tick that sent it. */
const DUE = at(13, 56, 26);
const TICK = at(14, 0, 52);

test("chatStop — lead A at the tick that sent the nudge: hard stop, with no marker at all", () => {
  const stop = chatStop({ marker: null, recent: THREAD_A, now: TICK });
  assert.equal(stop?.level, "hard");
  assert.equal(stop?.reason, "contact_promised");
  assert.equal(stop?.ts, at(12, 56, 41));
});

test("chatStop — every signal alone is enough", () => {
  // 1. marker only (escalate_to_human: the bot said nothing)
  const m = parseHandoffMarker(encodeHandoffMarker({ ts: at(12, 40, 43), source: "escalation" }));
  assert.equal(chatStop({ marker: m, recent: THREAD_A.slice(0, 10), now: TICK })?.reason, "handoff");
  // 2. no marker, the bot answered the private-class question WITHOUT a promise
  const noPromise = [...THREAD_A.slice(0, 10), { direction: "out_bot", ts: at(12, 56, 0), body: "¡Claro! Sí damos clases privadas 🙌" }];
  const s2 = chatStop({ marker: null, recent: noPromise, now: TICK });
  assert.equal(s2?.level, "hard");
  assert.equal(s2?.reason, "asked_private");
  // 3. only "the schedule does not fit" → soft (goodbye only)
  const sched = [
    ...THREAD_A.slice(0, 9),
    { direction: "in", ts: at(12, 40, 28), body: "La verdad no me acomodan los horarios" },
    { direction: "out_bot", ts: at(12, 41, 0), body: "Entiendo 🙌 Cualquier cosa aquí estamos." },
  ];
  const s3 = chatStop({ marker: null, recent: sched, now: TICK });
  assert.deepEqual([s3?.level, s3?.reason, s3?.ts], ["soft", "schedule_declined", at(12, 40, 28)]);
});

test("chatStop — a chat that never left the booking flow is not stopped", () => {
  assert.equal(chatStop({ marker: null, recent: THREAD_A.slice(0, 6), now: at(12, 51, 10) }), null); // offered 4 pm, lead silent
  assert.equal(chatStop({ marker: null, recent: THREAD_A.slice(0, 9), now: at(13, 58, 13) }), null); // "salgo a las 5" → slot constraint
  assert.equal(chatStop({ marker: null, recent: [], now: TICK }), null);
});

test("chatStop — a later booking offer of ours ends the hold (ask, promise or marker); our own nudge never does", () => {
  const offer = { direction: "out_bot", ts: at(13, 5, 0), body: "Mientras tanto, ¿les late probar el sábado a las 11:00 am?" };
  const asked = [...THREAD_A.slice(0, 10), { direction: "out_bot", ts: at(12, 56, 0), body: "¡Claro! Sí damos clases privadas 🙌" }];
  assert.equal(chatStop({ marker: null, recent: [...asked, offer], now: TICK }), null);
  assert.equal(chatStop({ marker: null, recent: [...THREAD_A, offer], now: TICK }), null);
  const m = parseHandoffMarker(encodeHandoffMarker({ ts: at(12, 40, 43), source: "task" }));
  assert.equal(chatStop({ marker: m, recent: [...THREAD_A, offer], now: TICK }), null);
  // An offer BEFORE the hand-off lifts nothing (the 12:12 "6 o 7 pm" offer).
  assert.equal(chatStop({ marker: m, recent: THREAD_A.slice(0, 10), now: TICK })?.reason, "handoff");
  // The drip's own copy names a time too — it must not lift the stop for the NEXT step.
  assert.equal(isOwnNudge(NUDGE_SENT), true);
  const nudged = { direction: "out_bot", ts: TICK, body: NUDGE_SENT };
  assert.equal(chatStop({ marker: null, recent: [...asked, nudged], now: TICK + DAY })?.reason, "asked_private");
  assert.equal(chatStop({ marker: null, recent: [...THREAD_A, nudged], now: TICK + DAY })?.reason, "contact_promised");
  assert.equal(chatStop({ marker: m, recent: [...THREAD_A.slice(0, 10), nudged], now: TICK + DAY })?.reason, "handoff");
});

// Two more real threads from the 2026-11-30 scan of the 200 leads with a nudge queued.
test("chatStop — lead B: private self-defense class, task opened, promise auto-sent, then the 13:20 nudge: stopped", () => {
  const mm: ChatMessage[] = [
    { direction: "in", ts: at(11, 8, 0), body: "Hola buen día!" },
    { direction: "out_bot", ts: at(11, 8, 20), body: "¡Buen día! 🙌 Tenemos Jiu-Jitsu, Muay Thai, MMA y Box, y no necesitas experiencia. ¿Te late venir hoy a las 6 pm? Pruebas Jiu-Jitsu y luego Muay Thai 😄" },
    { direction: "in", ts: at(11, 9, 30), body: "Quisiera agendar una clase privada de defensa personal" },
    { direction: "out_bot", ts: at(11, 26, 0), body: HOLDING_LINE },
    { direction: "out_bot", ts: at(12, 10, 0), body: "¡Claro! 🙌 Sí damos clases privadas de defensa personal. Nuestro gerente de ventas te va a contactar para ayudarte personalmente." },
    { direction: "in", ts: at(12, 11, 0), body: "Ok!" },
    { direction: "out_bot", ts: at(12, 11, 20), body: "¡Perfecto! Cualquier duda, aquí estamos 🙏" },
    { direction: "in", ts: at(12, 16, 0), body: "Gracias" },
    { direction: "out_bot", ts: at(12, 16, 20), body: "¡Con gusto! Cualquier cosa aquí estamos 🙏" },
  ];
  assert.equal(chatStop({ marker: null, recent: mm, now: at(13, 20) })?.reason, "contact_promised");
  // Even before the promise went out (the draft sat 60 min): her own ask is enough.
  assert.equal(chatStop({ marker: null, recent: mm.slice(0, 4), now: at(12, 0) })?.reason, "asked_private");
  // The row still queued for 20:16 tonight, and the d2 after it.
  assert.equal(chatStop({ marker: null, recent: mm, now: at(20, 16) })?.level, "hard");
  assert.equal(chatStop({ marker: null, recent: mm, now: at(20, 16) + DAY })?.level, "hard");
});

test("chatStop — lead C: the promise came WITH a trial offer and she kept booking: not stopped", () => {
  const d = (day: number, h: number, m: number) => cdmxToEpoch(2026, 11, day, h, m, 0);
  const y: ChatMessage[] = [
    { direction: "in", ts: d(24, 15, 22), body: "Hola! Quiero info de las clases de Jiu-Jitsu para adultos y clases privadas" },
    { direction: "out_bot", ts: d(24, 15, 25), body: "¡Hola! 🙌 Jiu-Jitsu para adultos es grappling (sin golpes)… Sí damos clases privadas también — nuestro gerente de ventas te contacta para verlo contigo 💪 Mientras tanto, ¿te late venir hoy a tu clase de prueba gratis a las 6 pm?" },
  ];
  assert.equal(promisesHumanContact(y[1]!.body), true);
  assert.equal(chatStop({ marker: null, recent: y, now: d(24, 16, 25) }), null);
  // With the task-kind marker the router sets at 15:22 — same answer.
  const m = parseHandoffMarker(encodeHandoffMarker({ ts: d(24, 15, 22) + 42, source: "task" }));
  assert.equal(chatStop({ marker: m, recent: y, now: d(24, 16, 25) }), null);
  const later: ChatMessage[] = [
    ...y,
    { direction: "in", ts: d(26, 10, 3), body: "holaaa me interesa el Muay Thai" },
    { direction: "out_bot", ts: d(26, 10, 4), body: "¡Va! 🙌 Entonces te late Muay Thai hoy a las 6 pm. ¿Te queda bien?" },
    { direction: "in", ts: d(26, 10, 5), body: "me suena super, de casualidad tienes disponibilidad mañana" },
    { direction: "out_bot", ts: d(26, 10, 5) + 30, body: "Claro que sí 🙌 Mañana viernes te late Muay Thai a las 7 am (y de pilón Jiu-Jitsu a las 8 am)?" },
  ];
  assert.equal(chatStop({ marker: m, recent: later, now: d(30, 18, 5) }), null);
  // Direct send: the router sets the marker in the same second the reply is stored.
  const same = parseHandoffMarker(encodeHandoffMarker({ ts: d(24, 15, 25), source: "promise" }));
  assert.equal(chatStop({ marker: same, recent: y, now: d(24, 16, 25) }), null);
  const promiseOnly = [y[0]!, { direction: "out_bot", ts: d(24, 15, 25), body: "Sí damos clases privadas. Nuestro gerente de ventas te va a contactar." }];
  assert.equal(chatStop({ marker: same, recent: promiseOnly, now: d(24, 16, 25) })?.level, "hard");
});

test("chatStop — the hold ends on its own after 7 days, and «Reactivar seguimiento» ends it at once", () => {
  const promiseTs = at(12, 56, 41);
  assert.equal(chatStop({ marker: null, recent: THREAD_A, now: promiseTs + HANDOFF_HOLD_SECONDS - 60 })?.level, "hard");
  assert.equal(chatStop({ marker: null, recent: THREAD_A, now: at(12, 40, 28) + HANDOFF_HOLD_SECONDS + 60 * 60 }), null);
  const live = parseHandoffMarker(encodeHandoffMarker({ ts: promiseTs, source: "promise" }));
  assert.equal(chatStop({ marker: live, recent: [], now: promiseTs + HANDOFF_HOLD_SECONDS + 1 }), null);
  // Staff lifted it at 15:00: nothing said before counts, something promised after does.
  const cleared = parseHandoffMarker(encodeHandoffMarker({ ts: at(15, 0), source: "promise", cleared: true }));
  assert.equal(chatStop({ marker: cleared, recent: THREAD_A, now: at(16, 0) }), null);
  const again = [...THREAD_A, { direction: "out_human", ts: at(15, 30), body: "Te marcamos mañana para lo de las privadas" }];
  assert.equal(chatStop({ marker: cleared, recent: again, now: at(16, 0) })?.reason, "contact_promised");
});

test("withChatStop: a soft stop becomes a soft deferral; a hard stop or a real deferral leave the facts alone", () => {
  const soft = { level: "soft", reason: "schedule_declined", ts: 500, text: "no me acomodan" } as const;
  assert.deepEqual(withChatStop(EMPTY_FACTS, soft).softDeferral, { ts: 500, text: "no me acomodan" });
  const own = { ...EMPTY_FACTS, softDeferral: { ts: 900, text: "les aviso" } };
  assert.equal(withChatStop(own, soft), own);
  assert.equal(withChatStop(EMPTY_FACTS, { level: "hard", reason: "handoff", ts: 1, text: "" }), EMPTY_FACTS);
  assert.equal(withChatStop(EMPTY_FACTS, null), EMPTY_FACTS);
});

// ---- real SQLite ---------------------------------------------------------------

function sqliteDb(): { raw: DatabaseSync; db: D1Database } {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  for (const stmt of text.split(";").map((s) => s.trim()).filter(Boolean)) {
    try {
      raw.exec(stmt);
    } catch {
      /* ALTERs re-adding a column already in the CREATE */
    }
  }
  for (const sql of INDEX_SQL) raw.exec(sql);
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
      bind(...v: unknown[]) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        return (raw.prepare(sql).get(...(binds as never[])) ?? null) as T | null;
      },
      async run() {
        const r = raw.prepare(sql).run(...(binds as never[]));
        return { results: [], meta: { changes: Number(r.changes) } };
      },
      async all<T>() {
        return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} };
      },
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return { raw, db: { prepare: make } as unknown as D1Database };
}

const envWith = (db: D1Database): Env =>
  ({ DB: db, AIRTABLE_BASE_ID: "appTest", AIRTABLE_TRIALS_TABLE: "Trials" }) as unknown as Env;

async function withClock(now: number, fn: () => Promise<void>): Promise<void> {
  const real = Date.now;
  Date.now = () => now * 1000;
  try {
    await fn();
  } finally {
    Date.now = real;
  }
}

let seq = 0;
function addMsg(raw: DatabaseSync, m: ChatMessage): void {
  raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`).run(`h${++seq}`, PHONE, m.direction, m.body, m.ts);
  if (m.direction === "in") raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(m.ts, PHONE);
}
function addLead(raw: DatabaseSync, createdAt: number): void {
  raw
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, created_at, updated_at) VALUES(?, 'Lead', 'es', 'lead', ?, ?, ?, 0)`,
    )
    .run(PHONE, JSON.stringify({ audience: "kid", child_age_months: 120, program: "kids" }), createdAt, createdAt);
}
type Row = { kind: string; status: string; due_at: number };
const liveRows = (raw: DatabaseSync): Row[] =>
  raw.prepare(`SELECT kind, status, due_at FROM followups WHERE status IN ('scheduled', 'paused') ORDER BY due_at, id`).all() as Row[];
function addRow(raw: DatabaseSync, kind: string, dueAt: number): void {
  raw.prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, ?, ?, 'scheduled', 'seq:test', 0)`).run(PHONE, kind, dueAt);
}

const day1Deps = (sent: string[]) => ({
  async sendText(_e: Env, _p: string, body: string) {
    sent.push(body);
    return "wamid";
  },
  isWindowClosed: () => false,
  campaignName: async () => "fw mma (anuncios generales)",
});
const extDeps = (sent: string[]) => ({
  ...day1Deps(sent),
  async sendTemplate(_e: Env, _p: string, name: string): Promise<string> {
    sent.push(`[template:${name}]`);
    return "wamid";
  },
  templateName: (base: string, lang: string) => `${base}_${lang}`,
  policy: FULL_CHAIN_POLICY,
});

/**
 * Replays the thread: every message is stored at its own time and, exactly as
 * deliverOrDraft / runPostSendEffects do, the drip is (re)armed after each of
 * OUR messages lands; each inbound clears it first (inbound gate 1b).
 */
async function replay(raw: DatabaseSync, db: D1Database, thread: readonly ChatMessage[], afterEach?: (m: ChatMessage) => void): Promise<void> {
  for (const m of thread) {
    await withClock(m.ts, async () => {
      addMsg(raw, m);
      if (m.direction === "in") {
        raw.prepare(`UPDATE followups SET status = 'cancelled' WHERE phone = ? AND status = 'scheduled' AND kind LIKE 'nudge_%'`).run(PHONE);
      } else {
        await armNudges(envWith(db), PHONE);
      }
    });
    afterEach?.(m);
  }
}

test("Lead A replay — control: while the chat is about booking, the drip arms and its nudge goes out", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, at(11, 49, 33));
  await replay(raw, db, THREAD_A.slice(0, 6)); // …bot offered "hoy a las 4 pm", the lead goes quiet
  const live = liveRows(raw);
  assert.ok(live.some((r) => r.kind === "nudge_1h"), "nudge_1h armed");
  assert.ok(live.some((r) => r.kind.startsWith("nudge_d")), "extended chain armed");
  const sent: string[] = [];
  await withClock(at(13, 55, 0), async () => {
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", day1Deps(sent)), "sent");
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /todavía no has agendado/);
  assert.equal(promisesHumanContact(sent[0]!), false, "the drip's own copy is never read as a promise");
});

test("Lead A replay — after «Nuestro gerente de ventas te va a contactar» nothing is armed, by either bot reply", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, at(11, 49, 33));
  const armedAfter = new Map<number, string[]>();
  await replay(raw, db, THREAD_A, (m) => {
    if (m.direction !== "in") armedAfter.set(m.ts, liveRows(raw).map((r) => r.kind));
  });
  // Before the hand-off the drip was live (the chat WAS about booking)…
  assert.ok((armedAfter.get(at(12, 12, 1)) ?? []).includes("nudge_1h"));
  // …and from the promise on, zero rows: not after 12:56:00, not after 12:56:41
  // (the arm that scheduled the nudge she actually got, due 13:56:26).
  assert.deepEqual(armedAfter.get(at(12, 56, 0)), []);
  assert.deepEqual(armedAfter.get(at(12, 56, 41)), []);
  assert.deepEqual(liveRows(raw), []);
});

test("Lead A replay — the row production had (nudge_1h due 13:56:26) is refused at send time: no nudge is sent", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, at(11, 49, 33));
  for (const m of THREAD_A) addMsg(raw, m); // production state: no marker existed
  addRow(raw, "nudge_1h", DUE);
  addRow(raw, "nudge_d2", at(20, 56, 26) + DAY);
  const sent: string[] = [];
  await withClock(TICK, async () => {
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", day1Deps(sent)), "cancelled");
  });
  for (const [kind, when] of [["nudge_d2", TICK + DAY + 7 * H], ["nudge_d4", TICK + 3 * DAY], ["nudge_d7", TICK + 6 * DAY]] as const) {
    await withClock(when, async () => {
      assert.deepEqual(await processExtendedNudge(envWith(db), PHONE, kind, extDeps(sent)), { outcome: "cancelled" }, kind);
    });
  }
  assert.deepEqual(sent, [], "nothing reached the lead");
});

test("Lead A replay — with the router's marker the stop holds even if the thread cannot be read back", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, at(11, 49, 33));
  for (const m of THREAD_A.slice(0, 10)) addMsg(raw, m);
  addRow(raw, "nudge_1h", DUE);
  addRow(raw, "nudge_d2", DUE + DAY);
  addRow(raw, "day_before", DUE + DAY);
  addRow(raw, "custom", DUE + DAY);
  const notes: string[] = [];
  await withClock(at(12, 40, 43), async () => {
    const r = await applyHandoff(db, PHONE, "promise", { text: THREAD_A[10]!.body!, postNote: async (t) => void notes.push(t) });
    assert.deepEqual(r, { cancelled: 2, fresh: true });
    // The second promise of the same hand-off: no new task, no new note.
    assert.deepEqual(await applyHandoff(db, PHONE, "promise", { postNote: async (t) => void notes.push(t) }), { cancelled: 0, fresh: false });
  });
  assert.equal(notes.length, 1);
  assert.deepEqual(liveRows(raw).map((r) => r.kind).sort(), ["custom", "day_before"]);
  // Marker only (the promise messages are NOT in the thread): arm + send refuse.
  const sent: string[] = [];
  await withClock(TICK, async () => {
    await armNudges(envWith(db), PHONE);
    assert.deepEqual(liveRows(raw).map((r) => r.kind).sort(), ["custom", "day_before"]);
    raw.prepare(`UPDATE followups SET status = 'cancelled' WHERE kind IN ('day_before', 'custom')`).run();
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", day1Deps(sent)), "cancelled");
    assert.deepEqual(await processExtendedNudge(envWith(db), PHONE, "nudge_d2", extDeps(sent)), { outcome: "cancelled" });
  });
  assert.deepEqual(sent, []);
});

test("«Reactivar seguimiento»: clearHandoff lifts marker AND thread; the next reply arms the drip again", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, at(11, 49, 33));
  for (const m of THREAD_A) addMsg(raw, m);
  await withClock(at(15, 0), async () => {
    assert.equal(await clearHandoff(db, PHONE), false, "no marker, not forced");
    assert.equal(await clearHandoff(db, PHONE, { force: true }), true);
    assert.equal((await getHandoffMarker(db, PHONE))?.cleared, true);
  });
  await withClock(at(15, 5), async () => {
    addMsg(raw, { direction: "in", ts: at(15, 4), body: "Mejor sí quiero la clase de prueba para él" });
    addMsg(raw, { direction: "out_bot", ts: at(15, 5), body: "¡Va! ¿Les late el sábado a las 11:00 am?" });
    await armNudges(envWith(db), PHONE);
  });
  assert.ok(liveRows(raw).some((r) => r.kind === "nudge_1h"));
});

test("a schedule that does not fit: no day-1 nudge, no mid-chain step — only the goodbye, 7 days later", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, at(11, 49, 33));
  const thread: ChatMessage[] = [
    ...THREAD_A.slice(0, 9),
    { direction: "in", ts: at(12, 40, 28), body: "La verdad no me acomodan los horarios" },
    { direction: "out_bot", ts: at(12, 41, 0), body: "Entiendo 🙌 Cualquier cosa aquí estamos." },
  ];
  await replay(raw, db, thread);
  const live = liveRows(raw);
  assert.equal(live.length, 1, JSON.stringify(live));
  assert.match(live[0]!.kind, /^nudge_d/);
  assert.ok(live[0]!.due_at >= at(12, 40, 28) + 7 * DAY);
  const sent: string[] = [];
  addRow(raw, "nudge_1h", DUE);
  await withClock(TICK, async () => {
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", day1Deps(sent)), "cancelled");
    assert.deepEqual(await processExtendedNudge(envWith(db), PHONE, "nudge_d2", extDeps(sent)), { outcome: "cancelled" });
  });
  assert.deepEqual(sent, []);
});

test("hand-off cancel SQL is phone-scoped (followups UNIQUE(phone, kind, …) autoindex)", () => {
  const { raw } = sqliteDb();
  const sql = handoffCancelSql(HANDOFF_HOLD_KINDS.length);
  assert.match(sql, /WHERE phone = \?1 AND status IN \('scheduled', 'paused'\) AND kind IN \(/);
  const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(PHONE, ...HANDOFF_HOLD_KINDS) as { detail: string }[]).map((r) => r.detail).join(" | ");
  assert.match(plan, /USING INDEX/, plan);
  assert.doesNotMatch(plan, /\bSCAN followups\b(?! USING)/, plan);
});
