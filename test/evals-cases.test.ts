import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { EVAL_PHONE, buildContext, validateCase, type EvalCase } from "../evals/lib/case.js";

const DIR = "evals/cases";
const files = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
const cases = files.map((f) => ({ file: f, raw: JSON.parse(readFileSync(`${DIR}/${f}`, "utf8")) as EvalCase }));

test("evals/cases: every case file is valid, id = file name, ids unique", () => {
  assert.ok(cases.length >= 20, `expected the seed cases, found ${cases.length}`);
  const problems = cases.flatMap(({ file, raw }) => [
    ...validateCase(raw),
    ...(raw.id === file.replace(/\.json$/, "") ? [] : [`${file}: id ${raw.id} != file name`]),
  ]);
  assert.deepEqual(problems, []);
  assert.equal(new Set(cases.map((c) => c.raw.id)).size, cases.length);
});

test("evals/cases: the two promo cases are pending, nothing else is", () => {
  const pending = cases.filter((c) => c.raw.pending).map((c) => `${c.raw.id}:${c.raw.pending}`);
  assert.equal(pending.length, 2);
  assert.ok(pending.every((p) => p.endsWith(":promos")));
});

test("validateCase: catches a wrong weekday, a phone number, a bad history and an unknown expectation", () => {
  const good: EvalCase = {
    id: "x-case",
    title: "t",
    source: "audit 2026-12-01",
    now: "2026-12-07T17:59",
    weekday: "lun",
    history: [{ dir: "in", body: "hola", minutesBefore: 0 }],
    expect: [{ type: "schedule_valid" }],
  };
  assert.deepEqual(validateCase(good), []);
  assert.match(validateCase({ ...good, weekday: "mar" })[0]!, /is a lun/);
  assert.match(validateCase({ ...good, now: "2026-02-31T10:00" })[0]!, /real date/);
  assert.match(validateCase({ ...good, history: [{ dir: "out_bot", body: "hola", minutesBefore: 0 }] })[0]!, /lead's/);
  assert.match(
    validateCase({
      ...good,
      history: [
        { dir: "in", body: "a", minutesBefore: 1 },
        { dir: "in", body: "b", minutesBefore: 5 },
      ],
    })[0]!,
    /older than/,
  );
  assert.match(validateCase({ ...good, expect: [{ type: "nope" } as never] })[0]!, /unknown expectation/);
  assert.match(validateCase({ ...good, title: "llama al 5512345678" })[0]!, /digit run/);
  assert.match(validateCase({ ...good, title: "escribe a x@y.com" })[0]!, /@/);
  assert.match(validateCase({ ...good, id: "Bad Id" })[0]!, /kebab/);
});

test("buildContext: pins the clock, makes history relative to the real now, mirrors production fields", () => {
  const c: EvalCase = {
    id: "ctx-case",
    title: "t",
    source: "audit 2026-12-01",
    now: "2026-12-08T00:48",
    weekday: "mar",
    contact: {
      qualification: { audience: "kid", child_age_months: 54 },
      campaign: { name: "Baby Fight Club", info: "x" },
      ad: { headline: "H", body: "B" },
    },
    recordedBooking: { trialDate: "2026-12-09", trialTime: "19:00" },
    history: [
      { dir: "out_bot", body: "¿Qué edad tiene?", minutesBefore: 10 },
      { dir: "in", body: "Hi! Do you have classes for my kid?", minutesBefore: 0 },
    ],
    expect: [{ type: "language", is: "en" }],
  };
  const { ctx, env } = buildContext(c, 1_800_000_000);
  assert.equal(ctx.nowCdmx, "2026-12-08T00:48");
  assert.equal(ctx.weekday, "martes");
  assert.equal(ctx.phone, EVAL_PHONE);
  assert.match(EVAL_PHONE, /^52155000000\d\d$/);
  assert.equal(ctx.windowOpen, true);
  assert.equal(ctx.trainingWheels, false);
  assert.deepEqual(ctx.history.map((m) => m.ts), [1_800_000_000 - 600, 1_800_000_000]);
  assert.deepEqual(ctx.history.map((m) => m.direction), ["out_bot", "in"]);
  assert.equal(ctx.contact.lang, "en", "language follows the lead's last message, like inbound.ts");
  assert.equal(JSON.parse(ctx.contact.qualification!).child_age_months, 54);
  assert.deepEqual(ctx.campaign, { name: "Baby Fight Club", info: "x" });
  assert.deepEqual(ctx.adRef, { headline: "H", body: "B", sourceId: null });
  assert.equal(JSON.parse(ctx.contact.ad_ref!).headline, "H");
  assert.deepEqual(ctx.recordedBooking, { ts: 1_800_000_000 - 3600, trialDate: "2026-12-09", trialTime: "19:00" });
  assert.equal(env.lastLeadText, "Hi! Do you have classes for my kid?");
  assert.equal(env.nowCdmx, ctx.nowCdmx);
});

test("buildContext: weekday names carry the accent production uses", () => {
  const base = { id: "w", title: "t", source: "s", history: [{ dir: "in" as const, body: "hola", minutesBefore: 0 }], expect: [] };
  assert.equal(buildContext({ ...base, now: "2026-12-02T10:00", weekday: "mie" }, 0).ctx.weekday, "miércoles");
  assert.equal(buildContext({ ...base, now: "2026-12-05T10:00", weekday: "sab" }, 0).ctx.weekday, "sábado");
});
