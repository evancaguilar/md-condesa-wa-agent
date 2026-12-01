// Work package D (2026-12-01): dated overlay notes, promo eligibility decided
// by code, the attended-not-enrolled lead stage, and the ad-without-campaign
// owner note. Neutral fixtures only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Contact, ConvoContext, Env, KbSection, StoredMessage } from "../src/types.js";
import {
  applyMetaInput,
  decorateSections,
  encodeMetaMap,
  expiryLabel,
  isExpired,
  isStale,
  isValidYmd,
  KB_META_KEY,
  liveSections,
  parseMetaMap,
  planExpirySweep,
  PROMO_AUDIENCES,
  sweepDue,
  type MetaMap,
} from "../src/services/kb-meta-core.js";
import { loadLiveOverlay, readKbMeta, runKbExpirySweep, setSectionMeta } from "../src/services/kb-meta.js";
import {
  mentionsPromo,
  offerContextLines,
  promoLine,
  promoVerdict,
  type LeadStage,
  type OfferContext,
} from "../src/services/promo-eligibility.js";
import { decideLeadStage, livePromos, loadLeadStage, loadOfferContext } from "../src/services/lead-stage.js";
import { campaignMissKey, campaignMissNote, noteCampaignMiss } from "../src/services/campaign-miss.js";
import { buildContextBlock, offerLines } from "../src/brain/prompt.js";
import { encodeChainNote } from "../src/cron/post-trial.js";

const PHONE = "5215500000001";

// ---- helpers ------------------------------------------------------------------

function sqliteDb(): { raw: DatabaseSync; db: D1Database; queries: string[] } {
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
  const queries: string[] = [];
  const make = (sql: string): D1PreparedStatement => {
    queries.push(sql);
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
        return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      async all<T>() {
        return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} };
      },
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return { raw, db: { prepare: make } as unknown as D1Database, queries };
}

function addSection(raw: DatabaseSync, title: string, content: string, enabled = 1, updatedAt = 0): number {
  const r = raw
    .prepare(`INSERT INTO kb_sections(title, content, sort, enabled, created_at, updated_at) VALUES(?, ?, 100, ?, 0, ?)`)
    .run(title, content, enabled, updatedAt);
  return Number(r.lastInsertRowid);
}

function section(over: Partial<KbSection> = {}): KbSection {
  return { id: 1, title: "T", content: "C", sort: 100, enabled: 1, created_at: 0, updated_at: 0, ...over };
}

const NOV30_LAST = cdmxToEpoch(2026, 11, 30, 23, 59, 59);
const DEC1_START = cdmxToEpoch(2026, 12, 1, 0, 0, 0);

// ---- expiry maths ---------------------------------------------------------------

test("isExpired: the end day is live through 23:59:59 CDMX, expired from 00:00 next day", () => {
  assert.equal(isExpired("2026-11-30", NOV30_LAST), false);
  assert.equal(isExpired("2026-11-30", DEC1_START), true);
  assert.equal(isExpired("2026-11-30", DEC1_START - 1), false);
  // 21:00 CDMX on the 30th is already Dec 1 in UTC: still live (CDMX day counts).
  assert.equal(isExpired("2026-11-30", Date.UTC(2026, 11, 1, 3, 0, 0) / 1000), false);
  // 06:00 UTC Dec 1 = 00:00 CDMX Dec 1.
  assert.equal(isExpired("2026-11-30", Date.UTC(2026, 11, 1, 6, 0, 0) / 1000), true);
  assert.equal(isExpired(null, DEC1_START), false);
  assert.equal(isExpired("garbage", DEC1_START), false);
});

test("isValidYmd rejects impossible dates and other shapes", () => {
  assert.equal(isValidYmd("2026-11-30"), true);
  assert.equal(isValidYmd("2026-02-30"), false);
  assert.equal(isValidYmd("2026-13-01"), false);
  assert.equal(isValidYmd("30/11/2026"), false);
  assert.equal(isValidYmd(20261130), false);
});

test("expiryLabel / isStale", () => {
  assert.equal(expiryLabel("2026-11-30", NOV30_LAST), "vence 30 nov");
  assert.equal(expiryLabel("2026-11-30", DEC1_START), "venció 30 nov");
  assert.equal(expiryLabel(null, DEC1_START), null);
  const now = DEC1_START;
  assert.equal(isStale({ enabled: 1, updated_at: now - 46 * 86400 }, now), true);
  assert.equal(isStale({ enabled: 1, updated_at: now - 44 * 86400 }, now), false);
  assert.equal(isStale({ enabled: 0, updated_at: 0 }, now), false);
});

test("meta map parse/encode tolerates garbage and drops empty entries", () => {
  assert.deepEqual(parseMetaMap(null), {});
  assert.deepEqual(parseMetaMap("not json"), {});
  assert.deepEqual(parseMetaMap("[1,2]"), {});
  const m = parseMetaMap(JSON.stringify({ "3": { endsOn: "2026-11-30", promo: "attended" }, "4": { promo: "bogus" }, x: { endsOn: "2026-11-30" } }));
  assert.deepEqual(m, { "3": { endsOn: "2026-11-30", promo: "attended" } });
  assert.deepEqual(JSON.parse(encodeMetaMap({ "1": {}, "2": { promo: "all", swept: 5 } })), { "2": { promo: "all" } });
});

test("liveSections drops expired sections even while still enabled", () => {
  const meta: MetaMap = { "2": { endsOn: "2026-11-30" } };
  const s = [section({ id: 1 }), section({ id: 2 })];
  assert.deepEqual(liveSections(s, meta, NOV30_LAST).map((x) => x.id), [1, 2]);
  assert.deepEqual(liveSections(s, meta, DEC1_START).map((x) => x.id), [1]);
});

test("decorateSections adds endsOn / promo / expired / label / stale", () => {
  const [d] = decorateSections([section({ id: 7, updated_at: 0 })], { "7": { endsOn: "2026-11-30", promo: "team" } }, DEC1_START);
  assert.equal(d!.endsOn, "2026-11-30");
  assert.equal(d!.promo, "team");
  assert.equal(d!.expired, true);
  assert.equal(d!.expiryLabel, "venció 30 nov");
  assert.equal(d!.stale, true);
});

test("overlay loader skips an expired section before any sweep ran", async () => {
  const { raw, db } = sqliteDb();
  addSection(raw, "Siempre", "nota permanente");
  const bf = addSection(raw, "Promo temporal", "texto de la promo");
  await setSectionMeta(db, bf, { endsOn: "2026-11-30" });
  const before = await loadLiveOverlay(db, NOV30_LAST);
  assert.ok(before.includes("## Promo temporal"));
  const after = await loadLiveOverlay(db, DEC1_START);
  assert.ok(after.includes("## Siempre"));
  assert.ok(!after.includes("Promo temporal"));
  // Still enabled in D1 — the loader alone kept it out.
  assert.equal((raw.prepare(`SELECT enabled FROM kb_sections WHERE id = ?`).get(bf) as { enabled: number }).enabled, 1);
});

// ---- sweep -----------------------------------------------------------------------

test("planExpirySweep: disable enabled, mark disabled, drop deleted, skip swept/undue", () => {
  const meta: MetaMap = {
    "1": { endsOn: "2026-11-30" },
    "2": { endsOn: "2026-11-30" },
    "3": { endsOn: "2026-11-30" },
    "4": { endsOn: "2026-11-30", swept: 1 },
    "5": { endsOn: "2026-12-05" },
    "6": { promo: "all" },
  };
  const rows = new Map([
    [1, { enabled: 1 }],
    [2, { enabled: 0 }],
    [4, { enabled: 0 }],
    [5, { enabled: 1 }],
    [6, { enabled: 1 }],
  ]);
  assert.deepEqual(planExpirySweep(meta, rows, DEC1_START), { disable: [1], markOnly: [2], drop: ["3"] });
  assert.equal(sweepDue(meta, DEC1_START), true);
  assert.equal(sweepDue({ "5": { endsOn: "2026-12-05" } }, DEC1_START), false);
});

test("runKbExpirySweep: switches off once, records a revision, posts ONE owner note; idempotent", async () => {
  const { raw, db, queries } = sqliteDb();
  const env = { DB: db } as unknown as Env;
  const id = addSection(raw, "Black Friday", "texto de la promo");
  const keep = addSection(raw, "Permanente", "otra nota");
  await setSectionMeta(db, id, { endsOn: "2026-11-30", promo: "attended" });
  const alerts: string[] = [];
  const deps = {
    postNote: async () => {},
    postAlert: async (t: string) => {
      alerts.push(t);
    },
  };

  // Not due yet: the tick reads the kv map only.
  queries.length = 0;
  assert.equal(await runKbExpirySweep(env, deps, NOV30_LAST), 0);
  assert.ok(queries.every((q) => !/kb_sections/.test(q)), "no kb_sections read before the date");

  assert.equal(await runKbExpirySweep(env, deps, DEC1_START), 1);
  const row = raw.prepare(`SELECT enabled, content FROM kb_sections WHERE id = ?`).get(id) as { enabled: number; content: string };
  assert.equal(row.enabled, 0);
  assert.equal(row.content, "texto de la promo", "text untouched");
  assert.equal((raw.prepare(`SELECT enabled FROM kb_sections WHERE id = ?`).get(keep) as { enabled: number }).enabled, 1);
  const revs = raw.prepare(`SELECT action, section_id, content, prev_content FROM kb_revisions`).all() as Array<Record<string, unknown>>;
  assert.equal(revs.length, 1);
  assert.equal(revs[0]!.action, "update");
  assert.equal(revs[0]!.content, revs[0]!.prev_content);
  assert.deepEqual(alerts, ["Nota del KB desactivada por fecha: «Black Friday»"]);

  // Second and third runs: nothing.
  assert.equal(await runKbExpirySweep(env, deps, DEC1_START + 300), 0);
  assert.equal(await runKbExpirySweep(env, deps, DEC1_START + 86400), 0);
  assert.equal(alerts.length, 1);
  assert.equal((raw.prepare(`SELECT COUNT(*) AS n FROM kb_revisions`).get() as { n: number }).n, 1);
  // Promo audience survives the sweep (the panel still shows it).
  assert.equal((await readKbMeta(db))[String(id)]?.promo, "attended");
});

test("runKbExpirySweep: a section switched off by hand is only marked (no note); a deleted one is dropped", async () => {
  const { raw, db } = sqliteDb();
  const env = { DB: db } as unknown as Env;
  const off = addSection(raw, "Ya apagada", "x", 0);
  await setSectionMeta(db, off, { endsOn: "2026-11-30" });
  await setSectionMeta(db, 99, { endsOn: "2026-11-30" });
  const alerts: string[] = [];
  const deps = { postNote: async () => {}, postAlert: async (t: string) => void alerts.push(t) };
  assert.equal(await runKbExpirySweep(env, deps, DEC1_START), 0);
  assert.deepEqual(alerts, []);
  const meta = await readKbMeta(db);
  assert.ok(meta[String(off)]?.swept);
  assert.equal(meta["99"], undefined);
  assert.equal((raw.prepare(`SELECT COUNT(*) AS n FROM kb_revisions`).get() as { n: number }).n, 0);
});

// ---- API validation -------------------------------------------------------------

test("applyMetaInput: validates end date and promo audience", () => {
  const o = { nowSec: NOV30_LAST, enabling: false };
  assert.deepEqual(applyMetaInput(undefined, { endsOn: "2026-11-30", promo: "attended" }, o), {
    ok: true,
    meta: { endsOn: "2026-11-30", promo: "attended" },
  });
  assert.deepEqual(applyMetaInput(undefined, { endsOn: "30-11-2026" }, o), { ok: false, error: "bad_ends_on" });
  assert.deepEqual(applyMetaInput(undefined, { endsOn: "2026-11-29" }, o), { ok: false, error: "ends_on_past" });
  assert.deepEqual(applyMetaInput(undefined, { promo: "vip" }, o), { ok: false, error: "bad_promo" });
  assert.deepEqual(applyMetaInput(undefined, { promo: 3 }, o), { ok: false, error: "bad_promo" });
  // undefined = unchanged; null / "" = clear.
  const prev = { endsOn: "2026-12-05", promo: "all" as const };
  assert.deepEqual(applyMetaInput(prev, {}, o), { ok: true, meta: prev });
  assert.deepEqual(applyMetaInput(prev, { endsOn: null, promo: "" }, o), { ok: true, meta: {} });
  // A new date resets the sweep mark.
  const swept = { endsOn: "2026-11-30", swept: 1 };
  assert.deepEqual(applyMetaInput(swept, { endsOn: "2026-12-24" }, { nowSec: DEC1_START, enabling: true }), {
    ok: true,
    meta: { endsOn: "2026-12-24" },
  });
});

test("applyMetaInput: switching ON a lapsed section is refused until the date changes", () => {
  const lapsed = { endsOn: "2026-11-30", swept: 1 };
  assert.deepEqual(applyMetaInput(lapsed, {}, { nowSec: DEC1_START, enabling: true }), { ok: false, error: "ends_on_past" });
  assert.equal(applyMetaInput(lapsed, { endsOn: null }, { nowSec: DEC1_START, enabling: true }).ok, true);
  // Editing the text of a lapsed (off) section is fine.
  assert.equal(applyMetaInput(lapsed, {}, { nowSec: DEC1_START, enabling: false }).ok, true);
});

// ---- eligibility -------------------------------------------------------------------

test("promoVerdict: every audience × every lead stage", () => {
  const stages: LeadStage[] = ["new", "attended", "student"];
  const expected: Record<string, Record<LeadStage, string>> = {
    all: { new: "offer", attended: "offer", student: "offer" },
    attended: { new: "withhold", attended: "offer", student: "withhold" },
    new: { new: "offer", attended: "withhold", student: "withhold" },
    team: { new: "handoff", attended: "handoff", student: "handoff" },
  };
  assert.deepEqual([...PROMO_AUDIENCES].sort(), Object.keys(expected).sort());
  for (const a of PROMO_AUDIENCES) for (const s of stages) assert.equal(promoVerdict(a, s), expected[a]![s], `${a}×${s}`);
});

test("mentionsPromo: promo words with and without accents; plain questions do not", () => {
  for (const t of ["¿Qué promociones tienen ahora?", "vi la PROMO", "hay descuento?", "la oferta del anuncio", "Black Friday!!", "blackfriday", "buen fin", "any discounts?"]) {
    assert.equal(mentionsPromo(t), true, t);
  }
  for (const t of ["¿Qué horarios tienen?", "cuánto cuesta", "promover", "", null]) assert.equal(mentionsPromo(t), false, String(t));
});

function offer(over: Partial<OfferContext> = {}): OfferContext {
  return { stage: { stage: "new" }, promos: [], promoLines: true, stageLine: true, ...over };
}
const BF = { id: 9, title: "Black Friday", audience: "attended" as const };

test("offerContextLines: nothing when no live promo, no mention, not attended", () => {
  assert.deepEqual(offerContextLines(offer(), { leadText: "¿qué horarios tienen?", adText: "Clases de jiu jitsu" }), []);
  assert.deepEqual(offerContextLines(undefined, { leadText: "promo", adText: "" }), []);
});

test("offerContextLines: a new lead does NOT qualify for an attended-only promo; asking about promos hands off", () => {
  const lines = offerContextLines(offer({ promos: [BF] }), { leadText: "¿Qué promociones tienen ahora?", adText: "" });
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /promo «Black Friday»: este lead NO califica/);
  assert.match(lines[0]!, /no la ofrezcas/);
  assert.match(lines[1]!, /NUNCA digas que no hay promociones/);
  assert.match(lines[1]!, /escalate_to_human/);
});

test("offerContextLines: an attended lead qualifies — no 'never say no promos' line", () => {
  const lines = offerContextLines(offer({ stage: { stage: "attended", trialDate: "2026-11-21" }, promos: [BF] }), {
    leadText: "¿Qué promociones tienen?",
    adText: "",
  });
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /YA vino a su clase de prueba el 21 de noviembre/);
  assert.match(lines[0]!, /NO le ofrezcas otra clase de prueba gratis/);
  assert.match(lines[1]!, /SÍ califica — puedes ofrecerla/);
});

test("offerContextLines: an ad that talks about Black Friday with no live promo → never say there are none", () => {
  const lines = offerContextLines(offer(), { leadText: "Hola, info", adText: "Black Friday: tu primer mes" });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /el anuncio que tocó el lead habla de una promoción/);
});

test("offerContextLines: promo question on an ordinary day (no promo loaded, no promo ad) → no denial, no hand-off by default", () => {
  const lines = offerContextLines(offer(), { leadText: "¿Tienen alguna promoción?", adText: "Clases de Muay Thai en la Condesa" });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /no afirmes que no hay promociones/);
  assert.match(lines[0]!, /sigue agendando/);
  assert.ok(!/escalate_to_human/.test(lines[0]!));
  // The same question from a promo ad is a hand-off.
  const fromAd = offerContextLines(offer(), { leadText: "¿Qué promociones tienen ahora?", adText: "Black Friday: tu primer mes" });
  assert.equal(fromAd.length, 1);
  assert.match(fromAd[0]!, /escalate_to_human/);
});

test("offerContextLines: team-handled promo → handoff line; switches silence their lines", () => {
  const team = { id: 3, title: "Promo [especial]", audience: "team" as const };
  assert.match(promoLine(team, "new"), /promo «Promo especial»: sus términos los maneja el equipo/);
  const off = offerContextLines(offer({ promos: [team], promoLines: false }), { leadText: "promo?", adText: "" });
  assert.deepEqual(off, []);
  const att = offerContextLines(offer({ stage: { stage: "attended" }, stageLine: false }), { leadText: "hola", adText: "" });
  assert.deepEqual(att, []);
});

test("offerContextLines: attended line mentions an already booked second visit", () => {
  const [l] = offerContextLines(offer({ stage: { stage: "attended" } }), { leadText: "", adText: "", hasBooking: true });
  assert.match(l!, /ya tiene una agendada: respétala/);
  assert.ok(!/ el \d/.test(l!.split("prueba")[1]!.slice(0, 4)), "no date when unknown");
});

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE, name: null, lang: "es", status: "lead", qualification: null, human_override_until: null,
    last_inbound_at: null, campaign_id: null, ad_ref: null, airtable_lead_id: null, created_at: 0, updated_at: 0, ...over,
  };
}
function msg(direction: "in" | "out", body: string): StoredMessage {
  return { wamid: `w${Math.random()}`, phone: PHONE, direction, body, ts: 0, meta: null } as StoredMessage;
}
function ctx(over: Partial<ConvoContext> = {}): ConvoContext {
  return {
    phone: PHONE, contact: contact(), history: [], nowCdmx: "2026-11-28T12:00:00-06:00", weekday: "sábado",
    windowOpen: true, trainingWheels: true, ...over,
  };
}

test("buildContextBlock carries the offer lines only when there is something to say", () => {
  const none = buildContextBlock(ctx({ history: [msg("in", "hola")], offer: offer() }));
  assert.ok(!none.includes("promo «"));
  assert.ok(!none.includes("YA vino"));
  const withPromo = buildContextBlock(
    ctx({ history: [msg("out", "¡Hola!"), msg("in", "¿Qué promociones tienen ahora?")], offer: offer({ promos: [BF] }) }),
  );
  assert.ok(withPromo.includes("promo «Black Friday»: este lead NO califica"));
  assert.ok(withPromo.includes("NUNCA digas que no hay promociones"));
  // Only the latest inbound run counts as "the lead asks": an old question does not.
  const old = offerLines(ctx({ history: [msg("in", "¿hay promo?"), msg("out", "…"), msg("in", "gracias")], offer: offer() }));
  assert.deepEqual(old, []);
  // The ad text counts.
  const ad = offerLines(ctx({ history: [msg("in", "info")], adRef: { headline: "Black Friday", body: null, sourceId: "1" }, offer: offer() }));
  assert.equal(ad.length, 1);
});

// ---- lead stage --------------------------------------------------------------------

test("decideLeadStage: student / no chain / attended with date / corrected to no-show / enrolled marker", () => {
  const row = (d: string) => ({ airtable_record_id: `pt:${d}`, note: "rec:recA;trial:1" });
  assert.deepEqual(decideLeadStage("student", [row("2026-11-21")], null), { stage: "student" });
  assert.deepEqual(decideLeadStage("lead", [], null), { stage: "new" });
  assert.deepEqual(decideLeadStage("lead", [row("2026-11-14"), row("2026-11-21")], "attended"), {
    stage: "attended",
    trialDate: "2026-11-21",
  });
  assert.deepEqual(decideLeadStage("lead", [row("2026-11-21")], "attended+lost"), { stage: "attended", trialDate: "2026-11-21" });
  assert.deepEqual(decideLeadStage("lead", [row("2026-11-21")], "no_show"), { stage: "new" });
  assert.deepEqual(decideLeadStage("lead", [row("2026-11-21")], "enrolled"), { stage: "student" });
  assert.deepEqual(decideLeadStage("lead", [row("2026-11-21")], null), { stage: "attended", trialDate: "2026-11-21" });
});

test("loadLeadStage reads the post-trial chain rows (any status) and the result marker", async () => {
  const { raw, db } = sqliteDb();
  const trial = cdmxToEpoch(2026, 11, 21, 10, 0, 0);
  assert.deepEqual(await loadLeadStage(db, { phone: PHONE, status: "lead" }), { stage: "new" });
  raw
    .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at) VALUES(?, ?, ?, ?, ?, ?, 0)`)
    .run(PHONE, "post_trial_d0", trial + 3600 * 8, "sent", "pt:2026-11-21", encodeChainNote({ rec: "recA", trial }));
  raw
    .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at) VALUES(?, ?, ?, ?, ?, ?, 0)`)
    .run(PHONE, "post_trial_card", trial + 3600 * 3, "sent", "pt:2026-11-21", JSON.stringify({ name: "Lead A" }));
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?)`).run("resultado:recA", "attended");
  assert.deepEqual(await loadLeadStage(db, { phone: PHONE, status: "lead" }), { stage: "attended", trialDate: "2026-11-21" });
  // Another phone sees nothing.
  assert.deepEqual(await loadLeadStage(db, { phone: "5215500000002", status: "lead" }), { stage: "new" });
  // Staff corrected the record to "No asistió".
  raw.prepare(`UPDATE kv SET value = 'no_show' WHERE key = 'resultado:recA'`).run();
  assert.deepEqual(await loadLeadStage(db, { phone: PHONE, status: "lead" }), { stage: "new" });
  assert.deepEqual(await loadLeadStage(db, { phone: PHONE, status: "student" }), { stage: "student" });
});

test("livePromos: enabled, promo-marked, unexpired only", () => {
  const meta = JSON.stringify({
    "1": { promo: "attended", endsOn: "2026-11-30" },
    "2": { promo: "all" },
    "3": { endsOn: "2026-12-31" },
    "4": { promo: "new" },
  });
  const sections = [
    { id: 1, title: "BF", enabled: 1 },
    { id: 2, title: "Todos", enabled: 1 },
    { id: 3, title: "Aviso", enabled: 1 },
    { id: 4, title: "Apagada", enabled: 0 },
  ];
  assert.deepEqual(livePromos(sections, meta, NOV30_LAST).map((p) => p.id), [1, 2]);
  assert.deepEqual(livePromos(sections, meta, DEC1_START).map((p) => p.id), [2]);
});

test("loadOfferContext: reads switches + meta; kb_sections only when a promo exists", async () => {
  const { raw, db, queries } = sqliteDb();
  queries.length = 0;
  const plain = await loadOfferContext(db, { phone: PHONE, status: "lead" }, NOV30_LAST);
  assert.deepEqual(plain, { stage: { stage: "new" }, promos: [], promoLines: true, stageLine: true });
  assert.ok(queries.every((q) => !/kb_sections/.test(q)));

  const id = addSection(raw, "Black Friday", "texto");
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?)`).run(KB_META_KEY, JSON.stringify({ [id]: { promo: "attended", endsOn: "2026-11-30" } }));
  const live = await loadOfferContext(db, { phone: PHONE, status: "lead" }, NOV30_LAST);
  assert.deepEqual(live?.promos, [{ id, title: "Black Friday", audience: "attended" }]);
  const lapsed = await loadOfferContext(db, { phone: PHONE, status: "lead" }, DEC1_START);
  assert.deepEqual(lapsed?.promos, []);

  raw.prepare(`INSERT INTO kv(key, value) VALUES('ctx_promo_lines', '0')`).run();
  const off = await loadOfferContext(db, { phone: PHONE, status: "lead" }, NOV30_LAST);
  assert.equal(off?.promoLines, false);
  assert.deepEqual(off?.promos, []);
});

// ---- ad with no campaign ------------------------------------------------------------

test("campaignMissKey / note", () => {
  assert.equal(campaignMissKey({ sourceId: "120000000000001" }), "campaign_miss:120000000000001");
  assert.equal(campaignMissKey({ headline: "  Black  Friday " }), "campaign_miss:h:black friday");
  assert.equal(campaignMissKey({}), null);
  const n = campaignMissNote({ sourceId: "120000000000001", headline: "Black Friday en MD" });
  assert.match(n, /«Black Friday en MD»/);
  assert.match(n, /pitch genérico/);
  assert.ok(!n.includes("<!here>"));
});

test("noteCampaignMiss: once per ad per CDMX day; another ad or the next day notes again; switch off", async () => {
  const { raw, db } = sqliteDb();
  const alerts: string[] = [];
  const slack = { postNote: async () => {}, postAlert: async (t: string) => void alerts.push(t) };
  const adA = { sourceId: "120000000000001", headline: "Anuncio A" };
  const adB = { sourceId: "120000000000002", headline: "Anuncio B" };
  const morning = cdmxToEpoch(2026, 11, 28, 9, 0, 0);
  assert.equal(await noteCampaignMiss(db, slack, adA, morning), true);
  assert.equal(await noteCampaignMiss(db, slack, adA, morning + 3600), false);
  assert.equal(await noteCampaignMiss(db, slack, adA, cdmxToEpoch(2026, 11, 28, 23, 59, 0)), false);
  assert.equal(await noteCampaignMiss(db, slack, adB, morning), true);
  assert.equal(await noteCampaignMiss(db, slack, adA, cdmxToEpoch(2026, 11, 29, 0, 1, 0)), true);
  assert.equal(alerts.length, 3);
  raw.prepare(`INSERT INTO kv(key, value) VALUES('campaign_miss_alert', '0')`).run();
  assert.equal(await noteCampaignMiss(db, slack, adB, cdmxToEpoch(2026, 11, 30, 9, 0, 0)), false);
  assert.equal(alerts.length, 3);
  // Falls back to an ops_log warn note when no postAlert is wired.
  raw.prepare(`DELETE FROM kv WHERE key = 'campaign_miss_alert'`).run();
  const notes: Array<{ t: string; level?: string }> = [];
  await noteCampaignMiss(db, { postNote: async (t, o) => void notes.push({ t, level: o?.level }) }, adB, cdmxToEpoch(2026, 12, 1, 9, 0, 0));
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.level, "warn");
});
