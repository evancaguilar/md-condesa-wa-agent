// Work package G (2026-12-01): what the system believes about a lead follows
// the chat; a price asked twice gets figures; "your class is moved" must be a
// real booking. Neutral fixtures only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createBrain, guardMovedBookingClaim, qualUpdateFromInput, sendResult, type ApiMessage } from "../src/brain/claude.js";
import { TOOLS } from "../src/brain/tools.js";
import {
  bookingRetryNote,
  bookingRetryTimeoutMs,
  movedBookingRetryInstruction,
  resolveBookingRetry,
  type BookingRetryEvent,
} from "../src/brain/booking-retry.js";
import { buildContextBlock, priceAskState, priceReaskLine } from "../src/brain/prompt.js";
import { classClaimSentences, movedBookingClaim } from "../src/services/booking-claims.js";
import { findDateRefs } from "../src/brain/stated-date.js";
import {
  CHAT_TRUTH_KEYS,
  chatTruthFromRows,
  daysLeadAsksAbout,
  leadRunBodies,
  leadSaysAdult,
  loadChatTruthSwitches,
  profileUpdateForTurn,
  reviveAskedDays,
  reviveAskedDaysFor,
} from "../src/services/chat-truth.js";
import { asAdult, mergeQualUpdate } from "../src/services/program-signal.js";
import { bandFromQualification } from "../src/services/age-band.js";
import { classifyProgram } from "../src/cron/nudge-copy.js";
import { scheduleTrialSequence } from "../src/cron/followups.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { AirtablePort, BookTrialInput, Contact, ConvoContext, Env, Qualification, StoredMessage } from "../src/types.js";

const PHONE = "5215500000001";

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: "Lead A",
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}

function hist(...turns: [("in" | "out"), string][]): StoredMessage[] {
  const now = Math.floor(Date.now() / 1000);
  return turns.map(([direction, body], i) => ({
    wamid: `w${i}`,
    phone: PHONE,
    direction,
    body,
    ts: now - 3600 + i * 60,
    meta: null,
  })) as StoredMessage[];
}

// ============================================================================
// 1. The stored profile follows the chat
// ============================================================================

test("send_reply has an optional class_for field (adult / child), not required", () => {
  const sr = TOOLS.find((t) => t.name === "send_reply")!;
  const f = sr.input_schema.properties.class_for as { enum: string[]; description: string };
  assert.deepEqual(f.enum, ["adult", "child"]);
  assert.ok(!sr.input_schema.required.includes("class_for"));
  assert.match(f.description, /ONLY when/);
});

test("qualUpdateFromInput / sendResult: class_for → qualUpdate.audience", () => {
  assert.deepEqual(qualUpdateFromInput({ class_for: "adult" }), { audience: "adult" });
  assert.deepEqual(qualUpdateFromInput({ class_for: "child" }), { audience: "kid" });
  assert.equal(qualUpdateFromInput({ class_for: "nobody" }), undefined);
  const r = sendResult({
    type: "tool_use",
    id: "x",
    name: "send_reply",
    input: { message: "¡Claro! Para adultos tenemos…", language: "es", sureness: 90, confidence: "high", awaiting_reply: true, class_for: "adult" },
  });
  assert.equal(r.action, "send");
  assert.deepEqual(r.action === "send" ? r.qualUpdate : null, { audience: "adult" });
});

const BFC_PARENT: Qualification = {
  audience: "kid",
  discipline: "baby",
  program: "baby",
  child_age_months: 14,
  child_name: "Peque A",
  declined_days: ["jue"],
  preferred_days: ["sab"],
};

test("mergeQualUpdate adult: clears child age, child name, kid program and baby discipline; keeps days", () => {
  const next = mergeQualUpdate(BFC_PARENT, { audience: "adult" })!;
  assert.deepEqual(next, { audience: "adult", program: "adults", declined_days: ["jue"], preferred_days: ["sab"] });
  assert.equal(bandFromQualification(next), "adults");
  // Even on a Baby Fight Club campaign, the automations now see an adult.
  assert.equal(classifyProgram(contact({ qualification: JSON.stringify(next) }), "Baby Fight Club nov"), "adults");
});

test("mergeQualUpdate adult: keeps an adult discipline (MMA), drops a stale child age and Mini tag", () => {
  const next = mergeQualUpdate({ audience: "kid", discipline: "mma", child_age_months: 96, program: "kids" }, { audience: "adult" })!;
  assert.deepEqual(next, { audience: "adult", discipline: "mma", program: "adults" });
  assert.equal(asAdult({ discipline: "Mini Muay Thai" }).discipline, undefined);
  // Already adult → nothing to write.
  assert.equal(mergeQualUpdate({ audience: "adult", program: "adults" }, { audience: "adult" }), null);
});

test("mergeQualUpdate adult wins over child facts in the same update", () => {
  const next = mergeQualUpdate({}, { audience: "adult", child_age_months: 60, child_name: "X" })!;
  assert.deepEqual(next, { audience: "adult", program: "adults" });
});

test("mergeQualUpdate child: sets the audience, the age decides the rest", () => {
  // An adult profile from the campaign, then "es para mi hijo".
  assert.deepEqual(mergeQualUpdate({ audience: "adult", program: "adults", discipline: "jiu" }, { audience: "kid" }), {
    audience: "kid",
    discipline: "jiu",
  });
  // With the age in the same update, the band comes from it.
  const withAge = mergeQualUpdate({ audience: "adult", program: "adults" }, { audience: "kid", child_age_months: 48 })!;
  assert.equal(withAge.audience, "kid");
  assert.equal(withAge.program, "mini");
  // A stored "child age" that is really an adult's own (20 años) goes.
  assert.equal(mergeQualUpdate({ child_age_months: 240, program: "adults" }, { audience: "kid" })!.child_age_months, undefined);
});

test("leadSaysAdult: the unambiguous adult cases", () => {
  for (const said of [
    ["mi interés es para el de adultos"],
    ["¿Hay clases para adultos?"],
    ["Es para mí"],
    ["tengo 20 años"],
    ["Tengo 34"],
    ["hola", "es para mí, gracias"],
  ]) {
    assert.equal(leadSaysAdult(said), true, said.join(" | "));
  }
});

test("leadSaysAdult: ambiguous or child text never flips", () => {
  for (const said of [
    ["yo también quiero entrenar"],
    ["yo también quiero entrenar, tengo 35 años"],
    ["es para mi hijo y para mí"],
    ["para adultos y para mi hija de 6"],
    ["no es para mí, es para mi sobrino"],
    ["tiene 4 años"],
    ["entrené hace 20 años"],
    ["¿Qué horarios tienen?"],
    ["los dos queremos ir, somos adultos"],
    [],
  ]) {
    assert.equal(leadSaysAdult(said), false, said.join(" | "));
  }
});

test("profileUpdateForTurn: backstop adds audience adult only when the model said nothing about it", () => {
  assert.deepEqual(profileUpdateForTurn(undefined, ["tengo 20 años"], true), { audience: "adult" });
  assert.deepEqual(profileUpdateForTurn({ preferred_days: ["sab"] }, ["es para mí"], true), {
    preferred_days: ["sab"],
    audience: "adult",
  });
  // The model's own field wins (no override by text).
  assert.deepEqual(profileUpdateForTurn({ audience: "kid" }, ["para adultos"], true), { audience: "kid" });
  // The model reported a child this turn → no backstop.
  assert.deepEqual(profileUpdateForTurn({ child_age_months: 60 }, ["es para mí"], true), { child_age_months: 60 });
  // Nothing adult in the text → unchanged.
  assert.equal(profileUpdateForTurn(undefined, ["¿qué horarios?"], true), undefined);
  // Switch off: class_for dropped, no backstop.
  assert.equal(profileUpdateForTurn({ audience: "adult" }, ["es para mí"], false), undefined);
  assert.deepEqual(profileUpdateForTurn({ audience: "adult", declined_days: ["lun"] }, [], false), { declined_days: ["lun"] });
  assert.equal(profileUpdateForTurn(undefined, ["tengo 20 años"], false), undefined);
});

test("end to end (pure): BFC-ad lead says adults → the stored profile stops being a parent", () => {
  const history = hist(
    ["in", "Hola, info de Baby Fight Club"],
    ["out", "¡Hola! ¿Cuántos meses tiene tu bebé?"],
    ["in", "mi interés es para el de adultos"],
  );
  const u = profileUpdateForTurn(undefined, leadRunBodies(history), true);
  const next = mergeQualUpdate({ audience: "kid", discipline: "baby" }, u)!;
  assert.equal(next.audience, "adult");
  assert.equal(next.discipline, undefined);
  assert.equal(classifyProgram(contact({ qualification: JSON.stringify(next) }), "Baby Fight Club"), "adults");
});

test("leadRunBodies: only the lead's trailing run", () => {
  assert.deepEqual(leadRunBodies(hist(["in", "a"], ["out", "b"], ["in", "c"], ["in", "d"])), ["c", "d"]);
  assert.deepEqual(leadRunBodies(hist(["in", "a"], ["out", "b"])), []);
  assert.deepEqual(leadRunBodies(undefined), []);
});

// ---- declined day revival ----

test("daysLeadAsksAbout: asking about or proposing a day counts", () => {
  assert.deepEqual(daysLeadAsksAbout(["¿El día jueves qué hay?"]), ["jue"]);
  assert.deepEqual(daysLeadAsksAbout(["¿y el jueves?"]), ["jue"]);
  assert.deepEqual(daysLeadAsksAbout(["Puedo el miércoles"]), ["mie"]);
  assert.deepEqual(daysLeadAsksAbout(["¿El jueves no hay clase?"]), ["jue"]);
  assert.deepEqual(daysLeadAsksAbout(["el jueves no y el viernes sí"]), ["vie"]);
  assert.deepEqual(daysLeadAsksAbout(["¿y entre semana?"]), ["lun", "mar", "mie", "jue", "vie"]);
});

test("daysLeadAsksAbout: declining a day does not count", () => {
  assert.deepEqual(daysLeadAsksAbout(["el jueves no puedo"]), []);
  assert.deepEqual(daysLeadAsksAbout(["tampoco el jueves"]), []);
  assert.deepEqual(daysLeadAsksAbout(["este jueves no, gracias"]), []);
  assert.deepEqual(daysLeadAsksAbout(["ok gracias"]), []);
});

test("reviveAskedDays: the asked day leaves declined_days, the rest stays", () => {
  assert.deepEqual(reviveAskedDays({ declined_days: ["jue"], audience: "adult" }, ["¿El día jueves qué hay?"]), { audience: "adult" });
  assert.deepEqual(reviveAskedDays({ declined_days: ["lun", "jue"] }, ["¿y el jueves?"]), { declined_days: ["lun"] });
  assert.equal(reviveAskedDays({ declined_days: ["jue"] }, ["el jueves no puedo"]), null);
  assert.equal(reviveAskedDays({}, ["¿y el jueves?"]), null);
});

test("revived day: the context no longer says 'jue NO (nunca lo vuelvas a ofrecer)'", () => {
  const history = hist(["in", "El jueves no me funciona"], ["out", "Sin problema"], ["in", "¿El día jueves qué hay?"]);
  const before: Qualification = { audience: "adult", declined_days: ["jue"] };
  const ctx = (q: Qualification): ConvoContext =>
    ({
      phone: PHONE,
      contact: contact({ qualification: JSON.stringify(q) }),
      history,
      nowCdmx: "2026-11-29T20:00:00",
      weekday: "domingo",
      windowOpen: true,
      trainingWheels: true,
    }) as ConvoContext;
  assert.match(buildContextBlock(ctx(before)), /jue NO \(nunca lo vuelvas a ofrecer\)/);
  const after = reviveAskedDays(before, leadRunBodies(history))!;
  assert.doesNotMatch(buildContextBlock(ctx(after)), /jue NO/);
});

// ---- DB: switches + persisted revival (real SQLite, production schema) ----

function schemaStatements(): string[] {
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  return text
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function openDb(): { raw: DatabaseSync; env: Env } {
  const raw = new DatabaseSync(":memory:");
  for (const stmt of schemaStatements()) raw.exec(stmt);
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
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  const db = { prepare: make } as unknown as D1Database;
  return { raw, env: { DB: db } as Env };
}

test("chat-truth switches: missing = on, '0' = off, read error = on", async () => {
  assert.deepEqual(chatTruthFromRows([]), { profile: true, priceReask: true, movedBooking: true });
  assert.deepEqual(chatTruthFromRows([{ key: CHAT_TRUTH_KEYS.priceReask, value: "0" }, { key: CHAT_TRUTH_KEYS.profile, value: "1" }]), {
    profile: true,
    priceReask: false,
    movedBooking: true,
  });
  const { raw, env } = openDb();
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(CHAT_TRUTH_KEYS.movedBooking);
  assert.deepEqual(await loadChatTruthSwitches(env.DB), { profile: true, priceReask: true, movedBooking: false });
  const broken = { prepare: () => { throw new Error("down"); } } as unknown as D1Database;
  assert.deepEqual(await loadChatTruthSwitches(broken), { profile: true, priceReask: true, movedBooking: true });
});

test("reviveAskedDaysFor: persists the removal; nothing to change = no write", async () => {
  const { raw, env } = openDb();
  const q = JSON.stringify({ audience: "adult", declined_days: ["jue", "lun"] });
  raw.prepare(`INSERT INTO contacts(phone, name, status, qualification, created_at, updated_at) VALUES(?, 'Lead A', 'lead', ?, 1, 1)`).run(PHONE, q);
  const c = contact({ qualification: q });
  const out = await reviveAskedDaysFor(env.DB, c, hist(["out", "¿Te late el martes?"], ["in", "¿El día jueves qué hay?"]));
  assert.deepEqual(JSON.parse(out.qualification!), { audience: "adult", declined_days: ["lun"] });
  const stored = raw.prepare(`SELECT qualification FROM contacts WHERE phone = ?`).get(PHONE) as { qualification: string };
  assert.deepEqual(JSON.parse(stored.qualification), { audience: "adult", declined_days: ["lun"] });
  const same = await reviveAskedDaysFor(env.DB, out, hist(["in", "ok gracias"]));
  assert.equal(same, out);
});

// ============================================================================
// 2. A price asked again gets an answer
// ============================================================================

function priceCtx(history: StoredMessage[], over: Partial<ConvoContext> = {}, q: Qualification | null = null): ConvoContext {
  return {
    phone: PHONE,
    contact: contact({ qualification: q ? JSON.stringify(q) : null }),
    history,
    nowCdmx: "2026-11-29T12:00:00",
    weekday: "domingo",
    windowOpen: true,
    trainingWheels: true,
    ...over,
  } as ConvoContext;
}

const REFRAME = "Con gusto 🙌 Tenemos varias opciones de planes y promos… Lo ideal es que vengas a tu día de prueba gratis 💪 ¿Te queda bien mañana a las 7 pm?";

test("priceAskState: consecutive lead messages are one ask; figures only count after the first ask", () => {
  const h = hist(
    ["out", "Inscripción gratis en línea (ahorras $999)"],
    ["in", "Costos y si tienen algún paquete"],
    ["in", "o mensualidad"],
    ["out", REFRAME],
    ["in", "Cuál es el costo"],
  );
  assert.deepEqual(priceAskState(h), { asks: 2, latestAsks: true, figureGiven: false });
  const given = hist(["in", "precio?"], ["out", "va de $1,996 a $2,996 cada 4 semanas"], ["in", "¿cuánto cuesta?"]);
  assert.equal(priceAskState(given).figureGiven, true);
});

test("priceReaskLine: second ask with no figure → the reframe is used up, give the KB figures, then the invitation", () => {
  const h = hist(["in", "Costos y si tienen algún paquete"], ["out", REFRAME], ["in", "Cuál es el costo"]);
  const line = priceReaskLine(priceCtx(h))!;
  assert.match(line, /precio por 2ª vez/);
  assert.match(line, /el reencuadre ya se usó/);
  assert.match(line, /cifras que el KB indica para SU programa/);
  assert.match(line, /invítalo a su clase de prueba gratis con día y hora concretos/);
  assert.doesNotMatch(line, /\$|\d{3,}/, "no figure is written in code");
  assert.ok(buildContextBlock(priceCtx(h)).includes(line));
});

test("priceReaskLine: third ask still fires; first ask, a figure already given, or the latest message not a price ask → nothing", () => {
  const three = hist(["in", "precio?"], ["out", REFRAME], ["in", "cuál es el costo"], ["out", "¿Te queda bien mañana?"], ["in", "pero cuánto cuesta la mensualidad"]);
  assert.match(priceReaskLine(priceCtx(three))!, /precio por 3ª vez/);
  assert.equal(priceReaskLine(priceCtx(hist(["in", "¿Cuánto cuesta?"]))), null);
  assert.equal(
    priceReaskLine(priceCtx(hist(["in", "precio?"], ["out", "El rango más común va de $1,996 a $2,996 cada 4 semanas."], ["in", "¿y cuánto cuesta?"]))),
    null,
  );
  assert.equal(priceReaskLine(priceCtx(hist(["in", "precio?"], ["out", REFRAME], ["in", "ok, ¿qué llevo?"]))), null);
});

test("priceReaskLine: kill switch off → nothing", () => {
  const h = hist(["in", "Costos"], ["out", REFRAME], ["in", "Cuál es el costo"]);
  assert.equal(priceReaskLine(priceCtx(h, { chatTruth: { profile: true, priceReask: false, movedBooking: true } })), null);
});

test("price re-ask composes: Baby Fight Club keeps its own line only; enrol intent closes per <quiere_inscribirse>", () => {
  const h = hist(["in", "Costos"], ["out", REFRAME], ["in", "Cuál es el costo"]);
  const bfc = buildContextBlock(priceCtx(h, {}, { audience: "kid", discipline: "baby", child_age_months: 14 }));
  assert.match(bfc, /precio Baby Fight Club/);
  assert.doesNotMatch(bfc, /precio por 2ª vez/);

  const enrol = hist(["in", "quiero inscribirme, ¿cuánto cuesta?"], ["out", REFRAME], ["in", "Cuál es el costo"]);
  const block = buildContextBlock(priceCtx(enrol));
  assert.match(block, /<quiere_inscribirse>/);
  assert.match(block, /precio por 2ª vez[^\n]*cierra como dice <quiere_inscribirse>/);
  assert.doesNotMatch(block, /precio por 2ª vez[^\n]*clase de prueba gratis/);
});

test("price re-ask and the price experiment B never contradict: B is first-ask only", () => {
  const h = hist(["in", "Costos"], ["out", REFRAME], ["in", "Cuál es el costo"]);
  const block = buildContextBlock(priceCtx(h), {
    priceExperiment: { enabled: true, startDate: "2026-11-01", endDate: "2026-12-31", splitPercent: 100 } as never,
  });
  // Whatever variant: the re-ask line rides along, and B's own text defers to
  // the normal rules when the lead already asked.
  assert.match(block, /precio por 2ª vez/);
  if (block.includes("<experimento_precio>")) assert.match(block, /Si ya preguntó el precio antes[^\n]*reglas normales/);
});

// ============================================================================
// 3. "Your class is moved" must be a real booking
// ============================================================================

// Sunday 29 Nov 2026, 21:00 CDMX. Booked: Monday 30 Nov 10:00.
const TODAY = "2026-11-29";
const BOOKED = { ts: 1, trialDate: "2026-11-30", trialTime: "10:00" };
const MOVED = "Tu clase ya quedó el miércoles 2 a las 7 am ¿la dejamos así?";

test("movedBookingClaim: the real phrasing is caught (date differs)", () => {
  const c = movedBookingClaim(MOVED, BOOKED, TODAY, findDateRefs)!;
  assert.equal(c.date, "2026-12-02");
  assert.match(c.sentence, /quedó el miércoles 2/);
  for (const t of [
    "Listo, te la cambié al miércoles 2 a las 7 am 💪",
    "Ya quedó para el miércoles a las 7 am",
    "Quedó reagendada para el miércoles 2 a las 7 am.",
    "Va, quedamos el miércoles a las 7 am 🙌",
    "Tu clase queda a las 7 pm mañana",
  ]) {
    assert.ok(movedBookingClaim(t, BOOKED, TODAY, findDateRefs), t);
  }
});

test("movedBookingClaim: restating the booking or asking about a move never triggers", () => {
  for (const t of [
    "Ya tienes tu clase mañana lunes a las 10 am 💪",
    "¡Te esperamos mañana a las 10 am!",
    "Nos vemos el lunes a las 10 am",
    "¿Te la cambio al miércoles 2 a las 7 am?",
    "El miércoles hay clase a las 7 am y 10 am. ¿Quieres que te la cambie?",
    "Si quieres la cambiamos al miércoles a las 7 am",
    "Tu clase quedó el lunes 30 a las 10 am; si prefieres, el miércoles a las 7 am también hay.",
    "Recuerda que tu clase es mañana a las 10 am",
  ]) {
    assert.equal(movedBookingClaim(t, BOOKED, TODAY, findDateRefs), null, t);
  }
  assert.equal(movedBookingClaim(MOVED, undefined, TODAY, findDateRefs), null);
  assert.equal(movedBookingClaim(MOVED, { trialTime: "10:00" }, TODAY, findDateRefs), null);
});

test("classClaimSentences: cuts the claim before a conditional offer", () => {
  assert.deepEqual(classClaimSentences("Tu clase quedó el lunes a las 10 am; si prefieres el miércoles también hay"), [
    "Tu clase quedó el lunes a las 10 am;",
  ]);
});

const ctx3 = (over: Partial<ConvoContext> = {}): ConvoContext =>
  ({
    phone: PHONE,
    contact: contact({ qualification: JSON.stringify({ audience: "adult", discipline: "muay" }) }),
    history: hist(
      ["out", "¡Listo! Quedaste agendado a Muay Thai el lunes 30 a las 10 am."],
      ["in", "Me cambiaron el horario del trabajo, ¿el miércoles hay?"],
      ["out", "¡Claro! El miércoles hay Muay Thai a las 7 am y 10 am 💪"],
      ["in", "¿Y a las 7 hay estacionamiento cerca?"],
    ),
    nowCdmx: `${TODAY}T21:00:00`,
    weekday: "domingo",
    windowOpen: true,
    trainingWheels: true,
    recordedBooking: BOOKED,
    ...over,
  }) as ConvoContext;

test("guardMovedBookingClaim: a moved claim becomes a ⚠️ draft without sureness; switch off = untouched", () => {
  const send = { action: "send" as const, message: MOVED, language: "es" as const, confidence: "high" as const, sureness: 90 };
  const g = guardMovedBookingClaim(send, ctx3());
  assert.equal(g.action, "draft");
  if (g.action !== "draft") return;
  assert.match(g.reason ?? "", /^⚠️ El texto dice que su clase quedó para miércoles 2 de diciembre/);
  assert.match(g.reason ?? "", /lunes 30 de noviembre 10:00/);
  assert.equal(g.sureness, undefined);
  assert.equal(guardMovedBookingClaim(send, ctx3({ chatTruth: { profile: true, priceReask: true, movedBooking: false } })), send);
  const restate = { ...send, message: "¡Te esperamos mañana a las 10 am!" };
  assert.equal(guardMovedBookingClaim(restate, ctx3()), restate);
});

test("bookingRetryTimeoutMs: a moved claim retries even with a recorded booking", () => {
  const gate = {
    reply: MOVED,
    escalationReason: null,
    bookedThisTurn: false,
    recordedBooking: true,
    staleReply: false,
    bookingEnabled: true,
    elapsedMs: 4000,
  };
  assert.equal(bookingRetryTimeoutMs(gate), null);
  assert.ok(bookingRetryTimeoutMs({ ...gate, movedClaim: true }));
  assert.equal(bookingRetryTimeoutMs({ ...gate, movedClaim: true, staleReply: true }), null);
  assert.equal(bookingRetryTimeoutMs({ ...gate, movedClaim: true, escalationReason: "complaint" }), null);
  assert.equal(bookingRetryTimeoutMs({ ...gate, movedClaim: true, elapsedMs: 44_000 }), null);
});

test("movedBookingRetryInstruction + resolveBookingRetry predicate + note", () => {
  const ins = movedBookingRetryInstruction("es", MOVED, BOOKED);
  assert.match(ins, /^<reintento_agendado>/);
  assert.match(ins, /lunes 30 de noviembre a las 10:00 am/);
  assert.match(ins, /llama book_trial AHORA con esa nueva clase/);
  const first = { action: "draft" as const, message: MOVED, language: "es" as const, confidence: "low" as const, reason: "⚠️" };
  // A reply that restates the booking ("ya tienes tu clase…") still claims a
  // booking by the default rule, but not a MOVED one.
  const restate = { action: "send" as const, message: "Tu clase sigue el lunes 30 a las 10 am. ¿Te la cambiamos al miércoles 2 a las 7 am?", language: "es" as const, confidence: "high" as const };
  const pred = (m: string) => movedBookingClaim(m, BOOKED, TODAY, findDateRefs) !== null;
  assert.equal(resolveBookingRetry(first, { kind: "reply", result: restate }, pred).ending, "asked");
  assert.equal(resolveBookingRetry(first, { kind: "reply", result: { ...restate, message: MOVED } }, pred).ending, "claimed_again");
  assert.match(bookingRetryNote({ phone: PHONE, ending: "asked", ms: 3000, moved: true }), /movía la clase registrada/);
});

// ---- end to end through createBrain ----

type Body = { messages: ApiMessage[] };

function fakeFetch(script: unknown[]) {
  let i = 0;
  const bodies: Body[] = [];
  const fn = async (_u: unknown, init?: { body?: string }): Promise<Response> => {
    bodies.push(JSON.parse(init?.body ?? "{}") as Body);
    const step = script[Math.min(i, script.length - 1)];
    i++;
    return { ok: true, status: 200, json: async () => step, text: async () => JSON.stringify(step) } as unknown as Response;
  };
  return { fetchImpl: fn as unknown as typeof fetch, calls: () => i, bodies };
}

function reply(message: string, sureness = 90) {
  return {
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 5 },
    content: [{ type: "tool_use", id: `s${Math.random()}`, name: "send_reply", input: { message, language: "es", sureness, confidence: sureness >= 75 ? "high" : "low", awaiting_reply: true } }],
  };
}

function bookCall(input: Record<string, unknown>) {
  return {
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 5 },
    content: [{ type: "tool_use", id: `b${Math.random()}`, name: "book_trial", input }],
  };
}

function harness(script: unknown[]) {
  const f = fakeFetch(script);
  const booked: BookTrialInput[] = [];
  const events: BookingRetryEvent[] = [];
  const airtable: AirtablePort = {
    async bookTrial(i) {
      booked.push(i);
      return "recMOVE";
    },
  };
  const brain = createBrain({
    apiKey: "k",
    kb: "KB",
    airtable,
    accrueUsage: async () => {},
    fetchImpl: f.fetchImpl,
    onBookingRetry: async (ev) => void events.push(ev),
  });
  return { brain, booked, events, ...f };
}

const WED2 = {
  name: "Lead A",
  discipline: "muay",
  audience: "adult",
  trial_date: "2026-12-02",
  trial_weekday: "mie",
  trial_time: "07:00",
  followup_message: "¡Listo! 🙌 Tu clase de Muay Thai quedó el miércoles 2 a las 7 am.",
};

test("the moved-class chat: the retry asks instead of claiming → that reply goes out", async () => {
  const ask = "Sí hay estacionamiento cerca 🚗 ¿Te cambio tu clase al miércoles 2 a las 7 am?";
  const h = harness([reply(MOVED), reply(ask)]);
  const r = await h.brain.respond(ctx3());
  assert.equal(h.calls(), 2);
  assert.equal(r.action, "send");
  assert.equal(r.action === "send" ? r.message : "", ask);
  assert.deepEqual(h.events.map((e) => [e.ending, e.moved]), [["asked", true]]);
  const second = JSON.stringify(h.bodies[1]!.messages);
  assert.match(second, /reintento_agendado/);
  assert.match(second, /reserva registrada sigue siendo el lunes 30 de noviembre a las 10:00 am/);
});

test("the moved-class chat: the retry books Wed 2 7 am → a normal 'book'", async () => {
  const h = harness([reply(MOVED), bookCall(WED2), reply(WED2.followup_message)]);
  const r = await h.brain.respond(ctx3());
  assert.equal(r.action, "book");
  if (r.action !== "book") return;
  assert.equal(r.trialDate, "2026-12-02");
  assert.equal(r.trialTime, "07:00");
  assert.equal(h.booked.length, 1);
  assert.deepEqual(h.events.map((e) => e.ending), ["booked"]);
});

test("the moved-class chat: the retry claims again → the first ⚠️ draft stands", async () => {
  const h = harness([reply(MOVED), reply("Listo, ya quedó el miércoles 2 a las 7 am 💪")]);
  const r = await h.brain.respond(ctx3());
  assert.equal(r.action, "draft");
  if (r.action !== "draft") return;
  assert.equal(r.message, MOVED);
  assert.match(r.reason ?? "", /la clase no se movió/);
  assert.deepEqual(h.events.map((e) => e.ending), ["claimed_again"]);
});

test("a restatement of the recorded booking: no retry, sends", async () => {
  const h = harness([reply("¡Claro! Ya tienes tu clase mañana lunes a las 10 am 💪")]);
  const r = await h.brain.respond(ctx3());
  assert.equal(h.calls(), 1);
  assert.equal(r.action, "send");
  assert.equal(h.events.length, 0);
});

test("switch off: a moved claim is left as before (no retry, no guard)", async () => {
  const h = harness([reply(MOVED)]);
  const r = await h.brain.respond(ctx3({ chatTruth: { profile: true, priceReask: true, movedBooking: false } }));
  assert.equal(h.calls(), 1);
  assert.equal(r.action, "send");
});

// ---- the old date's reminders cannot fire after a successful move ----

for (const [label, newRecord] of [
  ["same Airtable record (one row per phone)", "recA"],
  ["a new Airtable record", "recB"],
] as const) {
  test(`move Mon 10 am → Wed 7 am (${label}): every Monday reminder and the Monday no-show touch are cancelled`, async () => {
    const { raw, env } = openDb();
    raw.prepare(`INSERT INTO contacts(phone, name, status, created_at, updated_at) VALUES(?, 'Lead A', 'lead', 1, 1)`).run(PHONE);
    const BOOKED_AT = cdmxToEpoch(2026, 11, 27, 12, 0, 0);
    const MON = cdmxToEpoch(2026, 11, 30, 10, 0, 0);
    const WED = cdmxToEpoch(2026, 12, 2, 7, 0, 0);
    const MOVED_AT = cdmxToEpoch(2026, 11, 29, 21, 5, 0);
    await scheduleTrialSequence(env, PHONE, "recA", "2026-11-30T10:00:00-06:00", { nowEpoch: BOOKED_AT, includeConfirm: false });
    const armed = raw.prepare(`SELECT kind, status, due_at FROM followups WHERE phone = ? AND status = 'scheduled'`).all(PHONE) as {
      kind: string;
      due_at: number;
    }[];
    assert.deepEqual(armed.map((r) => r.kind).sort(), ["day_before", "no_show_hoy", "reconfirm", "same_day"]);

    // book_trial for Wednesday → finalizeBooking → scheduleTrialSequence.
    await scheduleTrialSequence(env, PHONE, newRecord, "2026-12-02T07:00:00-06:00", { nowEpoch: MOVED_AT, includeConfirm: false });
    const live = raw.prepare(`SELECT kind, due_at, note FROM followups WHERE phone = ? AND status = 'scheduled'`).all(PHONE) as {
      kind: string;
      due_at: number;
      note: string | null;
    }[];
    assert.deepEqual(live.map((r) => r.kind).sort(), ["day_before", "no_show_hoy", "reconfirm", "same_day"]);
    // Nothing still scheduled is tied to Monday's class.
    for (const r of live) {
      assert.ok(r.due_at > MOVED_AT && r.due_at <= WED + 3 * 3600, JSON.stringify(r));
      assert.ok(!(r.note ?? "").includes(String(MON)), JSON.stringify(r));
    }
    const noShow = live.find((r) => r.kind === "no_show_hoy")!;
    assert.ok(noShow.due_at > WED, "the no-show touch follows Wednesday's class");
  });
}
