// Curso de Invierno review fixes (2026-12-15).
//
//  1. the first-day guarantee is a course fact the <curso> block carries (both modes), nothing broader;
//  2. a free class is booked when the parent picks the slot, without waiting for a name
//     (book_trial falls back to the WhatsApp profile name; a slot held for a name triggers the
//     booking retry; the child's name told later reaches the CRM row, fill-if-empty);
//  3. a soft deferral ("lo consulto con mi esposo", "mañana los contacto") DELAYS the course
//     steps (≥ 20 h), the dated ones keep their day; a dated deferral and a real decline keep
//     their old behaviour; a brain decline on a soft deferral is read as a soft deferral;
//  4. no early-price / last-call reminder while the booked free class is still ahead.
// Neutral fixtures; fake CDMX clocks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  COURSE_DEFERRAL_HOLD_SECONDS,
  courseContextLines,
  courseFollowupPlan,
  courseForCampaign,
  courseGuaranteeLine,
  courseSendDecision,
  courseSoftDecline,
  courseSoftDeferral,
  courseSoftDeferralText,
  courseSoftHoldUntil,
  courseTrack,
  type CourseMessage,
  type CourseTrack,
} from "../src/services/course.js";
import type { CourseConfig } from "../src/client-config.js";
import { COURSE_STOP_LABEL } from "../src/cron/followup-gate.js";
import { courseDeferralOf, freeClassAhead, processCourseFollowup } from "../src/cron/course-followups.js";
import { armNudges, hasPendingApproval, loadFollowupState } from "../src/cron/nudges.js";
import { conversationFacts, EMPTY_FACTS } from "../src/cron/nudge-context.js";
import { encodeDeclineMarker, declinedKey } from "../src/pipeline/decline.js";
import { bookingRecordedKey, bookingRecordedValue } from "../src/services/booking-core.js";
import { holdsSlotForName, claimsBooking } from "../src/services/booking-claims.js";
import { bookingRetryInstruction, bookingRetryTimeoutMs } from "../src/brain/booking-retry.js";
import { handleBookTrial } from "../src/brain/claude.js";
import { TOOLS } from "../src/brain/tools.js";
import { buildLeadFields, leadsMap } from "../src/services/airtable.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Contact, ConvoContext, Env } from "../src/types.js";

const PHONE = "5215500000077";
const CAMPAIGN = "Guerreros de Invierno";
const COURSE = courseForCampaign(CAMPAIGN)!;
const H = 3600;
const at = (day: number, h: number, m = 0, month = 12, year = 2026) => cdmxToEpoch(year, month, day, h, m, 0);
const lead = (body: string, ts: number): CourseMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): CourseMessage => ({ direction: "out_bot", body, ts });
const PREFILL = "Hola, quiero información del curso de invierno";
const PRICE_REPLY =
  "Para 8 años entra al grupo de 6 a 12. El curso completo de 9 am a 2 pm cuesta $7,970, o $4,970 con pronto pago hasta el 15 de diciembre. Aquí está todo: https://mdcondesa.com/curso-de-invierno/?utm_source=whatsapp&utm_medium=bot&utm_campaign=curso-invierno-2026";

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: "Paola",
    lang: "es",
    status: "lead",
    qualification: JSON.stringify({ child_age_months: 96 }),
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: 1,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}
const trackAt = (now: number, over: Partial<Parameters<typeof courseTrack>[0]> = {}): CourseTrack =>
  courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: [], now, freeDayOn: true, trialFirstOn: false, ...over })!;

// ---- 1. first-day guarantee ---------------------------------------------------------

test("guarantee: a course fact in client.mjs, carried by the <curso> block in both modes, scoped to the first day", () => {
  assert.equal(COURSE.firstDayGuarantee, true, "compiled into client.gen.ts (courses pass through compile-kb whole)");
  const line = courseGuaranteeLine(COURSE)!;
  assert.match(line, /después del primer día del curso/);
  assert.match(line, /100%/);
  assert.match(line, /puede apartar ya, sin riesgo/);
  assert.match(line, /lo consulto con mi pareja/);
  assert.match(line, /pronto pago termina antes/);
  assert.match(line, /fuera de eso no hay reembolsos ni reposición de días/);
  assert.doesNotMatch(line, /\$\s?\d/, "no price in the line");
  // Normal mode (trial first off) and trial-first mode both carry it, before the close.
  const normal = courseContextLines(trackAt(at(10, 11)), at(10, 11));
  const trialFirst = courseContextLines(trackAt(at(10, 11), { trialFirstOn: true }), at(10, 11));
  assert.ok(!normal.some((l) => /La meta de este chat es que el niño/.test(l)), "normal mode");
  assert.ok(trialFirst.some((l) => /La meta de este chat es que el niño/.test(l)), "trial-first mode");
  for (const lines of [normal, trialFirst]) {
    const i = lines.indexOf(line);
    assert.ok(i > 0, lines.join("\n"));
    assert.ok(i < lines.findIndex((l) => l.startsWith("- Cierre:")));
  }
  // Absent from the config ⇒ no line.
  const { firstDayGuarantee: _g, ...none } = COURSE;
  assert.equal(courseGuaranteeLine(none as CourseConfig), null);
  const t = trackAt(at(10, 11));
  assert.ok(!courseContextLines({ ...t, course: none as CourseConfig }, at(10, 11)).some((l) => /Garantía/.test(l)));
});

// ---- 2. book without waiting for a name ----------------------------------------------

test("book_trial schema: the name is never a precondition; the child's name is optional", () => {
  const book = TOOLS.find((t) => t.name === "book_trial")!;
  assert.match(book.description, /Never hold a booking to ask for a name/);
  assert.doesNotMatch(book.description, /and a name\./);
  const props = book.input_schema.properties as Record<string, { description?: string }>;
  assert.match(props.child_name!.description!, /OPTIONAL/);
  assert.doesNotMatch(props.child_name!.description!, /REQUIRED/);
  assert.ok(!(book.input_schema.required as string[]).includes("child_name"));
  const persona = readFileSync("clients/md-condesa/persona.md", "utf8");
  assert.doesNotMatch(persona, /me confirmas tu nombre y el nombre del peque/i);
  assert.match(persona, /Cómo se llama tu peque, para avisarle al coach/);
});

test("handleBookTrial: an empty name books with the WhatsApp profile name; no child name needed", async () => {
  const booked: { name: string; childName?: string }[] = [];
  const airtable = {
    bookTrial: async (i: { name: string; childName?: string }) => {
      booked.push(i);
      return "recX";
    },
  };
  const ctx: ConvoContext = {
    phone: "5215512340000",
    contact: contact({ phone: "5215512340000", campaign_id: null, qualification: null }),
    history: [],
    nowCdmx: "2026-12-15T11:00",
    weekday: "martes",
    windowOpen: true,
    trainingWheels: true,
  };
  const tu = { type: "tool_use" as const, id: "t1", name: "book_trial", input: { name: "  ", child_age: 8, discipline: "muay", audience: "kid", trial_date: "2026-12-16", trial_weekday: "mie", trial_time: "16:00", followup_message: "Listo, tu peque ya tiene su lugar." } };
  const r = await handleBookTrial(airtable as never, ctx, tu);
  assert.equal(r.result.is_error, undefined, String(r.result.content));
  assert.equal(r.booking!.input.name, "Paola");
  assert.equal(r.booking!.input.childName, undefined);
  assert.equal(booked.length, 1);
});

test("a slot held while asking for a name triggers the booking retry; a plain name question does not", () => {
  const held = "¡Excelente! 🙌 Les aparto mañana miércoles a las 4 pm. ¿Me confirmas tu nombre y el de tu peque?";
  assert.equal(claimsBooking(held), false, "claimsBooking still lets it through (the guard is unchanged)");
  assert.equal(holdsSlotForName(held), true);
  assert.equal(holdsSlotForName("¡Perfecto! Sábado a las 2 pm 🙌 ¿Me confirmas tu nombre y el de tu bebé para dejarlo agendado?"), true);
  assert.equal(holdsSlotForName("Te aparto el lugar el jueves 5:00 pm, ¿cómo te llamas?"), true);
  assert.equal(holdsSlotForName("¿Me confirmas tu nombre?"), false, "no slot");
  assert.equal(holdsSlotForName("¿Me confirmas tu nombre para dejarlo agendado?"), false, "no time");
  assert.equal(holdsSlotForName("¿Qué día les queda? Hay martes y jueves a las 4 pm."), false, "no name ask");
  const gate = { reply: held, escalationReason: null, bookedThisTurn: false, recordedBooking: false, staleReply: false, bookingEnabled: true, elapsedMs: 3000 };
  assert.notEqual(bookingRetryTimeoutMs(gate), null);
  assert.equal(bookingRetryTimeoutMs({ ...gate, bookedThisTurn: true }), null);
  assert.equal(bookingRetryTimeoutMs({ ...gate, recordedBooking: true }), null, "after the booking: «¿Cómo se llama tu peque?» is fine");
  const es = bookingRetryInstruction("es", held);
  assert.match(es, /El nombre nunca es obligatorio para agendar/);
  assert.doesNotMatch(es, /el nombre, o el nombre y la edad/);
  assert.match(bookingRetryInstruction("en", held), /A name is never required to book/);
});

test("the child's name told after the booking reaches the CRM row, fill-if-empty", () => {
  const m = leadsMap();
  const f = buildLeadFields(null, { phone: PHONE, childName: " Mateo " }, m);
  assert.equal(f[m.childName], "Mateo");
  assert.equal(buildLeadFields({ [m.childName]: "Mateo José" }, { phone: PHONE, childName: "Mateo" }, m)[m.childName], undefined, "a name already there is kept");
  assert.equal(buildLeadFields(null, { phone: PHONE }, m)[m.childName], undefined);
});

// ---- 3. soft deferral: delay, not stop -------------------------------------------------

test("course soft deferral: the phrasings parents use; declines and dated deferrals are not it", () => {
  for (const t of [
    "Lo voy a consultar con mi esposo",
    "Sí me encantaría, mañana los contacto",
    "te confirmo",
    "Mañana te aviso",
    "Ok gracias, déjame platicarlo con mi pareja",
    "Le pregunto a mi esposo y te digo",
    "Lo pienso y les aviso",
    // The wordings seen in live chats (2026-12-13/14), names removed.
    "Si me encantaría, lo voy a comentar con el y mañana los contacto, por favor",
    "Ok lo voy consultar con mi esposo gracias",
    "Te confirmo gracias",
    "Cualquier cosa me pongo en contacto, agradezco tus atenciones",
    "Les escribo al rato",
  ]) {
    assert.equal(courseSoftDeferralText(t), true, t);
  }
  for (const t of [
    "No me interesa",
    "No gracias, ya no me interesa",
    "Está muy caro",
    "Te confirmo el sábado a las 10",
    "¿Me confirmas el horario?",
    "Sí, quiero apartar",
    // A parent opening a message is not postponing (the course-only phrasings;
    // the shared pipeline/decline.ts detectDeferral still reads a bare "te comento" /
    // "les escribo" opener as a deferral — pre-existing, not changed here).
    "Te digo, somos dos hermanos",
  ]) {
    assert.equal(courseSoftDeferralText(t), false, t);
  }
  // Only the last burst counts: a later message from the parent supersedes it.
  assert.deepEqual(courseSoftDeferral([bot("¿Te aparto?", at(9, 10)), lead("Mañana te aviso", at(9, 10, 2))]), { ts: at(9, 10, 2), text: "Mañana te aviso" });
  assert.equal(courseSoftDeferral([lead("Mañana te aviso", at(9, 10)), bot("Claro", at(9, 10, 1)), lead("¿Y el horario?", at(9, 11))]), null);
  assert.deepEqual(courseSoftDeferral([lead("Mañana te aviso", at(9, 10)), bot("Claro", at(9, 10, 1))]), { ts: at(9, 10), text: "Mañana te aviso" }, "our reply to it may already be stored");
  // A brain decline on such a message is a soft deferral for the course; any other decline stays one.
  assert.equal(courseSoftDecline({ source: "brain", ts: 1, text: "Lo voy a consultar con mi esposo" }), true);
  assert.equal(courseSoftDecline({ source: "brain", ts: 1, text: "No gracias" }), false);
  assert.equal(courseSoftDecline({ source: "not_interested", ts: 1, text: "Lo voy a consultar con mi esposo" }), false);
  assert.equal(courseSoftDecline({ source: "brain", ts: 1 }), false);
  assert.equal(courseSoftDecline(null), false);
});

test("courseDeferralOf: dated wins; else the latest soft deferral among facts, course phrasings and a soft decline", () => {
  const convo = [bot(PRICE_REPLY, at(9, 10)), lead("Sí me encantaría, mañana los contacto", at(9, 10, 5))];
  const facts = conversationFacts(convo, at(9, 11));
  assert.equal(facts.softDeferral, null, "the drip's detector does not read this phrasing (unchanged)");
  assert.deepEqual(courseDeferralOf(facts, convo, at(9, 11), null), { dated: false, softTs: at(9, 10, 5) });
  const dated = [bot(PRICE_REPLY, at(9, 10)), lead("Mejor en enero lo vemos", at(9, 10, 5))];
  assert.deepEqual(courseDeferralOf(conversationFacts(dated, at(9, 11)), dated, at(9, 11), null), { dated: true, softTs: null });
  assert.deepEqual(courseDeferralOf(EMPTY_FACTS, [], at(9, 11), { source: "brain", ts: at(9, 9), text: "Lo consulto con mi esposo" }), { dated: false, softTs: at(9, 9) });
  assert.deepEqual(courseDeferralOf(EMPTY_FACTS, [], at(9, 11), { source: "objection", ts: at(9, 9), text: "Está caro" }), { dated: false, softTs: null });
});

test("hold: 20 h after the deferral, moved out of the night", () => {
  assert.equal(COURSE_DEFERRAL_HOLD_SECONDS, 20 * H);
  assert.equal(courseSoftHoldUntil(at(9, 12)), at(10, 8));
  assert.equal(courseSoftHoldUntil(at(9, 18)), at(10, 14));
  assert.equal(courseSoftHoldUntil(at(9, 9)), at(10, 8), "05:00 → 08:00");
  assert.equal(courseSoftHoldUntil(at(9, 1, 30)), at(10, 8), "21:30 → 08:00 next day");
});

test("plan: a soft deferral arms no same-day step and the day-after one ≥ 20 h later; dated rows unchanged; a dated deferral as before", () => {
  const base = { course: COURSE, sent: [] as string[], deferred: false };
  // Deferral at 10:05 on the 9th (its last message): next day at 08:05 on the 10th (22 h), past the hold.
  assert.deepEqual(courseFollowupPlan({ ...base, lastInbound: at(9, 10, 5), now: at(9, 10, 6), softDeferralTs: at(9, 10, 5) }), [
    { kind: "course_next_day", dueAt: at(10, 8, 5) },
    { kind: "course_early_price", dueAt: at(14, 11) },
    { kind: "course_last_call", dueAt: at(18, 11) },
  ]);
  // The parent wrote again later the same day (a question) but the deferral stands: the hold wins.
  assert.deepEqual(
    courseFollowupPlan({ ...base, lastInbound: at(9, 10, 5), now: at(9, 10, 6), softDeferralTs: at(9, 16) }).find((r) => r.kind === "course_next_day"),
    { kind: "course_next_day", dueAt: at(10, 12) },
  );
  // Dated deferral: only the dated rows (the old behaviour).
  assert.deepEqual(
    courseFollowupPlan({ ...base, lastInbound: at(9, 10, 5), now: at(9, 10, 6), deferred: true }).map((r) => r.kind),
    ["course_early_price", "course_last_call"],
  );
});

test("send decision: soft deferral delays (same day never, day after waits the hold, dated keep their day); dated deferral as before", () => {
  const track = trackAt(at(10, 11));
  const d = (kind: Parameters<typeof courseSendDecision>[0]["kind"], now: number, over: Partial<Parameters<typeof courseSendDecision>[0]> = {}) =>
    courseSendDecision({ kind, track, name: "", recent: [], now, deferred: false, lastCourseSendTs: null, lastInbound: at(9, 10), ...over });
  const soft = { softDeferralTs: at(9, 12) };
  assert.deepEqual(d("course_same_day", at(9, 14), soft), { act: "stop", reason: "soft_deferred" });
  assert.deepEqual(d("course_next_day", at(10, 7), soft), { act: "wait", retryAt: at(10, 8) });
  assert.equal(d("course_next_day", at(10, 8), soft).act, "send");
  // Early price on the eve (14th, 11:00): a deferral the night before (13th 20:00) holds it until 16:00 that day…
  assert.deepEqual(d("course_early_price", at(14, 11), { softDeferralTs: at(13, 20), lastInbound: at(13, 20) }), { act: "wait", retryAt: at(14, 16) });
  // …a deferral at 01:00 would hold it past 20:30 that day (to 08:00 the next): it goes on its day anyway.
  assert.equal(d("course_early_price", at(14, 11), { softDeferralTs: at(14, 1), lastInbound: at(14, 1) }).act, "send");
  // On the deadline day after an evening deferral: waits, still the same day.
  assert.deepEqual(d("course_early_price", at(15, 11), { softDeferralTs: at(14, 19), lastInbound: at(14, 19) }), { act: "wait", retryAt: at(15, 15) });
  assert.equal(d("course_last_call", at(18, 11), soft).act, "send");
  // Dated deferral: the old rules.
  assert.deepEqual(d("course_next_day", at(10, 9), { deferred: true }), { act: "stop", reason: "deferred" });
  assert.equal(d("course_early_price", at(14, 11), { deferred: true }).act, "send");
  assert.ok(COURSE_STOP_LABEL.course_soft_deferred);
  assert.ok(COURSE_STOP_LABEL.course_deferred);
});

// ---- 4. booked free class ahead ---------------------------------------------------------

test("freeClassAhead: reminder rows, or the chat booking marker whose slot has not started", () => {
  assert.equal(freeClassAhead(true, null, at(14, 11)), true);
  assert.equal(freeClassAhead(false, null, at(14, 11)), false);
  assert.equal(freeClassAhead(false, bookingRecordedValue(at(13, 10), "2026-12-16", "16:00"), at(14, 11)), true);
  assert.equal(freeClassAhead(false, bookingRecordedValue(at(12, 10), "2026-12-12", "11:00"), at(14, 11)), false);
  assert.equal(freeClassAhead(false, String(at(14, 10)), at(14, 11)), false, "a legacy marker without a slot proves nothing");
});

test("send decision: with the free class ahead every course kind closes (labelled); after it the dated ones go", () => {
  const track = trackAt(at(14, 11), { freeDayUsed: true });
  for (const kind of ["course_same_day", "course_next_day", "course_early_price", "course_last_call"] as const) {
    assert.deepEqual(
      courseSendDecision({ kind, track, name: "", recent: [], now: kind === "course_last_call" ? at(18, 11) : at(14, 11), deferred: false, lastCourseSendTs: null, lastInbound: at(9, 10), bookingLive: true }),
      { act: "stop", reason: "free_day_booked" },
      kind,
    );
  }
  assert.equal(courseSendDecision({ kind: "course_early_price", track, name: "", recent: [], now: at(14, 11), deferred: false, lastCourseSendTs: null, lastInbound: at(9, 10), bookingLive: false }).act, "send");
  assert.match(COURSE_STOP_LABEL.course_free_day_booked!, /aún no llega/);
});

// ---- SQLite end to end ---------------------------------------------------------------------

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
async function withClock<T>(now: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => now * 1000;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}
let seq = 0;
function setup() {
  const { raw, db } = sqliteDb();
  raw
    .prepare(`INSERT INTO campaigns(id, name, trigger_phrase, trigger_norm, info, status, created_at, updated_at) VALUES(1, ?, ?, ?, '', 'active', 0, 0)`)
    .run(CAMPAIGN, PREFILL, PREFILL.toLowerCase());
  raw
    .prepare(`INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, campaign_id, created_at, updated_at) VALUES(?, 'Paola', 'es', 'lead', ?, NULL, 1, 0, 0)`)
    .run(PHONE, JSON.stringify({ child_age_months: 96 }));
  const env = { DB: db } as unknown as Env;
  const say = (m: CourseMessage) => {
    raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`).run(`r${++seq}`, PHONE, m.direction, m.body, m.ts);
    if (m.direction === "in") {
      raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(m.ts, PHONE);
      raw.prepare(`UPDATE followups SET status = 'cancelled' WHERE phone = ? AND status = 'scheduled' AND (kind LIKE 'nudge_%' OR kind LIKE 'course_%')`).run(PHONE);
    }
  };
  const botSays = async (body: string, ts: number) => {
    say(bot(body, ts));
    await withClock(ts, () => armNudges(env, PHONE));
  };
  const rows = () =>
    (raw.prepare(`SELECT kind, due_at FROM followups WHERE phone = ? AND status = 'scheduled' ORDER BY due_at, id`).all(PHONE) as { kind: string; due_at: number }[]).map(
      (r) => [r.kind, r.due_at] as const,
    );
  const kv = (key: string, value: string) => raw.prepare(`INSERT OR REPLACE INTO kv(key, value) VALUES(?, ?)`).run(key, value);
  return { raw, env, say, botSays, rows, kv };
}
const deps = (sent: string[], stops: string[]) => ({
  async sendText(_e: Env, _p: string, body: string) {
    sent.push(body);
    return "wamid";
  },
  isWindowClosed: () => false,
  loadState: loadFollowupState,
  pendingApproval: hasPendingApproval,
  onStop: (r: string) => void stops.push(r),
});
const CALM = "Claro, platíquenlo con calma. Aquí estoy para lo que necesiten.";

test("end to end — «lo voy a consultar con mi esposo»: the day-after step is armed after the hold and sends then; the dated ones stay", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(9, 10)));
  await s.botSays(PRICE_REPLY, at(9, 10, 1));
  s.say(lead("Lo voy a consultar con mi esposo", at(9, 10, 5)));
  await s.botSays(CALM, at(9, 10, 6));
  const armed = s.rows();
  assert.deepEqual(armed.map((r) => r[0]), ["course_next_day", "course_early_price", "course_last_call"], "no same-day step; before 2026-12-15 only the dated two");
  assert.equal(armed[0]![1], at(10, 8, 5), "22 h after the message, past the 20 h hold");
  const sent: string[] = [];
  const stops: string[] = [];
  // Too early (the hold ends at 08:00 CDMX): pushed back, not cancelled.
  assert.deepEqual(await withClock(at(10, 6), () => processCourseFollowup(s.env, PHONE, "course_next_day", deps(sent, stops))), {
    outcome: "deferred",
    retryAt: at(10, 8),
  });
  assert.equal(await withClock(at(10, 8, 5), () => processCourseFollowup(s.env, PHONE, "course_next_day", deps(sent, stops))), "sent");
  assert.equal(sent.length, 1);
  assert.deepEqual(stops, []);
});

test("end to end — «sí me encantaría, mañana los contacto» (course-only phrasing): the next-day step is armed", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(9, 10)));
  await s.botSays(PRICE_REPLY, at(9, 10, 1));
  s.say(lead("Sí me encantaría, mañana los contacto", at(9, 10, 5)));
  await s.botSays(CALM, at(9, 10, 6));
  assert.deepEqual(s.rows().map((r) => r[0]), ["course_next_day", "course_early_price", "course_last_call"], "no same-day step");
});

test("end to end — a brain «decline» that was a soft deferral keeps the course steps; a real decline still stops everything", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(9, 10)));
  await s.botSays(PRICE_REPLY, at(9, 10, 1));
  s.say(lead("Lo voy a consultar con mi esposo", at(9, 10, 5)));
  s.kv(declinedKey(PHONE), encodeDeclineMarker({ ts: at(9, 10, 5), source: "brain", text: "Lo voy a consultar con mi esposo" }));
  await s.botSays(CALM, at(9, 10, 6));
  assert.deepEqual(s.rows().map((r) => r[0]), ["course_next_day", "course_early_price", "course_last_call"]);
  const sent: string[] = [];
  const stops: string[] = [];
  assert.equal(await withClock(at(10, 8, 5), () => processCourseFollowup(s.env, PHONE, "course_next_day", deps(sent, stops))), "sent");

  const n = setup();
  n.say(lead(PREFILL, at(9, 10)));
  await n.botSays(PRICE_REPLY, at(9, 10, 1));
  n.say(lead("No gracias, no me interesa", at(9, 10, 5)));
  n.kv(declinedKey(PHONE), encodeDeclineMarker({ ts: at(9, 10, 5), source: "not_interested", text: "No gracias, no me interesa" }));
  await n.botSays("Entendido, gracias por escribirnos.", at(9, 10, 6));
  assert.deepEqual(n.rows(), []);
  const stops2: string[] = [];
  assert.equal(await withClock(at(14, 11, 30), () => processCourseFollowup(n.env, PHONE, "course_early_price", deps([], stops2))), "cancelled");
  assert.deepEqual(stops2, ["declined"]);
});

test("end to end — «en enero» (dated deferral) keeps the old behaviour: only the dated rows", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(9, 10)));
  await s.botSays(PRICE_REPLY, at(9, 10, 1));
  s.say(lead("Mejor lo vemos en enero", at(9, 10, 5)));
  await s.botSays(CALM, at(9, 10, 6));
  assert.deepEqual(s.rows().map((r) => r[0]), ["course_early_price", "course_last_call"]);
});

test("end to end — a chat booking whose class is still ahead closes the early-price row; once it happened, the row sends", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(9, 10)));
  await s.botSays(PRICE_REPLY, at(9, 10, 1));
  // Booked in the chat for Wednesday Dec 16, 4 pm (marker only, no reminder row scheduled any more).
  s.kv(bookingRecordedKey(PHONE), bookingRecordedValue(at(13, 12), "2026-12-16", "16:00"));
  s.raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(at(14, 10), PHONE);
  const sent: string[] = [];
  const stops: string[] = [];
  assert.equal(await withClock(at(14, 12, 30), () => processCourseFollowup(s.env, PHONE, "course_early_price", deps(sent, stops))), "cancelled");
  assert.deepEqual(stops, ["course_free_day_booked"]);
  // The class was on Saturday Dec 12 instead (already happened): the reminder goes.
  s.kv(bookingRecordedKey(PHONE), bookingRecordedValue(at(10, 12), "2026-12-12", "11:00"));
  assert.equal(await withClock(at(14, 12, 30), () => processCourseFollowup(s.env, PHONE, "course_early_price", deps(sent, stops))), "sent");
  assert.match(sent[0]!, /pronto pago/);
});
