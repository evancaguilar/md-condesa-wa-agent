// Gift memberships over WhatsApp (src/pipeline/gift.ts, src/services/gift-reply.ts).
// Neutral fixtures only: no real people, numbers or gift codes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { giftAnswer, giftDate, giftRequest, giftState, parseGiftRow, samePhone, type GiftRow } from "../src/pipeline/gift.js";
import { handleGift } from "../src/services/gift-reply.js";
import { promisesHumanContact } from "../src/pipeline/handoff.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import type { Env } from "../src/types.js";

const REF = "REG-0A1B2C3D4E";
const BUYER = "5215511112222";
const FRIEND = "5215533334444";
const STRANGER = "5215577778888";
const OPEN = "https://mdcondesa.com/regalo/abrir/";
// Exact prefills of the site (regalo/app.js done(), functions/_lib/regalo.js waRedeemText).
const SAVE_ES = `Hola, compré un regalo (${REF}) y quiero guardar el enlace en este chat`;
const SAVE_EN = `Hi, I bought a gift (${REF}) and I want to save the link in this chat`;
const SAVE_GOOGLE = `Hola, vi su página en Google (kw: regalos). Compré un regalo (${REF}) y quiero guardar el enlace en este chat [K7M2QX]`;
const GOT_ES = `Hola, me regalaron una membresía (Silver · Adultos, ${REF}) y quiero agendar mi primera clase`;
const GOT_EN = `Hi, I was gifted a membership (Silver · Adults, ${REF}) and I'd like to book my first class`;

// The seminar (jauregui/regalo/core.js waSave / waClaim of the site; rows by its giftRow()).
const SEM = "SEM-ABCDEFGH23";
const SEM_OPEN = "https://mdcondesa.com/jauregui/regalo/abrir/";
const SEM_SAVE = `Hola, compré un regalo (${SEM}) y quiero guardar el enlace en este chat`;
const SEM_GOOGLE = `Hola, vi su página en Google (kw: seminario). Compré un regalo (${SEM}) y quiero guardar el enlace en este chat [K7M2QX]`;
const SEM_GOT = `Hola, me regalaron un lugar en el seminario de Yazmin Jáuregui (Niños, ${SEM}) y ya confirmé mi lugar`;
const SEM_FIELDS = {
  Referencia: SEM, "Código": "SEMN-2345-WXYZ", Estatus: "Pagado", Para: "Ana", De: "Luis", Programa: "Seminario",
  Plan: "Seminario con Yazmin Jáuregui · Niños · 5:15 a 6:45 pm", Idioma: "es", "WhatsApp comprador": "5511112222",
  Inicio: "2027-01-07", Vence: "2027-01-07",
};
const SEM_ACTIVE = { ...SEM_FIELDS, Estatus: "Activado", "WhatsApp de quien lo recibe": "5533334444", "Quien lo recibe": "Ana P", "Quien entrena": "Leo" };

const FIELDS = {
  Referencia: REF, "Código": "ABCD-2345-WXYZ", Estatus: "Pagado", Para: "Ana", De: "Luis", Plan: "Silver · Adultos",
  Idioma: "es", "WhatsApp comprador": "5511112222", Vence: "2099-03-22",
};
const ACTIVE = { ...FIELDS, Estatus: "Activado", "WhatsApp de quien lo recibe": "5533334444", "Quien lo recibe": "Ana P", Inicio: "2099-01-04" };
const row = (f: Record<string, unknown>): GiftRow => parseGiftRow(f)!;

test("giftRequest: the site's prefills, with who is writing and the language", () => {
  assert.deepEqual(giftRequest(SAVE_ES), { ref: REF, role: "buyer", lang: "es" });
  assert.deepEqual(giftRequest(SAVE_EN), { ref: REF, role: "buyer", lang: "en" });
  assert.deepEqual(giftRequest(SAVE_GOOGLE), { ref: REF, role: "buyer", lang: "es" });
  assert.deepEqual(giftRequest(SAVE_EN.replace("Hi, ", "Hola, vi su página en Google. ")), { ref: REF, role: "buyer", lang: "en" });
  assert.deepEqual(giftRequest(GOT_ES), { ref: REF, role: "recipient", lang: "es" });
  assert.deepEqual(giftRequest(GOT_EN), { ref: REF, role: "recipient", lang: "en" });
  assert.deepEqual(giftRequest(GOT_ES + ' "ES UNA PRUEBA"')!.role, "recipient");
  assert.equal(giftRequest(REF.toLowerCase())!.ref, REF);
});

test("giftRequest: a lost link without the reference; everything else stays with the brain", () => {
  for (const s of ["Perdí el enlace de mi regalo", "hola, no me llegó el link del regalo que compré", "I lost my gift link"]) {
    assert.equal(giftRequest(s)?.ref, null, s);
    assert.equal(giftRequest(s)?.role, "buyer", s);
  }
  for (const s of [
    "", "Hola", "¿Tienen tarjetas de regalo?", "Quiero regalar una membresía", "me pasas el link para comprar un regalo otra vez",
    "¿Dan algún regalo al inscribirme?", "No me llegó el link de mi clase de prueba", "Me regalaron una membresía y quiero empezar", "REG-123",
  ]) assert.equal(giftRequest(s), null, s);
});

test("samePhone: Mexican numbers in every shape; foreign ones in full", () => {
  for (const s of ["5511112222", "+525511112222", "+5215511112222", "55 1111 2222"]) assert.equal(samePhone(BUYER, s), true, s);
  assert.equal(samePhone("16618173803", "+16618173803"), true);
  assert.equal(samePhone("15511112222", "5511112222"), false);
  assert.equal(samePhone(BUYER, ""), false);
  assert.equal(samePhone("", ""), false);
});

test("a US number saved without its country code, or with +52, still gets its link (with the reference)", () => {
  for (const stored of ["2135550147", "+522135550147", "+12135550147"]) {
    const f = { ...FIELDS, "WhatsApp comprador": stored };
    assert.match(ask(SAVE_ES, "12135550147", f).replies[1] ?? "", /ABCD-2345-WXYZ/, stored);
    assert.equal(ask(SAVE_ES, "12135550148", f).replies.length, 1, stored);
  }
  // Without the reference the whole number must match.
  assert.equal(samePhone("12135550147", "2135550147"), false);
  assert.equal(samePhone("12135550147", "", true), false);
});

test("giftState and giftDate", () => {
  assert.equal(giftState({ status: "Pagado", expires: "2027-03-22" }, "2027-03-22"), "ready");
  assert.equal(giftState({ status: "Abierto", expires: "2027-03-22" }, "2027-03-23"), "expired");
  assert.equal(giftState({ status: "Activado", expires: "2020-01-01" }, "2027-03-23"), "active");
  assert.equal(giftState({ status: "Cancelado", expires: "" }, "2027-01-01"), "void");
  assert.equal(giftDate("2027-03-22", "es"), "22 de marzo de 2027");
  assert.equal(giftDate("2027-03-22", "en"), "March 22, 2027");
  assert.equal(giftDate("x", "es"), "");
});

const ask = (text: string, phone: string, f: Record<string, unknown> | null) =>
  giftAnswer({ req: giftRequest(text)!, row: f && row(f), phone, who: "X", today: "2027-01-01", openUrl: OPEN, seminarOpenUrl: SEM_OPEN, place: "MD Condesa, Calle 1" });

test("buyer: gets the link and a message to forward, no task", () => {
  const a = ask(SAVE_ES, BUYER, FIELDS);
  assert.equal(a.replies.length, 2);
  assert.equal(a.replies[1], `Ana, tengo un regalo para ti 🎁 Ábrelo aquí: ${OPEN}?c=ABCD-2345-WXYZ`);
  assert.equal(a.task, null);
  assert.match(ask(SAVE_ES, BUYER, { ...FIELDS, Idioma: "en" }).replies[1]!, /&lang=en$/);
});

test("the link never reaches a number that is not the buyer's", () => {
  for (const [text, phone, f] of [
    [SAVE_ES, STRANGER, FIELDS], [REF, STRANGER, FIELDS], [GOT_ES, STRANGER, FIELDS], [GOT_ES, FRIEND, ACTIVE],
    [SAVE_ES, BUYER, ACTIVE], [SAVE_ES, BUYER, { ...FIELDS, Estatus: "Cancelado" }], [SAVE_ES, BUYER, { ...FIELDS, Vence: "2026-01-01" }],
  ] as const) {
    const out = ask(text, phone, f);
    assert.ok(!out.replies.join("\n").includes("ABCD-2345-WXYZ"), text);
    assert.ok(!(out.task ?? "").includes("ABCD-2345-WXYZ"), text);
  }
  assert.match(ask(SAVE_ES, STRANGER, FIELDS).task!, /no es el de quien compró/);
});

test("recipient: verified number is congratulated and handed to the team; another number is flagged", () => {
  const ok = ask(GOT_ES, FRIEND, ACTIVE);
  assert.match(ok.replies[0]!, /Felicidades.*Silver · Adultos, pagado y activo, con inicio el 4 de enero de 2099/s);
  assert.match(ok.task!, /Número verificado/);
  assert.equal(ok.hold, true);
  assert.match(ask(GOT_ES, STRANGER, ACTIVE).task!, /se activó con otro número/);
  assert.match(ask(GOT_ES, FRIEND, { ...ACTIVE, Prueba: true }).task!, /PRUEBA/);
  // One person testing both sides: the text says which one they are.
  const same = { ...ACTIVE, "WhatsApp de quien lo recibe": "5511112222" };
  assert.match(ask(GOT_ES, BUYER, same).replies[0]!, /Felicidades/);
});

test("seminar: the gift texts are recognised; the folio of an ordinary ticket is not a gift", () => {
  assert.deepEqual(giftRequest(SEM_SAVE), { ref: SEM, role: "buyer", lang: "es" });
  assert.deepEqual(giftRequest(SEM_GOOGLE), { ref: SEM, role: "buyer", lang: "es" });
  assert.deepEqual(giftRequest(SEM_GOT), { ref: SEM, role: "recipient", lang: "es" });
  for (const s of [SEM, `Hola, compré mi boleto del seminario, folio ${SEM}`, "Hola, quiero regalar un lugar para el seminario con Yazmin Jáuregui (JAUREGUI)"]) {
    assert.equal(giftRequest(s), null, s);
  }
});

test("seminar buyer: gets the seminar page's link, only on the number that bought", () => {
  const a = ask(SEM_SAVE, BUYER, SEM_FIELDS);
  assert.match(a.replies[0]!, /Seminario con Yazmin Jáuregui · Niños · 5:15 a 6:45 pm, el 7 de enero de 2027/);
  assert.equal(a.replies[1], `Ana, tengo un regalo para ti 🎁 Ábrelo aquí: ${SEM_OPEN}?c=SEMN-2345-WXYZ`);
  assert.equal(a.task, null);
  for (const [text, phone, f] of [
    [SEM_SAVE, STRANGER, SEM_FIELDS], [SEM_GOT, STRANGER, SEM_FIELDS], [SEM_GOT, FRIEND, SEM_ACTIVE],
    [SEM_SAVE, BUYER, SEM_ACTIVE], [SEM_SAVE, BUYER, { ...SEM_FIELDS, Estatus: "Cancelado" }],
  ] as const) {
    const out = ask(text, phone, f);
    assert.ok(!(out.replies.join() + (out.task ?? "")).includes("SEMN-2345-WXYZ"), text);
  }
  assert.match(ask(SEM_SAVE, BUYER, SEM_ACTIVE).replies[0]!, /Ana ya confirmó su lugar/);
});

test("seminar recipient: day, hours, place and who trains; no first class, no task", () => {
  const a = ask(SEM_GOT, FRIEND, SEM_ACTIVE);
  assert.match(a.replies[0]!, /confirmado: Seminario con Yazmin Jáuregui · Niños · 5:15 a 6:45 pm\..*7 de enero de 2027 en MD Condesa, Calle 1\. Entrena: Leo\..*responsiva/s);
  assert.doesNotMatch(a.replies[0]!, /primera clase/);
  assert.equal(a.task, null);
  assert.equal(a.hold, true);
  assert.match(ask(SEM_GOT, STRANGER, SEM_ACTIVE).task!, /se activó con otro número/);
});

test("replies that promise a person are recognised as promises (the chat stays on the waiting list)", () => {
  for (const r of [ask(GOT_ES, FRIEND, ACTIVE), ask(GOT_EN, FRIEND, ACTIVE), ask(SAVE_ES, STRANGER, FIELDS), ask(SAVE_EN, BUYER, null)]) {
    assert.equal(promisesHumanContact(r.replies[0]!), true, r.replies[0]);
  }
});

/* ---- the whole handler: SQLite D1, fake network ---- */
function world(records: Record<string, unknown>[], airtableStatus = 200) {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8").split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
  for (const s of text.split(";").map((x) => x.trim()).filter(Boolean)) raw.exec(s);
  for (const sql of INDEX_SQL) raw.exec(sql);
  const prepare = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
      bind(...v: unknown[]) { binds = v; return stmt; },
      async first<T>(): Promise<T | null> { return (raw.prepare(sql).get(...(binds as never[])) ?? null) as T | null; },
      async run() { const r = raw.prepare(sql).run(...(binds as never[])); return { results: [], meta: { changes: Number(r.changes) } }; },
      async all<T>() { return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} }; },
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  const env = {
    DB: { prepare, batch: async (s: { run(): Promise<unknown> }[]) => Promise.all(s.map((x) => x.run())) },
    AIRTABLE_PAT: "pat", AIRTABLE_BASE_ID: "appTest", AIRTABLE_TRIALS_TABLE: "Leads",
    WA_ACCESS_TOKEN: "t", WA_PHONE_NUMBER_ID: "1", TRAINING_WHEELS: "1",
  } as unknown as Env;
  const sent: string[] = [], tasks: string[] = [], formulas: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL, init?: RequestInit) => {
    const url = String(u);
    if (url.includes("/Regalos")) {
      formulas.push(new URL(url).searchParams.get("filterByFormula") ?? "");
      return new Response(JSON.stringify({ records: records.map((fields, i) => ({ id: `rec${i}`, fields })) }), { status: airtableStatus });
    }
    if (url.includes("graph.facebook.com")) {
      const b = JSON.parse(String(init?.body ?? "{}")) as { text?: { body: string } };
      if (b.text) sent.push(b.text.body);
      return new Response(JSON.stringify({ messages: [{ id: `out.${sent.length}` }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ records: [] }), { status: 200 });
  }) as typeof fetch;
  const slack = { postNote: async () => {}, postTaskNote: async (t: string) => { tasks.push(t); } };
  const say = (phone: string, body: string): Promise<boolean> => {
    raw.prepare("INSERT INTO contacts(phone, status, last_inbound_at, created_at, updated_at) VALUES(?1, 'lead', ?2, 1, 1) ON CONFLICT(phone) DO UPDATE SET last_inbound_at = ?2")
      .run(phone, Math.floor(Date.now() / 1000));
    return handleGift(env, slack, phone, body, giftRequest(body)!);
  };
  return { raw, sent, tasks, formulas, say, restore: () => { globalThis.fetch = orig; } };
}

test("handler: the buyer gets the link at once, with no approval and no task", async () => {
  const w = world([FIELDS]);
  try {
    await w.say(BUYER, SAVE_ES);
    assert.equal(w.sent.length, 2);
    assert.match(w.sent[1]!, /\?c=ABCD-2345-WXYZ$/);
    assert.deepEqual(w.tasks, []);
    assert.deepEqual(w.formulas, [`{Referencia}="${REF}"`]);
  } finally { w.restore(); }
});

test("handler: a seminar gift is looked up by its own reference", async () => {
  const w = world([SEM_FIELDS]);
  try {
    assert.equal(await w.say(BUYER, SEM_SAVE), true);
    assert.deepEqual(w.formulas, [`{Referencia}="${SEM}"`]);
    assert.ok(w.sent[1]!.endsWith(`${SEM_OPEN}?c=SEMN-2345-WXYZ`));
    assert.deepEqual(w.tasks, []);
  } finally { w.restore(); }
});

test("handler: a recipient is confirmed; tapping again does not open a second task", async () => {
  const w = world([ACTIVE]);
  try {
    await w.say(FRIEND, GOT_ES);
    await w.say(FRIEND, GOT_ES);
    assert.equal(w.sent.length, 2);
    assert.match(w.sent[0]!, /Felicidades/);
    assert.equal(w.tasks.length, 1);
    assert.match(w.tasks[0]!, /<!here>.*Regalo activado/s);
    const h = w.raw.prepare("SELECT value FROM kv WHERE key = ?").get(`handoff:${FRIEND}`);
    assert.ok(h);
  } finally { w.restore(); }
});

test("handler: Airtable down ⇒ the person gets an answer and the team a task", async () => {
  const w = world([], 500);
  try {
    await w.say(BUYER, SAVE_ES);
    assert.match(w.sent[0]!, /Alguien del equipo te escribe/);
    assert.match(w.tasks[0]!, /no pude leer Airtable/);
  } finally { w.restore(); }
});

test("handler: a lost link is found by the number alone", async () => {
  const w = world([FIELDS]);
  try {
    await w.say(BUYER, "Perdí el enlace de mi regalo");
    assert.match(w.formulas[0]!, /WhatsApp comprador.*5511112222/);
    assert.match(w.sent[1]!, /ABCD-2345-WXYZ/);
  } finally { w.restore(); }
});

test("handler: a lost-link text from a number that bought nothing, or the switch off ⇒ not handled", async () => {
  const w = world([]);
  try {
    assert.equal(await w.say(STRANGER, "Perdí el enlace de mi regalo"), false);
    w.raw.prepare("INSERT INTO kv(key, value) VALUES('gift_whatsapp', '0')").run();
    assert.equal(await w.say(BUYER, SAVE_ES), false);
    assert.deepEqual(w.sent, []);
  } finally { w.restore(); }
});
