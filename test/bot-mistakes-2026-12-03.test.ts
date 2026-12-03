// Five confirmed bot mistakes (2026-12-01 → 12-03), each fixed in code:
//  1. a correct Box offer flagged because Box was named in an earlier sentence;
//  2. the guard self-correction argued with the internal note ("Box sí existe");
//  3. "Solo por la mañana manejamos clases de adultos" (adults train 6–9 pm too);
//  4. "viernes" → our offer → "si" / "Puedes anotarme" booked on Wednesday;
//  5. "te deja en el plan Gold ($…)" without asking 1 or 2 classes a day.
// Synthetic fixtures only (no lead data); grid facts from src/brain/slots.gen.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { findSlotClaimIssues } from "../src/brain/slot-claims.js";
import { guardRebuttal, leadLastText } from "../src/brain/guard-rebuttal.js";
import { guardRetryInstruction, type ClaimsCheckEvent } from "../src/brain/schedule-claims.js";
import { isAcknowledgement, leadNamedDayBeforeAck, namedDayBookingError } from "../src/brain/named-day.js";
import { planQuoteIssue } from "../src/brain/plan-quote.js";
import {
  createBrain,
  guardPlanQuote,
  guardTrace,
  handleBookTrial,
  sendResult,
  type ClaimsSwitches,
} from "../src/brain/claude.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import type { AirtablePort, Contact, ConvoContext, StoredMessage } from "../src/types.js";

const PHONE = "5215500000003";
const TUE = 1;
const THU = 3;
const ADULTS = { band: "adults" as const, discipline: null };

// ---- 1. Box named in an earlier sentence ------------------------------------------------

const BOX_OFFERS = [
  "Tenemos Box martes y jueves. Hoy jueves es a las 9 pm 🥊 ¿Te late?",
  "Las clases de Box son martes y jueves a las 9 pm, y sábado a las 2 pm.\n\nHoy jueves a las 9 pm hay clase, ¿te late venir?",
  "Box: martes y jueves 9 pm, sábados 2 pm. ¿Te late hoy jueves a las 9 pm?",
  "¡Claro! 🥊 El Box es martes y jueves en la noche y sábado en la tarde.\nHoy jueves te esperamos a las 9 pm.",
];
for (const reply of BOX_OFFERS) {
  for (const discipline of ["muay", "mma", "jiu", null]) {
    test(`1: Box named elsewhere in the reply passes (stored ${discipline}): ${reply.slice(0, 40)}`, () => {
      const issues = findSlotClaimIssues(reply, THU, { band: "adults", discipline });
      assert.deepEqual(issues.map((i) => i.note), []);
    });
  }
}

test("1: true positives stay — an hour no discipline the reply names has that day", () => {
  // MMA lead, the reply names nothing: 7 pm Thursday is Jiu-Jitsu / Muay Thai only.
  const a = findSlotClaimIssues("¡Va! Hoy jueves a las 7 pm te esperamos 🙌", THU, { band: "adults", discipline: "mma" });
  assert.ok(a.some((i) => /jueves 7:00 pm no existe/.test(i.note)), JSON.stringify(a));
  // MMA named in another sentence, 7 pm still not MMA on Tuesday.
  const b = findSlotClaimIssues("Te cuento de MMA 🥊. Mañana martes a las 7 pm te esperamos.", 0, { band: "adults", discipline: "mma" });
  assert.ok(b.length > 0, JSON.stringify(b));
  // Box named elsewhere does not make a Box hour real on a day without Box.
  const c = findSlotClaimIssues("Tenemos Box. El miércoles a las 9 pm te esperamos.", TUE, { band: "adults", discipline: "muay" });
  assert.ok(c.some((i) => /miércoles 9:00 pm no existe/.test(i.note)), JSON.stringify(c));
});

// ---- 2. the self-correction must not argue with the note ---------------------------------

test("2: guardRebuttal — the real rewrite and other rebuttals trip", () => {
  const lead = "Hola, info de las clases de box y horarios como costos";
  assert.match(guardRebuttal("Box sí existe hoy jueves a las 9 pm 🥊 ¿Te late venir a esa hora?", lead) ?? "", /sí existe/);
  for (const r of [
    "Como te decía, hoy jueves hay Box a las 9 pm 🥊",
    "Corrijo: el Box es hoy a las 9 pm.",
    "Perdón, me equivoqué: el Box es a las 9 pm.",
    "Sí hay clase hoy jueves a las 9 pm de Box 🥊",
    "Efectivamente, hoy jueves hay Box a las 9 pm.",
    "Sí, es correcto: Box hoy a las 9 pm.",
  ]) {
    assert.ok(guardRebuttal(r, lead), r);
  }
});

test("2: guardRebuttal — direct answers and normal replies pass", () => {
  assert.equal(guardRebuttal("¡Sí hay Box los jueves! 🥊 Es a las 9 pm. ¿Te late venir hoy?", "¿hay box los jueves?"), null);
  assert.equal(guardRebuttal("Sí hay clases por la tarde 🙌 de lunes a jueves a las 6, 7 y 8 pm.", "Y no hay por la tarde"), null);
  assert.equal(guardRebuttal("Sí, tenemos Box martes y jueves 9 pm 🥊", "¿Tienen box?"), null);
  assert.equal(
    guardRebuttal(
      "¡Hola! 🥊 Box es martes y jueves a las 9 pm y sábado a las 2 pm. La membresía va de $1,996 a $3,996 cada 4 semanas. ¿Te late venir hoy jueves a las 9 pm a tu clase de prueba gratis?",
      "info de las clases de box y horarios como costos",
    ),
    null,
  );
  // "si" without accent is a conditional, not an affirmation.
  assert.equal(guardRebuttal("Si existe alguna duda, aquí estoy 🙌", "info de box"), null);
  // The lead pointed at a mistake: an apology answers them.
  assert.equal(guardRebuttal("Perdón, me equivoqué: el Box es a las 9 pm.", "me dijiste que era a las 8"), null);
});

test("2: leadLastText is the lead's trailing run", () => {
  const h = [
    { direction: "in", body: "a" },
    { direction: "out_bot", body: "b" },
    { direction: "in", body: "c" },
    { direction: "in", body: "d" },
  ];
  assert.equal(leadLastText(h), "c\nd");
  assert.equal(leadLastText([{ direction: "out_bot", body: "x" }]), "");
});

test("2: the retry instruction says the note is internal and asks for a full reply", () => {
  const es = guardRetryInstruction("es", "Hoy jueves Box 9 pm", ["⚠️ Horario que no existe para este lead: jueves 9:00 pm no existe para adultos. Verifica antes de aprobar."]);
  assert.match(es, /nota INTERNA/);
  assert.match(es, /El lead nunca vio tu respuesta anterior/);
  assert.match(es, /respuesta COMPLETA al último mensaje del lead/);
  assert.match(es, /Si crees que la nota se equivoca, igual escribe una respuesta normal y completa/);
  assert.match(es, /Nunca menciones, confirmes ni contradigas la corrección/);
  const en = guardRetryInstruction("en", "Box tonight", ["⚠️ x"]);
  assert.match(en, /INTERNAL note/);
  assert.match(en, /never saw your previous reply/);
});

// ---- 3. week-wide part-of-day denials --------------------------------------------------

test("3: the real replies are flagged with the real afternoon options from the grid", () => {
  for (const reply of [
    "Solo por la mañana manejamos clases de adultos (7 a 11 am) 🙌 ¿Te late mañana miércoles a las 9 am?",
    "Por ahora solo manejamos clases de adultos en la mañana.",
  ]) {
    const issues = findSlotClaimIssues(reply, TUE, ADULTS);
    assert.equal(issues.length, 1, JSON.stringify(issues));
    assert.match(issues[0]!.note, /solo hay clases para adultos en la mañana, pero SÍ hay clases para adultos fuera de la mañana/);
    assert.match(issues[0]!.note, /6:00 pm \(lun–jue\)/);
    assert.match(issues[0]!.note, /9:00 pm \(mar, jue\)/);
  }
});

const DENIALS = [
  "No hay clases por la tarde 🙏",
  "No tenemos clases en la noche.",
  "Por la tarde no hay clases para adultos.",
  "Únicamente en la mañana tenemos clases.",
  "No manejamos clases de adultos por las tardes.",
];
for (const reply of DENIALS) {
  test(`3: a week-wide part-of-day denial the adult grid contradicts is flagged: ${reply}`, () => {
    const issues = findSlotClaimIssues(reply, TUE, ADULTS);
    assert.ok(issues.some((i) => /pero SÍ hay clases/.test(i.note)), JSON.stringify(issues));
  });
}

const PASSES = [
  "No hay clases por la tarde los viernes — solo en la mañana 🙌 ¿Te late el viernes a las 7 am?",
  "El viernes no hay clases por la tarde, solo en la mañana.",
  "Entre semana en la tarde tenemos 6, 7 y 8 pm.",
  "Si solo puedes en la mañana, ¿te late el miércoles a las 9 am?",
  "¡Buenas tardes! Solo te escribo para confirmar tu clase.",
  "Los sábados solo hay clases en la mañana y a las 2 pm Box.",
];
for (const reply of PASSES) {
  test(`3: day-scoped / lead-limit / true statements pass: ${reply}`, () => {
    const issues = findSlotClaimIssues(reply, TUE, ADULTS).filter((i) => /pero SÍ hay clases/.test(i.note));
    assert.deepEqual(issues.map((i) => i.note), []);
  });
}

test("3: judged per band — Kids «solo por la tarde» is wrong on Saturdays; a discipline scopes the rows", () => {
  const k = findSlotClaimIssues("Para Kids las clases son solo por la tarde.", TUE, { band: "kids", discipline: null });
  assert.ok(k.some((i) => /11:00 am \(sáb\)/.test(i.note)), JSON.stringify(k));
  // Box runs Tue/Thu 9 pm and Sat 2 pm: "Box solo en la noche" misses Saturday.
  const b = findSlotClaimIssues("El Box solo es en la noche.", TUE, ADULTS);
  assert.ok(b.some((i) => /Boxing.*2:00 pm \(sáb\)/.test(i.note)), JSON.stringify(b));
});

// ---- 4. a bare "sí" after the lead named a day -------------------------------------------

const TUE_NOW = "2026-12-01T10:00:00-06:00"; // Tuesday
const T0 = Math.floor(Date.parse(TUE_NOW) / 1000);
const WED = "2026-12-02";
const FRI = "2026-12-04";
const OFFER =
  "El viernes tenemos MMA a las 9 am 🥊 ¿Te apunto ahí? Y si quieres venir antes, mañana miércoles o el jueves también hay MMA a las 9 am.";

function msg(direction: StoredMessage["direction"], body: string, ago: number): StoredMessage {
  return { wamid: `w${ago}`, phone: PHONE, direction, body, ts: T0 - ago, meta: null };
}

const FRIDAY_THEN_YES: StoredMessage[] = [
  msg("in", "Me interesa MMA", 900),
  msg("out_bot", "¡Va! 🥊 ¿Qué día te gustaría venir?", 800),
  msg("in", "viernes", 600),
  msg("out_bot", OFFER, 500),
  msg("in", "si", 120),
  msg("in", "Puedes anotarme", 60),
];

test("4: isAcknowledgement", () => {
  for (const a of ["si", "Sí 👍", "ok", "Va", "Puedes anotarme", "anótame porfa", "Sale, gracias", "👍"]) assert.ok(isAcknowledgement(a), a);
  for (const a of ["viernes", "mejor el miércoles", "¿y a qué hora?", "tengo 30 años", "en la mañana"]) assert.ok(!isAcknowledgement(a), a);
});

test("4: the real chat — Wednesday is refused, Friday is fine", () => {
  const named = leadNamedDayBeforeAck(FRIDAY_THEN_YES, "2026-12-01");
  assert.deepEqual(named?.weekdays, [4]);
  const err = namedDayBookingError(FRIDAY_THEN_YES, "2026-12-01", WED);
  assert.match(err ?? "", /the lead asked for viernes/);
  assert.match(err ?? "", /trial_date 2026-12-02 is a miércoles/);
  assert.equal(namedDayBookingError(FRIDAY_THEN_YES, "2026-12-01", FRI), null);
});

test("4: no refusal when the lead changed the day, confirmed with the day, or named none", () => {
  const changed = [...FRIDAY_THEN_YES.slice(0, 4), msg("in", "mejor el miércoles", 60)];
  assert.equal(namedDayBookingError(changed, "2026-12-01", WED), null);
  const sayWed = [...FRIDAY_THEN_YES.slice(0, 4), msg("in", "sí, el miércoles", 60)];
  assert.equal(namedDayBookingError(sayWed, "2026-12-01", WED), null);
  const noDay = [msg("in", "Me interesa MMA", 900), msg("out_bot", "Mañana miércoles hay MMA a las 9 am, ¿te late?", 500), msg("in", "si", 60)];
  assert.equal(namedDayBookingError(noDay, "2026-12-01", WED), null);
  // Our message said their day has no class and offered another: "sí" is a yes to that one.
  const denied = [
    msg("in", "viernes", 600),
    msg("out_bot", "El viernes no hay MMA en la tarde 🙏 ¿Te late el jueves a las 9 am?", 500),
    msg("in", "si", 60),
  ];
  assert.equal(namedDayBookingError(denied, "2026-12-01", "2026-12-03"), null);
  // A real question after the day: not a bare yes, the model's call.
  const asked = [...FRIDAY_THEN_YES.slice(0, 4), msg("in", "¿a qué hora termina?", 60)];
  assert.equal(namedDayBookingError(asked, "2026-12-01", WED), null);
});

test("4: «mañana» is read on the day the lead wrote it", () => {
  // Written Monday 30 Nov ("mañana" = Tuesday 1 Dec), then "ok" on Tuesday.
  const h = [
    { direction: "in", body: "mañana puedo", ts: T0 - 20 * 3600 },
    { direction: "out_bot", body: "¡Va! Mañana martes a las 7 pm hay Jiu-Jitsu 🙌 ¿Te apunto?", ts: T0 - 19 * 3600 },
    { direction: "in", body: "ok", ts: T0 - 60 },
  ];
  assert.equal(namedDayBookingError(h, "2026-12-01", "2026-12-01"), null);
  assert.match(namedDayBookingError(h, "2026-12-01", WED) ?? "", /martes/);
});

function contact(qual: Record<string, unknown> = { program: "adults" }): Contact {
  return {
    phone: PHONE,
    name: "Lead B",
    lang: "es",
    status: "lead",
    qualification: JSON.stringify(qual),
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
  } as Contact;
}

function ctx(history: StoredMessage[], over: Partial<ConvoContext> = {}): ConvoContext {
  return {
    phone: PHONE,
    contact: contact(),
    history,
    nowCdmx: TUE_NOW,
    weekday: "martes",
    windowOpen: true,
    trainingWheels: false,
    ...over,
  } as ConvoContext;
}

function bookTU(date: string, weekday: string) {
  return {
    type: "tool_use" as const,
    id: `b${date}`,
    name: "book_trial",
    input: { name: "Lead B", discipline: "mma", audience: "adult", trial_date: date, trial_weekday: weekday, trial_time: "09:00", followup_message: "¡Listo! 🙌" },
  };
}

test("4: handleBookTrial refuses once, books on the insisted second call with a warning; switch off books at once", async () => {
  const booked: string[] = [];
  const airtable: AirtablePort = {
    async bookTrial(b) {
      booked.push(b.trialDate);
      return "recX";
    },
  };
  const refused = new Set<string>();
  const first = await handleBookTrial(airtable, ctx(FRIDAY_THEN_YES), bookTU(WED, "mie"), undefined, refused);
  assert.equal(first.result.is_error, true);
  assert.match(first.result.content, /the lead asked for viernes/);
  assert.deepEqual(booked, []);
  const second = await handleBookTrial(airtable, ctx(FRIDAY_THEN_YES), bookTU(WED, "mie"), undefined, refused);
  assert.equal(second.booking?.input.trialDate, WED);
  assert.match(second.booking?.dateWarning ?? "", /^⚠️ Fecha/);
  // Friday books straight away.
  const fri = await handleBookTrial(airtable, ctx(FRIDAY_THEN_YES), bookTU(FRI, "vie"), undefined, new Set());
  assert.equal(fri.booking?.input.trialDate, FRI);
  assert.equal(fri.booking?.dateWarning, undefined);
  // kv named_day_booking = "0".
  const off = await handleBookTrial(airtable, ctx(FRIDAY_THEN_YES), bookTU(WED, "mie"), undefined, new Set(), async () => false);
  assert.equal(off.booking?.input.trialDate, WED);
  assert.equal(off.booking?.dateWarning, undefined);
});

// ---- 5. one daily plan quoted without asking classes per day ------------------------------

const GOLD = "Entrenar toda la semana te deja en el plan Gold ($2,996 cada 4 semanas, 2 clases al día) 💪 ¿Te paso el link?";

test("5: the real reply trips; asking or listing both or a lead who said per-day passes", () => {
  const lead = ["Hola, quiero entrenar toda la semana, ¿cuánto sale?"];
  assert.match(planQuoteIssue(GOLD, lead) ?? "", /^⚠️ Plan sin preguntar: .*Gold/);
  assert.match(planQuoteIssue("Tu plan sería el Silver: $2,500 cada 4 semanas 🙌", lead) ?? "", /Silver/);
  // Lists both.
  assert.equal(planQuoteIssue("Si vienes 1 clase al día es Silver ($2,500); si son 2 al día, Gold ($2,996) 🙌 ¿Cuál te late?", lead), null);
  // Asks first.
  assert.equal(planQuoteIssue("Te deja en el plan Gold ($2,996) si son 2 clases al día. ¿Serían 1 o 2 clases al día?", lead), null);
  // The lead asked about that plan.
  assert.equal(planQuoteIssue("El plan Gold es $2,996 cada 4 semanas 🙌", ["¿cuánto cuesta el Gold?"]), null);
  assert.equal(planQuoteIssue(GOLD, ["Quiero el gold"]), null);
  // The lead said 2 classes a day.
  assert.equal(planQuoteIssue(GOLD, ["quiero ir diario, dos clases al día"]), null);
  // No price → not a quote; no assignment wording → an option.
  assert.equal(planQuoteIssue("Te deja en el plan Gold 💪", lead), null);
  assert.equal(planQuoteIssue("El plan Gold cuesta $2,996 cada 4 semanas.", lead), null);
});

test("5: guardPlanQuote demotes to a ⚠️ draft, is a COPY note in guardTrace, and the switch turns it off", () => {
  const history = [msg("in", "quiero entrenar toda la semana", 60)];
  const c = ctx(history);
  const sr = { type: "tool_use" as const, id: "s1", name: "send_reply", input: { message: GOLD, language: "es", sureness: 90, awaiting_reply: true } };
  const t = guardTrace(c, sendResult(sr));
  assert.equal(t.result.action, "draft");
  assert.ok(t.copyNotes.some((n) => /^⚠️ Plan sin preguntar/.test(n)), JSON.stringify(t.copyNotes));
  assert.equal(t.bookingGuard, false);
  const off = guardTrace(c, sendResult(sr), { planQuote: false });
  assert.equal(off.result.action, "send");
  assert.equal(guardPlanQuote(sendResult(sr), c, { planQuote: false }).action, "send");
});

// ---- wiring through createBrain (fake fetch) ----------------------------------------------

const NO_CLAIMS = { stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: '{"claims":[]}' }] };
function brainSend(message: string) {
  return {
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 50 },
    content: [{ type: "tool_use", id: `s${Math.random()}`, name: "send_reply", input: { message, language: "es", sureness: 90, awaiting_reply: true } }],
  };
}

function harness(brain: unknown[], sw: ClaimsSwitches = { claims: true, constraints: true }) {
  let bi = 0;
  const events: ClaimsCheckEvent[] = [];
  const fetchImpl = (async (_u: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { model: string };
    const step = /haiku/.test(body.model) ? NO_CLAIMS : brain[Math.min(bi++, brain.length - 1)];
    return { ok: true, status: 200, json: async () => step, text: async () => JSON.stringify(step) } as unknown as Response;
  }) as unknown as typeof fetch;
  const b = createBrain({
    apiKey: "k",
    kb: "KB",
    airtable: { async bookTrial() { return "r"; } },
    accrueUsage: async () => {},
    fetchImpl,
    claimsCheckSwitches: async () => sw,
    onClaimsCheck: async (ev) => {
      events.push(ev);
    },
  });
  return { brain: b, events, calls: () => bi };
}

test("2 (wiring): a rewrite that argues with the note → the ORIGINAL draft stands (guard_held, rebuttal)", async () => {
  const history = [msg("in", "quiero entrenar toda la semana", 60)];
  const h = harness([brainSend(GOLD), brainSend("Sí, es correcto: el plan Gold es lo tuyo 💪")]);
  const r = await h.brain.respond(ctx(history));
  assert.equal(r.action, "draft");
  if (r.action === "draft") assert.equal(r.message, GOLD);
  assert.equal(h.calls(), 2);
  assert.deepEqual(h.events.map((e) => e.ending), ["guard_held"]);
  assert.match(h.events[0]!.detail ?? "", /^rebuttal: «sí, es correcto/);
});

test("2 (wiring): the real Box chain — slot-guard draft, rewrite «Box sí existe…» → held, original draft to a person", async () => {
  const THU_NOW = "2026-12-03T09:30:00-06:00";
  const t = Math.floor(Date.parse(THU_NOW) / 1000);
  const history = [{ wamid: "w1", phone: PHONE, direction: "in", body: "Hola, info de las clases de box y horarios como costos", ts: t - 60, meta: null } as StoredMessage];
  const c = ctx(history, { nowCdmx: THU_NOW, weekday: "jueves", contact: contact({ program: "adults", discipline: "muay" }) });
  const FIRST = "¡Hola! 🥊 Hoy jueves es a las 9 pm. ¿Te late venir a tu clase de prueba gratis?";
  const h = harness([brainSend(FIRST), brainSend("Box sí existe hoy jueves a las 9 pm 🥊 ¿Te late venir a esa hora?")]);
  const r = await h.brain.respond(c);
  assert.equal(r.action, "draft");
  if (r.action === "draft") assert.equal(r.message, FIRST);
  assert.deepEqual(h.events.map((e) => e.ending), ["guard_held"]);
  assert.match(h.events[0]!.detail ?? "", /^rebuttal: «Box sí existe|^rebuttal: «sí existe/);
  // A complete, normal rewrite goes out.
  const FULL = "¡Hola! 🥊 Box es martes y jueves a las 9 pm y sábado a las 2 pm. ¿Te late venir hoy jueves a las 9 pm a tu clase de prueba gratis?";
  const ok = harness([brainSend(FIRST), brainSend(FULL)]);
  const r2 = await ok.brain.respond(c);
  assert.equal(r2.action, "send");
  if (r2.action === "send") assert.equal(r2.message, FULL);
});

test("5 (wiring): the plan guard gets the one self-correction; switch off sends as is", async () => {
  const history = [msg("in", "quiero entrenar toda la semana", 60)];
  const ASK = "¡Qué buena onda! 💪 ¿Serían 1 o 2 clases al día? Con 1 al día es Silver y con 2 al día es Gold.";
  const h = harness([brainSend(GOLD), brainSend(ASK)]);
  const r = await h.brain.respond(ctx(history));
  assert.equal(r.action, "send");
  if (r.action === "send") assert.equal(r.message, ASK);
  assert.deepEqual(h.events.map((e) => e.ending), ["guard_fixed"]);
  const off = harness([brainSend(GOLD)], { claims: true, constraints: true, planQuote: false });
  const r2 = await off.brain.respond(ctx(history));
  assert.equal(r2.action, "send");
  assert.equal(off.calls(), 1);
});

test("switches: the two new refusals are registered with Spanish labels", () => {
  for (const key of ["named_day_booking", "plan_quote_guard"]) {
    const s = RELEASE_SWITCHES.find((x) => x.key === key);
    assert.ok(s, key);
    assert.match(s!.label, /[a-záéíóúñ]/);
  }
});

// ---- replay regressions after the merge (2026-12-03) -------------------------

import { askedHourLine } from "../src/brain/stated-date.js";

test("askedHourLine: 'mañana a las 6' resolves a bare hour against that day's rows", () => {
  const opts = () => ["7:00 am Jiu-Jitsu", "6:00 pm Jiu-Jitsu", "6:00 pm Muay Thai", "7:00 pm Jiu-Jitsu"];
  const h = [
    { direction: "out_bot", body: "¿Te late hoy a las 7 pm o mañana a las 7 am?" },
    { direction: "in", body: "Mañana a las 6 no tienen?" },
  ];
  const line = askedHourLine(h, "2026-12-07", opts) ?? "";
  assert.match(line, /SÍ existe en su grupo: 6:00 pm Jiu-Jitsu, 6:00 pm Muay Thai/);
  assert.match(line, /martes 8 de diciembre/);
  // an hour with no row that day
  assert.match(askedHourLine([{ direction: "in", body: "el martes a las 3 pm?" }], "2026-12-07", opts) ?? "", /NO hay clase de su grupo/);
  // am/pm stated narrows it
  assert.match(askedHourLine([{ direction: "in", body: "mañana a las 7 am" }], "2026-12-07", opts) ?? "", /SÍ existe en su grupo: 7:00 am Jiu-Jitsu\./);
  // today, no date, no hour, closed day: no line
  assert.equal(askedHourLine([{ direction: "in", body: "hoy a las 6?" }], "2026-12-07", opts), null);
  assert.equal(askedHourLine([{ direction: "in", body: "a las 6 tienen?" }], "2026-12-07", opts), null);
  assert.equal(askedHourLine([{ direction: "in", body: "mañana tienen clase?" }], "2026-12-07", opts), null);
  assert.equal(askedHourLine([{ direction: "in", body: "mañana a las 6?" }], "2026-12-07", () => null), null);
});

test("plan quote: 'te caería en el plan Gold' is the same assignment", () => {
  const lead = ["Quiero entrenar diario"];
  assert.match(planQuoteIssue("Entrenar diario te caería en el plan Gold: $2,996 cada 4 semanas 💪", lead) ?? "", /Plan sin preguntar/);
  assert.match(planQuoteIssue("Con eso caerías en el Gold, $2,996 cada 4 semanas.", lead) ?? "", /Plan sin preguntar/);
});

test("slot guard: 'después de las 8:30 pm solo tenemos Box' is a boundary, not a Box class at 8:30", () => {
  const issues = findSlotClaimIssues("Después de las 8:30 pm solo tenemos Box, martes y jueves a las 9 pm 🥊 ¿Te agendo el martes?", 0, {
    band: "adults",
    discipline: null,
  });
  assert.deepEqual(issues, []);
});
