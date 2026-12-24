// Evan's approved recommendations, 2026-12-21: ad welcomes with address + zone
// + range, voice-note list, sign-up link after the class, day-2 / day-7
// rewrite and their Meta templates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import type { Env } from "../src/types.js";
import type { AgendaRow } from "../src/services/agenda-core.js";
import type { AirtableRecord } from "../src/services/airtable.js";
import { leadsMap } from "../src/services/airtable.js";
import { CLIENT } from "../src/client.gen.js";
import { WELCOME_UPDATES, applyCampaignWelcomes, welcomeBackupKey } from "../src/cron/campaign-welcomes.js";
import { VOICE_NOTE_SWITCH, runUnconfirmedList, voiceNoteDue } from "../src/cron/unconfirmed-list.js";
import { sameDayReminderAt } from "../src/cron/followups.js";
import { showRateTemplateInputs } from "../src/cron/template-seed-show-rate.js";
import { OPT_OUT_BUTTON_LABELS } from "../src/pipeline/promo-button.js";
import { reminderReplyVerdict } from "../src/pipeline/reminder-reply.js";
import { normalizeText } from "../src/pipeline/campaigns.js";
import { namesStreet, personalizeConfirmation } from "../src/services/cuestionario-core.js";
import { offerContextLines } from "../src/services/promo-eligibility.js";
import { priceAlreadyGivenLine } from "../src/brain/prompt.js";
import { trialConfirmedKey } from "../src/services/trial-confirm.js";
import { firstTimeQrCaption, trialQrReconfirmCaption } from "../src/services/trial-qr-core.js";
import { cdmxToEpoch } from "../src/cron/time.js";

const RANGE = /\$1,996 a \$2,996 cada 4 semanas/;

function openDb(): { raw: DatabaseSync; env: Env } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync("src/db/schema.sql", "utf8"));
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
  return { raw, env: { DB: { prepare: make } as unknown as D1Database } as Env };
}

test("welcomes: every new text has the street, the free class and the zone question; only adult classes carry the KB's range", () => {
  const intake = readFileSync("clients/md-condesa/intake.md", "utf8");
  assert.match(intake, RANGE, "the range is the KB's own sentence");
  for (const u of WELCOME_UPDATES) {
    assert.ok(namesStreet(u.now), u.name); // location-check then never repeats the address
    assert.match(u.now, /gratis/i, u.name);
    assert.match(u.now, /queda bien la zona\?$/, u.name);
    const adult = /muay thai \(anuncios|fw box|fw mma|fw mañanas/.test(u.name);
    assert.equal(RANGE.test(u.now), adult, u.name);
    assert.ok(u.now.length < 600, u.name);
  }
});

test("welcomes: replaces only a text nobody edited, keeps a backup, runs once", async () => {
  const { raw, env } = openDb();
  const [a, b] = WELCOME_UPDATES;
  const ins = raw.prepare(
    `INSERT INTO campaigns(name, trigger_phrase, trigger_norm, info, first_reply, status, created_at, updated_at) VALUES(?, ?, ?, '', ?, 'active', 1, 1)`,
  );
  ins.run(a!.name, "uno", "uno", a!.was.replace(/\n/g, "\r\n"));
  ins.run(b!.name, "dos", "dos", "Texto que Evan escribió");
  const notes: string[] = [];
  const deps = { postNote: async (t: string) => void notes.push(t) };
  assert.deepEqual(await applyCampaignWelcomes(env, deps, [a!, b!]), [a!.name]);
  const rows = raw.prepare(`SELECT id, first_reply FROM campaigns ORDER BY id`).all() as { id: number; first_reply: string }[];
  assert.equal(rows[0]!.first_reply, a!.now);
  assert.equal(rows[1]!.first_reply, "Texto que Evan escribió");
  const backup = raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(welcomeBackupKey(rows[0]!.id)) as { value: string };
  assert.equal(backup.value.replace(/\r/g, ""), a!.was);
  assert.equal(notes.length, 1);
  assert.ok(notes[0]!.includes(b!.name));
  assert.equal(await applyCampaignWelcomes(env, deps, [a!, b!]), null);
});

test("price: a lead who read the range in the welcome is not dodged at the first ask", () => {
  const welcome = { direction: "out_bot" as const, body: WELCOME_UPDATES.find((u) => RANGE.test(u.now))!.now };
  const ask = { direction: "in" as const, body: "¿Cuánto cuesta la mensualidad?" };
  assert.match(priceAlreadyGivenLine({ history: [welcome, ask] as never }) ?? "", /ya le dimos el rango/);
  assert.equal(priceAlreadyGivenLine({ history: [ask] as never }), null);
  assert.equal(priceAlreadyGivenLine({ history: [welcome, { direction: "in", body: "Sí me queda bien" }] as never }), null);
});

test("attended lead: the turn names the sign-up page and never promises a free inscription", () => {
  const [line] = offerContextLines(
    { stage: { stage: "attended", trialDate: "2026-12-21" }, promos: [], promoLines: false, stageLine: true },
    { leadText: "me encantó", adText: "" },
  );
  assert.ok(line!.includes(CLIENT.links.enrol!));
  assert.match(line!, /no le prometas cuánto será ni le digas que es gratis/);
  assert.ok(!line!.includes("buy.stripe.com"));
});

const base = (over: Partial<AgendaRow> = {}): AgendaRow =>
  ({ recordId: "recA", phone: "5215500000001", programa: "Adultos", childName: null, lost: false, enrolled: false, resultClass: null, trialEpoch: null, ...over }) as AgendaRow;

test("voice note: due from 4 h to 45 min before class; morning classes the evening before; adults only", () => {
  const seven = cdmxToEpoch(2026, 12, 22, 19, 0, 0);
  const row = base({ trialEpoch: seven });
  assert.equal(voiceNoteDue(row, seven - 5 * 3600), false);
  assert.equal(voiceNoteDue(row, seven - 4 * 3600), true);
  assert.equal(voiceNoteDue(row, seven - 40 * 60), false);
  const early = base({ trialEpoch: cdmxToEpoch(2026, 12, 23, 7, 0, 0) });
  assert.equal(voiceNoteDue(early, cdmxToEpoch(2026, 12, 22, 20, 0, 0)), false);
  assert.equal(voiceNoteDue(early, cdmxToEpoch(2026, 12, 22, 20, 15, 0)), true);
  assert.equal(voiceNoteDue(base({ trialEpoch: seven, programa: "Kids" }), seven - 3 * 3600), false);
  assert.equal(voiceNoteDue(base({ trialEpoch: seven, childName: "Leo" }), seven - 3 * 3600), false);
});

test("voice note sweep: a confirmed adult is posted once; unconfirmed, cancelled or already written by staff are not; switch off ⇒ nothing", async () => {
  const seven = cdmxToEpoch(2026, 12, 22, 19, 0, 0);
  const now = seven - 3 * 3600;
  const m = leadsMap();
  const rec = (id: string, n: number, name: string): AirtableRecord =>
    ({
      id,
      fields: { [m.phone]: `+52 55 0000 000${n}`, [m.name]: name, [m.trialDateTime]: new Date(seven * 1000).toISOString(), [m.audience]: "Adultos" },
    }) as never;
  const phone = (n: number): string => `521550000000${n}`;
  const setup = () => {
    const { raw, env } = openDb();
    const kv = (k: string, v: string): void => void raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?)`).run(k, v);
    kv("unconfirmed_list", "0");
    kv("reminder_coverage", "0");
    for (const n of [1, 2]) kv(trialConfirmedKey(phone(n)), JSON.stringify({ trial: seven, at: now - 3600, via: "button", rec: null }));
    raw
      .prepare(`INSERT INTO messages(phone, direction, body, ts) VALUES(?, 'out_human', 'nota de voz', ?)`)
      .run(phone(2), now - 600);
    return { raw, env, kv };
  };
  const tasks: string[] = [];
  const deps = {
    postTaskNote: async (t: string) => void tasks.push(t),
    sameDayAt: sameDayReminderAt,
    arm: async () => {},
    listTrials: async () => [rec("recA", 1, "Ana Prueba"), rec("recB", 2, "Beto Prueba"), rec("recC", 3, "Caro Prueba")],
  };
  const { env } = setup();
  assert.equal((await runUnconfirmedList(env, deps, now))?.voice, 1);
  assert.equal(tasks.length, 1);
  assert.match(tasks[0]!, /^🎙️ \*1 adulto ya confirmó/);
  assert.match(tasks[0]!, /\*Hoy 7:00 pm\*.*\*Ana\*/);
  assert.ok(!/Beto|Caro/.test(tasks[0]!));
  assert.equal((await runUnconfirmedList(env, deps, now + 16 * 60))?.voice, undefined);
  assert.equal(tasks.length, 1);
  const off = setup();
  off.kv(VOICE_NOTE_SWITCH, "0");
  assert.equal(await runUnconfirmedList(off.env, deps, now), null);
});

test("templates: names, limits, opt-out on every marketing one, and buttons the bot can read", () => {
  const all = showRateTemplateInputs();
  assert.equal(new Set(all.map((t) => t.name)).size, all.length);
  assert.equal(all.length, 2 + 6 * 3);
  for (const t of all) {
    const vars = [...t.body.matchAll(/\{\{(\d+)\}\}/g)].length;
    assert.equal(vars, t.bodyExamples?.length ?? 0, t.name);
    assert.ok(!/\{(who|kid|enrol|cta|link|day)\}/.test(t.body), `${t.name}: ${t.body}`);
    assert.ok(!/^\{\{|\}\}$/.test(t.body.trim()), t.name);
    assert.ok(t.body.length <= 1024 && (t.footer ?? "").length <= 60, t.name);
    const buttons = (t.buttons ?? []).map((b) => b.text);
    assert.ok(buttons.length <= 3 && buttons.every((b) => b.length <= 25), t.name);
    if (t.category === "MARKETING") assert.ok(buttons.some((b) => OPT_OUT_BUTTON_LABELS.has(normalizeText(b))), t.name);
    if (t.name.startsWith("post_trial_d3v2")) assert.match(t.body, /mdcondesa\.com\/inscripcion\//);
  }
  const now = 1_800_000_000;
  const read = (body: string) =>
    reminderReplyVerdict({ body, kind: "button", reminders: [{ kind: "reconfirm", due_at: now - 600 }], now, outboundSinceAsk: 1 }).reply;
  const [es, en] = all;
  assert.equal(read(es!.buttons![0]!.text), "confirm");
  assert.equal(read(es!.buttons![1]!.text), "reschedule");
  assert.equal(read(en!.buttons![0]!.text), "confirm");
  assert.equal(read(en!.buttons![1]!.text), "reschedule");
});

test("QR: a lead who never got the booking QR does not read «otra vez»", () => {
  const cap = trialQrReconfirmCaption("es", "Ana", CLIENT.copy);
  assert.match(cap!, /tu QR otra vez/);
  assert.doesNotMatch(firstTimeQrCaption(cap)!, /otra vez/);
  assert.match(firstTimeQrCaption(cap)!, /tu QR: enséñalo/);
  assert.doesNotMatch(firstTimeQrCaption(trialQrReconfirmCaption("en", "Ana", CLIENT.copy))!, /again/);
});

test("the booking confirmation with every extra still fits in the QR image's caption (1,024)", () => {
  const link = `https://mdcondesa.com/tu-primera-clase/?t=v1.${"a".repeat(76)}.${"b".repeat(22)}`;
  for (const [lang, text] of [
    ["es", "Listo Ana, ya tienes tu lugar! 🙌🔥 Te esperamos el miércoles 23 de diciembre a las 7:00 PM en MD Condesa para tu primera clase de Muay Thai. Aquí está todo lo que necesitas saber, y 3 minutos de preguntas para que tu coach te reciba sabiendo qué buscas y prepare tu clase 💪"],
    ["en", "All set Ana, you've got your spot! 🙌🔥 See you Wednesday, December 23 at 7:00 PM at MD Condesa for your first Muay Thai class. Here's everything you need to know, plus 3 minutes of questions so your coach knows what you're after 💪"],
  ] as const) {
    const full = personalizeConfirmation(text, link, lang, CLIENT.copy, { extras: true });
    const line = lang === "es" ? CLIENT.copy.trialQrLineEs! : CLIENT.copy.trialQrLineEn!;
    assert.ok(full.length + 2 + line.length <= 1024, `${lang}: ${full.length + 2 + line.length}`);
  }
});
