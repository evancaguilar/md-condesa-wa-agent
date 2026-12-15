// The follow-up gate (2026-12-01, src/cron/followup-gate.ts): one pure answer to
// "may this follow-up go to this chat now, and for whom?", called at send time
// by every nudge path. Neutral fixtures; fake CDMX clocks; the real slot grid.
//
//  1. one table covering every stop / wait reason;
//  2. the six real cases of the week (wrong person, nobody to follow up, lead
//     said later, handed to a human, already came, Box over MMA);
//  3. case 4 replayed on in-memory SQLite (node:sqlite) through armNudges /
//     processNudge — the shipped hand-off hold did NOT stop it (see the test).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  FOLLOWUP_STOP_REASONS,
  FOLLOWUP_WAIT_REASONS,
  STOP_LABEL,
  botDeferredContact,
  contactForVerdict,
  defersContact,
  duplicateStop,
  followupGate,
  gateStopKey,
  gateStopNoteText,
  hasEligibleClass,
  type FollowupGateInput,
  type FollowupVerdict,
} from "../src/cron/followup-gate.js";
import { confirmLaterInText, leadDeferralInThread, type ConvoMessage } from "../src/cron/nudge-context.js";
import { chatStop, encodeHandoffMarker, parseHandoffMarker } from "../src/pipeline/handoff.js";
import {
  ATTENDED_KINDS,
  armNudges,
  bookingHistoryFrom,
  bookingHistorySql,
  processExtendedNudge,
  processNudge,
} from "../src/cron/nudges.js";
import { FULL_CHAIN_POLICY } from "../src/cron/nudge-policy.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { Contact, Env } from "../src/types.js";

const H = 3600;
const PHONE = "5215500000001";
/** Tuesday 2026-11-24, CDMX. */
const at = (h: number, m = 0, day = 24) => cdmxToEpoch(2026, 11, day, h, m, 0);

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
const lead = (body: string, ts: number): ConvoMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): ConvoMessage => ({ direction: "out_bot", body, ts });
const staff = (body: string, ts: number): ConvoMessage => ({ direction: "out_human_echo", body, ts });

function input(over: Partial<FollowupGateInput> = {}): FollowupGateInput {
  return {
    contact: contact(),
    now: at(14),
    declined: false,
    bookingLive: false,
    attended: false,
    bookedBefore: false,
    pendingApproval: false,
    underCap: true,
    step: { day1: true, isFinal: false },
    campaignName: "fw mma (anuncios generales)",
    recent: [lead("Hola! Quiero info de las clases de MMA", at(11)), bot("¡Hola! 🙌 ¿Te late venir hoy a las 7 pm?", at(11, 1))],
    handoffMarker: null,
    ...over,
  };
}
const reasonOf = (v: FollowupVerdict): string => (v.verdict === "go" ? "go" : v.reason);

// ---- 1. every reason, one table --------------------------------------------------

const BFC = "Baby Fight Club (bebés)";
const TABLE: { reason: string; i: Partial<FollowupGateInput> }[] = [
  { reason: "no_contact", i: { contact: null } },
  { reason: "opted_out", i: { contact: contact({ status: "opted_out" }) } },
  { reason: "not_lead", i: { contact: contact({ status: "student" }) } },
  { reason: "human_override", i: { contact: contact({ human_override_until: at(20) }) } },
  { reason: "course_paid", i: { coursePaid: true } },
  { reason: "declined", i: { declined: true } },
  { reason: "visitor", i: { contact: contact({ qualification: JSON.stringify({ residency: "visitor" }) }) } },
  { reason: "booking_live", i: { bookingLive: true } },
  { reason: "attended_trial", i: { attended: true, bookedBefore: true } },
  { reason: "booked_before", i: { bookedBefore: true } },
  { reason: "pending_approval", i: { pendingApproval: true } },
  { reason: "over_cap", i: { underCap: false } },
  { reason: "buy_intent", i: { recent: [lead("Quiero pagar la mensualidad", at(11))] } },
  {
    reason: "handoff",
    i: { handoffMarker: parseHandoffMarker(encodeHandoffMarker({ ts: at(11, 5), source: "escalation" })) },
  },
  {
    reason: "contact_promised",
    i: { recent: [lead("¿Tienen horario para empresas?", at(11)), bot("Nuestro gerente de ventas te va a contactar.", at(11, 1))] },
  },
  { reason: "asked_private", i: { recent: [lead("¿Dan clases privadas?", at(11))] } },
  {
    reason: "bot_deferred",
    i: {
      recent: [
        lead("Hola, info de MMA", at(11)),
        bot("Por ahora no tenemos cupo. ¿Te parece si te contacto más adelante?", at(11, 1)),
      ],
    },
  },
  {
    reason: "audience_unclear",
    i: { campaignName: "Kids Jiu-Jitsu", recent: [lead("Somos dos adultos y mi hija de 4 años", at(11))] },
  },
  { reason: "no_eligible_class", i: { campaignName: BFC, recent: [lead("Tiene 1 mes", at(11))] } },
  { reason: "lead_deferred", i: { recent: [lead("Yo te confirmo después", at(11))] } },
  { reason: "schedule_declined", i: { recent: [lead("La verdad no me acomodan los horarios", at(11))] } },
  {
    // A parent from the paid winter-course campaign: the course has its own follow-ups.
    reason: "course_lead",
    i: { campaignName: "Guerreros de Invierno", recent: [lead("Hola, quiero info del curso de invierno", at(11))] },
  },
  {
    // Wrote to buy a seminar ticket (services/event.ts): never a free-trial lead.
    reason: "event_lead",
    i: { recent: [lead("Hola, quiero mi lugar para el seminario con Yazmin Jáuregui (JAUREGUI)", at(11))] },
  },
  {
    reason: "deferral",
    i: { step: { day1: false, isFinal: true }, recent: [lead("Luego te aviso", at(11))] },
  },
  { reason: "go", i: {} },
];

test("follow-up gate: one row per reason — every stop and wait reason is reachable, and only its own input trips it", () => {
  for (const row of TABLE) {
    assert.equal(reasonOf(followupGate(input(row.i))), row.reason, row.reason);
  }
  const covered = new Set(TABLE.map((r) => r.reason));
  covered.add("duplicate"); // the copy check, below
  for (const r of [...FOLLOWUP_STOP_REASONS, ...FOLLOWUP_WAIT_REASONS]) assert.ok(covered.has(r), `no row for ${r}`);
  for (const r of FOLLOWUP_STOP_REASONS) assert.ok(STOP_LABEL[r], `label for ${r}`);
  // duplicate: the copy repeats something we sent in the last 24 h
  const sent = [{ body: "¡Hola! Veo que todavía no has agendado", ts: at(12) }];
  assert.deepEqual(duplicateStop("¡Hola!  Veo que todavía no has agendado", sent, at(14)), { verdict: "stop", reason: "duplicate" });
  assert.equal(duplicateStop("otro texto", sent, at(14)), null);
  assert.equal(duplicateStop(sent[0]!.body, sent, at(14) + DAY), null);
});

test("follow-up gate: waits carry the time the row comes back", () => {
  const v = followupGate(input({ pendingApproval: true }));
  assert.deepEqual(v, { verdict: "wait", reason: "pending_approval", retryAt: at(15) });
  const d = followupGate(input({ step: { day1: false, isFinal: true }, recent: [lead("Luego te aviso", at(11))] }));
  assert.equal(d.verdict, "wait");
  if (d.verdict === "wait") assert.ok(d.retryAt >= at(11) + 7 * DAY);
  // order is kept: a booked lead with a draft in Aprobar is a stop, not a wait
  assert.equal(reasonOf(followupGate(input({ bookingLive: true, pendingApproval: true }))), "booking_live");
  // …and a pending draft beats the cap (as processNudge always did)
  assert.equal(reasonOf(followupGate(input({ pendingApproval: true, underCap: false }))), "pending_approval");
});

test("ops note: one aggregated line for the tick's gate stops", () => {
  const m = new Map<string, number>([
    [gateStopKey("handoff", "nudge_1h"), 2],
    [gateStopKey("bot_deferred", "nudge_d2"), 1],
  ]);
  assert.equal(
    gateStopNoteText(m),
    "🛑 Seguimientos frenados por el estado del chat: 3 — le dijimos que lo contactamos después (nudge_d2) 1, en manos del equipo (nudge_1h) 2.",
  );
  assert.equal(gateStopNoteText(new Map()), null);
});

// ---- 2. the week's cases ----------------------------------------------------------

test("case 1 — wrong person: Baby Fight Club ad, 'mi interés es para el de adultos' ⇒ the follow-up is for an adult", () => {
  const c = contact({ qualification: JSON.stringify({ audience: "kid", discipline: "baby" }) });
  const recent = [
    lead("Hola, quiero información de Baby Fight Club", at(10)),
    bot("¡Hola! 🙌 Baby Fight Club es para bebés de 6 a 36 meses. ¿Cuántos meses tiene tu bebé?", at(10, 1)),
    lead("Mi interés es para el de adultos", at(10, 5)),
    bot("¡Va! 🙌 Para adultos tenemos Muay Thai, Jiu-Jitsu, MMA y Box. ¿Qué disciplina te interesa?", at(10, 6)),
  ];
  const v = followupGate(input({ contact: c, campaignName: BFC, recent }));
  assert.equal(v.verdict, "go");
  if (v.verdict !== "go") return;
  assert.equal(v.band, "adults");
  assert.equal(v.audienceFrom, "conversation");
  const q = JSON.parse(contactForVerdict(c, v).qualification!);
  assert.deepEqual([q.program, q.audience, q.discipline], ["adults", "adult", undefined]);
  // The same thread WITHOUT the adult line keeps the stored baby program.
  const v2 = followupGate(input({ contact: c, campaignName: BFC, recent: recent.slice(0, 2) }));
  assert.equal(v2.verdict === "go" && v2.band, "baby");
  assert.equal(v2.verdict === "go" && v2.audienceFrom, "stored");
});

test("case 2 — nobody to follow up: a 1-month-old, and our own 'te contacto más adelante'", () => {
  const base = [
    lead("Hola, quiero información de Baby Fight Club", at(10)),
    bot("¡Hola! 🙌 ¿Cuántos meses tiene tu bebé?", at(10, 1)),
    lead("Tiene 1 mes", at(10, 3)),
  ];
  const deferred = [
    ...base,
    bot("¡Qué bonito! 🙌 Baby Fight Club empieza a partir de los 6 meses. ¿Te parece si te contacto más adelante cuando se acerque la fecha?", at(10, 4)),
  ];
  for (const kind of [{ day1: true, isFinal: false }, { day1: false, isFinal: false }, { day1: false, isFinal: true }]) {
    assert.equal(reasonOf(followupGate(input({ campaignName: BFC, recent: deferred, step: kind }))), "bot_deferred");
  }
  // Even if we had not said it: no class under 6 months ⇒ stop, never "agenda la clase de tu bebé".
  assert.equal(reasonOf(followupGate(input({ campaignName: BFC, recent: base }))), "no_eligible_class");
  const stored = contact({ qualification: JSON.stringify({ audience: "kid", discipline: "baby", child_age_months: 1 }) });
  assert.equal(reasonOf(followupGate(input({ contact: stored, campaignName: BFC, recent: base.slice(0, 2) }))), "no_eligible_class");
  // A later class offer of ours ends our deferral (the chat is about booking again).
  const offered = [...deferred, lead("También tengo a mi hija, tiene 2 años", at(11)), bot("¡Va! Para ella, el miércoles a la 1 pm hay Baby Fight Club 🙌", at(11, 1))];
  assert.equal(botDeferredContact(offered), false);
  assert.equal(reasonOf(followupGate(input({ campaignName: BFC, recent: offered }))), "go");
});

test("case 3 — lead said later: 'Yo confirmo posterior mi asistencia' … 'No sería hoy' ⇒ no 'todavía no has agendado'", () => {
  const recent = [
    lead("Hola! Quiero info de las clases de MMA", at(10)),
    bot("¡Hola! 🙌 ¿Te late venir hoy a las 7 pm?", at(10, 1)),
    lead("Me interesaría más por las 8 pm. Yo confirmo posterior mi asistencia", at(10, 20)),
    bot("¡Va! 🙌 Aquí te espero cuando confirmes. ¿Sería hoy?", at(10, 21)),
    lead("No sería hoy", at(10, 30)),
  ];
  const now = at(12, 30); // two hours later
  assert.equal(reasonOf(followupGate(input({ recent, now }))), "lead_deferred");
  assert.equal(reasonOf(followupGate(input({ recent, now: now + DAY, step: { day1: false, isFinal: false } }))), "lead_deferred");
  const final = followupGate(input({ recent, now: now + DAY, step: { day1: false, isFinal: true } }));
  assert.equal(final.verdict, "wait"); // only the goodbye, ≥ 7 days after "yo confirmo"
  // The lead coming back with a day / question re-opens the chase.
  const back = [...recent, lead("¿El jueves a las 8 hay clase?", at(11))];
  assert.equal(reasonOf(followupGate(input({ recent: back, now }))), "go");
});

test("lead deferral phrases: 'yo confirmo' / 'te confirmo después' count; confirming now does not", () => {
  for (const s of [
    "Yo confirmo posterior mi asistencia",
    "Me interesaría más por las 8 pm. Yo confirmo posterior mi asistencia",
    "Yo te confirmo",
    "Ok, yo les confirmo",
    "Te confirmo después",
    "Luego te confirmo",
    "Te lo confirmo más tarde",
    "Te confirmo mañana",
    "Les confirmaré en la semana",
  ]) {
    assert.equal(confirmLaterInText(s), true, s);
  }
  for (const s of [
    "Confirmo mi asistencia",
    "Sí, te confirmo que voy",
    "Yo confirmo que sí voy",
    "Confirmo asistencia para mañana",
    "¿Te confirmo después?",
    "Gracias",
  ]) {
    assert.equal(confirmLaterInText(s), false, s);
  }
  // Standing across bursts until the lead re-engages.
  assert.deepEqual(leadDeferralInThread([lead("Luego te aviso", 1), lead("Ok gracias", 3)])?.ts, 1);
  assert.equal(leadDeferralInThread([lead("Luego te aviso", 1), lead("Mejor el sábado", 3)]), null);
  assert.equal(leadDeferralInThread([lead("Yo te confirmo", 1), lead("Quiero agendar hoy", 3)]), null);
});

test("our own deferral phrases", () => {
  for (const s of [
    "¿Te parece si te contacto más adelante cuando se acerque la fecha?",
    "Te escribo cuando abramos el grupo 🙌",
    "Más adelante te escribo para agendar",
    "Cuando cumpla 6 meses le aviso para su primera clase",
    "Les avisamos en cuanto haya lugar",
  ]) {
    assert.equal(defersContact(s), true, s);
  }
  for (const s of [
    "¿Te late venir hoy a las 7 pm?",
    "Te escribo la dirección: Av. México 49",
    "Cuando gustes vienes, no necesitas experiencia",
    "",
  ]) {
    assert.equal(defersContact(s), false, s);
  }
});

test("eligible class by age: every age from 6 months up has a trial row; under 6 months none", () => {
  assert.equal(hasEligibleClass("baby", 1), false);
  assert.equal(hasEligibleClass("baby", 5), false);
  for (const months of [6, 11, 12, 30, 36, 48, 70, 72, 100, 155, 156, 200]) {
    const band = months < 36 ? "baby" : months < 72 ? "mini" : months < 156 ? "kids" : "teens";
    assert.equal(hasEligibleClass(band, months), true, `${months} months`);
  }
  assert.equal(hasEligibleClass("baby", null), true);
  assert.equal(hasEligibleClass("adults", null), true);
});

test("case 5 — already came: an attended trial is never a 'todavía no has agendado', however old", () => {
  assert.equal(reasonOf(followupGate(input({ attended: true }))), "attended_trial");
  const now = at(12);
  // a post-trial row from 4 months ago still counts; an old no-show row does not (fresh lead again)
  assert.deepEqual(bookingHistoryFrom([{ kind: "post_trial_d3", last: now - 120 * DAY }], null, now), { attended: true, bookedBefore: false });
  assert.deepEqual(bookingHistoryFrom([{ kind: "no_show_d2", last: now - 120 * DAY }], null, now), { attended: false, bookedBefore: false });
  assert.deepEqual(bookingHistoryFrom([{ kind: "day_before", last: now - 10 * DAY }], null, now), { attended: false, bookedBefore: true });
  for (const k of ATTENDED_KINDS) assert.match(k, /^post_trial_/);
});

test("case 6 — the lead asked for Box on the MMA ad: the go keeps the conversation's discipline (stored band unchanged)", () => {
  const recent = [lead("Quiero info de MMA", at(10)), bot("¿Qué disciplina te interesa?", at(10, 1)), lead("no, quisiera Box", at(11))];
  const v = followupGate(input({ recent }));
  assert.equal(v.verdict, "go");
  if (v.verdict === "go") {
    assert.equal(v.band, "adults");
    assert.equal(v.facts.discipline, "box");
    assert.equal(v.audienceFrom, "stored");
  }
});

test("audience: a stated age moves the band; adult words in a QUESTION do not", () => {
  const kids = "Kids Jiu-Jitsu";
  const v = followupGate(input({ campaignName: kids, recent: [lead("Es para mi hijo, tiene 4 años", at(11))] }));
  assert.equal(v.verdict === "go" && v.band, "mini");
  assert.equal(v.verdict === "go" && v.ageMonths, 48);
  const q = followupGate(input({ campaignName: kids, recent: [lead("Es para mi hijo de 8 años. ¿Y para adultos tienen?", at(11))] }));
  assert.equal(q.verdict === "go" && q.band, "kids");
  // an adult talking about their own training years is never a toddler
  for (const s of ["Practiqué box 2 años", "No he entrenado en 4 años", "entrené jiu jitsu 1 año"]) {
    const a = followupGate(input({ recent: [lead(s, at(11))] }));
    assert.equal(a.verdict === "go" && a.band, "adults", s);
  }
  // …but a bare age answering our "¿qué edad tiene?" is the child's
  const asked = followupGate(input({ campaignName: kids, recent: [bot("¿Qué edad tiene tu peque?", at(10)), lead("7", at(10, 5))] }));
  assert.equal(asked.verdict === "go" && asked.ageMonths, 84);
  // adult + child in one breath, baseline adults (adult campaign): stays adults, no stop
  const both = followupGate(input({ recent: [lead("Somos dos adultos y mi hija de 4 años", at(11))] }));
  assert.equal(both.verdict === "go" && both.band, "adults");
});

// ---- 3. case 4 on SQLite: handed to a human ----------------------------------------

const HANDOFF_THREAD: ConvoMessage[] = [
  lead("Hola! Quiero info de las clases para mi hijo de 10 años, ¿tienen clases privadas?", at(10)),
  bot("¡Claro que sí! 🙌 Sí damos clases privadas. Nuestro gerente de ventas te va a contactar para ayudarte personalmente.", at(10, 1)),
  staff("Hola, soy el gerente 🙌 ¿Qué días le acomodan a tu hijo?", at(10, 30)),
  lead("Entre semana en la tarde", at(10, 40)),
  bot("¡Perfecto! Nuestro gerente ya tiene tus datos 🙌 Mientras tanto, ¿te late traerlo el martes a las 4 pm a la clase de Kids?", at(10, 41)),
];

test("case 4 — chatStop: after the owner wrote by hand, the bot's own Kids offer does not end the hand-off", () => {
  // Shipped 2026-11-30 rule: any later booking offer of ours ended the hold ⇒ null ⇒ both nudges went out.
  assert.equal(chatStop({ marker: null, recent: HANDOFF_THREAD, now: at(11, 41) })?.reason, "contact_promised");
  assert.equal(chatStop({ marker: null, recent: HANDOFF_THREAD, now: at(18, 41) })?.level, "hard");
  // With the router's refreshed marker on the bot's second reply — same answer.
  const m = parseHandoffMarker(encodeHandoffMarker({ ts: at(10, 41), source: "promise" }));
  assert.equal(chatStop({ marker: m, recent: HANDOFF_THREAD, now: at(11, 41) })?.level, "hard");
  // Without the staff message the old rule stands (lead C, 2026-11-24): the offer ends the hold.
  const noStaff = HANDOFF_THREAD.filter((x) => x.direction !== "out_human_echo");
  assert.equal(chatStop({ marker: null, recent: noStaff, now: at(11, 41) }), null);
  // A STAFF booking offer does end it.
  const staffOffer = [...HANDOFF_THREAD, staff("Te espero el martes a las 4 pm con él 🙌", at(11))];
  assert.equal(chatStop({ marker: null, recent: staffOffer, now: at(12) }), null);
});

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
const envWith = (db: D1Database): Env => ({ DB: db }) as unknown as Env;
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
function addMsg(raw: DatabaseSync, m: ConvoMessage): void {
  raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`).run(`g${++seq}`, PHONE, m.direction, m.body, m.ts);
  if (m.direction === "in") raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(m.ts, PHONE);
}
function addLead(raw: DatabaseSync, qualification: object | null, campaignId: number | null = null): void {
  raw
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, campaign_id, created_at, updated_at) VALUES(?, 'Lead A', 'es', 'lead', ?, ?, ?, ?, 0)`,
    )
    .run(PHONE, qualification ? JSON.stringify(qualification) : null, at(9), campaignId, at(9));
}
type Row = { kind: string; status: string; due_at: number };
const liveRows = (raw: DatabaseSync): Row[] =>
  raw.prepare(`SELECT kind, status, due_at FROM followups WHERE status IN ('scheduled', 'paused') ORDER BY due_at, id`).all() as Row[];
function addRow(raw: DatabaseSync, kind: string, dueAt: number, status = "scheduled"): void {
  raw
    .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, ?, ?, ?, ?, 0)`)
    .run(PHONE, kind, dueAt, status, `t:${kind}:${dueAt}`);
}
const deps = (sent: string[], campaign: string | null, stops: string[] = []) => ({
  async sendText(_e: Env, _p: string, body: string) {
    sent.push(body);
    return "wamid";
  },
  isWindowClosed: () => false,
  campaignName: async () => campaign,
  onStop: (r: string) => void stops.push(r),
});
const extDeps = (sent: string[], campaign: string | null, stops: string[] = []) => ({
  ...deps(sent, campaign, stops),
  async sendTemplate(_e: Env, _p: string, name: string): Promise<string> {
    sent.push(`[template:${name}]`);
    return "wamid";
  },
  templateName: (base: string, lang: string) => `${base}_${lang}`,
  policy: FULL_CHAIN_POLICY,
});

test("case 4 replay — the exact sequence: nothing is armed after the bot's second reply, and both due nudges are refused", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, { audience: "kid", child_age_months: 120, program: "kids" }, 1);
  for (const m of HANDOFF_THREAD) {
    await withClock(m.ts, async () => {
      addMsg(raw, m);
      if (m.direction === "in") {
        raw.prepare(`UPDATE followups SET status = 'cancelled' WHERE phone = ? AND status = 'scheduled' AND kind LIKE 'nudge_%'`).run(PHONE);
      } else {
        await armNudges(envWith(db), PHONE);
      }
    });
  }
  assert.deepEqual(liveRows(raw), [], "the bot's Kids offer re-armed nothing");
  // The rows production had (armed before the fix): +1 h and +8 h after the lead's last message.
  addRow(raw, "nudge_1h", at(11, 40));
  addRow(raw, "nudge_8h", at(18, 40));
  addRow(raw, "nudge_d2", at(18, 40) + DAY);
  const sent: string[] = [];
  const stops: string[] = [];
  await withClock(at(11, 41), async () => {
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", deps(sent, "Kids Jiu-Jitsu", stops)), "cancelled");
  });
  await withClock(at(18, 41), async () => {
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_8h", deps(sent, "Kids Jiu-Jitsu", stops)), "cancelled");
  });
  // "Estoy esperando el mensaje" — and the next day's step is refused too.
  await withClock(at(19), async () => addMsg(raw, lead("Estoy esperando el mensaje", at(19))));
  await withClock(at(18, 41) + DAY, async () => {
    assert.deepEqual(await processExtendedNudge(envWith(db), PHONE, "nudge_d2", extDeps(sent, "Kids Jiu-Jitsu", stops)), { outcome: "cancelled" });
  });
  assert.deepEqual(sent, [], "nothing reached the lead");
  assert.deepEqual(stops, ["contact_promised", "contact_promised", "contact_promised"]);
});

test("case 1 replay — processNudge sends ADULT copy to the lead who switched from the baby ad", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, { audience: "kid", discipline: "baby" }, 1);
  for (const m of [
    lead("Hola, quiero información de Baby Fight Club", at(10)),
    bot("¡Hola! 🙌 Baby Fight Club es para bebés de 6 a 36 meses. ¿Cuántos meses tiene tu bebé?", at(10, 1)),
    lead("Mi interés es para el de adultos", at(10, 5)),
    bot("¡Va! 🙌 Para adultos tenemos Muay Thai, Jiu-Jitsu, MMA y Box. Tu primera clase es gratis.", at(10, 6)),
  ]) {
    addMsg(raw, m);
  }
  const sent: string[] = [];
  await withClock(at(12, 30), async () => {
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", deps(sent, BFC)), "sent");
  });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0]!, /beb[eé]|meses|peque|Baby/i, sent[0]);
  assert.match(sent[0]!, /clase-prueba-adultos|clase|Muay|Jiu|MMA|Box/i);
});

test("case 6 replay — MMA ad, lead asked for Box: the sent nudge names Boxing, never MMA", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, null, 1);
  for (const m of [lead("Quiero info de MMA", at(10)), bot("¿Qué disciplina te interesa?", at(10, 1)), lead("no, quisiera Box", at(10, 3)), bot("¡Va! 🙌 Box es técnica de golpeo con guantes.", at(10, 4))]) {
    addMsg(raw, m);
  }
  const sent: string[] = [];
  await withClock(at(12, 10), async () => {
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", deps(sent, "fw mma")), "sent");
  });
  assert.doesNotMatch(sent[0]!, /MMA/);
  assert.match(sent[0]!, /Box/);
});

test("case 5 replay — attended four months ago, back through a new ad: no 'todavía no has agendado'", async () => {
  const { raw, db } = sqliteDb();
  addLead(raw, null, 1);
  addRow(raw, "post_trial_d3", at(11) - 120 * DAY, "sent");
  addMsg(raw, lead("Hola! Quiero info de las clases de MMA", at(10)));
  addMsg(raw, bot("¡Hola! 🙌 ¿Te late venir hoy a las 7 pm?", at(10, 1)));
  const sent: string[] = [];
  const stops: string[] = [];
  await withClock(at(11, 2), async () => {
    await armNudges(envWith(db), PHONE);
    assert.deepEqual(liveRows(raw), [], "nothing armed");
    assert.equal(await processNudge(envWith(db), PHONE, "nudge_1h", deps(sent, "fw mma", stops)), "cancelled");
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(stops, ["attended_trial"]);
});

test("booking-history probe rides the followups (phone, kind, …) index", () => {
  const { raw } = sqliteDb();
  const sql = bookingHistorySql(3);
  const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(PHONE, "a", "b", "c") as { detail: string }[]).map((r) => r.detail).join(" | ");
  assert.match(plan, /USING (?:COVERING )?INDEX/, plan);
});
