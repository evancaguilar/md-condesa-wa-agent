// The schedule image (2026-12-03): send_reply.attach_schedule → the image goes
// out right after the text on every delivery path (direct send, approve / edit,
// best-bet timeout), at most once per 24 h, behind kv `schedule_image_enabled`.
// Pure helpers, then the real send paths on in-memory SQLite (node:sqlite)
// behind the D1 surface with a fake Graph API (globalThis.fetch). Neutral fixtures.
// The live-turn wiring (pipeline/inbound.ts routeResult → deliverOrDraft /
// queueApproval) is covered through attachScheduleFor: inbound.ts needs the
// Workers types, which this test project does not load.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  SCHEDULE_IMAGE_BODY,
  SCHEDULE_IMAGE_MARKER,
  SCHEDULE_IMAGE_VERSION,
  attachScheduleFor,
  lastScheduleImageAt,
  scheduleImageApprovalKey,
  scheduleImageContextLine,
  scheduleImageSentKey,
  scheduleImageUrl,
  sendScheduleImageAfterText,
  withScheduleMarker,
} from "../src/services/schedule-image.js";
import { withAttachSchedule, wantsScheduleImage } from "../src/brain/attach-schedule.js";
import { TOOLS } from "../src/brain/tools.js";
import { approveAndSend, editAndSend } from "../src/services/approvals.js";
import { scheduleImageLines } from "../src/brain/prompt.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import type { BrainResult, Env, StoredMessage } from "../src/types.js";

const PHONE = "5215500000003";

// ---- pure ------------------------------------------------------------------------------

test("SCHEDULE_IMAGE_VERSION is the content hash of src/assets/horario-clases.jpg (bump it with the file)", async () => {
  const bytes = (readFileSync as unknown as (p: string) => Uint8Array)("src/assets/horario-clases.jpg");
  const subtle = (globalThis as unknown as { crypto: { subtle: { digest(a: string, d: Uint8Array): Promise<ArrayBuffer> } } }).crypto.subtle;
  const hex = [...new Uint8Array(await subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(hex.slice(0, 12), SCHEDULE_IMAGE_VERSION);
});

test("scheduleImageUrl: the worker's own public path, versioned", () => {
  assert.equal(
    scheduleImageUrl({} as Env),
    `https://md-condesa-wa-agent.evancaguilar.workers.dev/media/horario-clases.jpg?v=${SCHEDULE_IMAGE_VERSION}`,
  );
});

test("withAttachSchedule: only send/draft results, only on a literal true", () => {
  const send: BrainResult = { action: "send", message: "¿Qué día te queda?", language: "es", confidence: "high" };
  assert.deepEqual(withAttachSchedule(send, { attach_schedule: true }), { ...send, attachSchedule: true });
  assert.equal(withAttachSchedule(send, { attach_schedule: "true" }), send);
  assert.equal(withAttachSchedule(send, {}), send);
  const esc: BrainResult = { action: "escalate", reason: "x", summary: "y" };
  assert.equal(withAttachSchedule(esc, { attach_schedule: true }), esc);
  assert.equal(wantsScheduleImage(null), false);
});

test("send_reply advertises attach_schedule as an optional boolean", () => {
  const sr = TOOLS.find((t) => t.name === "send_reply")!;
  const props = (sr.input_schema as { properties: Record<string, { type: string }>; required: string[] }).properties;
  assert.equal(props.attach_schedule?.type, "boolean");
  assert.ok(!(sr.input_schema as { required: string[] }).required.includes("attach_schedule"));
});

test("context line: off → never promise it; sent < 24 h → don't resend; otherwise nothing", () => {
  const now = 1_800_000_000;
  const sent: StoredMessage = { wamid: "i1", phone: PHONE, direction: "out_bot", body: SCHEDULE_IMAGE_BODY, ts: now - 3 * 3600, meta: null };
  assert.equal(lastScheduleImageAt([sent]), now - 3 * 3600);
  assert.match(scheduleImageContextLine([], now, false)!, /DESACTIVADA/);
  assert.match(scheduleImageContextLine([sent], now, true)!, /ya se la mandaste hace ~3 h/);
  assert.equal(scheduleImageContextLine([sent], now + 22 * 3600, true), null);
  assert.equal(scheduleImageContextLine([], now, true), null);
  assert.deepEqual(scheduleImageLines({ history: [], nowCdmx: "2026-12-07T12:00", replySwitches: { slotsFitLead: true, scheduleImage: true } }), []);
  assert.equal(withScheduleMarker("👤 hola"), `👤 hola\n${SCHEDULE_IMAGE_MARKER}`);
});

// ---- in-memory D1 + fake Graph -------------------------------------------------------------

function openDb(): { raw: DatabaseSync; env: Env } {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  for (const s of text.split(";").map((x) => x.trim()).filter(Boolean)) {
    try {
      raw.exec(s);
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
      async first<T>() {
        return (raw.prepare(sql).get(...(binds as never[])) ?? null) as T | null;
      },
      async run() {
        const r = raw.prepare(sql).run(...(binds as never[]));
        return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      async all<T>() {
        return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} };
      },
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  const env = {
    DB: { prepare: make } as unknown as D1Database,
    HUMAN_SNOOZE_HOURS: "8",
    TRAINING_WHEELS: "0",
    WA_PHONE_NUMBER_ID: "PNID",
    WA_ACCESS_TOKEN: "test-token",
  } as unknown as Env;
  return { raw, env };
}

function seedContact(raw: DatabaseSync, lastInboundAgo = 60): void {
  const now = Math.floor(Date.now() / 1000);
  raw
    .prepare(`INSERT INTO contacts(phone, name, status, qualification, last_inbound_at, created_at, updated_at) VALUES(?, 'Lead', 'lead', '{"audience":"adult"}', ?, ?, ?)`)
    .run(PHONE, now - lastInboundAgo, now - 3600, now - 60);
}

function seedApproval(raw: DatabaseSync, id: number, draft: string): void {
  raw
    .prepare(`INSERT INTO pending_approvals(id, phone, draft, context, confidence, slack_ts, status, created_at) VALUES(?, ?, ?, NULL, 'high', NULL, 'pending', ?)`)
    .run(id, PHONE, draft, Math.floor(Date.now() / 1000));
}

const kv = (raw: DatabaseSync, key: string): string | null =>
  ((raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null);

/** Fake Graph API: records every WhatsApp send in order; anything else gets an empty 200. */
function fakeGraph(): { sends: Array<{ to: string; type: string; body: Record<string, unknown> }>; restore: () => void; failImages: boolean } {
  const real = globalThis.fetch;
  const state = { sends: [] as Array<{ to: string; type: string; body: Record<string, unknown> }>, restore: () => void (globalThis.fetch = real), failImages: false };
  let n = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("graph.facebook.com") && url.endsWith("/messages") && init?.body) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (body.type === "image" && state.failImages) {
        return new Response(JSON.stringify({ error: { message: "boom", code: 131053 } }), { status: 400 });
      }
      state.sends.push({ to: String(body.to), type: String(body.type), body });
      return new Response(JSON.stringify({ messages: [{ id: `wamid.T${++n}` }] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return state;
}

// ---- the sender -----------------------------------------------------------------------------

test("sendScheduleImageAfterText: Graph image-by-link payload to the exact wa_id, recorded as bot media", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  const g = fakeGraph();
  try {
    assert.equal(await sendScheduleImageAfterText(env, PHONE), "sent");
    assert.deepEqual(g.sends[0]!.body, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: PHONE,
      type: "image",
      image: { link: scheduleImageUrl(env) },
    });
    const row = raw.prepare(`SELECT direction, body, meta FROM messages WHERE phone = ?`).get(PHONE) as { direction: string; body: string; meta: string };
    assert.equal(row.direction, "out_bot");
    assert.equal(row.body, SCHEDULE_IMAGE_BODY);
    assert.deepEqual(JSON.parse(row.meta), { type: "image", link: scheduleImageUrl(env), schedule: 1 });
  } finally {
    g.restore();
  }
});

test("sendScheduleImageAfterText: once per 24 h; switch off sends nothing; a failed send gives the claim back", async () => {
  let t = 1_800_000_000;
  const calls: string[] = [];
  const ok = async (_e: Env, p: string, url: string) => (calls.push(`${p} ${url}`), "wamid.x");
  const a = openDb();
  assert.equal(await sendScheduleImageAfterText(a.env, PHONE, { sendImage: ok, now: () => t }), "sent");
  t += 23 * 3600;
  assert.equal(await sendScheduleImageAfterText(a.env, PHONE, { sendImage: ok, now: () => t }), "recent");
  t += 2 * 3600;
  assert.equal(await sendScheduleImageAfterText(a.env, PHONE, { sendImage: ok, now: () => t }), "sent");
  assert.equal(calls.length, 2);

  const b = openDb();
  b.raw.prepare(`INSERT INTO kv(key, value) VALUES('schedule_image_enabled', '0')`).run();
  assert.equal(await sendScheduleImageAfterText(b.env, PHONE, { sendImage: ok, now: () => t }), "off");
  assert.equal(kv(b.raw, scheduleImageSentKey(PHONE)), null);

  const c = openDb();
  const boom = async () => {
    throw new Error("window closed");
  };
  assert.equal(await sendScheduleImageAfterText(c.env, PHONE, { sendImage: boom, now: () => t }), "failed");
  assert.equal(kv(c.raw, scheduleImageSentKey(PHONE)), null, "claim released so a later request can still send it");
});

// ---- approved / edited drafts (Slack + panel share approveAndSend / editAndSend) ---------------

test("approveAndSend: a flagged draft sends the text, THEN the image; an unflagged one only the text", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  seedApproval(raw, 31, "Te mando el horario completo 👇 ¿Qué día te queda mejor?");
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '1')`).run(scheduleImageApprovalKey(31));
  seedApproval(raw, 32, "¡Claro! ¿Te late hoy a las 7 pm?");
  const g = fakeGraph();
  try {
    assert.deepEqual(await approveAndSend(env, 31), { ok: true });
    assert.deepEqual(g.sends.map((s) => `${s.to} ${s.type}`), [`${PHONE} text`, `${PHONE} image`]);
    g.sends.length = 0;
    // The other card was superseded by nothing here; approve it after a new inbound.
    assert.deepEqual(await approveAndSend(env, 32), { ok: true });
    assert.deepEqual(g.sends.map((s) => s.type), ["text"]);
  } finally {
    g.restore();
  }
});

test("editAndSend: an edited flagged draft still carries the image; a second one inside 24 h does not", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  for (const id of [41, 42]) {
    seedApproval(raw, id, "Te paso el horario 👇 ¿Qué día te acomoda?");
    raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '1')`).run(scheduleImageApprovalKey(id));
  }
  const g = fakeGraph();
  try {
    assert.deepEqual(await editAndSend(env, 41, "Te paso el horario 👇 ¿Qué día te queda mejor esta semana?"), { ok: true });
    assert.deepEqual(g.sends.map((s) => s.type), ["text", "image"]);
    g.sends.length = 0;
    assert.deepEqual(await editAndSend(env, 42, "Aquí va de nuevo, ¿qué día te queda?"), { ok: true });
    assert.deepEqual(g.sends.map((s) => s.type), ["text"], "the 24 h limit holds across approvals");
  } finally {
    g.restore();
  }
});


test("attachScheduleFor: asked + switch on + nothing sent in 24 h", () => {
  const now = 1_800_000_000;
  const ask = { action: "send", attachSchedule: true as const };
  const sent: StoredMessage = { wamid: "i1", phone: PHONE, direction: "out_bot", body: SCHEDULE_IMAGE_BODY, ts: now - 3600, meta: null };
  assert.equal(attachScheduleFor(ask, true, [], now), true);
  assert.equal(attachScheduleFor({ ...ask, action: "draft" }, true, [], now), true);
  assert.equal(attachScheduleFor(ask, false, [], now), false, "switch off");
  assert.equal(attachScheduleFor(ask, true, [sent], now), false, "already sent an hour ago");
  assert.equal(attachScheduleFor(ask, true, [sent], now + 24 * 3600), true, "a day later it may go again");
  assert.equal(attachScheduleFor({ action: "send" }, true, [], now), false, "not asked");
  assert.equal(attachScheduleFor({ action: "book", attachSchedule: true }, true, [], now), false);
});
