// The loader behind /admin/api/metrics/no-show-chain against a REAL SQLite
// (node:sqlite) built from src/db/schema.sql + INDEX_SQL. Pins the D1 budget:
// every statement the loader issues must plan as an index SEARCH, never a SCAN
// of followups / messages / ops_log / contacts / kv (three free-plan outages
// came from scans).

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { INDEX_SQL } from "../src/db/indexes.js";
import { OPS_LOG_INDEX_SQL } from "../src/services/ops-log.js";
import {
  clampDays,
  groupChains,
  loadNoShowChainSummary,
  opsReasonOf,
  resultOfMarker,
  windowForDays,
} from "../src/services/no-show-results-db.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import { encodeChainNote } from "../src/cron/post-trial.js";
import type { Env } from "../src/types.js";

const H = 3600;
const NOW = cdmxToEpoch(2026, 12, 7, 8, 0, 0); // Monday, fake clock
const T = (day: number, hour = 18): number => cdmxToEpoch(2026, 12, day, hour, 0, 0);

function schemaStatements(): string[] {
  return readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

function openDb(): { raw: DatabaseSync; env: Env; sqls: { sql: string; binds: unknown[] }[] } {
  const raw = new DatabaseSync(":memory:");
  for (const s of schemaStatements()) raw.exec(s);
  for (const s of [...INDEX_SQL, ...OPS_LOG_INDEX_SQL]) raw.exec(s);
  const sqls: { sql: string; binds: unknown[] }[] = [];
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
      bind(...v: unknown[]) {
        binds = v;
        return stmt;
      },
      async first<X>() {
        sqls.push({ sql, binds });
        return (raw.prepare(sql).get(...(binds as never[])) ?? null) as X | null;
      },
      async run() {
        sqls.push({ sql, binds });
        const r = raw.prepare(sql).run(...(binds as never[]));
        return { results: [], meta: { changes: Number(r.changes) } };
      },
      async all<X>() {
        sqls.push({ sql, binds });
        return { results: raw.prepare(sql).all(...(binds as never[])) as X[], meta: {} };
      },
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  return { raw, env: { DB: { prepare: make } as unknown as D1Database } as Env, sqls };
}

const A = "5215550000001"; // adult: both touches, replied, rebooked, came
const B = "5215550000002"; // kids template, no reply
const C = "5215550000003"; // came to class: hoy stopped, no d2/d7
const D = "5215550000004"; // staff pause on hoy (ops_log), d2 free-form

function seed(raw: DatabaseSync): void {
  const contact = raw.prepare(`INSERT INTO contacts(phone, name, status, created_at, updated_at) VALUES(?1, 'x', 'lead', 1, 1)`);
  for (const p of [A, B, C, D]) contact.run(p);
  raw.prepare(`UPDATE contacts SET qualification = ?2 WHERE phone = ?1`).run(B, JSON.stringify({ audience: "kid" }));
  const fu = raw.prepare(
    `INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, note, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)`,
  );
  const msg = raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts, meta) VALUES(?1,?2,?3,?4,?5,NULL)`);
  const chain = (phone: string, day: number, rec: string, rows: [string, number, string][]): void => {
    const t = T(day);
    for (const [kind, due, status] of rows) {
      fu.run(phone, kind, due, status, `ns:2026-12-0${day}`, encodeChainNote({ rec, trial: t }), t - DAY);
    }
  };
  // A: trial Dec 1.
  chain(A, 1, "recA", [
    ["no_show_hoy", T(1) + 2 * H, "sent"],
    ["no_show_d2", T(3, 11), "sent"],
    ["no_show_d7", T(8, 11), "scheduled"],
  ]);
  msg.run("a1", A, "out_bot", "Hola, ¿qué pasó hoy?", T(1) + 2 * H + 200);
  msg.run("a2", A, "out_bot", "[template:no_show_d2_es]", T(3, 11) + 90);
  msg.run("a3", A, "in", "perdón, ando enfermo", T(3, 15));
  fu.run(A, "trial_confirm", T(3, 12), "sent", "recB", null, T(6)); // rebooked on Dec 6
  raw.prepare(`INSERT INTO kv(key, value) VALUES('resultado:recB', 'attended')`).run();
  // B: trial Dec 2, kids; hoy stopped by an unknown condition, d2 went as a kids template.
  chain(B, 2, "recC", [
    ["no_show_hoy", T(2) + 2 * H, "cancelled"],
    ["no_show_d2", T(4, 11), "sent"],
    ["no_show_d7", T(9, 11), "scheduled"],
  ]);
  msg.run("b1", B, "out_bot", "[template:no_show_d2_kids_es]", T(4, 11) + 30);
  // C: came; only the booking's hoy row exists and it was cancelled.
  chain(C, 3, "recD", [["no_show_hoy", T(3) + 2 * H, "cancelled"]]);
  // D: staff paused the bot; hoy skipped (ops_log), d2 free-form.
  chain(D, 4, "recE", [
    ["no_show_hoy", T(4) + 2 * H, "cancelled"],
    ["no_show_d2", T(6, 11), "sent"],
  ]);
  msg.run("d1", D, "out_bot", "Hola, te seguimos guardando tu día", T(6, 11) + 20);
  raw
    .prepare(`INSERT INTO ops_log(ts, level, kind, message, meta) VALUES(?1, 'info', 'post_trial', ?2, ?3)`)
    .run(T(4) + 2 * H + 60, "⏸️ no_show_hoy no enviado a x: bot en pausa", JSON.stringify({ phone: D, followupKind: "no_show_hoy" }));
}

test("loader: end-to-end summary from D1 rows", async () => {
  const { raw, env } = openDb();
  seed(raw);
  const r = await loadNoShowChainSummary(env, { days: 7, now: NOW });
  assert.equal(r.chainsAnalysed, 4);
  assert.equal(r.truncated, false);
  assert.equal(r.window.fromDate, "2026-11-30");
  assert.equal(r.window.toDate, "2026-12-06");
  // C came: not a no-show. A, B, D entered.
  assert.equal(r.totals.entered, 3);
  assert.equal(r.totals.stoppedBeforeFirstTouch, 1);
  assert.equal(r.totals.receivedMessage, 3);
  assert.equal(r.steps.hoy.all.sentFreeForm, 1); // A
  assert.equal(r.steps.hoy.all.skipped["staff_pause"], 1); // D
  assert.equal(r.steps.d2.all.sentTemplate, 2); // A (es), B (kids)
  assert.equal(r.steps.d2.all.sentFreeForm, 1); // D
  assert.equal(r.steps.d2.kids.sentTemplate, 1);
  assert.equal(r.steps.d2.adult.sentTemplate, 1);
  assert.equal(r.steps.d7.all.pending, 2);
  // A replied 4 h after d2, rebooked on Dec 6 (5 days after the class), came.
  assert.equal(r.steps.d2.all.outcomes.replied48h, 1);
  assert.equal(r.steps.d2.all.outcomes.rebooked14d, 1);
  assert.equal(r.steps.d2.all.outcomes.showedAtRebook, 1);
  assert.equal(r.steps.d2.all.outcomes.signedUp, 0);
  assert.equal(r.totals.rebooked14d, 1);
  assert.equal(r.totals.medianHoursToRebook, 120);
  assert.ok(r.budget.length >= 6);});

test("loader: empty window", async () => {
  const { env } = openDb();
  const r = await loadNoShowChainSummary(env, { days: 30, now: NOW });
  assert.equal(r.totals.entered, 0);
  assert.equal(r.totals.rebookShare, null);
  assert.equal(r.chainsAnalysed, 0);
});

test("every loader statement is an index SEARCH, bounded by LIMIT", async () => {
  const { raw, env, sqls } = openDb();
  seed(raw);
  await loadNoShowChainSummary(env, { days: 7, now: NOW });
  assert.ok(sqls.length >= 9 && sqls.length <= 25, `unexpected statement count ${sqls.length}`);
  for (const q of sqls) {
    const plan = raw
      .prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
      .all(...(q.binds as never[]))
      .map((p) => String((p as { detail: string }).detail));
    for (const line of plan) {
      assert.ok(!/^SCAN (followups|messages|ops_log|contacts|kv)\b/.test(line), `full scan in: ${q.sql}\n${plan.join("\n")}`);
    }
    assert.ok(plan.some((l) => /USING (COVERING )?INDEX|PRIMARY KEY|AUTOINDEX/.test(l)), `no index in: ${q.sql}\n${plan.join("\n")}`);
    if (/FROM (followups|messages|ops_log)/.test(q.sql)) assert.match(q.sql, /LIMIT/);
  }
});

test("a pre-migration ops_log (missing table) fails soft", async () => {
  const { raw, env } = openDb();
  seed(raw);
  raw.exec("DROP TABLE ops_log");
  const r = await loadNoShowChainSummary(env, { days: 7, now: NOW });
  assert.equal(r.totals.entered, 3); // D still entered via its d2 row
  assert.equal(r.steps.hoy.all.skipped["staff_pause"] ?? 0, 0);
});

test("pure helpers: ops reasons, markers, grouping, window, days", () => {
  assert.deepEqual(opsReasonOf("⏸️ no_show_d2 no enviado", JSON.stringify({ phone: "1", followupKind: "no_show_d2" })), {
    phone: "1",
    step: "d2",
    reason: "staff_pause",
  });
  assert.equal(
    opsReasonOf("x", JSON.stringify({ phone: "1", followupKind: "no_show_hoy", held: true, reason: "chat" }))?.reason,
    "held_no_mark",
  );
  assert.equal(opsReasonOf("📝 other", JSON.stringify({ phone: "1", followupKind: "post_trial_d0" })), null);
  assert.equal(opsReasonOf("⏸️", null), null);
  assert.equal(resultOfMarker("attended+lost"), "attended");
  assert.equal(resultOfMarker("none"), "unmarked");
  assert.equal(resultOfMarker(null), "unmarked");
  const w = windowForDays(7, NOW);
  assert.equal(w.to, cdmxToEpoch(2026, 12, 7));
  assert.equal(w.to - w.from, 7 * DAY);
  assert.equal(clampDays(null), 30);
  assert.equal(clampDays("500"), 90);
  assert.equal(clampDays("0"), 30);
  assert.equal(clampDays("7"), 7);
  // A legacy row without a trial note groups with the dated rows of the same class day.
  const t = T(1);
  const g = groupChains(
    [
      { phone: "1", kind: "no_show_hoy", due_at: t + 2 * H, status: "sent", note: encodeChainNote({ rec: "r", trial: t }) },
      { phone: "1", kind: "no_show_d3", due_at: cdmxToEpoch(2026, 12, 4, 11), status: "sent", note: null },
    ],
    cdmxToEpoch(2026, 11, 30),
    cdmxToEpoch(2026, 12, 7),
  );
  assert.equal(g.length, 1);
  assert.equal(g[0]?.rows.length, 2);
});

test("opsReasonOf reads the reason post-trial records since 2026-12-03 (meta.skip)", async () => {
  const { opsReasonOf } = await import("../src/services/no-show-results-db.js");
  const meta = JSON.stringify({ phone: "5215500000001", followupKind: "no_show_d2", skip: "template_error", detail: "no_show_d2_es: 132001" });
  assert.deepEqual(opsReasonOf("↪️ no_show_d2 no se envió (template_error).", meta), {
    phone: "5215500000001",
    step: "d2",
    reason: "template_error",
  });
  // Anything that is not a plain reason word is ignored.
  const odd = JSON.stringify({ phone: "5215500000001", followupKind: "no_show_d2", skip: "DROP TABLE" });
  assert.equal(opsReasonOf("x", odd), null);
});
