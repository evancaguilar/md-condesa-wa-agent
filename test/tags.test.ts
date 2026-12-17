// Contact tags (services/tags.ts + tags-db.ts): the pure rules between the bot
// and people, then storage and the chat-list filter against a real SQLite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  botTagPlan,
  cleanTag,
  isLevelTag,
  manualAdd,
  manualRemove,
  parseTagFilter,
  shownTags,
  tagKey,
  type TagRow,
} from "../src/services/tags.js";
import {
  carryInterestIntoTags,
  editTags,
  ensureTags,
  listTags,
  resetTagsMemoForTests,
  syncBotTags,
  tagsForPhone,
  tagsForPhones,
  TAGS_CARRY_KEY,
  TAGS_MIGRATION_KEY,
} from "../src/services/tags-db.js";
import { listConversations, tagFilterSql } from "../src/db/queries-admin.js";
import { INDEX_SQL } from "../src/db/indexes.js";

const row = (tag: string, source: "bot" | "manual" = "bot", removed = false): TagRow => ({
  key: tagKey(tag),
  tag,
  source,
  setBy: null,
  removed,
});

test("tagKey: accents and case do not make a second tag", () => {
  assert.equal(tagKey("Interés Alto"), "interes alto");
  assert.equal(tagKey("  interes   alto "), "interes alto");
  assert.equal(cleanTag('a, "b"\n c'), "a b c");
  assert.equal(cleanTag("x".repeat(80)).length, 40);
  assert.equal(cleanTag(7), "");
  assert.ok(isLevelTag("PAGÓ"));
  assert.ok(!isLevelTag("Curso de Invierno"));
});

test("bot: offer tag + level tag; bajo gets no level tag", () => {
  assert.deepEqual(botTagPlan([], "Curso de Invierno", "alto"), { add: ["Curso de Invierno", "Interés alto"], remove: [] });
  assert.deepEqual(botTagPlan([], "Curso de Invierno", "bajo"), { add: ["Curso de Invierno"], remove: [] });
});

test("bot: the level tag moves, one at a time, and comes off on a drop to bajo", () => {
  const have = [row("Curso de Invierno"), row("Interés medio")];
  assert.deepEqual(botTagPlan(have, "Curso de Invierno", "alto"), { add: ["Interés alto"], remove: ["interes medio"] });
  assert.deepEqual(botTagPlan(have, "Curso de Invierno", "bajo"), { add: [], remove: ["interes medio"] });
  assert.deepEqual(botTagPlan(have, "Curso de Invierno", "medio"), { add: [], remove: [] });
});

test("bot: a level a person set stays, except when they pay", () => {
  const have = [row("Curso de Invierno"), row("Interés alto", "manual")];
  assert.deepEqual(botTagPlan(have, "Curso de Invierno", "bajo"), { add: [], remove: [] });
  assert.deepEqual(botTagPlan(have, "Curso de Invierno", "pago"), { add: ["Pagó"], remove: ["interes alto"] });
});

test("bot: a tag a person took off is not put back (payment is)", () => {
  const have = [row("Curso de Invierno", "bot", true), row("Interés alto", "bot", true), row("Pagó", "bot", true)];
  assert.deepEqual(botTagPlan(have, "Curso de Invierno", "alto"), { add: [], remove: [] });
  assert.deepEqual(botTagPlan(have, "Curso de Invierno", "pago"), { add: ["Pagó"], remove: [] });
});

test("person: add replaces the other level tags; any free tag is allowed", () => {
  const have = [row("Interés medio"), row("VIP", "manual")];
  assert.deepEqual(manualAdd(have, "interes alto"), { ok: true, upsert: "interes alto", remove: ["interes medio"], tombstone: null });
  assert.deepEqual(manualAdd(have, "Papá de alumno"), { ok: true, upsert: "Papá de alumno", remove: [], tombstone: null });
  assert.deepEqual(manualAdd(have, " , "), { ok: false, error: "bad_tag" });
});

test("person: removing the bot's tag leaves a tombstone, their own is deleted", () => {
  const have = [row("Interés medio"), row("VIP", "manual")];
  assert.deepEqual(manualRemove(have, "Interés medio"), { ok: true, upsert: null, remove: [], tombstone: "interes medio" });
  assert.deepEqual(manualRemove(have, "vip"), { ok: true, upsert: null, remove: ["vip"], tombstone: null });
  assert.deepEqual(manualRemove(have, "otra"), { ok: true, upsert: null, remove: [], tombstone: null });
});

test("filter parsing and display order", () => {
  assert.deepEqual(parseTagFilter("Interés alto, curso de invierno,,INTERES ALTO"), ["interes alto", "curso de invierno"]);
  assert.deepEqual(parseTagFilter(null), []);
  assert.equal(parseTagFilter("a,b,c,d,e,f,g,h").length, 6);
  assert.deepEqual(shownTags([row("VIP", "manual"), row("Curso"), row("Interés alto"), row("Fuera", "bot", true)]), ["Interés alto", "Curso", "VIP"]);
});

test("tagFilterSql numbers its binds after the ones already used", () => {
  const all = tagFilterSql({ keys: ["a", "b"] }, 4);
  assert.match(all.sql, /\?5, \?6/);
  assert.match(all.sql, /COUNT\(\*\) = \?7/);
  assert.deepEqual(all.binds, ["a", "b", 2]);
  const like = tagFilterSql({ like: "alto" }, 2);
  assert.match(like.sql, /LIKE \?3/);
  assert.deepEqual(like.binds, ["%alto%"]);
});

// ---- storage, against the real schema ----

function openDb(opts: { tagsTable: boolean }): { raw: DatabaseSync; db: D1Database } {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  for (const stmt of text.split(";").map((s) => s.trim()).filter(Boolean)) {
    if (!opts.tagsTable && /contact_tags/.test(stmt)) continue;
    raw.exec(stmt);
  }
  for (const sql of INDEX_SQL) raw.exec(sql);
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
      sql,
      get binds() {
        return binds;
      },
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
  const db = { prepare: make } as unknown as D1Database;
  return { raw, db };
}

const A = "5215550000001";
const B = "5215550000002";
const C = "5215550000003";

function seedChats(raw: DatabaseSync): void {
  const contact = raw.prepare(
    `INSERT INTO contacts(phone, name, status, campaign_id, created_at, updated_at) VALUES(?1, ?2, 'lead', NULL, ?3, ?3)`,
  );
  contact.run(A, "Ana", 100);
  contact.run(B, "Beto", 200);
  contact.run(C, "Carla", 300);
  const msg = raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts, meta) VALUES(?1, ?2, 'in', ?3, ?4, NULL)`);
  msg.run("a1", A, "hola", 1000);
  msg.run("b1", B, "hola", 2000);
  msg.run("c1", C, "hola", 3000);
}

test("ensureTags creates the table in a few statements; the stored interest levels are carried over once", async () => {
  resetTagsMemoForTests();
  const { raw, db } = openDb({ tagsTable: false });
  const ins = raw.prepare(
    `INSERT INTO lead_interest(phone, offer_key, offer_label, level, peak_level, manual, set_by, reasons, created_at, updated_at)
     VALUES(?1, ?2, ?3, ?4, ?4, 0, NULL, '[]', ?5, ?5)`,
  );
  ins.run(A, "curso:invierno-2026", "Curso de Invierno", "alto", 500);
  ins.run(A, "camp:3", "Muay thai", "medio", 100); // older: only its offer tag
  ins.run(B, "camp:3", "Muay thai", "bajo", 300);
  for (let i = 0; i < 40; i++) ins.run(`52155510000${String(i).padStart(2, "0")}`, "camp:3", "Muay thai", "medio", 50);
  assert.equal(await ensureTags(db), true);
  assert.ok(raw.prepare(`SELECT value FROM kv WHERE key = ?1`).get(TAGS_MIGRATION_KEY));
  assert.deepEqual(await tagsForPhone(db, A), []); // creating the table carries nothing

  // A person's tag from before the carry-over is left as it is.
  await editTags(db, B, { add: "muay thai", by: "Fer" }, 1);
  await carryInterestIntoTags(db);
  assert.deepEqual(await tagsForPhone(db, A), ["Interés alto", "Curso de Invierno", "Muay thai"]);
  assert.deepEqual(await tagsForPhone(db, B), ["muay thai"]);
  assert.deepEqual(await tagsForPhone(db, "5215551000007"), ["Interés medio", "Muay thai"]);
  assert.ok(raw.prepare(`SELECT value FROM kv WHERE key = ?1`).get(TAGS_CARRY_KEY));
  const n = (): number => (raw.prepare(`SELECT COUNT(*) n FROM contact_tags`).get() as { n: number }).n;
  assert.equal(n(), 3 + 1 + 80);
  // Second run: guard set, nothing duplicated.
  resetTagsMemoForTests();
  await carryInterestIntoTags(db);
  assert.equal(n(), 84);
});

test("reads fail soft when the table is not there", async () => {
  resetTagsMemoForTests();
  const { db } = openDb({ tagsTable: false });
  assert.deepEqual(await tagsForPhone(db, A), []);
  assert.deepEqual(await listTags(db), []);
  assert.equal((await tagsForPhones(db, [A, B])).size, 0);
});

test("bot sync, manual edits and the tombstone, end to end", async () => {
  resetTagsMemoForTests();
  const { db } = openDb({ tagsTable: true });
  await syncBotTags(db, A, "Curso de Invierno", "medio", 10);
  assert.deepEqual(await tagsForPhone(db, A), ["Interés medio", "Curso de Invierno"]);
  await syncBotTags(db, A, "Curso de Invierno", "alto", 11);
  assert.deepEqual(await tagsForPhone(db, A), ["Interés alto", "Curso de Invierno"]);

  // A person takes the level off and adds their own tag.
  let r = await editTags(db, A, { remove: "interes alto", add: "Papá de alumno", by: "Fer" }, 12);
  assert.deepEqual(r, { ok: true, tags: ["Curso de Invierno", "Papá de alumno"] });
  // The bot does not put «Interés alto» back…
  await syncBotTags(db, A, "Curso de Invierno", "alto", 13);
  assert.deepEqual(await tagsForPhone(db, A), ["Curso de Invierno", "Papá de alumno"]);
  // …a person can, and then the bot leaves the level alone.
  r = await editTags(db, A, { add: "Interés alto", by: "Fer" }, 14);
  assert.deepEqual(r, { ok: true, tags: ["Interés alto", "Curso de Invierno", "Papá de alumno"] });
  await syncBotTags(db, A, "Curso de Invierno", "bajo", 15);
  assert.deepEqual(await tagsForPhone(db, A), ["Interés alto", "Curso de Invierno", "Papá de alumno"]);
  // Payment wins.
  await syncBotTags(db, A, "Curso de Invierno", "pago", 16);
  assert.deepEqual(await tagsForPhone(db, A), ["Pagó", "Curso de Invierno", "Papá de alumno"]);

  assert.deepEqual(await editTags(db, A, { add: ",", by: "Fer" }, 17), { ok: false, error: "bad_tag" });
  assert.deepEqual((await listTags(db)).map((t) => t.tag).sort(), ["Curso de Invierno", "Pagó", "Papá de alumno"]);
  assert.equal((await listTags(db)).length, 3);
});

test("chat list: one tag, a combination (all of them), and the search box by tag name", async () => {
  resetTagsMemoForTests();
  const { raw, db } = openDb({ tagsTable: true });
  seedChats(raw);
  await syncBotTags(db, A, "Curso de Invierno", "alto", 10);
  await syncBotTags(db, B, "Curso de Invierno", "medio", 10);
  await syncBotTags(db, C, "Muay thai", "alto", 10);
  await editTags(db, C, { remove: "Muay thai", by: "Fer" }, 11); // tombstone: must not match

  const phones = async (f: Parameters<typeof listConversations>[4], q: string | null = null): Promise<string[]> =>
    (await listConversations(db, 100, 0, q, f)).map((r) => r.phone);

  assert.deepEqual(await phones({ keys: ["interes alto"] }), [C, A]); // newest chat first
  assert.deepEqual(await phones({ keys: ["curso de invierno"] }), [B, A]);
  assert.deepEqual(await phones({ keys: ["interes alto", "curso de invierno"] }), [A]);
  assert.deepEqual(await phones({ keys: ["muay thai"] }), []);
  assert.deepEqual(await phones({ like: "invierno" }), [B, A]);
  // Tag filter together with search text.
  assert.deepEqual(await phones({ keys: ["curso de invierno"] }, "Ana"), [A]);
  // No filter: the list is what it was.
  assert.deepEqual(await phones(null), [C, B, A]);

  const map = await tagsForPhones(db, [A, B, C]);
  assert.deepEqual(map.get(A), ["Interés alto", "Curso de Invierno"]);
  assert.deepEqual(map.get(C), ["Interés alto"]);
});
