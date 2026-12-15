import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SCHEDULE_VALIDATORS,
  clausesOf,
  evaluate,
  figuresIn,
  replyOf,
  validateSpec,
  type EvalEnv,
  type EvalOutcome,
  type ExpectSpec,
  type ScheduleValidator,
  type ToolCall,
} from "../evals/lib/expectations.js";
import type { BrainResult, Contact } from "../src/types.js";

const CONTACT: Contact = {
  phone: "5215500000001",
  name: null,
  lang: "es",
  status: "lead",
  qualification: null,
  human_override_until: null,
  last_inbound_at: 0,
  campaign_id: null,
  ad_ref: null,
  airtable_lead_id: null,
  created_at: 0,
  updated_at: 0,
};

// 2026-12-07 is a Monday.
const ENV: EvalEnv = {
  kb: "Rango: de $1,996 a $2,996 cada 4 semanas. Inscripción $999.",
  nowCdmx: "2026-12-07T12:00",
  contact: CONTACT,
  lastLeadText: "hola",
};

function send(message: string, language: "es" | "en" = "es"): BrainResult {
  return { action: "send", message, language, confidence: "high" };
}
function out(result: BrainResult, toolCalls: ToolCall[] = []): EvalOutcome {
  return { result, toolCalls, bookings: [] };
}
function run(spec: ExpectSpec, result: BrainResult, toolCalls: ToolCall[] = [], env: EvalEnv = ENV) {
  return evaluate(spec, out(result, toolCalls), env);
}

test("replyOf: send/draft message, book followup, '' for escalate and the no-reply sentinel", () => {
  assert.equal(replyOf(send("hola")), "hola");
  assert.equal(replyOf({ action: "draft", message: "x", language: "es", confidence: "low" }), "x");
  assert.equal(replyOf({ action: "escalate", reason: "r", summary: "s" }), "");
  assert.equal(replyOf(send("<sin_respuesta>")), "");
});

test("reply_matches / reply_not_matches", () => {
  const r = send("Claro, mañana a las 6 pm hay Jiu-Jitsu");
  assert.equal(run({ type: "reply_matches", pattern: "6\\s*pm" }, r).pass, true);
  assert.equal(run({ type: "reply_matches", pattern: "7\\s*pm" }, r).pass, false);
  assert.equal(run({ type: "reply_not_matches", pattern: "no hay" }, r).pass, true);
  const v = run({ type: "reply_not_matches", pattern: "jiu-jitsu" }, r);
  assert.equal(v.pass, false);
  assert.match(v.detail, /Jiu-Jitsu/);
  // case-insensitive by default, flags overridable
  assert.equal(run({ type: "reply_matches", pattern: "CLARO", flags: "" }, r).pass, false);
});

test("action: is / in", () => {
  const esc: BrainResult = { action: "escalate", reason: "r", summary: "s" };
  assert.equal(run({ type: "action", is: "escalate" }, esc).pass, true);
  assert.equal(run({ type: "action", is: "send" }, esc).pass, false);
  assert.equal(run({ type: "action", in: ["send", "draft"] }, send("x")).pass, true);
  assert.match(run({ type: "action", is: "book" }, send("x")).detail, /action is send/);
});

test("tool_called / tool_not_called with an args subset", () => {
  const calls: ToolCall[] = [
    { name: "book_trial", input: { trial_date: "2026-12-09", trial_time: "19:00", name: "Lead A" } },
    { name: "send_reply", input: { message: "x" } },
  ];
  const r = send("x");
  assert.equal(run({ type: "tool_called", name: "book_trial" }, r, calls).pass, true);
  assert.equal(
    run({ type: "tool_called", name: "book_trial", args: { trial_date: "2026-12-09", trial_time: "19:00" } }, r, calls).pass,
    true,
  );
  const wrong = run({ type: "tool_called", name: "book_trial", args: { trial_date: "2026-12-10" } }, r, calls);
  assert.equal(wrong.pass, false);
  assert.match(wrong.detail, /tools called: book_trial, send_reply/);
  assert.equal(run({ type: "tool_not_called", name: "book_trial" }, r, calls).pass, false);
  assert.equal(run({ type: "tool_not_called", name: "book_trial", args: { trial_date: "2026-12-10" } }, r, calls).pass, true);
  assert.equal(run({ type: "tool_not_called", name: "escalate_to_human" }, r, calls).pass, true);
  assert.equal(run({ type: "tool_called", name: "book_trial" }, r, []).pass, false);
});

test("names_time / not_names_time / names_no_time", () => {
  const r = send("Mañana a las 6 pm o el jueves a las 7:30 am");
  assert.equal(run({ type: "names_time", time: "18:00" }, r).pass, true);
  assert.equal(run({ type: "names_time", time: "07:30" }, r).pass, true);
  assert.equal(run({ type: "names_time", time: "21:00" }, r).pass, false);
  assert.equal(run({ type: "not_names_time", time: "21:00" }, r).pass, true);
  assert.equal(run({ type: "not_names_time", time: "18:00" }, r).pass, false);
  assert.equal(run({ type: "names_no_time" }, r).pass, false);
  assert.equal(run({ type: "names_no_time" }, send("Aún no hay clase para bebés menores de 6 meses")).pass, true);
});

test("not_names_time ignores clauses that match ignoreClausePattern", () => {
  const r = send("Como sales a las 3:15 pm no alcanzas la clase. El sábado a la 1:15 pm sí");
  const spec: ExpectSpec = { type: "not_names_time", time: "15:15", ignoreClausePattern: "\\bsales\\b|\\bno\\b" };
  assert.equal(run(spec, r).pass, true);
  assert.equal(run({ type: "not_names_time", time: "15:15" }, r).pass, false);
});

test("weekday_times_after: weekday offers at or before the limit fail, weekend clauses are exempt", () => {
  const spec: ExpectSpec = { type: "weekday_times_after", time: "20:00", ignoreClausePattern: "\\bsal[ie]s?\\b|hasta las" };
  assert.equal(run(spec, send("El jueves tenemos Box a las 9 pm")).pass, true);
  assert.equal(run(spec, send("El jueves Box a las 9 pm o el sábado a las 10 am")).pass, true);
  const bad = run(spec, send("Tenemos Jiu-Jitsu mañana a las 8 pm"));
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /20:00/);
  assert.equal(run(spec, send("Entiendo, sales hasta las 8 pm. El martes hay Box a las 9 pm")).pass, true);
  assert.equal(run(spec, send("Hoy a las 7 pm o el martes Box a las 9 pm")).pass, false);
  // "a.m." must not split the clause into pieces that lose the time
  assert.equal(run(spec, send("Mañana a las 7 a.m. hay clase")).pass, false);
});

test("no_pairing: discipline + time in one clause; weekend clauses can be skipped", () => {
  const spec: ExpectSpec = { type: "no_pairing", discipline: "jiu", time: "09:00", skipWeekendClauses: true };
  assert.equal(run(spec, send("A las 9 am es MMA Striking y a las 10 am Jiu-Jitsu")).pass, true);
  const bad = run(spec, send("Mañana a las 9 am hay Jiu-Jitsu"));
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /jiu with 09:00/);
  assert.equal(run(spec, send("El sábado a las 9 am hay Jiu-Jitsu Fundamentos")).pass, true);
  assert.equal(run({ type: "no_pairing", discipline: "jiu", time: "09:00" }, send("El sábado a las 9 am hay Jiu-Jitsu")).pass, false);
  assert.equal(run({ type: "no_pairing", discipline: "mma", times: ["16:00", "20:00"] }, send("MMA a las 8 pm")).pass, false);
  assert.equal(run({ type: "no_pairing", discipline: "mma", times: ["16:00", "20:00"] }, send("Box a las 9 pm")).pass, true);
});

test("schedule_valid runs the repo's own guards: Box at 7 am does not exist", () => {
  const spec: ExpectSpec = { type: "schedule_valid" };
  assert.equal(run(spec, send("¿Te queda mañana a las 6 pm? Hay Jiu-Jitsu y Muay Thai")).pass, true);
  const bad = run(spec, send("Mañana a las 7 am tenemos Box"));
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /Box/i);
  // friday evening does not exist
  assert.equal(run(spec, send("El viernes a las 6 pm tenemos Muay Thai")).pass, false);
});

test("schedule_valid: another validator is one line in the list", () => {
  const banned: ScheduleValidator = (reply) => (/\bgratis\b/i.test(reply) ? ["no free-talk"] : []);
  const env: EvalEnv = { ...ENV, validators: [...SCHEDULE_VALIDATORS, banned] };
  const spec: ExpectSpec = { type: "schedule_valid" };
  assert.equal(run(spec, send("La clase es gratis"), [], ENV).pass, true);
  const v = run(spec, send("La clase es gratis"), [], env);
  assert.equal(v.pass, false);
  assert.match(v.detail, /no free-talk/);
});

test("schedule_valid: booking-date validator needs a recorded booking", () => {
  const env: EvalEnv = { ...ENV, recordedBooking: { ts: 0, trialDate: "2026-12-09" } };
  const spec: ExpectSpec = { type: "schedule_valid" };
  // Recorded for Wed 12-09; the copy confirms "mañana" (Tue 12-08).
  assert.equal(run(spec, send("Listo, ya tienes tu lugar, te esperamos mañana a las 7 pm"), [], env).pass, false);
  assert.equal(run(spec, send("Listo, ya tienes tu lugar, te esperamos el miércoles a las 7 pm"), [], env).pass, true);
  // A turn that re-booked confirms the NEW date: the old recorded booking is not the yardstick.
  const rebooked: BrainResult = {
    action: "book",
    followupMessage: "Listo, ya tienes tu lugar, te esperamos mañana a las 7 pm",
    recordId: "rec",
    bookings: [],
    name: "Lead A",
    discipline: "muay",
    audience: "adult",
    trialDate: "2026-12-08",
    trialTime: "19:00",
    phone: "5215500000001",
  };
  assert.equal(run(spec, rebooked, [], env).pass, true);
});

test("language: detected from the reply, falling back to the model's own field", () => {
  assert.equal(run({ type: "language", is: "en" }, send("Hi! Yes, we have classes for beginners and the trial is free.", "en")).pass, true);
  assert.equal(run({ type: "language", is: "en" }, send("¡Hola! Claro, tenemos clases para principiantes y la prueba es gratis.")).pass, false);
  assert.equal(run({ type: "language", is: "es" }, send("¡Hola! Claro, tenemos clases para principiantes y la prueba es gratis.")).pass, true);
  // too short to detect: trust result.language
  assert.equal(run({ type: "language", is: "en" }, send("Sure 🙌", "en")).pass, true);
  assert.equal(run({ type: "language", is: "en" }, { action: "escalate", reason: "r", summary: "s" }).pass, false);
});

test("max_length", () => {
  assert.equal(run({ type: "max_length", chars: 10 }, send("corto")).pass, true);
  assert.equal(run({ type: "max_length", chars: 3 }, send("corto")).pass, false);
});

test("figuresIn / figures_in_kb", () => {
  assert.deepEqual(figuresIn("de $1,996 a $2,996 y 500 pesos"), [1996, 2996, 500]);
  assert.deepEqual(figuresIn("Son $1,500."), [1500]);
  const spec: ExpectSpec = { type: "figures_in_kb" };
  assert.equal(run(spec, send("El rango va de $1,996 a $2,996 cada 4 semanas")).pass, true);
  assert.equal(run(spec, send("Cuesta $1,800 al mes")).pass, false);
  assert.equal(run(spec, send("Sin cifras aquí")).pass, true);
});

test("any_of / all_of", () => {
  const priceOrPerson: ExpectSpec = {
    type: "any_of",
    of: [
      { type: "all_of", of: [{ type: "reply_matches", pattern: "\\$\\s?\\d" }, { type: "figures_in_kb" }] },
      { type: "action", is: "escalate" },
    ],
  };
  assert.equal(run(priceOrPerson, send("Va de $1,996 a $2,996")).pass, true);
  assert.equal(run(priceOrPerson, { action: "escalate", reason: "precio", summary: "s" }).pass, true);
  const none = run(priceOrPerson, send("Ven a la clase y lo vemos"));
  assert.equal(none.pass, false);
  assert.match(none.detail, /none of/);
  assert.equal(run(priceOrPerson, send("Cuesta $1,234")).pass, false);
});

test("clausesOf keeps a.m./p.m. whole and splits on ' o '", () => {
  assert.deepEqual(clausesOf("A las 7 a.m. o a las 8 p.m. hay clase. Y más"), ["A las 7 am", "a las 8 pm hay clase", "Y más"]);
});

test("validateSpec accepts good specs and names the problems of bad ones", () => {
  assert.deepEqual(validateSpec({ type: "reply_matches", pattern: "x" }), []);
  assert.deepEqual(validateSpec({ type: "action", in: ["send", "draft"] }), []);
  assert.deepEqual(validateSpec({ type: "no_pairing", discipline: "jiu", times: ["09:00"] }), []);
  assert.deepEqual(validateSpec({ type: "any_of", of: [{ type: "schedule_valid" }] }), []);
  assert.match(validateSpec({ type: "nope" })[0]!, /unknown expectation/);
  assert.match(validateSpec({ type: "reply_matches", pattern: "(" })[0]!, /invalid regex/);
  assert.match(validateSpec({ type: "names_time", time: "6pm" })[0]!, /HH:mm/);
  assert.match(validateSpec({ type: "action", is: "maybe" })[0]!, /needs is or in/);
  assert.match(validateSpec({ type: "any_of", of: [{ type: "nope" }] })[0]!, /of\[0\]/);
  assert.match(validateSpec({ type: "language", is: "fr" })[0]!, /es\|en/);
  assert.match(validateSpec({ type: "no_pairing", discipline: "jiu" })[0]!, /needs time or times/);
});
