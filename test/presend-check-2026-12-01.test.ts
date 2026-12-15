// Work package I (2026-12-01): pre-send check for text a person is
// responsible for — schedule claims + promo eligibility, before the send.
// Neutral fixtures only; fake checkers, fake fetch, in-memory SQLite D1.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Env, PendingApproval } from "../src/types.js";
import {
  decodeLastEdit,
  encodeLastEdit,
  isRepeatWithinTtl,
  namesPromo,
  presendGate,
  presendRaisedLine,
  PRESEND_OPS_KIND,
  PRESEND_SWITCH,
  promoNotes,
  promoTitleKeys,
  realPresendChecker,
  slackAttemptKey,
  slackLastEditKey,
  slackPresendNote,
  textHash,
  type PresendChecker,
} from "../src/services/presend-check.js";
import type { LeadStage, LivePromo, PromoAudience } from "../src/services/promo-eligibility.js";
import {
  approveAndSend,
  editAndSend,
  guardedApprovalKey,
  heldSlackEditText,
  slackApproveAndSend,
  slackEditAndSend,
} from "../src/services/approvals.js";
import { sendStaffText, type StaffSendDeps } from "../src/services/staff-send.js";
import { KB_META_KEY } from "../src/services/kb-meta-core.js";
import { encodeChainNote } from "../src/cron/post-trial.js";

const PHONE = "5215500000001";
const BF = "Promo Black Friday 2026";

// ---- in-memory D1 -----------------------------------------------------------------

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
        return { results: [], meta: { changes: Number(r.changes) } };
      },
      async all<T>() {
        return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} };
      },
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  return { raw, env: { DB: { prepare: make } as unknown as D1Database, HUMAN_SNOOZE_HOURS: "8" } as unknown as Env };
}

function seedContact(raw: DatabaseSync, status = "lead"): void {
  raw
    .prepare(`INSERT INTO contacts(phone, name, status, last_inbound_at, created_at, updated_at) VALUES(?, 'Lead A', ?, ?, 0, 0)`)
    .run(PHONE, status, Math.floor(Date.now() / 1000));
}

function seedApproval(raw: DatabaseSync, id: number, draft: string, createdAt = Math.floor(Date.now() / 1000)): void {
  raw
    .prepare(`INSERT INTO pending_approvals(id, phone, draft, context, confidence, slack_ts, status, created_at) VALUES(?, ?, ?, NULL, 'high', NULL, 'pending', ?)`)
    .run(id, PHONE, draft, createdAt);
}

function kv(raw: DatabaseSync, key: string): string | null {
  const r = raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

function opsRows(raw: DatabaseSync): Array<{ level: string; kind: string; message: string; meta: string | null }> {
  return raw.prepare(`SELECT level, kind, message, meta FROM ops_log ORDER BY id`).all() as never;
}

function approvalStatus(raw: DatabaseSync, id: number): string {
  return (raw.prepare(`SELECT status FROM pending_approvals WHERE id = ?`).get(id) as { status: string }).status;
}

/** A fake checker that records calls and returns fixed notes (or throws). */
function fakeChecker(notes: string[] | Error): { checker: PresendChecker; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    checker: async (_env, _phone, text) => {
      calls.push(text);
      if (notes instanceof Error) throw notes;
      return notes;
    },
  };
}

const NOTE = "«sábado 12 pm Jiu-Jitsu»: a esa hora es «Blindaje 8», no Jiu-Jitsu.";

// ---- promo notes: the table ---------------------------------------------------------

const promo = (audience: PromoAudience, title = BF, id = 9): LivePromo => ({ id, title, audience });

test("promoNotes: audience × lead stage × named / generic / no mention", () => {
  const named = "Te puedo ofrecer la promo Black Friday: $999 el primer mes";
  const generic = "Tenemos una promoción especial este mes";
  const none = "Te esperamos el lunes a las 7 pm";
  // [audience, stage, notes for named, generic, none]
  const table: Array<[PromoAudience, LeadStage, number, number, number]> = [
    ["attended", "new", 1, 1, 0],
    ["attended", "attended", 0, 0, 0],
    ["attended", "student", 1, 1, 0],
    ["new", "new", 0, 0, 0],
    ["new", "attended", 1, 1, 0],
    ["new", "student", 1, 1, 0],
    ["all", "new", 0, 0, 0],
    ["all", "attended", 0, 0, 0],
    ["all", "student", 0, 0, 0],
    // The team handles these terms; this text comes from the team.
    ["team", "new", 0, 0, 0],
    ["team", "attended", 0, 0, 0],
    ["team", "student", 0, 0, 0],
  ];
  for (const [aud, stage, n, g, z] of table) {
    const p = [promo(aud)];
    const st = { stage };
    assert.equal(promoNotes(named, p, st).length, n, `${aud}/${stage}/named`);
    assert.equal(promoNotes(generic, p, st).length, g, `${aud}/${stage}/generic`);
    assert.equal(promoNotes(none, p, st).length, z, `${aud}/${stage}/none`);
  }
  // No live promo ⇒ never a note.
  for (const t of [named, generic, none]) assert.deepEqual(promoNotes(t, [], { stage: "new" }), []);
});

test("promoNotes: the note names the promo and says why", () => {
  const [n] = promoNotes("Aprovecha Black Friday", [promo("attended")], { stage: "new" });
  assert.match(n!, /Promo «Promo Black Friday 2026»: este lead no califica/);
  assert.match(n!, /solo para quien ya vino a su clase de prueba/);
  assert.match(n!, /todavía no ha venido/);
  const [m] = promoNotes("promo de bienvenida", [promo("new", "Bienvenida nuevos")], { stage: "attended", trialDate: "2026-11-28" });
  assert.match(m!, /ya vino a su clase de prueba el 28 de noviembre/);
});

test("promoNotes: a generic mention with another live promo this lead DOES get → no note", () => {
  const promos = [promo("attended", BF, 9), promo("all", "Hot Sale familias", 10)];
  assert.deepEqual(promoNotes("Tenemos un descuento para ti", promos, { stage: "new" }), []);
  // …but naming the one they do not get still warns.
  assert.equal(promoNotes("La de Black Friday te queda en $999", promos, { stage: "new" }).length, 1);
});

test("namesPromo: two distinctive title words, or the only one; $999 alone is not a name", () => {
  assert.deepEqual(promoTitleKeys(BF), ["black", "friday"]);
  assert.equal(namesPromo("la de black friday", BF), true);
  assert.equal(namesPromo("la inscripción es de $999", "Black Friday $999 primer mes"), false);
  assert.equal(namesPromo("$999 por el Black Friday", "Black Friday $999 primer mes"), true);
  assert.equal(namesPromo("el Reto empieza", "Reto"), true);
  assert.equal(namesPromo("hola", "Promo especial"), false); // no distinctive word
});

// ---- the gate -------------------------------------------------------------------------

test("presendGate: notes → not ok + one ops_log line (who, path, notes, forced:false)", async () => {
  const { raw, env } = openDb();
  const f = fakeChecker([NOTE]);
  const out = await presendGate(env, PHONE, "sábado 12 pm Jiu-Jitsu", { by: "fer", path: "panel_send", checker: f.checker });
  assert.deepEqual(out, { ok: false, notes: [NOTE] });
  const rows = opsRows(raw);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, PRESEND_OPS_KIND);
  assert.equal(rows[0]!.level, "warn");
  assert.equal(rows[0]!.message, presendRaisedLine("panel_send", "fer", PHONE, [NOTE]));
  const meta = JSON.parse(rows[0]!.meta!);
  assert.equal(meta.by, "fer");
  assert.equal(meta.path, "panel_send");
  assert.equal(meta.forced, false);
  assert.deepEqual(meta.notes, [NOTE]);
});

test("presendGate: force → ok without calling the checker, logged as forced", async () => {
  const { raw, env } = openDb();
  const f = fakeChecker([NOTE]);
  const out = await presendGate(env, PHONE, "x", { by: "fer", path: "panel_edit", force: true, approvalId: 4, checker: f.checker });
  assert.deepEqual(out, { ok: true, forced: true });
  assert.equal(f.calls.length, 0);
  const rows = opsRows(raw);
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0]!.meta!).forced, true);
  assert.equal(JSON.parse(rows[0]!.meta!).approvalId, 4);
});

test("presendGate: a failing checker fails open (ok, nothing logged)", async () => {
  const { raw, env } = openDb();
  const out = await presendGate(env, PHONE, "x", { by: "fer", path: "panel_send", checker: fakeChecker(new Error("boom")).checker });
  assert.deepEqual(out, { ok: true });
  assert.equal(opsRows(raw).length, 0);
});

test("presendGate: switch off → ok, checker never called, nothing logged", async () => {
  const { raw, env } = openDb();
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(PRESEND_SWITCH);
  const f = fakeChecker([NOTE]);
  assert.deepEqual(await presendGate(env, PHONE, "x", { by: "fer", path: "panel_send", checker: f.checker }), { ok: true });
  assert.deepEqual(await presendGate(env, PHONE, "x", { by: "fer", path: "panel_send", force: true, checker: f.checker }), { ok: true });
  assert.equal(f.calls.length, 0);
  assert.equal(opsRows(raw).length, 0);
});

// ---- approval paths (panel) -------------------------------------------------------------
// An opted-out contact makes claimAndSend discard the row instead of calling
// Graph: a result of `opted_out` therefore proves the gate let the text through
// to the send step, with no network.

test("editAndSend (panel): notes → review_needed, row stays pending; force → goes to send", async () => {
  const { raw, env } = openDb();
  seedContact(raw, "opted_out");
  seedApproval(raw, 11, "Te espero el lunes a las 7 pm.");
  const f = fakeChecker([NOTE]);
  const held = await editAndSend(env, 11, "El sábado 12 pm tienes la de Jiu-Jitsu", { allowExpired: true, presend: { by: "fer", path: "panel_edit", checker: f.checker } });
  assert.deepEqual(held, { ok: false, reason: "review_needed", notes: [NOTE] });
  assert.equal(approvalStatus(raw, 11), "pending");
  assert.equal(f.calls.length, 1);
  const forced = await editAndSend(env, 11, "El sábado 12 pm tienes la de Jiu-Jitsu", { allowExpired: true, presend: { by: "fer", path: "panel_edit", force: true, checker: f.checker } });
  assert.deepEqual(forced, { ok: false, reason: "opted_out" });
  assert.equal(f.calls.length, 1);
  const logs = opsRows(raw).map((r) => JSON.parse(r.meta!).forced);
  assert.deepEqual(logs, [false, true]);
});

test("editAndSend (panel): checker failure → goes to send; switch off → goes to send unchecked", async () => {
  const a = openDb();
  seedContact(a.raw, "opted_out");
  seedApproval(a.raw, 12, "Hola");
  const failing = await editAndSend(a.env, 12, "Hola, te espero el lunes 7 pm", { presend: { by: "fer", path: "panel_edit", checker: fakeChecker(new Error("timeout")).checker } });
  assert.deepEqual(failing, { ok: false, reason: "opted_out" });

  const b = openDb();
  seedContact(b.raw, "opted_out");
  seedApproval(b.raw, 13, "Hola");
  b.raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(PRESEND_SWITCH);
  const f = fakeChecker([NOTE]);
  const off = await editAndSend(b.env, 13, "Hola, te espero el lunes 7 pm", { presend: { by: "fer", path: "panel_edit", checker: f.checker } });
  assert.deepEqual(off, { ok: false, reason: "opted_out" });
  assert.equal(f.calls.length, 0);
});

test("editAndSend: the stale-date refusal runs first and stays a hard refusal", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  seedApproval(raw, 14, "Hola");
  const f = fakeChecker([NOTE]);
  // "hoy <a weekday that is not today>" is wrong whoever wrote it.
  const wd = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
  const notToday = wd[(new Date(Date.now() - 6 * 3600_000).getUTCDay() + 3) % 7]!;
  const res = await editAndSend(env, 14, `Te espero hoy ${notToday} a las 7 pm`, { presend: { by: "fer", path: "panel_edit", force: true, checker: f.checker } });
  assert.deepEqual(res, { ok: false, reason: "stale_date" });
  assert.equal(f.calls.length, 0);
});

test("approveAndSend: a clean bot draft is not re-checked; a guarded (⚠️) one is", async () => {
  const { raw, env } = openDb();
  seedContact(raw, "opted_out");
  seedApproval(raw, 21, "Te espero el lunes a las 7 pm.");
  seedApproval(raw, 22, "Solo trabajamos por la mañana entre semana (7-10 am)");
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '1')`).run(guardedApprovalKey(22));
  const f = fakeChecker([NOTE]);
  const clean = await approveAndSend(env, 21, { presend: { by: "fer", path: "panel_approve", checker: f.checker } });
  assert.deepEqual(clean, { ok: false, reason: "opted_out" }); // went to send
  assert.equal(f.calls.length, 0);
  const guarded = await approveAndSend(env, 22, { presend: { by: "fer", path: "panel_approve", checker: f.checker } });
  assert.deepEqual(guarded, { ok: false, reason: "review_needed", notes: [NOTE] });
  assert.equal(approvalStatus(raw, 22), "pending");
  const forced = await approveAndSend(env, 22, { presend: { by: "fer", path: "panel_approve", force: true, checker: f.checker } });
  assert.deepEqual(forced, { ok: false, reason: "opted_out" });
});

test("approveAndSend / editAndSend without presend opts (cron best-bet) never check", async () => {
  const { raw, env } = openDb();
  seedContact(raw, "opted_out");
  seedApproval(raw, 23, "Hola");
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '1')`).run(guardedApprovalKey(23));
  assert.deepEqual(await approveAndSend(env, 23), { ok: false, reason: "opted_out" });
});

test("editAndSend: an unchanged 'edit' of a clean draft is an approval — not checked", async () => {
  const { raw, env } = openDb();
  seedContact(raw, "opted_out");
  seedApproval(raw, 24, "Te espero el lunes a las 7 pm.");
  const f = fakeChecker([NOTE]);
  const res = await editAndSend(env, 24, " Te espero el lunes a las 7 pm. ", { presend: { by: "fer", path: "panel_edit", checker: f.checker } });
  assert.deepEqual(res, { ok: false, reason: "opted_out" });
  assert.equal(f.calls.length, 0);
});

// ---- Slack: a second identical submission sends ------------------------------------------

test("slackEditAndSend: held once (thread note + kv), identical resubmission sends, changed text is checked again", async () => {
  const { raw, env } = openDb();
  seedContact(raw, "opted_out");
  seedApproval(raw, 31, "Hola");
  const f = fakeChecker([NOTE]);
  const thread: string[] = [];
  let now = 1_800_000_000;
  const deps = { checker: f.checker, now: () => now, postThread: async (_e: Env, _a: PendingApproval, t: string) => void thread.push(t) };
  const text = "El sábado 12 pm tienes la de Jiu-Jitsu";

  const first = await slackEditAndSend(env, 31, text, "fer", deps);
  assert.equal(first.ok, false);
  assert.equal(!first.ok && first.reason, "review_needed");
  assert.equal(thread.length, 1);
  assert.equal(thread[0], slackPresendNote("edit", [NOTE]));
  assert.equal(kv(raw, slackAttemptKey(31, text)), String(now));
  assert.equal(await heldSlackEditText(env, 31, now + 60), text); // ✏️ Editar reopens with it
  assert.equal(approvalStatus(raw, 31), "pending");

  // A changed text is checked again (and held again).
  now += 60;
  const changed = await slackEditAndSend(env, 31, `${text} 🙂`, "fer", deps);
  assert.equal(!changed.ok && changed.reason, "review_needed");
  assert.equal(f.calls.length, 2);

  // The first text again, within the TTL: sent as is, not re-checked.
  now += 60;
  const again = await slackEditAndSend(env, 31, `  ${text}\n`, "fer", deps);
  assert.deepEqual(again, { ok: false, reason: "opted_out" }); // reached the send step
  assert.equal(f.calls.length, 2);
  assert.equal(kv(raw, slackAttemptKey(31, text)), null); // cleaned up
  const forcedLog = opsRows(raw).filter((r) => JSON.parse(r.meta!).forced === true);
  assert.equal(forcedLog.length, 1);
  assert.equal(JSON.parse(forcedLog[0]!.meta!).path, "slack_edit");
});

test("slackEditAndSend: the same text after the TTL is checked again", async () => {
  const { raw, env } = openDb();
  seedContact(raw, "opted_out");
  seedApproval(raw, 32, "Hola");
  const f = fakeChecker([NOTE]);
  let now = 1_800_000_000;
  const deps = { checker: f.checker, now: () => now, postThread: async () => {} };
  await slackEditAndSend(env, 32, "texto", "fer", deps);
  now += 31 * 60;
  const late = await slackEditAndSend(env, 32, "texto", "fer", deps);
  assert.equal(!late.ok && late.reason, "review_needed");
  assert.equal(f.calls.length, 2);
});

test("slackApproveAndSend: guarded draft held once, second Aprobar sends; clean draft unchecked", async () => {
  const { raw, env } = openDb();
  seedContact(raw, "opted_out");
  seedApproval(raw, 33, "Solo trabajamos por la mañana entre semana (7-10 am)");
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '1')`).run(guardedApprovalKey(33));
  const f = fakeChecker([NOTE]);
  const thread: string[] = [];
  const deps = { checker: f.checker, now: () => 1_800_000_000, postThread: async (_e: Env, _a: PendingApproval, t: string) => void thread.push(t) };
  const first = await slackApproveAndSend(env, 33, "fer", deps);
  assert.equal(!first.ok && first.reason, "review_needed");
  assert.match(thread[0]!, /toca ✅ Aprobar otra vez/);
  const second = await slackApproveAndSend(env, 33, "fer", deps);
  assert.deepEqual(second, { ok: false, reason: "opted_out" });
  assert.equal(f.calls.length, 1);

  seedApproval(raw, 34, "Te espero el lunes a las 7 pm.");
  const clean = await slackApproveAndSend(env, 34, "fer", deps);
  assert.deepEqual(clean, { ok: false, reason: "opted_out" });
  assert.equal(f.calls.length, 1);
});

test("Slack repeat helpers: hash is whitespace-insensitive, TTL bounded, held text decodes", () => {
  assert.equal(textHash("Hola  mundo\n"), textHash(" Hola mundo"));
  assert.notEqual(textHash("Hola mundo"), textHash("Hola mundo!"));
  assert.equal(isRepeatWithinTtl("1000", 1000 + 30 * 60), true);
  assert.equal(isRepeatWithinTtl("1000", 1000 + 30 * 60 + 1), false);
  assert.equal(isRepeatWithinTtl(null, 1000), false);
  assert.equal(decodeLastEdit(encodeLastEdit("hola", 1000), 1100), "hola");
  assert.equal(decodeLastEdit(encodeLastEdit("hola", 1000), 1000 + 31 * 60), null);
  assert.equal(decodeLastEdit("garbage", 1000), null);
  assert.equal(slackLastEditKey(5), "presend_last:5");
});

// ---- panel composer (staff-send) ------------------------------------------------------------

function staffDeps(env: Env, checker: PresendChecker, force = false): { deps: StaffSendDeps; sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    deps: {
      sendText: async (_e, _p, body) => {
        sent.push(body);
        return "wamid.TEST";
      },
      isWindowClosed: () => false,
      postNote: async () => {},
      presend: (t) => presendGate(env, PHONE, t, { by: "fer", path: "panel_send", force, checker }),
    },
  };
}

test("sendStaffText: notes → review_needed, nothing sent, token NOT burned; force → sent", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  const f = fakeChecker([NOTE]);
  const a = staffDeps(env, f.checker);
  const held = await sendStaffText(env, PHONE, "El sábado 12 pm tienes Jiu-Jitsu", "fer", "tok-1", a.deps);
  assert.deepEqual(held, { ok: false, reason: "review_needed", notes: [NOTE] });
  assert.equal(a.sent.length, 0);
  assert.equal(kv(raw, `staff_send:${PHONE}:tok-1`), null);
  const b = staffDeps(env, f.checker, true);
  const forced = await sendStaffText(env, PHONE, "El sábado 12 pm tienes Jiu-Jitsu", "fer", "tok-1", b.deps);
  assert.equal(forced.ok, true);
  assert.deepEqual(b.sent, ["El sábado 12 pm tienes Jiu-Jitsu"]);
});

test("sendStaffText: checker failure → sent; switch off → sent, checker not called; no presend dep → unchanged", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  const a = staffDeps(env, fakeChecker(new Error("api down")).checker);
  assert.equal((await sendStaffText(env, PHONE, "hola 7 pm", "fer", "tok-a", a.deps)).ok, true);
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, '0')`).run(PRESEND_SWITCH);
  const f = fakeChecker([NOTE]);
  const b = staffDeps(env, f.checker);
  assert.equal((await sendStaffText(env, PHONE, "hola 7 pm", "fer", "tok-b", b.deps)).ok, true);
  assert.equal(f.calls.length, 0);
  const c = staffDeps(env, f.checker);
  delete c.deps.presend;
  assert.equal((await sendStaffText(env, PHONE, "hola 7 pm", "fer", "tok-c", c.deps)).ok, true);
});

// ---- the real checker (fake fetch, no network) ----------------------------------------------

const NOW_SEC = cdmxToEpoch(2026, 12, 2, 12, 0); // Wednesday 2 Dec 2026, noon CDMX

function extractorFetch(claims: unknown[], calls: { n: number }): typeof fetch {
  return (async () => {
    calls.n++;
    return new Response(
      JSON.stringify({ stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: "text", text: JSON.stringify({ claims }) }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
}

function claim(o: { days: string[]; time?: string; ds?: string[]; pod?: string; ex?: boolean }) {
  return {
    quote: "q",
    days: o.days,
    time: o.time ?? "",
    ampm_explicit: true,
    part_of_day: o.pod ?? "none",
    disciplines: o.ds ?? [],
    sequence: false,
    group: "none",
    polarity: "exists",
    exclusive: !!o.ex,
    no_trial: false,
  };
}

test("realPresendChecker: «sábado 12 pm Jiu-Jitsu» → the Blindaje note (fake extractor)", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  (env as { ANTHROPIC_API_KEY: string }).ANTHROPIC_API_KEY = "test-key";
  const calls = { n: 0 };
  const check = realPresendChecker({ fetchImpl: extractorFetch([claim({ days: ["2026-12-05"], time: "12:00", ds: ["jiu"] })], calls) });
  const notes = await check(env, PHONE, "Te espero el sábado a las 12 pm en la de Jiu-Jitsu", { nowSec: NOW_SEC });
  assert.equal(calls.n, 1);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /Blindaje 8/);
});

test("realPresendChecker: «solo por la mañana entre semana» → evening classes exist", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  (env as { ANTHROPIC_API_KEY: string }).ANTHROPIC_API_KEY = "test-key";
  const calls = { n: 0 };
  const check = realPresendChecker({
    fetchImpl: extractorFetch([claim({ days: ["lun", "mar", "mie", "jue", "vie"], pod: "morning", ex: true })], calls),
  });
  const notes = await check(env, PHONE, "Solo trabajamos por la mañana entre semana (7-10 am)", { nowSec: NOW_SEC });
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /6:00 pm/);
});

test("realPresendChecker: no class time/day → no extractor call; API failure → no note (fail open)", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  (env as { ANTHROPIC_API_KEY: string }).ANTHROPIC_API_KEY = "test-key";
  const calls = { n: 0 };
  const quiet = realPresendChecker({ fetchImpl: extractorFetch([], calls) });
  assert.deepEqual(await quiet(env, PHONE, "¡Gracias! Cualquier duda aquí estoy", { nowSec: NOW_SEC }), []);
  assert.equal(calls.n, 0);
  const broken = realPresendChecker({
    fetchImpl: (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(await broken(env, PHONE, "Te espero el sábado a las 12 pm", { nowSec: NOW_SEC }), []);
});

test("realPresendChecker: promo note from the live overlay + the lead's stage (no network)", async () => {
  const { raw, env } = openDb();
  seedContact(raw);
  const id = Number(
    raw
      .prepare(`INSERT INTO kb_sections(title, content, sort, enabled, created_at, updated_at) VALUES(?, 'x', 100, 1, 0, 0)`)
      .run(BF).lastInsertRowid,
  );
  raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?)`).run(KB_META_KEY, JSON.stringify({ [id]: { promo: "attended", endsOn: "2026-12-31" } }));
  const check = realPresendChecker();
  // New lead (never came): the attended-only promo is flagged.
  const notes = await check(env, PHONE, "Te ofrezco la promo Black Friday", { nowSec: NOW_SEC });
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /no califica/);
  // The same lead after an attended trial: no note.
  const trial = cdmxToEpoch(2026, 11, 28, 10, 0);
  raw
    .prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at) VALUES(?, 'post_trial_d0', ?, 'sent', 'pt:2026-11-28', ?, 0)`)
    .run(PHONE, trial + 8 * 3600, encodeChainNote({ rec: "recA", trial }));
  assert.deepEqual(await check(env, PHONE, "Te ofrezco la promo Black Friday", { nowSec: NOW_SEC }), []);
  // An expired promo is not live: no note.
  raw.prepare(`UPDATE kv SET value = ? WHERE key = ?`).run(JSON.stringify({ [id]: { promo: "new", endsOn: "2026-11-30" } }), KB_META_KEY);
  assert.deepEqual(await check(env, PHONE, "Te ofrezco la promo Black Friday", { nowSec: NOW_SEC }), []);
});
