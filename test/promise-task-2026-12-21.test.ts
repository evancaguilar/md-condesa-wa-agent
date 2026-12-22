// 🤝 promise task (2026-12-21): the #wa-leads card goes out when a reply that
// promises a person will write ACTUALLY reached the lead, names the lead,
// carries «🙋 Yo le escribo», and a second promise edits the same card.
// Slack is a fetch fake; D1 is a real in-memory SQLite from schema.sql.
// Neutral fixtures only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { claimPromiseTask, postPromiseTask } from "../src/services/slack.js";
import { PROMISE_CLAIM_VERB, parsePromiseTask, promiseTaskKey, PROMISE_TASK_REUSE_SEC } from "../src/pipeline/handoff.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import type { Env } from "../src/types.js";

const PHONE = "5215566666666";
const T0 = 1_800_000_000;

function openEnv(): { raw: DatabaseSync; env: Env } {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  for (const s of text.split(";").map((x) => x.trim()).filter(Boolean)) raw.exec(s);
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
  const env = {
    DB: db,
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_CHANNEL_ID: "CTASK",
    DASHBOARD_URL: "https://panel.test",
  } as unknown as Env;
  return { raw, env };
}

type Call = { method: string; body: Record<string, unknown> };

function fakeSlack(): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split("/").pop()!;
    calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true, ts: `100.${++n}` }), { status: 200 });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function contact(raw: DatabaseSync, status = "lead", name = "Lead Dos"): void {
  raw
    .prepare(`INSERT INTO contacts(phone, name, status, created_at, updated_at) VALUES(?, ?, ?, 1, 1)`)
    .run(PHONE, name, status);
}

const blocksText = (c: Call): string => JSON.stringify(c.body.blocks);

test("postPromiseTask: one <!here> card with the button; a second promise edits it; after 24 h a new card", async () => {
  const { raw, env } = openEnv();
  contact(raw);
  const slack = fakeSlack();
  try {
    await postPromiseTask(env, PHONE, "Una persona del equipo te escribe por aquí 💪", "¿Qué días hay?", T0);
    assert.equal(slack.calls.length, 1);
    const first = slack.calls[0]!;
    assert.equal(first.method, "chat.postMessage");
    assert.equal(first.body.channel, "CTASK");
    assert.match(String(first.body.text), /^<!here> 🤝 \*Hay que escribirle a Lead Dos · 5215566666666\*/);
    assert.match(blocksText(first), new RegExp(`${PROMISE_CLAIM_VERB}\\|${PHONE}`));
    assert.match(blocksText(first), /Yo le escribo/);
    const st = parsePromiseTask(String(raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(promiseTaskKey(PHONE))?.["value" as never] ?? ""));
    assert.equal(st?.ts, "100.1");

    await postPromiseTask(env, PHONE, "Alguien del equipo te escribe para dejarlo listo.", "Perfecto", T0 + 3600);
    assert.equal(slack.calls.length, 2);
    assert.equal(slack.calls[1]!.method, "chat.update");
    assert.equal(slack.calls[1]!.body.ts, "100.1");
    assert.doesNotMatch(String(slack.calls[1]!.body.text), /<!here>/);
    assert.match(String(slack.calls[1]!.body.text), /le volvió a decir/);

    await postPromiseTask(env, PHONE, "Te escribe alguien del equipo.", "", T0 + 3600 + PROMISE_TASK_REUSE_SEC);
    assert.equal(slack.calls[2]!.method, "chat.postMessage");
    assert.match(String(slack.calls[2]!.body.text), /^<!here>/);
  } finally {
    slack.restore();
  }
});

test("claimPromiseTask: first click wins, the button goes, later promises keep the owner", async () => {
  const { raw, env } = openEnv();
  contact(raw);
  const slack = fakeSlack();
  try {
    await postPromiseTask(env, PHONE, "Una persona del equipo te escribe.", "", T0);
    await claimPromiseTask(env, PHONE, "fer");
    const upd = slack.calls[1]!;
    assert.equal(upd.method, "chat.update");
    assert.match(String(upd.body.text), /^🙋 \*fer le escribe a Lead Dos · 5215566666666\*/);
    assert.doesNotMatch(blocksText(upd), /Yo le escribo/);
    await claimPromiseTask(env, PHONE, "ana");
    assert.equal(slack.calls.length, 2, "a second click changes nothing");
    // A new promise inside the window edits the card and keeps fer as owner, no button.
    await postPromiseTask(env, PHONE, "Alguien del equipo te escribe.", "", T0 + 600);
    const again = slack.calls[2]!;
    assert.equal(again.method, "chat.update");
    assert.match(String(again.body.text), /^🙋 \*fer le escribe/);
    assert.doesNotMatch(blocksText(again), /Yo le escribo/);
  } finally {
    slack.restore();
  }
});

test("postPromiseTask: students and bajas get no card; a Slack failure never throws", async () => {
  for (const status of ["student", "opted_out"]) {
    const { raw, env } = openEnv();
    contact(raw, status);
    const slack = fakeSlack();
    try {
      await postPromiseTask(env, PHONE, "Una persona del equipo te escribe.", "", T0);
      assert.equal(slack.calls.length, 0, status);
    } finally {
      slack.restore();
    }
  }
  const { raw, env } = openEnv();
  contact(raw);
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as typeof fetch;
  try {
    await postPromiseTask(env, PHONE, "Una persona del equipo te escribe.", "", T0);
  } finally {
    globalThis.fetch = orig;
  }
});

test("wiring: the task goes out on delivery, not on the draft", () => {
  const inbound = readFileSync("src/pipeline/inbound.ts", "utf8");
  // routeResult no longer posts a task for a promise at draft time.
  assert.doesNotMatch(inbound, /promiseTaskText\(/);
  // deliverOrDraft posts it after the text landed.
  const deliver = inbound.slice(inbound.indexOf("async function deliverOrDraft("));
  const body = deliver.slice(0, deliver.indexOf("\n}\n"));
  assert.ok(body.indexOf("await sendText(") < body.indexOf("postPromiseTask("), "after the send");
  assert.match(body, /promisesHumanContact\(message\)/);
  // Approve / edit / auto-send share runPostSendEffects.
  const approvals = readFileSync("src/services/approvals.ts", "utf8");
  const effects = approvals.slice(approvals.indexOf("export async function runPostSendEffects("));
  assert.match(effects.slice(0, effects.indexOf("\n}\n")), /promisesHumanContact\(sentText\)\) await postPromiseTask\(/);
  // The Slack button is routed.
  assert.match(readFileSync("src/routes/slack.ts", "utf8"), /case PROMISE_CLAIM_VERB:\s*\n\s*return action\.arg \? await claimPromiseTask\(env, action\.arg, by\)/);
});
