// Free trial = Mexico City residents only (owner, 2026-12-03). A visitor with
// a +44 number writing in English was booked a free trial; the front desk
// could no longer charge the drop-in. Ask only on a signal; a visitor books a
// paid drop-in whose confirmation carries the price.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dropInPhrase,
  dropInPrices,
  isForeignNumber,
  residencyBookingError,
  residencyContextLine,
  residencyOf,
  residencySignals,
  saysVisiting,
  visitorChargeLine,
} from "../src/services/residency.js";
import { handleBookTrial, qualUpdateFromInput } from "../src/brain/claude.js";
import { buildContextBlock } from "../src/brain/prompt.js";
import { mergeQualUpdate } from "../src/services/program-signal.js";
import { bookingQualification } from "../src/services/booking-core.js";
import { CLIENT } from "../src/client.gen.js";
import type { Contact, ConvoContext, StoredMessage } from "../src/types.js";

const MX = "5215512345678";
const UK = "447000000000";

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: MX, name: "Ana", lang: "es", status: "lead", qualification: null,
    human_override_until: null, last_inbound_at: null, campaign_id: null, ad_ref: null,
    airtable_lead_id: null, created_at: 0, updated_at: 0, ...over,
  };
}
const inbound = (body: string): StoredMessage => ({ direction: "in", body }) as unknown as StoredMessage;
function ctx(over: Partial<ConvoContext> = {}): ConvoContext {
  return {
    phone: MX, contact: contact(), history: [], nowCdmx: "2026-12-03T09:11",
    weekday: "jueves", windowOpen: true, trainingWheels: true, ...over,
  };
}
const tu = (i: Record<string, unknown>) => ({ type: "tool_use" as const, id: "t1", name: "book_trial", input: i });
// Thursday 2026-12-03, 11:00 adult No-Gi Jiu-Jitsu exists on the grid.
const BOOK = { name: "Dee", discipline: "jiu", audience: "adult", trial_date: "2026-12-03", trial_weekday: "jue", trial_time: "11:00" };

test("config: drop-in prices come from the client config", () => {
  assert.deepEqual(CLIENT.dropIn, { perClass: 600, withReview: 400 });
  assert.deepEqual(dropInPrices(), { perClass: 600, withReview: 400 });
  assert.equal(dropInPhrase("es"), "$600 MXN por clase, o $400 MXN si deja una reseña en Google");
  assert.equal(dropInPhrase("en"), "$600 MXN per class, or $400 MXN with a Google review");
  assert.match(visitorChargeLine(), /VISITANTE.*cobrar drop-in \$600 \(\$400 con reseña en Google\)/);
});

test("signals: a foreign WhatsApp number, an English chat, the lead's own words", () => {
  assert.equal(isForeignNumber(UK), true);
  assert.equal(isForeignNumber(MX), false);
  assert.equal(isForeignNumber("525512345678"), false);
  assert.equal(isForeignNumber("ig:1789", "ig"), false, "an IG id is not a phone number");
  assert.equal(isForeignNumber(UK, "ig"), false);

  for (const t of [
    "I want to drop in for the no Gi",
    "I'm visiting Mexico City next week",
    "We're in town until Friday",
    "Estoy de visita en CDMX",
    "Solo estoy unos días, ando de vacaciones",
    "No vivo en México",
    "soy turista",
  ]) assert.equal(saysVisiting([inbound(t)]), true, t);
  for (const t of [
    "Hola, quiero agendar mi clase de prueba",
    "Vivo en la Condesa",
    "¿Puedo pasar a visitarlos mañana?",
    "Quiero información de Muay Thai",
  ]) assert.equal(saysVisiting([inbound(t)]), false, t);
  // only the LEAD's words count
  assert.equal(saysVisiting([{ direction: "out_bot", body: "¿Vives en CDMX o estás de visita?" }]), false);

  assert.deepEqual(residencySignals({ phone: MX, lang: "es", history: [inbound("hola")] }), []);
  assert.deepEqual(residencySignals({ phone: UK, lang: "en", history: [inbound("I want to drop in")] }), [
    "foreign_number", "english", "said_visiting",
  ]);
});

test("residencyOf: what the lead just said wins over what is stored; only a boolean is an answer", () => {
  assert.equal(residencyOf(null), null);
  assert.equal(residencyOf({ residency: "visitor" }), "visitor");
  assert.equal(residencyOf({ residency: "visitor" }, true), "resident");
  assert.equal(residencyOf({}, false), "visitor");
  assert.equal(residencyOf({}, "yes"), null);
});

test("context line: nothing for the ordinary local lead; ask on a signal; price for a visitor", () => {
  assert.equal(residencyContextLine(null, []), null);
  const ask = residencyContextLine(null, ["foreign_number", "english"])!;
  assert.match(ask, /SIN CONFIRMAR \(su número no es de México; escribe en inglés\)/);
  assert.match(ask, /pregunta en UNA línea/);
  assert.match(ask, /\$600 MXN por clase, o \$400 MXN/);
  const visitor = residencyContextLine("visitor", [])!;
  assert.match(visitor, /VISITANTE/);
  assert.match(visitor, /NO tiene día gratis/);
  assert.match(visitor, /\$600 MXN/);
  assert.match(residencyContextLine("resident", ["english"])!, /día gratis/);
});

test("<context>: the residency line rides only when there is something to say; kill switch removes it", () => {
  assert.doesNotMatch(buildContextBlock(ctx()), /residencia:/);
  const en = ctx({ phone: UK, contact: contact({ phone: UK, lang: "en" }) });
  assert.match(buildContextBlock(en), /residencia: SIN CONFIRMAR/);
  assert.doesNotMatch(buildContextBlock({ ...en, residencyGate: false }), /residencia:/);
  const visitor = ctx({ contact: contact({ qualification: JSON.stringify({ residency: "visitor" }) }) });
  assert.match(buildContextBlock(visitor), /residencia: VISITANTE/);
});

test("booking error: ask first on a signal; a visitor's confirmation must carry the price", () => {
  assert.equal(residencyBookingError({ residency: null, signals: [], followupMessage: "ok" }), null);
  assert.match(residencyBookingError({ residency: null, signals: ["english"], followupMessage: "ok" })!, /Do not book yet/);
  assert.equal(residencyBookingError({ residency: "resident", signals: ["english"], followupMessage: "ok" }), null);
  assert.match(residencyBookingError({ residency: "visitor", signals: [], followupMessage: "You're booked!" })!, /paid drop-in/);
  assert.equal(
    residencyBookingError({ residency: "visitor", signals: [], followupMessage: "You're booked! Drop-in is $600 MXN at the front desk." }),
    null,
  );
});

test("book_trial: a local lead writing in Spanish books with no residency question", async () => {
  let booked = 0;
  const airtable = { bookTrial: async () => { booked++; return "recL"; } };
  const r = await handleBookTrial(airtable, ctx(), tu({ ...BOOK, followup_message: "¡Listo! Te esperamos hoy a las 11 am." }));
  assert.equal(r.result.is_error, undefined, String(r.result.content));
  assert.equal(booked, 1);
  assert.equal(r.booking!.input.visitor, undefined);
});

test("book_trial: a foreign number in English is refused until the lead says where they live", async () => {
  let booked = 0;
  const seen: unknown[] = [];
  const airtable = { bookTrial: async (i: unknown) => { booked++; seen.push(i); return "recV"; } };
  const c = ctx({
    phone: UK,
    contact: contact({ phone: UK, lang: "en", name: "Dee" }),
    history: [inbound("Hi, I'm coming from the website and I'd like to book my trial class"), inbound("I want to drop in for the no Gi")],
  });
  const first = await handleBookTrial(airtable, c, tu({ ...BOOK, followup_message: "Awesome, you're booked Dee!" }));
  assert.equal(first.result.is_error, true);
  assert.match(String(first.result.content), /ask in one friendly line whether they live in Mexico City/);
  assert.equal(booked, 0);

  // visitor, confirmation without the price → rewrite
  const noPrice = await handleBookTrial(airtable, c, tu({ ...BOOK, lives_in_cdmx: false, followup_message: "Awesome, you're booked Dee!" }));
  assert.equal(noPrice.result.is_error, true);
  assert.match(String(noPrice.result.content), /states the price/);
  assert.equal(booked, 0);

  // visitor, price stated → booked as a paid drop-in
  const ok = await handleBookTrial(
    airtable,
    c,
    tu({ ...BOOK, lives_in_cdmx: false, followup_message: "You're booked Dee! Drop-in is $600 MXN ($400 with a Google review), paid at the front desk." }),
  );
  assert.equal(ok.result.is_error, undefined, String(ok.result.content));
  assert.equal(booked, 1);
  assert.equal(ok.booking!.input.visitor, true);
  assert.equal((seen[0] as { visitor?: boolean }).visitor, true);

  // resident → the free trial, no price needed
  const res = await handleBookTrial(airtable, c, tu({ ...BOOK, lives_in_cdmx: true, followup_message: "Awesome, you're booked Dee!" }));
  assert.equal(res.result.is_error, undefined, String(res.result.content));
  assert.equal(res.booking!.input.visitor, undefined);
  assert.equal(res.booking!.input.resident, true);

  // kill switch off → the old behavior
  const off = await handleBookTrial(airtable, { ...c, residencyGate: false }, tu({ ...BOOK, followup_message: "Awesome, you're booked Dee!" }));
  assert.equal(off.result.is_error, undefined);
});

test("book_trial: a stored answer is not asked again", async () => {
  const airtable = { bookTrial: async () => "recS" };
  const resident = ctx({ phone: UK, contact: contact({ phone: UK, lang: "en", qualification: JSON.stringify({ residency: "resident" }) }) });
  const r = await handleBookTrial(airtable, resident, tu({ ...BOOK, followup_message: "You're booked!" }));
  assert.equal(r.result.is_error, undefined, String(r.result.content));
  // a +52 lead who SAID they are visiting (stored) is a visitor too
  const visitor = ctx({ contact: contact({ qualification: JSON.stringify({ residency: "visitor" }) }) });
  const v = await handleBookTrial(airtable, visitor, tu({ ...BOOK, followup_message: "¡Listo! Te esperamos hoy a las 11 am." }));
  assert.equal(v.result.is_error, true);
});

test("the answer persists: send_reply.lives_in_cdmx → qualification; the booking keeps it", () => {
  assert.deepEqual(qualUpdateFromInput({ lives_in_cdmx: false }), { residency: "visitor" });
  assert.deepEqual(qualUpdateFromInput({ lives_in_cdmx: true }), { residency: "resident" });
  assert.equal(qualUpdateFromInput({ lives_in_cdmx: "no" }), undefined);
  assert.deepEqual(mergeQualUpdate({ discipline: "jiu" }, { residency: "visitor" }), { discipline: "jiu", residency: "visitor" });
  const b = { name: "Dee", discipline: "jiu", audience: "adult" as const, trialDate: "2026-12-03", trialTime: "11:00", phone: UK };
  assert.equal(bookingQualification(null, { ...b, visitor: true }).residency, "visitor");
  assert.equal(bookingQualification(null, { ...b, resident: true }).residency, "resident");
  assert.equal(bookingQualification(JSON.stringify({ residency: "visitor" }), b).residency, "visitor");
});

test("follow-up gate: the free-trial drip never goes to a known visitor", async () => {
  const { gateState, CLEAR_STATE } = await import("../src/cron/followup-gate.js");
  const base = { ...CLEAR_STATE, now: 1_800_000_000 };
  assert.equal(gateState({ ...base, contact: contact() }), null);
  assert.deepEqual(
    gateState({ ...base, contact: contact({ qualification: JSON.stringify({ residency: "visitor" }) }) }),
    { verdict: "stop", reason: "visitor" },
  );
  assert.equal(gateState({ ...base, contact: contact({ qualification: JSON.stringify({ residency: "resident" }) }) }), null);
});
