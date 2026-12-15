// Acknowledgement gate (2026-12-01, src/pipeline/ack-gate.ts): a burst of pure
// "ok / gracias / Amén / 👍" after we already said goodbye once gets no brain
// turn. Real shapes from the week, neutral fixtures, fake times.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ACK_GATE_MAX_GAP_SECONDS,
  ackGate,
  ackGateEnabled,
  skipAcknowledgementTurn,
  type AckGateMessage,
  type AckGateTurn,
} from "../src/pipeline/ack-gate.js";
import { classifyInbound, holdingTexts, judgeTail, type TailMsg } from "../src/services/unanswered.js";
import { HOLDING_LINE } from "../src/services/slack-timeouts.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { INDEX_SQL } from "../src/db/indexes.js";

const H = 3600;
const at = (h: number, m = 0) => cdmxToEpoch(2026, 11, 23, h, m, 0); // Monday
const lead = (body: string, ts: number): AckGateMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): AckGateMessage => ({ direction: "out_bot", body, ts });

const CONFIRM = "¡Listo! 🙌 Quedó agendada su clase de prueba de Mini Muay Thai el miércoles a las 3:15 pm. Lleguen 10 minutos antes. ¡Nos vemos el miércoles a las 3:15 pm!";
const GOODBYE = "¡Nos vemos el miércoles a las 3:15 pm! 🙌";

/** The booking turn: the lead picked the slot, the bot confirmed. */
const BOOKED: AckGateMessage[] = [
  lead("Hola, quiero info de Mini Muay Thai para mi hija de 4 años", at(10)),
  bot("¡Hola! 🙌 ¿Les late el miércoles a las 3:15 pm?", at(10, 1)),
  lead("Sí, el miércoles a las 3:15", at(10, 5)),
  bot(CONFIRM, at(10, 6)),
];

/**
 * Replays a run of lead messages one turn at a time: each turn either skips
 * (nothing stored) or the bot answers with `reply`. Returns the verdicts.
 */
function replay(thread: AckGateMessage[], incoming: AckGateMessage[], reply: string): { skips: boolean[]; thread: AckGateMessage[] } {
  const t = [...thread];
  const skips: boolean[] = [];
  for (const m of incoming) {
    t.push(m);
    const v = ackGate({ history: t });
    skips.push(v.skip);
    if (!v.skip) t.push(bot(reply, m.ts + 20));
  }
  return { skips, thread: t };
}

test("the seven-goodbyes chat: one warm goodbye after the booking, then silence for every pure acknowledgement", () => {
  const acks = ["De acuerdo", "De acuerdo", "Primero Dios", "Amén", "Si", "Vale gracias", "Ok"].map((b, i) => lead(b, at(10, 30) + i * 25 * 60));
  const { skips, thread } = replay(BOOKED, acks, GOODBYE);
  assert.deepEqual(skips, [false, true, true, true, true, true, true]);
  assert.equal(thread.filter((m) => m.body === GOODBYE).length, 1);
});

test("two thank-yous after a goodbye: the second gets nothing", () => {
  const start = [...BOOKED, lead("Gracias!", at(11)), bot(GOODBYE, at(11, 1))];
  assert.deepEqual(ackGate({ history: [...start, lead("Muchas gracias 🙏", at(11, 30))] }), { skip: true, closingReplies: 1 });
});

test("never swallowed: a question, new information, a yes to our question, a button tap, a long gap, the first ack", () => {
  const closed = [...BOOKED, lead("Gracias", at(11)), bot(GOODBYE, at(11, 1))];
  const why = (h: AckGateMessage[], kind?: string) => {
    const v = ackGate({ history: h, ...(kind ? { newestKind: kind } : {}) });
    return v.skip ? "skip" : v.why;
  };
  assert.equal(why([...closed, lead("Ok, ¿llevo guantes?", at(12))]), "substantive");
  assert.equal(why([...closed, lead("Ok, vamos a llegar 10 minutos tarde", at(12))]), "substantive");
  assert.equal(why([...closed, lead("Ok", at(12)), lead("Una pregunta", at(12, 1))]), "substantive");
  // our last message asks something ⇒ "Si" is an answer to act on
  const asked = [...closed, lead("Gracias", at(12)), bot("¡Con gusto! ¿Les mando la ubicación?", at(12, 1))];
  assert.equal(why([...asked, lead("Si", at(12, 5))]), "last_is_question");
  assert.equal(why([...closed, lead("Sí, confirmo", at(12))], "button"), "button");
  assert.equal(why([...closed, lead("Gracias", at(11, 1) + ACK_GATE_MAX_GAP_SECONDS + 60)]), "long_gap");
  assert.equal(why([...BOOKED, lead("De acuerdo", at(11))]), "first_ack");
  // our last word was staff's, a template or the holding line ⇒ the normal paths decide
  assert.equal(why([...closed, { direction: "out_human", body: "Las esperamos 🙌", ts: at(11, 30) }, lead("Gracias", at(12))]), "last_not_bot");
  assert.equal(why([...closed, bot("[template:trial_reminder_day_before]", at(11, 30)), lead("Ok", at(12))]), "last_is_template");
  assert.equal(why([...closed, bot(HOLDING_LINE, at(11, 30)), lead("Ok", at(12))]), "last_not_bot");
  assert.equal(why([...closed]), "no_burst");
});

test("an acknowledgement that ANSWERED a question of ours is not a closing exchange", () => {
  // "¿Les aparto?" → "Si" → booking confirmation: the confirmation is not a closing reply,
  // so the first "Gracias" after it still gets its goodbye.
  const t = [
    lead("Hola, info de Mini Muay Thai", at(10)),
    bot("¿Les aparto el miércoles a las 3:15 pm?", at(10, 1)),
    lead("Si", at(10, 2)),
    bot(CONFIRM, at(10, 3)),
    lead("Gracias", at(10, 30)),
  ];
  assert.deepEqual(ackGate({ history: t }), { skip: false, why: "first_ack" });
});

test("a substantive message resets the count: the next 'gracias' gets one reply again", () => {
  const t = [
    ...BOOKED,
    lead("Gracias", at(11)),
    bot(GOODBYE, at(11, 1)),
    lead("Oye y ¿hay estacionamiento?", at(12)),
    bot("Hay estacionamiento público a media cuadra 🙌", at(12, 1)),
    lead("Gracias", at(12, 5)),
  ];
  assert.deepEqual(ackGate({ history: t }), { skip: false, why: "first_ack" });
});

test("classifier: blessings and the week's acknowledgements are closers; real content is not", () => {
  for (const s of ["Primero Dios", "Amén", "amen 🙏", "Si Dios quiere", "Dios la bendiga", "Bendiciones", "Vale gracias", "De acuerdo", "Ok", "Si", "👍"]) {
    assert.notEqual(classifyInbound({ body: s, meta: null }), "needs", s);
  }
  for (const s of ["Primero Dios llegamos, ¿hay estacionamiento?", "Amén, una pregunta", "Mi hija tiene 4 años"]) {
    assert.equal(classifyInbound({ body: s, meta: null }), "needs", s);
  }
});

test("a skipped acknowledgement never shows in «Esperando respuesta»", () => {
  const acks = ["De acuerdo", "De acuerdo", "Primero Dios", "Amén", "Si", "Vale gracias", "Ok"].map((b, i) => lead(b, at(10, 30) + i * 25 * 60));
  const { thread } = replay(BOOKED, acks, GOODBYE);
  const tail: TailMsg[] = thread
    .map((m, i) => ({ wamid: `w${i}`, direction: m.direction, body: m.body, ts: m.ts, meta: null }))
    .reverse();
  assert.notEqual(judgeTail(tail, holdingTexts()).kind, "waiting");
});

test("kill switch: only \"0\" turns it off", () => {
  assert.equal(ackGateEnabled(null), true);
  assert.equal(ackGateEnabled("1"), true);
  assert.equal(ackGateEnabled("0"), false);
  assert.equal(ackGateEnabled(" 0 "), false);
});

void H;

// ---- the inbound hunk (runBrainTurn) on in-memory SQLite -----------------------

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

const PHONE = "5215500000002";

async function turnFor(
  thread: AckGateMessage[],
  killSwitch: string | null,
  turn: AckGateTurn = {},
  kind = "text",
): Promise<{ skipped: boolean; rescueClaim: boolean; rearmed: number }> {
  const { raw, db } = sqliteDb();
  if (killSwitch !== null) raw.prepare(`INSERT INTO kv(key, value) VALUES('ack_gate_enabled', ?)`).run(killSwitch);
  const newest = thread[thread.length - 1]!;
  let rearmed = 0;
  const skipped = await skipAcknowledgementTurn(
    db,
    { history: thread, msg: { wamid: "wNEW", phone: PHONE, kind }, nowSec: newest.ts + 30, turn },
    async () => void rearmed++,
  );
  const claim = raw.prepare(`SELECT 1 AS x FROM kv WHERE key = ?`).get("rescue:wNEW");
  return { skipped, rescueClaim: !!claim, rearmed };
}

test("skipAcknowledgementTurn (the inbound hunk): skip ⇒ rescue claim + drip re-armed; kill switch, first ack, hint turns and buttons run the turn", async () => {
  const closed = [...BOOKED, lead("Gracias", at(11)), bot(GOODBYE, at(11, 1)), lead("Amén 🙏", at(11, 30))];
  assert.deepEqual(await turnFor(closed, null), { skipped: true, rescueClaim: true, rearmed: 1 });
  assert.deepEqual(await turnFor(closed, "1"), { skipped: true, rescueClaim: true, rearmed: 1 });
  const runs = { skipped: false, rescueClaim: false, rearmed: 0 };
  assert.deepEqual(await turnFor(closed, "0"), runs);
  assert.deepEqual(await turnFor([...BOOKED, lead("Gracias", at(11))], null), runs);
  assert.deepEqual(await turnFor([...closed.slice(0, -1), lead("Amén, ¿llevo agua?", at(11, 30))], null), runs);
  assert.deepEqual(await turnFor(closed, null, {}, "button"), runs);
  for (const turn of [{ justSentWelcome: "¡Hola!" }, { overrideCheck: true }, { reschedule: true }, { leadCancel: "cancel" }, { originAnswer: { canal: "ig" } }]) {
    assert.deepEqual(await turnFor(closed, null, turn), runs, JSON.stringify(turn));
  }
});
