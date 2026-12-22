import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isQuietHour,
  shiftOutOfQuiet,
  next8am,
  placeNudge3,
} from "../src/cron/quiet.js";
import {
  computeDayOnePlan,
  computeExtendedChain,
  extendedChainKinds,
  maybeArmExtended,
  processExtendedNudge,
  classifyProgram,
  extendedCopy,
  EXTENDED_NUDGE_KINDS,
} from "../src/cron/nudges.js";
import { cdmxToEpoch, cdmxParts, DAY } from "../src/cron/time.js";
import { FULL_CHAIN_POLICY } from "../src/cron/nudge-policy.js";
import { CLIENT } from "../src/client.gen.js";
import type { Contact, Env } from "../src/types.js";

// ---- tiny fake D1 (mirrors nudges.test.ts) ----

type Handler = (sql: string, binds: unknown[]) => {
  first?: unknown;
  all?: unknown[];
  changes?: number;
};

function fakeDb(handler: Handler): {
  db: D1Database;
  calls: { sql: string; binds: unknown[] }[];
} {
  const calls: { sql: string; binds: unknown[] }[] = [];
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt: D1PreparedStatement = {
      bind(...v: unknown[]) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        calls.push({ sql, binds });
        return (handler(sql, binds).first ?? null) as T | null;
      },
      async run() {
        calls.push({ sql, binds });
        return { results: [], meta: { changes: handler(sql, binds).changes ?? 1 } };
      },
      async all<T>() {
        calls.push({ sql, binds });
        return { results: (handler(sql, binds).all ?? []) as T[], meta: {} };
      },
    };
    return stmt;
  };
  return { db: { prepare: make }, calls };
}

function envWith(db: D1Database): Env {
  return { DB: db } as unknown as Env;
}

function contact(over: Partial<Contact>): Contact {
  return {
    phone: "5215512345678",
    name: null,
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}

// Fixed CDMX moments.
const D15 = (h: number, m = 0) => cdmxToEpoch(2026, 7, 15, h, m, 0);
const D16 = (h: number, m = 0) => cdmxToEpoch(2026, 7, 16, h, m, 0);

// ---- R1: isQuietHour / shiftOutOfQuiet ----

test("isQuietHour: window is 08:00–21:00 (owner 2026-10-11) — 21:00 on is quiet", () => {
  assert.equal(isQuietHour(D15(1)), true); // 1am
  assert.equal(isQuietHour(D15(7, 59)), true); // 7:59am
  assert.equal(isQuietHour(D15(8)), false); // 8:00 exactly allowed
  assert.equal(isQuietHour(D15(12)), false); // noon
  assert.equal(isQuietHour(D15(20, 55)), false); // 20:55 allowed (pull target)
  assert.equal(isQuietHour(D15(20, 59)), false);
  assert.equal(isQuietHour(D15(21)), true); // 21:00 quiet
  assert.equal(isQuietHour(D15(21, 30)), true); // the old 21:30 cluster (7 nudges, 2026-10-08)
  assert.equal(isQuietHour(D15(23)), true); // 11pm
});

test("shiftOutOfQuiet: 1am → 8am same day", () => {
  assert.equal(shiftOutOfQuiet(D15(1)), D15(8));
});

test("shiftOutOfQuiet: evening quiet → 8am next day; daytime unchanged", () => {
  assert.equal(shiftOutOfQuiet(D15(22)), D16(8));
  assert.equal(shiftOutOfQuiet(D15(23, 45)), D16(8));
  assert.equal(shiftOutOfQuiet(D15(14)), D15(14)); // in the clear
});

test("next8am is strictly after the input", () => {
  assert.equal(next8am(D15(7)), D15(8));
  assert.equal(next8am(D15(8)), D16(8)); // 8:00 → next day's 8:00
  assert.equal(next8am(D15(22)), D16(8));
});

// ---- R2: nudge-3 placement rule ----

test("placeNudge3: natural time is fine → keep", () => {
  const natural = D15(17); // 5pm
  const nudge2 = D15(15); // 3pm (earliest 5pm)
  const p = placeNudge3(natural, nudge2, D16(9), D15(9));
  assert.deepEqual(p, { dueAt: natural });
});

test("placeNudge3: 22:00 quiet + ≥2h satisfied → pull to 20:55", () => {
  const natural = D15(22);
  const nudge2 = D15(18); // earliest 20:00
  const p = placeNudge3(natural, nudge2, D16(12), D15(14));
  assert.deepEqual(p, { dueAt: D15(20, 55) });
});

test("placeNudge3: ≥2h guard fails → defer to next 08:00", () => {
  const natural = D15(22);
  const nudge2 = D15(20); // earliest 22:00 → 20:55 < 22:00, no pull
  const p = placeNudge3(natural, nudge2, D16(12), D15(14));
  assert.deepEqual(p, { dueAt: D16(8) });
});

test("placeNudge3: pull + defer both beyond window → drop", () => {
  const natural = D15(22);
  const nudge2 = D15(19); // earliest 21:00 → 20:55 too early, no pull
  const p = placeNudge3(natural, nudge2, D15(21), D15(14)); // window closes 21:00
  assert.deepEqual(p, { dropped: true });
});

// ---- computeDayOnePlan ----

test("computeDayOnePlan: daytime base → 2 nudges (+1h/+8h), none dropped", () => {
  const base = D15(9); // 09:00
  const plan = computeDayOnePlan(base, base);
  assert.equal(plan.nudge3Dropped, false);
  // B3: the +6h middle step is no longer scheduled.
  assert.deepEqual(
    plan.scheduled.map((s) => [s.kind, s.dueAt]),
    [
      ["nudge_1h", D15(10)],
      ["nudge_8h", D15(17)],
    ],
  );
});

test("computeDayOnePlan: evening base defers nudge 1 out of quiet; the close hands off to d2", () => {
  const base = D15(21); // 9pm → +1h=22:00 (quiet), +8h=05:00 (quiet)
  const plan = computeDayOnePlan(base, base);
  const one = plan.scheduled.find((s) => s.kind === "nudge_1h");
  // nudge_1h (22:00) → next 08:00.
  assert.equal(one?.dueAt, D16(8));
  // The closing nudge (05:00) can't be placed ≥2h later inside the window, so it
  // drops and the extended chain takes over — unchanged from the 3-step era.
  assert.equal(plan.nudge3Dropped, true);
  assert.equal(plan.extendedAnchor, D16(8));
  // The +6h middle step is never scheduled any more.
  assert.equal(
    plan.scheduled.some((s) => s.kind === "nudge_6h"),
    false,
  );
});

test("computeDayOnePlan: the closing nudge still keeps ≥2h after nudge 1", () => {
  const base = D15(7); // 07:00 → +1h = 08:00, +8h = 15:00
  const plan = computeDayOnePlan(base, base);
  const one = plan.scheduled.find((s) => s.kind === "nudge_1h");
  const close = plan.scheduled.find((s) => s.kind === "nudge_8h");
  assert.equal(one?.dueAt, D15(8));
  assert.equal(close?.dueAt, D15(15));
  assert.ok((close?.dueAt ?? 0) - (one?.dueAt ?? 0) >= 2 * 3600);
});

// ---- R3: extended chain timing ----

test("computeExtendedChain: 4 steps, each +24h off the previous, quiet-shifted", () => {
  const anchor = D15(10);
  const chain = computeExtendedChain(anchor);
  assert.deepEqual(chain.map((c) => c.kind), [...EXTENDED_NUDGE_KINDS]);
  // 10:00 + 24h stays 10:00 each day (never quiet)
  assert.deepEqual(
    chain.map((c) => c.dueAt),
    [D16(10), cdmxToEpoch(2026, 7, 17, 10, 0, 0), cdmxToEpoch(2026, 7, 18, 10, 0, 0), cdmxToEpoch(2026, 7, 19, 10, 0, 0)],
  );
});

test("computeExtendedChain: quiet anchor shifts d2 to 08:00, chain continues", () => {
  const anchor = D15(7); // 7am (quiet) — +24h = 7am D16 → 08:00 D16
  const chain = computeExtendedChain(anchor);
  assert.equal(chain[0]?.dueAt, D16(8));
  assert.equal(chain[1]?.dueAt, cdmxToEpoch(2026, 7, 17, 8, 0, 0));
});

// ---- classifyProgram ----

test("classifyProgram: baby by discipline, baby by campaign, kids by audience, else adults", () => {
  assert.equal(
    classifyProgram(contact({ qualification: JSON.stringify({ discipline: "Baby Fight Club" }) })),
    "baby",
  );
  assert.equal(classifyProgram(contact({}), "Promo Baby CDMX"), "baby");
  assert.equal(
    classifyProgram(contact({ qualification: JSON.stringify({ audience: "kid" }) })),
    "kids",
  );
  assert.equal(
    classifyProgram(contact({ qualification: JSON.stringify({ audience: "adult", discipline: "BJJ" }) })),
    "adults",
  );
  assert.equal(classifyProgram(null), "adults");
});

// ---- extended copy ----

test("extendedCopy: program links + CTA present, last step is a warm goodbye", () => {
  const adultsD2 = extendedCopy(contact({ name: "Ana" }), "nudge_d2", "adults");
  assert.ok(adultsD2.includes("https://mdcondesa.com/clase-prueba-adultos/"));
  assert.ok(adultsD2.includes("Ana"));

  const kidsD3 = extendedCopy(contact({}), "nudge_d3", "kids");
  assert.ok(kidsD3.includes("https://mdcondesa.com/clase-prueba-ninos/"));

  const babyD5 = extendedCopy(contact({}), "nudge_d5", "baby");
  assert.ok(babyD5.includes("https://mdcondesa.com/clase-prueba-ninos/"));
  assert.ok(/último mensaje/i.test(babyD5));
});

// ---- resume (maybeArmExtended) — replaced the 30d seq_done guard, 2026-11 ----

test("maybeArmExtended: nothing sent yet → schedules d2–d5 under the seq:<anchor> token, no seq_done", async () => {
  const inserted: { kind: unknown; token: unknown; dueAt: unknown }[] = [];
  let seqDoneSet = false;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT DISTINCT kind FROM followups")) return { all: [] };
    if (sql.includes("INTO followups(")) {
      inserted.push({ kind: binds[1], dueAt: binds[2], token: binds[3] });
      return {};
    }
    if (sql.startsWith("INSERT INTO kv") && String(binds[0]).startsWith("seq_done:")) seqDoneSet = true;
    return {};
  });
  await maybeArmExtended(envWith(db), "5215512345678", D15(10), false, FULL_CHAIN_POLICY);
  assert.deepEqual(inserted.map((i) => i.kind), [...EXTENDED_NUDGE_KINDS]);
  assert.ok(inserted.every((i) => i.token === `seq:${D15(10)}`));
  assert.equal(inserted[0]?.dueAt, D16(10));
  assert.equal(seqDoneSet, false);
});

test("maybeArmExtended: steps already sent in 30d are skipped, the rest follow the new anchor", async () => {
  const inserted: { kind: unknown; dueAt: unknown }[] = [];
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT DISTINCT kind FROM followups")) {
      return { all: [{ kind: "nudge_d2" }, { kind: "nudge_d3" }] };
    }
    if (sql.includes("INTO followups(")) {
      inserted.push({ kind: binds[1], dueAt: binds[2] });
      return {};
    }
    return {};
  });
  await maybeArmExtended(envWith(db), "5215512345678", D15(10), false, FULL_CHAIN_POLICY);
  assert.deepEqual(inserted, [
    { kind: "nudge_d4", dueAt: D16(10) },
    { kind: "nudge_d5", dueAt: cdmxToEpoch(2026, 7, 17, 10, 0, 0) },
  ]);
});

test("maybeArmExtended: the whole chain already sent → nothing new; a failed lookup arms nothing", async () => {
  const inserted: unknown[] = [];
  const { db } = fakeDb((sql) => {
    if (sql.includes("SELECT DISTINCT kind FROM followups")) {
      return { all: EXTENDED_NUDGE_KINDS.map((kind) => ({ kind })) };
    }
    if (sql.includes("INTO followups(")) inserted.push(1);
    return {};
  });
  await maybeArmExtended(envWith(db), "5215512345678", D15(10), false, FULL_CHAIN_POLICY);
  assert.equal(inserted.length, 0);

  const { db: broken } = fakeDb((sql) => {
    if (sql.includes("SELECT DISTINCT kind FROM followups")) throw new Error("D1 overloaded");
    if (sql.includes("INTO followups(")) inserted.push(1);
    return {};
  });
  await maybeArmExtended(envWith(broken), "5215512345678", D15(10), false, FULL_CHAIN_POLICY);
  assert.equal(inserted.length, 0);
});

test("computeExtendedChain: with d7 the closing step lands 48h after d5", () => {
  const chain = computeExtendedChain(D15(10), extendedChainKinds(true));
  assert.deepEqual(chain.map((c) => c.kind), [...EXTENDED_NUDGE_KINDS, "nudge_d7"]);
  assert.equal(chain[4]!.dueAt - chain[3]!.dueAt, 2 * DAY);
  assert.deepEqual(extendedChainKinds(false), [...EXTENDED_NUDGE_KINDS]);
});

// ---- extended-drip template fallback (the 2026-09-21 param audit) ---------

/**
 * A fake D1 for processExtendedNudge: an eligible lead, no booking, no recent
 * messages. `name` is the contact's push name.
 */
function extendedDb(name: string | null) {
  return fakeDb((sql) => {
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ name, status: "lead" }) };
    if (sql.includes("SELECT 1 AS n FROM followups")) return { first: null };
    if (sql.includes("FROM messages")) return { all: [] };
    return {};
  });
}

function extendedDeps(
  calls: unknown[][],
  opts: { templateError?: string } = {},
) {
  class Closed extends Error {}
  return {
    async sendText(): Promise<string> {
      throw new Closed(); // window closed ⇒ take the template path
    },
    async sendTemplate(
      _e: Env,
      _p: string,
      name: string,
      lang: string,
      components?: unknown[],
    ): Promise<string> {
      calls.push([name, lang, components]);
      if (opts.templateError) throw new Error(opts.templateError);
      return "wamid.1";
    },
    templateName: (base: string, lang: string) =>
      lang === "en" ? `${base}_en` : `${base}_es`,
    isWindowClosed: (err: unknown) => err instanceof Closed,
    campaignName: async () => null,
    // Template mechanics, not the engagement cut (test/nudge-policy.test.ts).
    policy: FULL_CHAIN_POLICY,
  };
}

test("processExtendedNudge: the template fallback sends {{1}} = first name", async () => {
  // All 12 nudge_d*_es bodies declare {{1}}. Sending zero parameters (the bug
  // until 2026-09-21) fails at Graph with 132000 — every out-of-window d2–d5.
  const calls: unknown[][] = [];
  const { db } = extendedDb("Ana Pérez");
  const res = await processExtendedNudge(
    envWith(db),
    "5215512345678",
    "nudge_d2",
    extendedDeps(calls),
  );
  assert.deepEqual(res, { outcome: "sent" });
  // The rewritten day-2 template goes first (2026-12-21), same {{1}}.
  assert.deepEqual(calls[0], [
    "nudge_d2v2_adults_es",
    "es",
    [{ type: "body", parameters: [{ type: "text", text: "Ana" }] }],
  ]);
  assert.equal(calls.length, 1);
});

test("processExtendedNudge: until Meta approves v2, the approved v1 template goes out with the same parameters", async () => {
  const calls: unknown[][] = [];
  const { db } = extendedDb("Ana Pérez");
  const deps = extendedDeps(calls);
  const send = deps.sendTemplate;
  deps.sendTemplate = async (e, p, name, lang, components) => {
    await send(e, p, name, lang, components);
    if (name.includes("v2")) throw new Error("WA send failed (404) [132001]: Template name does not exist in the translation");
    return "wamid.1";
  };
  const res = await processExtendedNudge(envWith(db), "5215512345678", "nudge_d2", deps);
  assert.deepEqual(res, { outcome: "sent" });
  assert.deepEqual(calls.map((c) => c[0]), ["nudge_d2v2_adults_es", "nudge_d2_adults_es"]);
  assert.deepEqual(calls[0]![2], calls[1]![2]);
});

test("processExtendedNudge: a nameless lead gets the readable filler, never ''", async () => {
  const calls: unknown[][] = [];
  const { db } = extendedDb("info@gimnasio.com"); // greetingName rejects it
  // d4: still a {{1}} template whatever nudgeDay7 is (d5 goes zero-param with it on).
  await processExtendedNudge(
    envWith(db),
    "5215512345678",
    "nudge_d4",
    extendedDeps(calls),
  );
  assert.deepEqual(calls[0]![2], [
    { type: "body", parameters: [{ type: "text", text: "qué tal" }] },
  ]);
});

async function withDay7(on: boolean, fn: () => Promise<void>): Promise<void> {
  const flags = CLIENT.features as { nudgeDay7?: boolean };
  const prev = flags.nudgeDay7;
  flags.nudgeDay7 = on;
  try {
    await fn();
  } finally {
    flags.nudgeDay7 = prev;
  }
}

test("processExtendedNudge: flag off, d5 sends the approved nudge_d5_* with {{1}}", async () => {
  await withDay7(false, async () => {
    const calls: unknown[][] = [];
    const { db } = extendedDb("Ana");
    const res = await processExtendedNudge(envWith(db), "5215512345678", "nudge_d5", extendedDeps(calls));
    assert.deepEqual(res, { outcome: "sent" });
    assert.deepEqual(calls[0], [
      "nudge_d5_adults_es",
      "es",
      [{ type: "body", parameters: [{ type: "text", text: "Ana" }] }],
    ]);
  });
});

test("processExtendedNudge: flag on, d5 sends nudge_d5v2_* with ZERO parameters", async () => {
  // The v2 bodies have no {{1}}: a parameter there fails at Graph with 132000.
  await withDay7(true, async () => {
    const calls: unknown[][] = [];
    const { db } = extendedDb("Ana");
    const res = await processExtendedNudge(envWith(db), "5215512345678", "nudge_d5", extendedDeps(calls));
    assert.deepEqual(res, { outcome: "sent" });
    assert.deepEqual(calls[0], ["nudge_d5v2_adults_es", "es", []]);
  });
});

test("processExtendedNudge: flag on, d7 sends nudge_d7v2_* with ZERO parameters; d2 keeps {{1}}", async () => {
  await withDay7(true, async () => {
    const calls: unknown[][] = [];
    const { db } = extendedDb("Ana");
    const res = await processExtendedNudge(envWith(db), "5215512345678", "nudge_d7", extendedDeps(calls));
    assert.deepEqual(res, { outcome: "sent" });
    assert.deepEqual(calls[0], ["nudge_d7v2_adults_es", "es", []]);

    const { db: db2 } = extendedDb("Ana");
    await processExtendedNudge(envWith(db2), "5215512345678", "nudge_d2", extendedDeps(calls));
    assert.deepEqual(calls[1], [
      "nudge_d2v2_adults_es",
      "es",
      [{ type: "body", parameters: [{ type: "text", text: "Ana" }] }],
    ]);
  });
});

test("processExtendedNudge: 132001 is 'not approved'; 132000 is our bug", async () => {
  const { db } = extendedDb("Ana");
  const missing = await processExtendedNudge(
    envWith(db),
    "5215512345678",
    "nudge_d2",
    extendedDeps([], { templateError: "WA send failed (400) [132001]: nope" }),
  );
  assert.equal(missing.outcome, "template_missing");
  assert.equal(missing.outcome === "template_missing" && missing.missing, true);

  const { db: db2 } = extendedDb("Ana");
  const ourBug = await processExtendedNudge(
    envWith(db2),
    "5215512345678",
    "nudge_d2",
    extendedDeps([], { templateError: "WA send failed (400) [132000]: params" }),
  );
  assert.equal(ourBug.outcome === "template_missing" && ourBug.missing, false);
  assert.ok(ourBug.outcome === "template_missing" && /132000/.test(ourBug.error));
});
