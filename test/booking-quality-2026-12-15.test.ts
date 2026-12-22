// Booking-quality release 2026-12-15. Neutral fixtures only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  arrivalLine,
  bookingVersions,
  confirmExtrasLines,
  dedupeLinks,
  namesStreet,
  personalizeConfirmation,
} from "../src/services/cuestionario-core.js";
import { bookingQualityFromRows, BOOKING_QUALITY_ALL_ON } from "../src/services/booking-quality.js";

const CLOSING = "Si quieres invitar a un amigo o pariente, estaría súper 👊 Cualquier duda, aquí estoy 🙏";
const AD = "https://mdcondesa.com/tu-primera-clase/?t=AAA";
const KIDS = "https://mdcondesa.com/tu-primera-clase-ninos/?t=KKK";
const BFC = "https://mdcondesa.com/tu-primera-clase-bebes/?t=BBB";

const COPY = {
  arrivalWhereEs: "Calle Ejemplo 1, 1º piso",
  arrivalWhereEn: "Calle Ejemplo 1, 1st floor",
  arrivalHowEs: "Subes por las escaleras",
  arrivalHowEn: "Take the stairs",
  arrivalDoorEs: "",
  arrivalDoorEn: "",
  arrivalMapUrl: "https://maps.example/x",
  confirmCuestionarioEs: "📝 Último paso: contesta las preguntas.",
  confirmCuestionarioEn: "📝 Last step: answer the questions.",
  confirmClosingEs: CLOSING,
};

test("switches: missing = on, \"0\" = off, anything else on", () => {
  assert.deepEqual(bookingQualityFromRows([]), BOOKING_QUALITY_ALL_ON);
  const s = bookingQualityFromRows([
    { key: "location_check", value: "0" },
    { key: "arrival_help", value: " 0 " },
    { key: "confirm_extras", value: "1" },
    { key: "course_ask_any", value: null },
  ]);
  assert.deepEqual(s, { locationCheck: false, blastTapConfirm: true, confirmExtras: true, arrivalHelp: false, courseAsk: true });
});

test("bookingVersions: one page per program booked, in order; a lone unknown booking leaves it to the record", () => {
  assert.deepEqual(bookingVersions([{ program: null, audience: "adult" }]), []);
  assert.deepEqual(bookingVersions([{ program: null, audience: "kid" }]), ["kids"]);
  assert.deepEqual(bookingVersions([{ program: "mini", audience: "kid" }, { program: "baby", audience: "kid" }]), ["kids", "bfc"]);
  assert.deepEqual(bookingVersions([{ program: null, audience: "adult" }, { program: "kids", audience: "kid" }]), ["adultos", "kids"]);
  assert.deepEqual(bookingVersions([{ program: "baby" }, { program: "baby" }]), ["bfc"]);
});

test("defect 2026-12-14: a 3-year-old and a baby booked in one turn each keep their own page", () => {
  const brain =
    "Listo, ya tienen su lugar! El sábado a las 10:00 AM la peque de 3 años y a las 11:00 AM el bebé. " +
    "Aquí está todo: mdcondesa.com/tu-primera-clase-ninos/ y mdcondesa.com/tu-primera-clase-bebes/";
  const out = personalizeConfirmation(brain, BFC, "es", COPY, { links: { kids: KIDS, bfc: BFC } });
  assert.ok(out.includes(`${KIDS} y ${BFC}`), out);
  // Without per-version links (one booking, or signing gave one link) the
  // record's link stands in for every page, and it is never written twice.
  const single = personalizeConfirmation(brain, BFC, "es", COPY);
  assert.equal(single.split(BFC).length - 1, 1);
  assert.ok(!single.includes("tu-primera-clase-ninos"));
});

test("multi-version: a booked page the text left out is added once; a doubled link is collapsed", () => {
  const onlyBabies = "Listo! Todo aquí: mdcondesa.com/tu-primera-clase-bebes/";
  const out = personalizeConfirmation(onlyBabies, BFC, "es", COPY, { links: { kids: KIDS, bfc: BFC } });
  assert.equal(out.split(KIDS).length - 1, 1);
  assert.equal(out.split(BFC).length - 1, 1);
  assert.match(out, / y https:\/\/mdcondesa\.com\/tu-primera-clase-ninos\/\?t=KKK/);

  const twiceSame = "Listo! mdcondesa.com/tu-primera-clase-bebes/ y mdcondesa.com/tu-primera-clase-bebes/";
  const two = personalizeConfirmation(twiceSame, BFC, "es", COPY, { links: { kids: KIDS, bfc: BFC } });
  assert.equal(two.split(BFC).length - 1, 1);
  assert.equal(dedupeLinks(`a ${AD} y ${AD} b`, [AD]), `a ${AD} b`);
});

test("extras: questionnaire step + how to get in sit before the closing; no link ⇒ no questionnaire line", () => {
  const brain = `Listo Ana, ya tienes tu lugar! Te esperamos el viernes a las 7:00 PM 💪 mdcondesa.com/tu-primera-clase/\n\n${CLOSING}`;
  const out = personalizeConfirmation(brain, AD, "es", COPY, { extras: true });
  assert.equal(
    out,
    `Listo Ana, ya tienes tu lugar! Te esperamos el viernes a las 7:00 PM 💪 ${AD}\n\n` +
      "📝 Último paso: contesta las preguntas.\n" +
      "📍 Cómo llegar: Calle Ejemplo 1, 1º piso. Subes por las escaleras. https://maps.example/x\n\n" +
      CLOSING,
  );
  const noLink = personalizeConfirmation("Listo Ana!", null, "es", COPY, { extras: true });
  assert.ok(!noLink.includes("📝"));
  assert.ok(noLink.includes("📍 Cómo llegar"));
  // Off (the default): exactly the earlier behaviour.
  assert.equal(personalizeConfirmation("Listo Ana!", AD, "es", COPY), `Listo Ana! ${AD}\n\n${CLOSING}`);
});

test("extras: the street is not repeated when the text already names it; the door hint shows only once written", () => {
  assert.ok(namesStreet("Estamos en Av. México 49, Condesa"));
  assert.ok(namesStreet("avenida mexico #49"));
  assert.ok(!namesStreet("Ciudad de México, 49 lugares"));
  const lines = confirmExtrasLines("Te esperamos en Av. México 49", "es", true, COPY);
  assert.equal(lines[1], "📍 Cómo llegar: Subes por las escaleras. https://maps.example/x");
  assert.equal(
    arrivalLine("es", { copy: { ...COPY, arrivalDoorEs: "Puerta de ejemplo" } }),
    "📍 Cómo llegar: Calle Ejemplo 1, 1º piso. Subes por las escaleras. Puerta de ejemplo. https://maps.example/x",
  );
  assert.equal(arrivalLine("en", { copy: COPY, map: false }), "📍 Getting here: Calle Ejemplo 1, 1st floor. Take the stairs.");
  assert.equal(arrivalLine("es", { copy: {} }), "");
});

// ---- location check (services/location-check.ts) ----------------------------

import {
  locationBookingError,
  locationContextLines,
  locationLineFor,
  locationState,
  saysNearby,
  type LocationCtx,
} from "../src/services/location-check.js";
import type { Contact, StoredMessage } from "../src/types.js";

const LOC_COPY = {
  locationLineEs: "Estamos en Av. México 49, colonia Ejemplo 📍",
  locationLineEn: "We're at Av. México 49, Ejemplo 📍",
  locationAskEs: "¿Te queda bien llegar hasta acá?",
  locationAskEn: "Is that easy for you to get to?",
};

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: "5215500000001",
    name: null,
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: 0,
    campaign_id: null,
    ad_ref: JSON.stringify({ sourceId: null, headline: "Clase de prueba", body: null }),
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  } as Contact;
}

function chat(...rows: Array<[StoredMessage["direction"], string]>): StoredMessage[] {
  return rows.map(([direction, body], i) => ({ wamid: `w${i}`, phone: "5215500000001", direction, body, ts: 1000 + i, meta: null }));
}

function loc(history: StoredMessage[], over: Partial<LocationCtx> = {}): LocationCtx {
  return { contact: contact(), history, bookingQuality: BOOKING_QUALITY_ALL_ON, ...over };
}

test("location check: a cold ad lead who never read the address cannot be booked yet", () => {
  const c = loc(chat(["in", "Hola, info"], ["out_bot", "¡Hola! ¿Qué día te gustaría venir a probar?"], ["in", "mañana a las 7 pm"]));
  assert.equal(locationState(c, LOC_COPY), "owed");
  const err = locationBookingError(c, LOC_COPY);
  assert.match(err ?? "", /has not read where the academy is/);
  assert.ok(err!.includes("Estamos en Av. México 49, colonia Ejemplo 📍 ¿Te queda bien llegar hasta acá?"));
  const [line] = locationContextLines(c, LOC_COPY);
  assert.match(line ?? "", /^ubicación: /);
  assert.ok(line!.includes(LOC_COPY.locationLineEs));
});

test("location check: once our message named the street and the lead wrote back, booking goes through", () => {
  const c = loc(
    chat(
      ["in", "Hola, info"],
      ["out_bot", "Mañana hay Box a las 7 pm. Estamos en Av. México 49, colonia Ejemplo 📍 ¿Te queda bien llegar hasta acá?"],
      ["in", "sí, va"],
    ),
  );
  assert.equal(locationState(c, LOC_COPY), "ok");
  assert.equal(locationBookingError(c, LOC_COPY), null);
  assert.deepEqual(locationContextLines(c, LOC_COPY), []);
  // A person on the team naming it counts the same.
  const human = loc(chat(["in", "info"], ["out_human", "Estamos en avenida Mexico #49"], ["in", "ok, el lunes"]));
  assert.equal(locationState(human, LOC_COPY), "ok");
});

test("location check: \"me queda lejos\" in the messages being answered blocks the booking and leaves the turn to the distance rule", () => {
  const c = loc(
    chat(["in", "info"], ["out_bot", "Estamos en Av. México 49 📍 ¿Te queda bien llegar hasta acá?"], ["in", "uy, me queda muy lejos"]),
  );
  assert.equal(locationState(c, LOC_COPY), "far");
  assert.match(locationBookingError(c, LOC_COPY) ?? "", /far for them/);
  assert.deepEqual(locationContextLines(c, LOC_COPY), []);
  // …and a later yes clears it.
  const later = loc([...c.history, ...chat(["out_bot", "Entiendo 🙌 ¿Te late el sábado a las 10?"], ["in", "va, el sábado sí puedo"])]);
  assert.equal(locationState(later, LOC_COPY), "ok");
});

test("location check: the lead's own words (\"vivo cerca\") count as the answer", () => {
  assert.ok(saysNearby(chat(["in", "Vivo a unas cuadras, quiero ir mañana"])));
  assert.ok(saysNearby(chat(["in", "trabajo muy cerca de ahí"])));
  assert.ok(!saysNearby(chat(["in", "¿está cerca del metro?"], ["out_bot", "vivo cerca"])));
  assert.equal(locationState(loc(chat(["in", "Vivo en la Condesa, ¿puedo ir hoy a las 7?"])), LOC_COPY), "ok");
});

test("location check: only cold ad leads — organic, students, attended, already booked and switch-off are exempt", () => {
  const h = chat(["in", "mañana a las 7 pm"]);
  assert.equal(locationState(loc(h, { contact: contact({ ad_ref: null }) }), LOC_COPY), "exempt");
  assert.equal(locationState(loc(h, { contact: contact({ ad_ref: null }), adRef: { headline: "x", body: null, sourceId: null } }), LOC_COPY), "owed");
  assert.equal(locationState(loc(h, { contact: contact({ status: "student" }) }), LOC_COPY), "exempt");
  assert.equal(locationState(loc(h, { recordedBooking: { ts: 1 } }), LOC_COPY), "exempt");
  assert.equal(
    locationState(loc(h, { offer: { stage: { stage: "attended", trialDate: null }, promos: [], promoLines: true, stageLine: true } }), LOC_COPY),
    "exempt",
  );
  assert.equal(locationState(loc(h, { bookingQuality: { ...BOOKING_QUALITY_ALL_ON, locationCheck: false } }), LOC_COPY), "exempt");
  assert.equal(locationState({ contact: contact(), history: h }, LOC_COPY), "exempt"); // context built elsewhere: off
  assert.equal(locationState(loc(h), {}), "exempt"); // a client with no location line
  assert.equal(locationLineFor("en", LOC_COPY), "We're at Av. México 49, Ejemplo 📍 Is that easy for you to get to?");
});

import { handleBookTrial } from "../src/brain/claude.js";
import { buildContextBlock } from "../src/brain/prompt.js";
import type { AirtablePort, ConvoContext } from "../src/types.js";

function turn(history: StoredMessage[], over: Partial<ConvoContext> = {}): ConvoContext {
  return {
    phone: "5215500000001",
    contact: contact(),
    history,
    nowCdmx: "2026-12-08T12:10:00-06:00",
    weekday: "martes",
    windowOpen: true,
    trainingWheels: false,
    bookingQuality: BOOKING_QUALITY_ALL_ON,
    ...over,
  } as ConvoContext;
}

const BOOK_FRI = {
  type: "tool_use" as const,
  id: "b1",
  name: "book_trial",
  input: { name: "Lead B", discipline: "mma", audience: "adult", trial_date: "2026-12-11", trial_weekday: "vie", trial_time: "09:00", followup_message: "¡Listo! 🙌" },
};

test("location check in book_trial: refused for a cold ad lead, booked after the address was read; organic lead unaffected", async () => {
  const booked: string[] = [];
  const airtable: AirtablePort = {
    async bookTrial(b) {
      booked.push(b.trialDate);
      return "recX";
    },
  };
  const cold = chat(["in", "Hola, quiero la clase de prueba"], ["out_bot", "¡Hola! ¿Qué día te gustaría venir a probar?"], ["in", "el viernes a las 9"]);
  const first = await handleBookTrial(airtable, turn(cold), BOOK_FRI);
  assert.equal(first.result.is_error, true);
  assert.match(first.result.content, /has not read where the academy is/);
  assert.match(first.result.content, /Av\. México 49/);
  assert.deepEqual(booked, []);
  assert.match(buildContextBlock(turn(cold)), /\nubicación: este lead llegó por un anuncio/);

  const read = chat(
    ["in", "Hola, quiero la clase de prueba"],
    ["out_bot", "El viernes hay MMA a las 9 am. Estamos en Av. México 49, colonia Condesa 📍 ¿Te queda bien llegar hasta acá?"],
    ["in", "sí, perfecto"],
  );
  const second = await handleBookTrial(airtable, turn(read), BOOK_FRI);
  assert.equal(second.booking?.input.trialDate, "2026-12-11");
  assert.doesNotMatch(buildContextBlock(turn(read)), /\nubicación: /);

  const organic = await handleBookTrial(airtable, turn(cold, { contact: contact({ ad_ref: null }) }), BOOK_FRI);
  assert.equal(organic.booking?.input.trialDate, "2026-12-11");
  // Switch off (kv location_check = "0"): as before.
  const off = await handleBookTrial(airtable, turn(cold, { bookingQuality: { ...BOOKING_QUALITY_ALL_ON, locationCheck: false } }), BOOK_FRI);
  assert.equal(off.booking?.input.trialDate, "2026-12-11");
});

// ---- template button taps (pipeline/blast-reply.ts) --------------------------

import {
  blastBookingMarker,
  blastTapBookingError,
  blastTapContextLines,
  isSoftExcuse,
  parseTemplateSend,
  releasesBlastBooking,
  templateTap,
} from "../src/pipeline/blast-reply.js";
import { describeTemplateSend } from "../src/services/template-text.js";

const TPL = describeTemplateSend(
  "promo_fin_de_semana",
  { body: "Hola {{1}}, este fin de semana hay clase de prueba. ¿Qué día te apartamos?", footer: "Responde BAJA para no recibir más", buttons: ["Sábado", "Domingo"] },
  ["Lead"],
  1000,
);

test("template tap: parsed from the expanded template the brain reads", () => {
  assert.deepEqual(parseTemplateSend(TPL), { name: "promo_fin_de_semana", buttons: ["Sábado", "Domingo"] });
  assert.equal(parseTemplateSend("[template:promo_fin_de_semana]"), null);
  assert.equal(parseTemplateSend("Hola, ¿qué día te apartamos?"), null);
});

test("defect 2026-12-13: a tap on «Domingo» alone is not a booking — one confirming question first", async () => {
  const tapOnly = chat(["out_bot", TPL], ["in", "Domingo"]);
  assert.deepEqual(templateTap(tapOnly), { template: "promo_fin_de_semana", taps: ["Domingo"], only: true });
  const c = turn(tapOnly, { contact: contact({ ad_ref: null }) });
  assert.match(blastTapBookingError(c) ?? "", /a tap is not a booking/);
  const [line] = blastTapContextLines(c);
  assert.match(line ?? "", /^botón de plantilla: .*«Domingo»/);
  assert.match(buildContextBlock(c), /\nbotón de plantilla: /);

  const booked: string[] = [];
  const airtable: AirtablePort = {
    async bookTrial(b) {
      booked.push(b.trialDate);
      return "recX";
    },
  };
  // (BOOK_FRI books a Friday: a «Viernes» button keeps the named-day rule out of the way.)
  const friTpl = describeTemplateSend("promo_viernes", { body: "¿Qué día te apartamos?", footer: null, buttons: ["Viernes", "Sábado"] }, [], 1000);
  const friTap = turn(chat(["out_bot", friTpl], ["in", "Viernes"]), { contact: contact({ ad_ref: null }) });
  const refused = await handleBookTrial(airtable, friTap, BOOK_FRI);
  assert.equal(refused.result.is_error, true);
  assert.match(refused.result.content, /ONE confirming question/);
  assert.deepEqual(booked, []);

  // We asked, the lead answered: the tap rule no longer applies.
  const confirmed = chat(["out_bot", TPL], ["in", "Domingo"], ["out_bot", "¿Te aparto el domingo 13 a las 10:00 am para ti?"], ["in", "sí"]);
  assert.equal(blastTapBookingError(turn(confirmed)), null);
  // Words typed after the tap carry the details: not held back either.
  const typed = chat(["out_bot", TPL], ["in", "Domingo"], ["in", "a las 10, es para mí"]);
  assert.equal(templateTap(typed)?.only, false);
  assert.equal(blastTapBookingError(turn(typed)), null);
  // Switch off.
  assert.equal(blastTapBookingError(turn(tapOnly, { bookingQuality: { ...BOOKING_QUALITY_ALL_ON, blastTapConfirm: false } })), null);
});

test("template tap: two different buttons in one burst → ask which", () => {
  const both = chat(["out_bot", TPL], ["in", "Sábado"], ["in", "domingo"]);
  assert.deepEqual(templateTap(both)?.taps, ["Sábado", "Domingo"]);
  assert.match(blastTapContextLines(turn(both))[0] ?? "", /«Sábado» y «Domingo».*pregunta cuál/);
  // No template, no buttons, or a typed answer: nothing.
  assert.equal(templateTap(chat(["out_bot", "¿Sábado o domingo?"], ["in", "Domingo"])), null);
  assert.equal(templateTap(chat(["out_bot", TPL], ["in", "el domingo a las 10"])), null);
});

test("release: a soft \"can't\" within 48 h of a button-led booking frees the class", () => {
  const now = 500_000;
  const h = chat(["out_bot", TPL], ["in", "Domingo"], ["out_bot", "¿Te aparto el domingo a las 10 para ti?"], ["in", "sí"]).map((m) => ({ ...m, ts: now - 600 }));
  const marker = blastBookingMarker(h, now);
  assert.deepEqual(marker, { ts: now, template: "promo_fin_de_semana" });
  const raw = JSON.stringify(marker);
  assert.ok(releasesBlastBooking(raw, "Es que trabajo", now + 3600));
  assert.ok(releasesBlastBooking(raw, "Uy no puedo ese día", now + 3600));
  assert.ok(releasesBlastBooking(raw, "Me equivoqué, no era el domingo", now + 3600));
  assert.ok(!releasesBlastBooking(raw, "Es que trabajo", now + 49 * 3600));
  assert.ok(!releasesBlastBooking(raw, "Perfecto, ahí nos vemos", now + 3600));
  assert.ok(!releasesBlastBooking(null, "Es que trabajo", now));
  // A booking with no button behind it leaves no marker; an old template is not "this chat".
  assert.equal(blastBookingMarker(chat(["out_bot", "¿Qué día?"], ["in", "Domingo"]), now), null);
  assert.equal(blastBookingMarker(h.map((m) => ({ ...m, ts: now - 80 * 3600 })), now), null);
});

test("soft excuse: statements only, never a question", () => {
  for (const yes of ["es que trabajo los domingos", "No voy a poder", "se me complica", "el domingo trabajo", "I can't, I work Sundays", "no me queda ese horario"]) {
    assert.ok(isSoftExcuse(yes), yes);
  }
  for (const no of ["¿No puedo llevar a un amigo?", "Sí puedo", "gracias", "¿trabajan el domingo?", "trabajo cerca de ahí"]) {
    assert.ok(!isSoftExcuse(no), no);
  }
});

// ---- arrival help (pipeline/arrival-help.ts) ---------------------------------

import { arrivalHelpText, arrivalTaskNote, isArrivalQuestion, trialToday } from "../src/pipeline/arrival-help.js";

test("arrival detector: arrival and access questions only", () => {
  const yes = [
    "El acceso es por el restaurante?",
    "Es la puerta blanca o negra?",
    "Está cerrado",
    "Me podrían abrir?",
    "ya llegué",
    "Estoy afuera",
    "¿Por dónde entro?",
    "no encuentro la entrada",
    "En qué piso es?",
    "¿Cuál es la dirección?",
    "I'm outside, which door is it?",
    "the door is locked",
  ];
  for (const t of yes) assert.ok(isArrivalQuestion(t), t);
  const no = [
    "Hola, quiero información",
    "¿Cuánto cuesta la mensualidad?",
    "ya estoy inscrita",
    "ya estoy trabajando en eso",
    "No voy a poder llegar",
    "Voy a llegar 10 minutos tarde",
    "¿Qué tengo que llevar?",
    "Gracias, ahí nos vemos",
    "Confirmo",
  ];
  for (const t of no) assert.ok(!isArrivalQuestion(t), t);
  assert.ok(!isArrivalQuestion(`${"x".repeat(230)} ¿por dónde entro?`));
});

// 2026-12-15 is a Tuesday. Class at 19:00 CDMX = 01:00 UTC the next day.
const CLASS_7PM = Date.UTC(2026, 11, 16, 1, 0, 0) / 1000;
const at = (h: number, m = 0, day = 15): number => Date.UTC(2026, 11, day, h + 6, m, 0) / 1000;

test("trial today: from the reminder rows' class start, in Mexico City time, until two hours after the start", () => {
  const rows = [
    { kind: "same_day", note: `rec:recX;trial:${CLASS_7PM}`, due_at: at(15) },
    { kind: "no_show_hoy", note: `rec:recX;trial:${CLASS_7PM}`, due_at: at(21) },
  ];
  assert.deepEqual(trialToday(rows, null, at(18, 50)), { start: CLASS_7PM });
  assert.deepEqual(trialToday(rows, null, at(8, 0)), { start: CLASS_7PM }); // the morning of
  assert.deepEqual(trialToday(rows, null, at(20, 59)), { start: CLASS_7PM });
  assert.equal(trialToday(rows, null, at(21, 1)), null); // class over
  assert.equal(trialToday(rows, null, at(18, 50, 14)), null); // the day before
  assert.equal(trialToday(rows, null, at(0, 30, 16)), null); // after midnight: another day
  assert.equal(trialToday(rows, null, at(18, 50), (t) => t === CLASS_7PM), null); // the lead called it off
  assert.equal(trialToday([], null, at(18, 50)), null);
});

test("trial today: the recorded booking backs it when the rows carry no class start", () => {
  assert.deepEqual(trialToday([], { trialDate: "2026-12-15", trialTime: "19:00" }, at(18, 50)), { start: CLASS_7PM });
  assert.equal(trialToday([], { trialDate: "2026-12-15", trialTime: "19:00" }, at(21, 30)), null);
  assert.equal(trialToday([], { trialDate: "2026-12-16", trialTime: "19:00" }, at(18, 50)), null);
  assert.deepEqual(trialToday([], { trialDate: "2026-12-15" }, at(18, 50)), { start: null });
  assert.deepEqual(trialToday([{ kind: "same_day", note: null, due_at: at(15) }], null, at(18, 50)), { start: null });
  // Rows that name another day's class win over a stale marker.
  const tomorrow = [{ kind: "day_before", note: `trial:${CLASS_7PM + 86400}`, due_at: at(19) }];
  assert.equal(trialToday(tomorrow, { trialDate: "2026-12-15", trialTime: "19:00" }, at(18, 50)), null);
});

test("arrival text: filled from the client's copy; no copy, no text; the door hint only once written", () => {
  const copy = {
    arrivalHelpEs: "¡Te ayudo a llegar! 📍 Estamos en {donde}. {como} Mapa: {mapa}\n\nSi no nos encuentras, escríbeme aquí 🙌",
    arrivalWhereEs: "Calle Ejemplo 1, 1º piso",
    arrivalHowEs: "Subes por las escaleras",
    arrivalDoorEs: "",
    arrivalMapUrl: "https://maps.example/x",
  };
  assert.equal(
    arrivalHelpText(copy, "es"),
    "¡Te ayudo a llegar! 📍 Estamos en Calle Ejemplo 1, 1º piso. Subes por las escaleras. Mapa: https://maps.example/x\n\nSi no nos encuentras, escríbeme aquí 🙌",
  );
  assert.match(arrivalHelpText({ ...copy, arrivalDoorEs: "Puerta de ejemplo" }, "es") ?? "", /Subes por las escaleras\. Puerta de ejemplo\. Mapa:/);
  assert.equal(arrivalHelpText(copy, "en"), arrivalHelpText(copy, "es")); // no English copy → Spanish
  assert.equal(arrivalHelpText({ ...copy, arrivalHelpEs: "" }, "es"), null);
  assert.equal(arrivalHelpText({ ...copy, arrivalWhereEs: "" }, "es"), null);
  assert.match(arrivalHelpText({ ...copy, arrivalMapUrl: "" }, "es") ?? "", /escaleras\.\n\nSi no/);
  const note = arrivalTaskNote({ who: "Lead (55 0000 0001)", body: "Está cerrado", start: CLASS_7PM, held: true });
  assert.match(note, /^<!here> 🚪 Lead \(55 0000 0001\) está llegando.*clase de prueba hoy 7:00 pm.*«Está cerrado»/);
  assert.match(note, /sigue en pausa/);
});

// ---- holiday course asked outside its campaign (services/course-ask.ts) ------

import { asksHolidayCourse, courseAskLines, courseFacts, liveCourse } from "../src/services/course-ask.js";
import type { CourseConfig } from "../src/client-config.js";

const COURSE: CourseConfig = {
  key: "prueba-2026",
  name: "Curso de Prueba",
  campaignMatch: "curso de prueba",
  startsOn: "2026-12-21",
  endsOn: "2027-01-06",
  landingUrl: "https://example.test/curso/",
  minAgeMonths: 36,
  groups: [
    { label: "3 a 5 años", minMonths: 36, maxMonths: 72 },
    { label: "6 a 12 años", minMonths: 72 },
  ],
  prices: [1000],
  copy: { nextDayNoAge: "x", nextDayWithGroup: "x" },
} as CourseConfig;

test("holiday-course detector: courses and camps for a season, nothing else", () => {
  for (const yes of [
    "Tienen campamento de vacaciones?",
    "info del curso de verano",
    "¿Hay curso de invierno para niños?",
    "cursos para niños en vacaciones",
    "curso vacacional",
    "do you have a winter camp?",
    "actividades para vacaciones",
  ]) {
    assert.ok(asksHolidayCourse(yes), yes);
  }
  for (const no of ["Quiero una clase de prueba", "¿Cuánto cuesta el curso?", "me voy de vacaciones en diciembre", "clases de box en la mañana", "¿tienen plan en diciembre?"]) {
    assert.ok(!asksHolidayCourse(no), no);
  }
});

test("defect 2026-12: a lead outside the course campaign who asks for a holiday camp gets the live course, never \"no tenemos\"", () => {
  const c = turn(chat(["in", "Hola, info de las clases"], ["out_bot", "¡Hola! ¿Para quién sería?"], ["in", "Tienen campamento de vacaciones para mi hijo?"]), {
    nowCdmx: "2026-12-10T11:00:00-06:00",
    contact: contact({ ad_ref: null }),
  });
  const lines = courseAskLines(c, [COURSE]);
  assert.equal(lines[0], "<curso_vigente>");
  const block = lines.join("\n");
  assert.match(block, /SÍ tenemos uno abierto a inscripción: «Curso de Prueba», del 21 de diciembre al 6 de enero\./);
  assert.match(block, /desde 3 años \(grupos: 3 a 5 años, 6 a 12 años\)/);
  assert.match(block, /https:\/\/example\.test\/curso\/\?utm_source=whatsapp&utm_medium=bot/);
  assert.match(block, /NUNCA digas que no hay curso/);
  assert.doesNotMatch(block, /\$|1000|9 am/); // no prices, no hours
  // The shipped config: the block reaches the real context.
  assert.match(buildContextBlock(c), /<curso_vigente>[\s\S]*Curso de Invierno[\s\S]*<\/curso_vigente>/);
});

test("course ask: nothing when no course is live, nobody asked, the switch is off, or the lead is already on the course track", () => {
  const asked = chat(["in", "Tienen curso de verano?"]);
  const base = { nowCdmx: "2026-12-10T11:00:00-06:00", contact: contact({ ad_ref: null }) };
  assert.deepEqual(courseAskLines(turn(asked, { ...base, nowCdmx: "2027-02-01T11:00:00-06:00" }), [COURSE]), []);
  assert.equal(liveCourse(Date.UTC(2027, 1, 1) / 1000, [COURSE]), null);
  assert.deepEqual(courseAskLines(turn(chat(["in", "info de box"]), base), [COURSE]), []);
  assert.deepEqual(courseAskLines(turn(asked, { ...base, bookingQuality: { ...BOOKING_QUALITY_ALL_ON, courseAsk: false } }), [COURSE]), []);
  // During the course it reads "en curso".
  assert.match(courseAskLines(turn(asked, { ...base, nowCdmx: "2026-12-29T11:00:00-06:00" }), [COURSE]).join("\n"), /SÍ tenemos uno en curso/);
  // A lead of the course's own campaign keeps <curso> and gets no second block.
  const onTrack = turn(asked, { ...base, campaign: { name: "Guerreros de Invierno", info: "" }, courseGate: true });
  assert.deepEqual(courseAskLines(onTrack), []);
  assert.equal(courseFacts(COURSE).length, 3);
});

// ---- the three small defects --------------------------------------------------

import { isPlaceholderConfirmation, pickConfirmationText } from "../src/brain/followup-note.js";
import { bookResult } from "../src/brain/claude.js";
import { greetingForNow } from "../src/services/greeting-time.js";

test("defect 2026-12-14: «(ver confirmación conjunta)» is a pointer, never the confirmation a lead receives", () => {
  for (const p of ["(ver confirmación conjunta)", "", "  ", "(misma confirmación)", "Ver confirmación anterior", "[see joint confirmation]", "Nota: confirmar y agendar al hermano"]) {
    assert.ok(isPlaceholderConfirmation(p), p);
  }
  for (const real of ["¡Listo! 🙌", "Listo Ana, ya tienen su lugar el sábado 19 a las 10:00 am (te mando todo aquí abajo)", "You're booked for Saturday at 10 am!"]) {
    assert.ok(!isPlaceholderConfirmation(real), real);
  }
  const joint = "Listo, ya tienen su lugar los dos el sábado 19: 10:00 am y 11:00 am 🙌";
  assert.deepEqual(pickConfirmationText([joint, "(ver confirmación conjunta)"]), { text: joint, placeholder: false });
  assert.deepEqual(pickConfirmationText(["(ver abajo)", joint]), { text: joint, placeholder: false });
  assert.deepEqual(pickConfirmationText(["(ver confirmación conjunta)"], joint), { text: joint, placeholder: false });
  assert.deepEqual(pickConfirmationText(["(ver confirmación conjunta)"], null), { text: "(ver confirmación conjunta)", placeholder: true });

  // Through the result mapping: two bookings, the second one a pointer.
  const input = { name: "Lead B", discipline: "mma", audience: "adult" as const, trialDate: "2026-12-11", trialTime: "09:00" };
  const r = bookResult([
    { input: { ...input }, followupMessage: joint, recordId: "recA" },
    { input: { ...input, name: "Lead C" }, followupMessage: "(ver confirmación conjunta)", recordId: "recA" },
  ] as Parameters<typeof bookResult>[0]);
  assert.equal(r.action === "book" && r.followupMessage, joint);
  const none = bookResult([{ input: { ...input }, followupMessage: "(ver confirmación conjunta)", recordId: "recA" }] as Parameters<typeof bookResult>[0]);
  assert.match((none.action === "book" && none.confirmationWarning) || "", /no es un mensaje para el lead/);
});

test("defect 2026-12-14: «¡Buenas noches!» written at 23:18 and sent at 07:15 opens with «¡Buenos días!»", () => {
  const draft = "¡Buenas noches! 🙌 Claro, mañana hay Box a las 9 pm. ¿Te apunto?";
  assert.equal(greetingForNow(draft, at(7, 15)), "¡Buenos días! 🙌 Claro, mañana hay Box a las 9 pm. ¿Te apunto?");
  assert.equal(greetingForNow(draft, at(23, 18)), draft);
  assert.equal(greetingForNow(draft, at(2, 0)), draft);
  assert.equal(greetingForNow("Hola Ana, buenos días. Sí tenemos clase.", at(21, 0)), "Hola Ana, buenas noches. Sí tenemos clase.");
  assert.equal(greetingForNow("Buenas tardes, sí hay lugar.", at(9, 0)), "Buenos días, sí hay lugar.");
  assert.equal(greetingForNow("Good evening! Yes, we do.", at(9, 0)), "Good morning! Yes, we do.");
  // Close enough to the hour: untouched (12:30 "buenos días", 19:30 "buenas tardes").
  assert.equal(greetingForNow("Buenos días, sí.", at(12, 30)), "Buenos días, sí.");
  assert.equal(greetingForNow("Buenas tardes, sí.", at(19, 30)), "Buenas tardes, sí.");
  // Not an opening greeting: a goodbye stays, and so does text with none.
  const bye = "Listo, quedó tu lugar. ¡Buenas noches, descansa!";
  assert.equal(greetingForNow(bye, at(7, 15)), bye);
  assert.equal(greetingForNow("¡Hola! Sí tenemos clase.", at(7, 15)), "¡Hola! Sí tenemos clase.");
});
