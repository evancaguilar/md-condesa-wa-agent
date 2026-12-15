// Interest level per offer (services/lead-interest.ts) — 2026-12-10. Evan wants
// to see who showed real buying interest in a paid offer (Curso de Verano,
// Curso de Invierno, the Yazmin Jauregui seminar), to follow them up and to
// invite them first next time. Fixed rules over the lead's own messages; all
// fixtures are neutral (no real names or numbers).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  decideInterest,
  foldText,
  interestChange,
  interestTag,
  levelChange,
  maxLevel,
  nextTags,
  offerFor,
  offerOptions,
  parseReasons,
  raisesLevel,
  summarizeInterest,
  type InterestMessage,
  type InterestOffer,
} from "../src/services/lead-interest.js";
import { cdmxToEpoch } from "../src/cron/time.js";

const NOW = cdmxToEpoch(2026, 12, 10, 12, 0, 0);
const inn = (body: string): InterestMessage => ({ direction: "in", body, ts: NOW - 60 });
const out = (body: string): InterestMessage => ({ direction: "out_bot", body, ts: NOW - 30 });
const chat = (...lead: string[]): InterestMessage[] => lead.flatMap((b) => [inn(b), out("respuesta del bot")]);

const SEMINAR_PREFILL = "Hola, quiero mi lugar para el seminario con Yazmin Jáuregui (JAUREGUI)";
const COURSE_PREFILL = "Hola, quiero información del Curso de Invierno";

// ---- the offer ---------------------------------------------------------------------

test("offerFor: a live event the person named wins; then the campaign's course; then the campaign itself", () => {
  assert.deepEqual(offerFor({ campaignId: null, campaignName: null, messages: [inn(SEMINAR_PREFILL)], now: NOW }), {
    key: "evento:jauregui-2027",
    label: "Seminario con Yazmin Jauregui",
    kind: "evento",
  });
  assert.deepEqual(offerFor({ campaignId: 17, campaignName: "Guerreros de Invierno", messages: [inn(COURSE_PREFILL)], now: NOW }), {
    key: "curso:invierno-2026",
    label: "Curso de Invierno",
    kind: "curso",
  });
  // A campaign with no course config (last summer's course) is its own offer.
  assert.deepEqual(offerFor({ campaignId: 6, campaignName: "curso de verano", messages: [inn("info del curso")], now: NOW }), {
    key: "camp:6",
    label: "curso de verano",
    kind: "campana",
  });
  // The seminar named inside a course lead's chat: the event is what they are asking about now.
  assert.equal(
    offerFor({ campaignId: 17, campaignName: "Guerreros de Invierno", messages: [inn(COURSE_PREFILL), inn("y el seminario de yazmin?")], now: NOW })?.key,
    "evento:jauregui-2027",
  );
});

test("offerFor: no campaign and no event ⇒ no offer; the bot naming the event does not count; a past event does not count", () => {
  assert.equal(offerFor({ campaignId: null, campaignName: null, messages: [inn("hola, info de clases")], now: NOW }), null);
  assert.equal(offerFor({ campaignId: null, campaignName: null, messages: [inn("hola"), out("tenemos seminario con Yazmin")], now: NOW }), null);
  const after = cdmxToEpoch(2027, 1, 9, 12, 0, 0);
  assert.equal(offerFor({ campaignId: null, campaignName: null, messages: [inn(SEMINAR_PREFILL)], now: after }), null);
});

// ---- the level ---------------------------------------------------------------------

test("decideInterest: the opening message alone is «bajo», even when the prefill says «quiero mi lugar»", () => {
  assert.equal(decideInterest(chat(SEMINAR_PREFILL)).level, "bajo");
  assert.equal(decideInterest(chat("quisiera reservar el día gratuito para mi hijo")).level, "bajo");
  assert.equal(decideInterest(chat(COURSE_PREFILL, "ok gracias")).level, "bajo");
  assert.equal(decideInterest(chat(COURSE_PREFILL, "👍")).level, "bajo");
  assert.equal(decideInterest([]).level, "bajo");
});

test("decideInterest: a real question or detail after our first answer is «medio»", () => {
  for (const b of ["cuánto cuesta el curso completo?", "qué fechas son?", "mi hija tiene 7 años", "y de qué hora a qué hora es", "hay descuento por hermanos?"]) {
    assert.equal(decideInterest(chat(COURSE_PREFILL, b)).level, "medio", b);
  }
});

test("decideInterest: asking to reserve, enrol or pay is «alto», with the reason", () => {
  const cases: Array<[string, string]> = [
    ["sí, quiero apartar su lugar", "pidió apartar o inscribirse"],
    ["Quiero apartar lugar", "pidió apartar o inscribirse"], // the course template's quick-reply button
    ["cómo lo inscribo?", "pidió apartar o inscribirse"],
    ["me pueden apartar dos lugares por favor", "pidió apartar o inscribirse"],
    ["quiero 2 boletos para el seminario", "pidió apartar o inscribirse"],
    ["¿Cómo puedo pagar?", "preguntó cómo pagar"],
    ["me pasas los datos para la transferencia", "preguntó cómo pagar"],
    ["aceptan tarjeta? a meses sin intereses?", "preguntó cómo pagar"],
    ["dónde hago el depósito", "preguntó cómo pagar"],
    ["me interesa mucho, lo platico con mi esposo", "dijo que le interesa mucho"],
    ["ya hice el pago, les mando el comprobante", "dijo que ya pagó"],
  ];
  for (const [b, reason] of cases) {
    const v = decideInterest(chat(COURSE_PREFILL, b));
    assert.equal(v.level, "alto", b);
    assert.ok(v.reasons.includes(reason), `${b} → ${v.reasons.join(", ")}`);
  }
});

test("decideInterest: a negated ask is not «alto»", () => {
  for (const b of ["por ahora no lo voy a inscribir, gracias", "no puedo pagar eso ahorita", "todavía no quiero apartar, lo pienso", "no me interesa mucho la verdad"]) {
    assert.notEqual(decideInterest(chat(COURSE_PREFILL, b)).level, "alto", b);
  }
  // …but a later real ask still counts.
  assert.equal(decideInterest(chat(COURSE_PREFILL, "no puedo pagar eso ahorita", "ya hablé con mi esposo, cómo pago?")).level, "alto");
});

test("decideInterest: only the lead's own messages count; a booked free day is «alto»; the paid signal is «pago»", () => {
  const botOnly: InterestMessage[] = [inn(COURSE_PREFILL), out("te aparto su lugar? puedes pagar con tarjeta"), inn("ok")];
  assert.equal(decideInterest(botOnly).level, "bajo");
  const booked = decideInterest(chat(COURSE_PREFILL), { bookedAt: NOW - 10 });
  assert.deepEqual([booked.level, booked.reasons], ["alto", ["agendó un día de prueba"]]);
  assert.equal(decideInterest(chat(COURSE_PREFILL), { paid: true }).level, "pago");
});

test("foldText: accents, case and punctuation do not matter", () => {
  assert.equal(foldText("¿Cómo PAGO?  Inscripción…"), "como pago inscripcion");
});

// ---- the level follows the chat, up and down (Evan, 2026-12-15) ---------------------

const at = (body: string, ts: number): InterestMessage => ({ direction: "in", body, ts });

test("decideInterest: a «no» after the buying signal lowers the level, with the lead's words", () => {
  const v = decideInterest([at(COURSE_PREFILL, 1), at("cómo puedo pagar?", 2), at("está muy caro, gracias", 3)]);
  assert.deepEqual([v.level, v.lowered], ["bajo", true]);
  assert.match(v.reasons[0]!, /después dijo que no: «está muy caro, gracias»/);
  assert.equal(decideInterest([at(COURSE_PREFILL, 1), at("quiero apartar", 2), at("ya no me interesa", 3)]).level, "bajo");
});

test("decideInterest: the order decides — interest after a «no» raises it again; a question after a «no» is «medio»", () => {
  const back = decideInterest([at(COURSE_PREFILL, 1), at("no me interesa", 2), at("lo pensé mejor, cómo lo inscribo?", 3)]);
  assert.deepEqual([back.level, back.lowered, back.reasons], ["alto", false, ["pidió apartar o inscribirse"]]);
  const q = decideInterest([at(COURSE_PREFILL, 1), at("no me interesa", 2), at("oigan y cuánto cuesta por semana?", 3)]);
  assert.deepEqual([q.level, q.lowered], ["medio", false]);
});

test("decideInterest: the stored follow-up stop (the brain's lead_declined) lowers it too, by its own time", () => {
  const msgs = [at(COURSE_PREFILL, 1), at("me pasas los datos para la transferencia", 5)];
  const after = decideInterest(msgs, { declinedAt: 9, declinedText: "mejor lo dejamos para el otro año" });
  assert.deepEqual([after.level, after.lowered], ["bajo", true]);
  assert.match(after.reasons[0]!, /mejor lo dejamos para el otro año/);
  // A stop from BEFORE the buying signal does not lower anything.
  assert.equal(decideInterest(msgs, { declinedAt: 3 }).level, "alto");
  // Booked the free day, then said no.
  assert.equal(decideInterest([at(COURSE_PREFILL, 1)], { bookedAt: 4, declinedAt: 8 }).level, "bajo");
});

const OFFER: InterestOffer = { key: "curso:invierno-2026", label: "Curso de Invierno", kind: "curso" };
const row = (level: "bajo" | "medio" | "alto" | "pago", manual = false, peak = level) => ({ level, peak, manual });
const verdict = (level: "bajo" | "medio" | "alto" | "pago", lowered = false) => ({ level, reasons: ["r"], lowered });

test("levels: bajo < medio < alto < pago", () => {
  assert.equal(maxLevel("alto", "medio"), "alto");
  assert.equal(maxLevel(null, "bajo"), "bajo");
  assert.equal(raisesLevel(null, "bajo"), true);
  assert.equal(raisesLevel("alto", "alto"), false);
  assert.equal(raisesLevel("alto", "pago"), true);
});

test("interestChange: the bot raises, and lowers ONLY when the lead said no — never from silence or a shorter window", () => {
  // Old messages left the graded window: the verdict is lower but nobody said no.
  assert.equal(interestChange(row("alto"), OFFER, verdict("bajo")).write, false);
  assert.equal(interestChange(row("alto"), OFFER, verdict("medio")).write, false);
  // The lead said no.
  const down = interestChange(row("alto"), OFFER, verdict("bajo", true));
  assert.deepEqual([down.write, down.level, down.peak], [true, "bajo", "alto"]);
  // Same level again: nothing to write.
  assert.equal(interestChange(row("bajo", false, "alto"), OFFER, verdict("bajo", true)).write, false);
  // Back up after the no; the peak is kept.
  assert.deepEqual(
    (({ write, level, peak }) => [write, level, peak])(interestChange(row("bajo", false, "alto"), OFFER, verdict("medio"))),
    [true, "medio", "alto"],
  );
  // A payment is never lowered by the bot.
  assert.equal(interestChange(row("pago"), OFFER, verdict("bajo", true)).write, false);
});

test("interestChange: a level a person set stays; only a payment overrides it", () => {
  assert.equal(interestChange(row("alto", true), OFFER, verdict("bajo", true)).write, false);
  assert.equal(interestChange(row("bajo", true), OFFER, verdict("alto")).write, false);
  const paid = interestChange(row("bajo", true), OFFER, verdict("pago"));
  assert.deepEqual([paid.write, paid.level], [true, "pago"]);
});

test("CRM tag: on when the level reaches «alto» / «pago», off again when it drops, swapped on payment", () => {
  assert.deepEqual(
    (({ tagAdd, tagRemove }) => [tagAdd, tagRemove])(interestChange(null, OFFER, verdict("bajo"))),
    [null, null],
  );
  const up = interestChange(row("medio"), OFFER, verdict("alto"));
  assert.deepEqual([up.tagAdd, up.tagRemove], ["Interés alto: Curso de Invierno", null]);
  const down = interestChange(row("alto"), OFFER, verdict("bajo", true));
  assert.deepEqual([down.tagAdd, down.tagRemove], [null, "Interés alto: Curso de Invierno"]);
  const paid = interestChange(row("alto"), OFFER, verdict("pago"));
  assert.deepEqual([paid.tagAdd, paid.tagRemove], ["Pagó: Curso de Invierno", "Interés alto: Curso de Invierno"]);
  // A person lowering it by hand takes the tag off the same way.
  const manual = levelChange(row("alto"), OFFER, "medio", ["lo puso Fer a mano"]);
  assert.deepEqual([manual.level, manual.peak, manual.tagRemove], ["medio", "alto", "Interés alto: Curso de Invierno"]);
});

test("nextTags: adds and removes without touching the lead's other tags; null when nothing changes", () => {
  assert.deepEqual(nextTags(["#kids"], "Interés alto: X", null), ["#kids", "Interés alto: X"]);
  assert.deepEqual(nextTags(["#kids", "Interés alto: X"], null, "Interés alto: X"), ["#kids"]);
  assert.deepEqual(nextTags(["Interés alto: X", "#kids"], "Pagó: X", "Interés alto: X"), ["#kids", "Pagó: X"]);
  assert.equal(nextTags(["#kids", "Interés alto: X"], "Interés alto: X", null), null);
  assert.equal(nextTags(undefined, null, "Interés alto: X"), null);
  assert.deepEqual(nextTags(undefined, "Pagó: X", null), ["Pagó: X"]);
});

test("offerOptions: what a person can set by hand — the lead's rows, their campaign, and every course and event still on", () => {
  const keys = (campaignId: number | null, campaignName: string | null, now: number, rows: Array<{ offerKey: string; offerLabel: string }> = []) =>
    offerOptions({ campaignId, campaignName, now }, rows).map((o) => o.key);
  // A plain trial lead with no campaign can still be marked for the course or the seminar.
  assert.deepEqual(keys(null, null, NOW), ["curso:invierno-2026", "evento:jauregui-2027"]);
  assert.deepEqual(keys(6, "curso de verano", NOW), ["camp:6", "curso:invierno-2026", "evento:jauregui-2027"]);
  // After both are over, only what the lead already has (and their campaign) remains.
  const later = cdmxToEpoch(2027, 2, 1, 12, 0, 0);
  assert.deepEqual(keys(null, null, later, [{ offerKey: "evento:jauregui-2027", offerLabel: "Seminario con Yazmin Jauregui" }]), ["evento:jauregui-2027"]);
});

test("interestTag: a comma in a campaign name cannot split the multi-select value", () => {
  assert.equal(interestTag("Kids, Teens", "alto"), "Interés alto: Kids Teens");
  assert.equal(interestTag("Curso de Invierno", "medio"), null);
});

test("parseReasons / summarizeInterest: tolerant of garbage, counts per offer and level", () => {
  assert.deepEqual(parseReasons('["a","b",3]'), ["a", "b"]);
  assert.deepEqual(parseReasons("{bad"), []);
  assert.deepEqual(parseReasons(null), []);
  const s = summarizeInterest([
    { offerKey: "camp:6", offerLabel: "curso de verano", level: "alto", n: 12 },
    { offerKey: "camp:6", offerLabel: "curso de verano", level: "bajo", n: 80 },
    { offerKey: "curso:invierno-2026", offerLabel: "Curso de Invierno", level: "medio", n: 5 },
    { offerKey: "curso:invierno-2026", offerLabel: "Curso de Invierno", level: "raro", n: 9 },
  ]);
  assert.equal(s[0]!.key, "camp:6");
  assert.deepEqual(s[0]!.counts, { bajo: 80, medio: 0, alto: 12, pago: 0 });
  assert.equal(s[1]!.total, 5);
});
