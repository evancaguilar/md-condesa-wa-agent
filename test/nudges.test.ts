import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeNudgeTimes,
  underNudgeCap,
  recordNudgeSend,
  nudgeCopy,
  armNudges,
  cancelNudges,
  processNudge,
  NUDGE_KINDS,
  SCHEDULED_NUDGE_KINDS,
  EXTENDED_NUDGE_KINDS,
  NUDGE_CAP,
  NUDGE_CAP_WINDOW_SECONDS,
  endsWithQuestion,
  gateOnOpenQuestion,
  OPEN_QUESTION_GUARD_SECONDS,
  extendedChainKinds,
} from "../src/cron/nudges.js";
import { CLIENT } from "../src/client.gen.js";
import { NUDGE_POLICY, SILENT, nudgeChainFor } from "../src/cron/nudge-policy.js";
import { classifyResult, normalizeResult } from "../src/services/airtable.js";
import { syncBookings } from "../src/cron/followups.js";
import { cdmxParts, cdmxToEpoch, DAY } from "../src/cron/time.js";
import { claimsBooking } from "../src/services/booking-claims.js";
import { isNudgePhrase } from "../src/cron/booking-recon-core.js";
import type { Contact, Env } from "../src/types.js";

/** The chain armNudges schedules for a SILENT lead (no reply after our first message) under the shipped nudgePolicy (d7 iff nudgeDay7). */
const LIVE_CHAIN: string[] = nudgeChainFor(NUDGE_POLICY, SILENT, 0, CLIENT.features.nudgeDay7 === true);

/** Next 09:00 CDMX strictly after `now` — a deterministic daytime base so the
 *  quiet-aware day-1 plan always yields all three nudges (no quiet shifting). */
function next9amBase(now: number): number {
  const p = cdmxParts(now);
  let base = cdmxToEpoch(p.year, p.month, p.day, 9, 0, 0);
  while (base <= now) base += DAY;
  return base;
}

// ---- tiny scriptable fake D1 (mirrors cron.test.ts) ----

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
  return {
    DB: db,
    AIRTABLE_BASE_ID: "appTest",
    AIRTABLE_TRIALS_TABLE: "Trials",
  } as unknown as Env;
}

function stubFetchOk(): void {
  (globalThis as { fetch: unknown }).fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { messages: [{ id: `wamid.${Math.random()}` }] };
    },
    async text() {
      return "";
    },
  });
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

// ---- computeNudgeTimes ----

test("computeNudgeTimes returns +1h and +8h (the +6h middle step was dropped)", () => {
  const base = 1_000_000;
  const times = computeNudgeTimes(base);
  assert.deepEqual(
    times.map((t) => [t.kind, t.dueAt]),
    [
      ["nudge_1h", base + 3600],
      ["nudge_8h", base + 8 * 3600],
    ],
  );
  assert.deepEqual([...SCHEDULED_NUDGE_KINDS], ["nudge_1h", "nudge_8h"]);
  // The dropped kind stays in the cancellation surface for pending rows.
  assert.ok(NUDGE_KINDS.includes("nudge_6h"));
});

// ---- open-question guard (B3) ----

test("endsWithQuestion: trailing emoji/space don't hide the '?'", () => {
  assert.equal(endsWithQuestion("¿Te late mañana a las 7?"), true);
  assert.equal(endsWithQuestion("¿Te late mañana a las 7? 🙂"), true);
  assert.equal(endsWithQuestion("¿Te late? 🙂 "), true);
  assert.equal(endsWithQuestion("Te espero mañana 🙌"), false);
  assert.equal(endsWithQuestion("Aquí está el link: https://x.y/z"), false);
  assert.equal(endsWithQuestion(""), false);
});

test("gateOnOpenQuestion: fresh bot question defers, 3h-old one sends", () => {
  const now = 1_000_000;
  const fresh = gateOnOpenQuestion({ body: "¿Te late mañana? 🙂", ts: now - 3600 }, now);
  assert.deepEqual(fresh, {
    send: false,
    retryAt: now - 3600 + OPEN_QUESTION_GUARD_SECONDS,
  });

  const old = gateOnOpenQuestion({ body: "¿Te late mañana? 🙂", ts: now - 3 * 3600 }, now);
  assert.deepEqual(old, { send: true });

  const notAQuestion = gateOnOpenQuestion(
    { body: "Te comparto el link: https://x.y/z", ts: now - 60 },
    now,
  );
  assert.deepEqual(notAQuestion, { send: true });

  assert.deepEqual(gateOnOpenQuestion(null, now), { send: true });
});

// ---- cap logic ----

test("underNudgeCap: empty kv is under cap", () => {
  assert.equal(underNudgeCap(null, 1000), true);
  assert.equal(underNudgeCap("{}", 1000), true);
  assert.equal(underNudgeCap("garbage-not-json", 1000), true);
});

test("underNudgeCap: at cap within window is NOT under", () => {
  const now = 10_000_000;
  const sends = [now - 10, now - 20, now - 30]; // 3 recent sends == NUDGE_CAP
  const kv = JSON.stringify({ sends });
  assert.equal(underNudgeCap(kv, now), false);
});

test("underNudgeCap: old sends outside 7-day window don't count", () => {
  const now = 10_000_000;
  const old = now - NUDGE_CAP_WINDOW_SECONDS - 100;
  const kv = JSON.stringify({ sends: [old, old, old] });
  assert.equal(underNudgeCap(kv, now), true);
});

test("recordNudgeSend appends and drops stale entries", () => {
  const now = 10_000_000;
  const stale = now - NUDGE_CAP_WINDOW_SECONDS - 5;
  const kv = JSON.stringify({ sends: [stale, now - 100] });
  const next = JSON.parse(recordNudgeSend(kv, now)) as { sends: number[] };
  // stale dropped, previous kept, new appended
  assert.deepEqual(next.sends, [now - 100, now]);
});

test("cap: NUDGE_CAP is 3", () => {
  assert.equal(NUDGE_CAP, 3);
});

// ---- copy ----

// Anchor week (CDMX): Mon 2026-08-24 … Sun 2026-08-30, same as next-slot.test.
const MON10 = cdmxToEpoch(2026, 8, 24, 10, 0, 0);

test("nudgeCopy: step 3 mentions free trial + adult booking link, personalizes", () => {
  const c = contact({
    name: "María López",
    qualification: JSON.stringify({ name: "María", discipline: "BJJ", audience: "adult" }),
  });
  const s1 = nudgeCopy(c, "nudge_1h", null, MON10);
  const s3 = nudgeCopy(c, "nudge_8h", null, MON10);
  assert.ok(s1.includes("María"));
  // "BJJ" is rendered with the client-facing program name.
  assert.ok(s1.includes("Jiu-Jitsu"), s1);
  assert.ok(/gratis/i.test(s3));
  assert.ok(s3.includes("https://mdcondesa.com/clase-prueba-adultos/"));
});

test("nudgeCopy: kids audience → kids link", () => {
  const c = contact({
    qualification: JSON.stringify({ audience: "kid" }),
  });
  assert.ok(
    nudgeCopy(c, "nudge_8h", null, MON10).includes("https://mdcondesa.com/clase-prueba-ninos/"),
  );
});

test("nudgeCopy: english lead gets english copy", () => {
  const c = contact({ lang: "en", name: "John" });
  const s3 = nudgeCopy(c, "nudge_8h", null, MON10);
  assert.ok(/free trial/i.test(s3));
  assert.ok(s3.includes("John"));
  assert.ok(s3.includes("I can save you a spot"), s3);
});

// ---- B2: every nudge proposes ONE concrete slot ----

test("nudgeCopy: adults close with a concrete slot from the real schedule", () => {
  const c = contact({ qualification: JSON.stringify({ discipline: "muay", audience: "adult" }) });
  for (const kind of NUDGE_KINDS) {
    const body = nudgeCopy(c, kind, null, MON10);
    assert.ok(
      // 18:00 = the real adult Muay class; 15:15 is Mini (pp) and must never
      // be proposed to an adult.
      body.includes("Te puedo apartar lugar en Muay Thai hoy a las 6:00 pm"),
      `${kind}: ${body}`,
    );
    assert.ok(body.includes("¿te late?"), `${kind}: ${body}`);
    // The open-ended catch-all that produced 248 useless nudges is gone.
    assert.ok(!/algo con lo que te pueda ayudar/i.test(body), kind);
  }
});

test("nudgeCopy: day-1 step 1 keeps the recon marker phrase", () => {
  // booking-recon-core.isNudgePhrase() excludes nudge bodies by this phrase.
  for (const q of [null, JSON.stringify({ audience: "kid" }), JSON.stringify({ discipline: "muay" })]) {
    const body = nudgeCopy(contact({ qualification: q }), "nudge_1h", null, MON10);
    assert.ok(/todav[ií]a no has agendado/i.test(body), body);
    assert.ok(isNudgePhrase(body), body);
  }
});

test("nudgeCopy: nudges never read as a completed booking claim", () => {
  for (const program of [null, JSON.stringify({ audience: "kid" })]) {
    for (const kind of NUDGE_KINDS) {
      const body = nudgeCopy(contact({ qualification: program }), kind, null, MON10);
      assert.ok(!claimsBooking(body) || isNudgePhrase(body), `${kind}: ${body}`);
    }
  }
});

test("nudgeCopy: kids/baby speak plural to the parent and propose a KID slot", () => {
  const kid = nudgeCopy(contact({ qualification: JSON.stringify({ audience: "kid" }) }), "nudge_1h", null, MON10);
  assert.ok(kid.includes("Les puedo apartar lugar"), kid);
  assert.ok(kid.includes("¿les late?"), kid);
  assert.ok(kid.includes("hoy a las 4:00 pm"), kid); // Mon 16:00 Kids Muay Thai (not pp Mini 15:15)
  assert.ok(kid.includes("https://mdcondesa.com/clase-prueba-ninos/"), kid);
  assert.ok(!kid.includes("clase-prueba-adultos"), kid);

  const baby = nudgeCopy(contact({}), "nudge_1h", "Baby Fight Club", MON10);
  assert.ok(baby.includes("Baby Fight Club"), baby);
  assert.ok(baby.includes("¿les late?"), baby);
  assert.ok(!baby.includes("clase-prueba-adultos"), baby);
});

test("nudgeCopy: a Kids CAMPAIGN lead (no qualification) gets kids copy + kids link", () => {
  const body = nudgeCopy(contact({}), "nudge_8h", "Kids Verano CDMX", MON10);
  assert.ok(body.includes("tu peque"), body);
  assert.ok(body.includes("https://mdcondesa.com/clase-prueba-ninos/"), body);
  assert.ok(!body.includes("clase-prueba-adultos"), body);
});

test("nudgeCopy: no slot available → generic link-only fallback, never a broken send", () => {
  const body = nudgeCopy(contact({}), "nudge_8h", null, MON10, []);
  assert.ok(body.includes("Puedes agendar tu día gratuito aquí:"), body);
  assert.ok(body.includes("https://mdcondesa.com/clase-prueba-adultos/"), body);
  assert.ok(!body.includes("apartar lugar"), body);
});

// ---- resultado normalization / classification ----

test("normalizeResult strips accents, lowercases, collapses whitespace", () => {
  assert.equal(normalizeResult("No asistió"), "no asistio");
  assert.equal(normalizeResult("  SE   INSCRIBIÓ "), "se inscribio");
  assert.equal(normalizeResult(null), "");
});

test("classifyResult matches all accent/case variants", () => {
  assert.equal(classifyResult("No asistió"), "no_show");
  assert.equal(classifyResult("no asistio"), "no_show");
  assert.equal(classifyResult("NO ASISTIÓ"), "no_show");
  assert.equal(classifyResult("Se inscribió"), "enrolled");
  assert.equal(classifyResult("se inscribio"), "enrolled");
  assert.equal(classifyResult("SE INSCRIBIÓ"), "enrolled");
  assert.equal(classifyResult("Pendiente"), null);
  assert.equal(classifyResult(""), null);
  assert.equal(classifyResult(null), null);
});

// ---- armNudges: cancels then inserts fresh for an eligible lead ----

test("armNudges: lead, no booking, under cap → cancels then schedules 2 nudges + the silent-lead extended chain", async () => {
  const inserted: { kind: unknown; recordId: unknown }[] = [];
  let cancelledNudges = false;
  // Daytime base so all three nudges land outside quiet hours (deterministic).
  const nowEpoch = next9amBase(Math.floor(Date.now() / 1000));
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT * FROM contacts"))
      return {
        first: contact({ last_inbound_at: nowEpoch, status: "lead" }),
      };
    // cancelFollowupsByKinds (re-arm clear)
    if (sql.startsWith("UPDATE followups SET status") && sql.includes("kind IN")) {
      cancelledNudges = true;
      return {};
    }
    // hasScheduledFollowupOfKind (booking check) → none
    if (sql.includes("SELECT 1 AS n FROM followups")) return { first: null };
    // kv cap read → empty
    if (sql.includes("SELECT value FROM kv")) return { first: null };
    if (sql.includes("INTO followups(")) {
      inserted.push({ kind: binds[1], recordId: binds[3] });
      return {};
    }
    return {};
  });

  await armNudges(envWith(db), "5215512345678");
  assert.equal(cancelledNudges, true);
  // 2026-11: the extended chain is armed with the day-1 plan, every time.
  assert.deepEqual(
    inserted.map((i) => i.kind),
    [...SCHEDULED_NUDGE_KINDS, ...LIVE_CHAIN],
  );
  // Day-1 rows carry a per-inbound token (d1:<last_inbound_at>), never '' — the
  // '' token let one cancelled row block every later re-arm of that kind.
  const dayOne = inserted.filter((i) => String(i.kind).match(/^nudge_\d+h$/));
  assert.ok(dayOne.every((i) => i.recordId === `d1:${nowEpoch}`));
  const ext = inserted.filter((i) => String(i.kind).startsWith("nudge_d"));
  assert.ok(ext.every((i) => String(i.recordId).startsWith("seq:")));
});

test("armNudges: contact with active booking → clears nudges, schedules nothing", async () => {
  const inserted: unknown[] = [];
  const nowEpoch = Math.floor(Date.now() / 1000);
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ last_inbound_at: nowEpoch, status: "lead" }) };
    if (sql.includes("SELECT 1 AS n FROM followups")) return { first: { n: 1 } }; // booking exists
    if (sql.includes("SELECT value FROM kv")) return { first: null };
    if (sql.includes("INTO followups(")) {
      inserted.push(binds);
      return {};
    }
    return {};
  });
  await armNudges(envWith(db), "5215512345678");
  assert.equal(inserted.length, 0);
});

test("armNudges: student status → no schedule", async () => {
  const inserted: unknown[] = [];
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "student" }) };
    if (sql.includes("INTO followups(")) {
      inserted.push(binds);
      return {};
    }
    return {};
  });
  await armNudges(envWith(db), "5215512345678");
  assert.equal(inserted.length, 0);
});

test("armNudges: over cap → no day-1 rows; the uncapped extended chain still arms", async () => {
  const inserted: unknown[] = [];
  const nowEpoch = Math.floor(Date.now() / 1000);
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ last_inbound_at: nowEpoch, status: "lead" }) };
    if (sql.includes("SELECT 1 AS n FROM followups")) return { first: null };
    // Only the cap key holds a value (a decline marker would stop the arm).
    if (sql.includes("SELECT value FROM kv"))
      return String(binds[0]).startsWith("nudge_count:")
        ? { first: { value: JSON.stringify({ sends: [nowEpoch, nowEpoch, nowEpoch] }) } }
        : { first: null };
    if (sql.includes("INTO followups(")) {
      inserted.push(binds[1]);
      return {};
    }
    return {};
  });
  await armNudges(envWith(db), "5215512345678");
  assert.deepEqual(inserted, LIVE_CHAIN);
});

test("cancelNudges: issues a kind-scoped cancel UPDATE", async () => {
  let sawKindCancel = false;
  const { db } = fakeDb((sql) => {
    if (sql.startsWith("UPDATE followups SET status") && sql.includes("kind IN")) {
      sawKindCancel = true;
    }
    return {};
  });
  await cancelNudges(envWith(db), "5215512345678");
  assert.equal(sawKindCancel, true);
});

// ---- processNudge (send-time re-verify) ----

test("processNudge: eligible lead → sends and records cap, returns sent", async () => {
  stubFetchOk();
  let kvWrote = false;
  const nowEpoch = Math.floor(Date.now() / 1000);
  const { db } = fakeDb((sql) => {
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "lead", last_inbound_at: nowEpoch }) };
    if (sql.includes("SELECT 1 AS n FROM followups")) return { first: null }; // no booking
    if (sql.includes("SELECT value FROM kv")) return { first: null };
    if (sql.startsWith("INSERT INTO kv")) {
      kvWrote = true;
      return {};
    }
    return {};
  });
  const res = await processNudge(envWith(db), "5215512345678", "nudge_1h", {
    sendText: async () => "wamid.1",
    isWindowClosed: () => false,
  });
  assert.equal(res, "sent");
  assert.equal(kvWrote, true);
});

test("processNudge: booking appeared before send → cancelled, no send", async () => {
  let sent = false;
  const { db } = fakeDb((sql) => {
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "lead", last_inbound_at: 1 }) };
    if (sql.includes("SELECT 1 AS n FROM followups")) return { first: { n: 1 } }; // booking now exists
    if (sql.includes("SELECT value FROM kv")) return { first: null };
    return {};
  });
  const res = await processNudge(envWith(db), "5215512345678", "nudge_6h", {
    sendText: async () => {
      sent = true;
      return "wamid";
    },
    isWindowClosed: () => false,
  });
  assert.equal(res, "cancelled");
  assert.equal(sent, false);
});

test("processNudge: opted-out → skipped_optout", async () => {
  const { db } = fakeDb((sql) => {
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "opted_out" }) };
    return {};
  });
  const res = await processNudge(envWith(db), "5215512345678", "nudge_8h", {
    sendText: async () => "x",
    isWindowClosed: () => false,
  });
  assert.equal(res, "skipped_optout");
});

// ---- F2/F4: syncBookings result watcher + nudge cancel-on-booking ----

test("syncBookings: future booking cancels nudge_* rows", async () => {
  const nowEpoch = Math.floor(Date.now() / 1000);
  const futureIso = new Date((nowEpoch + 3 * 86400) * 1000).toISOString();
  let nudgeCancelForBooking = false;
  const { db } = fakeDb((sql) => {
    if (sql.includes("SELECT value FROM kv")) return { first: { value: "2026-01-01T00:00:00Z" } };
    if (sql.startsWith("UPDATE followups SET status") && sql.includes("kind IN"))
      nudgeCancelForBooking = true;
    if (sql.includes("SELECT * FROM contacts")) return { first: null };
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        { id: "recX", phone: "5512345678", name: "Ana", trialDateTimeIso: futureIso, result: null },
      ];
    },
  };
  const count = await syncBookings(envWith(db), fakeAirtable);
  assert.equal(count, 1);
  assert.equal(nudgeCancelForBooking, true);
});

test("syncBookings: 'No asistió' result (trial today) → arms the no-show chain per phone, sends nothing inline, marks kv once", async () => {
  let sent = false;
  (globalThis as { fetch: unknown }).fetch = async () => {
    sent = true;
    return { ok: true, status: 200, async json() { return { messages: [{ id: "w" }] }; }, async text() { return ""; } };
  };
  let cancelledAll = false;
  const armed: { kind: string; key: unknown }[] = [];
  let kvMark: string | null = null;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      if (String(binds[0]).startsWith("resultado:")) return { first: null }; // not acted yet
      if (String(binds[0]).startsWith("no_show_held:")) return { first: null }; // chain never held
      if (String(binds[0]).startsWith("trial_attended:")) return { first: null }; // no row says they came
      return { first: { value: "2026-01-01T00:00:00Z" } };
    }
    if (sql.includes("INSERT OR IGNORE INTO followups")) {
      armed.push({ kind: String(binds[1]), key: binds[3] });
      return {};
    }
    if (sql.startsWith("UPDATE followups SET status") && !sql.includes("kind IN") && !sql.includes("kind ="))
      cancelledAll = true; // cancelFollowups (all kinds)
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "lead", last_inbound_at: Math.floor(Date.now() / 1000) }) };
    if (sql.startsWith("INSERT INTO kv")) {
      if (String(binds[0]).startsWith("resultado:")) kvMark = String(binds[1]);
      return {};
    }
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        {
          id: "recNS",
          phone: "5512345678",
          name: "Ana",
          trialDateTimeIso: new Date().toISOString(),
          result: "No asistió",
        },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  assert.equal(cancelledAll, false, "the chain's own rows must survive");
  assert.equal(sent, false, "every touch goes out from its row, after class + 2 h");
  assert.deepEqual(
    armed.map((a) => a.kind),
    ["no_show_hoy", "no_show_d2", "no_show_d7"],
  );
  assert.ok(armed.every((a) => String(a.key).startsWith("ns:")), "keyed per phone + date");
  assert.equal(kvMark, "no_show");
});

test("syncBookings: 'Se inscribió' result (trial today) → sets student, sends welcome, marks kv enrolled", async () => {
  stubFetchOk();
  let setStudent = false;
  let kvMark: string | null = null;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      if (String(binds[0]).startsWith("resultado:")) return { first: null };
      return { first: { value: "2026-01-01T00:00:00Z" } };
    }
    if (sql.startsWith("UPDATE contacts SET status") && binds[1] === "student") setStudent = true;
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "lead", last_inbound_at: Math.floor(Date.now() / 1000) }) };
    if (sql.startsWith("INSERT INTO kv")) {
      if (String(binds[0]).startsWith("resultado:")) kvMark = String(binds[1]);
      return {};
    }
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        {
          id: "recEN",
          phone: "5512345678",
          name: "Ana",
          trialDateTimeIso: new Date().toISOString(),
          result: "Se inscribió",
        },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  assert.equal(setStudent, true);
  assert.equal(kvMark, "enrolled");
});

test("syncBookings: stale 'Se inscribió' (old trial date) → tags student + kv silently, NO send", async () => {
  let sent = false;
  (globalThis as { fetch: unknown }).fetch = async () => {
    sent = true;
    return { ok: true, status: 200, async json() { return { messages: [{ id: "w" }] }; }, async text() { return ""; } };
  };
  let setStudent = false;
  let kvMark: string | null = null;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      if (String(binds[0]).startsWith("resultado:")) return { first: null }; // never acted
      return { first: { value: "2026-01-01T00:00:00Z" } };
    }
    if (sql.startsWith("UPDATE contacts SET status") && binds[1] === "student") setStudent = true;
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "lead", last_inbound_at: Math.floor(Date.now() / 1000) }) };
    if (sql.startsWith("INSERT INTO kv")) {
      if (String(binds[0]).startsWith("resultado:")) kvMark = String(binds[1]);
      return {};
    }
    return {};
  });
  const monthsAgo = new Date(Date.now() - 150 * 86400 * 1000).toISOString();
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        { id: "recOld", phone: "5512345678", name: "Valeria", trialDateTimeIso: monthsAgo, result: "Se inscribió" },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  assert.equal(setStudent, true, "still tags the contact as student");
  assert.equal(kvMark, "enrolled", "still records the act-once marker");
  assert.equal(sent, false, "must not send a ghost welcome");
});

test("syncBookings: result with NO trial date → acts silently, NO send", async () => {
  let sent = false;
  (globalThis as { fetch: unknown }).fetch = async () => {
    sent = true;
    return { ok: true, status: 200, async json() { return { messages: [{ id: "w" }] }; }, async text() { return ""; } };
  };
  let kvMark: string | null = null;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      if (String(binds[0]).startsWith("resultado:")) return { first: null };
      return { first: { value: "2026-01-01T00:00:00Z" } };
    }
    if (sql.includes("SELECT * FROM contacts"))
      return { first: contact({ status: "lead", last_inbound_at: Math.floor(Date.now() / 1000) }) };
    if (sql.startsWith("INSERT INTO kv")) {
      if (String(binds[0]).startsWith("resultado:")) kvMark = String(binds[1]);
      return {};
    }
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        { id: "recND", phone: "5512345678", name: "Ana", trialDateTimeIso: null, result: "No asistió" },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  assert.equal(kvMark, "no_show");
  assert.equal(sent, false);
});

test("syncBookings: 'Se inscribió' for an opted-out lead → bookkeeping only, status stays opted_out", async () => {
  let sent = false;
  (globalThis as { fetch: unknown }).fetch = async () => {
    sent = true;
    return { ok: true, status: 200, async json() { return { messages: [{ id: "w" }] }; }, async text() { return ""; } };
  };
  let setStudent = false;
  let cancelledAll = false;
  let kvMark: string | null = null;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      if (String(binds[0]).startsWith("resultado:")) return { first: null };
      return { first: { value: "2026-01-01T00:00:00Z" } };
    }
    if (sql.startsWith("UPDATE contacts SET status") && binds[1] === "student") setStudent = true;
    if (sql.includes("kind IN") && sql.includes("UPDATE followups SET status")) cancelledAll = true;
    if (sql.includes("SELECT * FROM contacts"))
      return {
        first: contact({ status: "opted_out", last_inbound_at: Math.floor(Date.now() / 1000) }),
      };
    if (sql.startsWith("INSERT INTO kv")) {
      if (String(binds[0]).startsWith("resultado:")) kvMark = String(binds[1]);
      return {};
    }
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        {
          id: "recBaja",
          phone: "5512345678",
          name: "Ana",
          trialDateTimeIso: new Date().toISOString(),
          result: "Se inscribió",
        },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  assert.equal(setStudent, false, "opted_out must not be overwritten by student");
  assert.equal(cancelledAll, true, "followups still cancelled");
  assert.equal(kvMark, "enrolled", "act-once marker still written");
  assert.equal(sent, false, "no welcome to a lead who asked for baja");
});

test("syncBookings: 'No asistió' for an opted-out lead → cancels + marks, no reschedule send", async () => {
  let sent = false;
  (globalThis as { fetch: unknown }).fetch = async () => {
    sent = true;
    return { ok: true, status: 200, async json() { return { messages: [{ id: "w" }] }; }, async text() { return ""; } };
  };
  let cancelledAll = false;
  let kvMark: string | null = null;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      if (String(binds[0]).startsWith("resultado:")) return { first: null };
      return { first: { value: "2026-01-01T00:00:00Z" } };
    }
    if (sql.includes("kind IN") && sql.includes("UPDATE followups SET status")) cancelledAll = true;
    if (sql.includes("SELECT * FROM contacts"))
      return {
        first: contact({ status: "opted_out", last_inbound_at: Math.floor(Date.now() / 1000) }),
      };
    if (sql.startsWith("INSERT INTO kv")) {
      if (String(binds[0]).startsWith("resultado:")) kvMark = String(binds[1]);
      return {};
    }
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        {
          id: "recBajaNS",
          phone: "5512345678",
          name: "Ana",
          trialDateTimeIso: new Date().toISOString(),
          result: "No asistió",
        },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  assert.equal(cancelledAll, true);
  assert.equal(kvMark, "no_show");
  assert.equal(sent, false);
});

test("syncBookings: result already acted (kv marker matches) → no re-send", async () => {
  let sent = false;
  (globalThis as { fetch: unknown }).fetch = async () => {
    sent = true;
    return { ok: true, status: 200, async json() { return { messages: [{ id: "w" }] }; }, async text() { return ""; } };
  };
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) {
      if (String(binds[0]).startsWith("resultado:")) return { first: { value: "no_show" } };
      return { first: { value: "2026-01-01T00:00:00Z" } };
    }
    if (sql.includes("SELECT * FROM contacts")) return { first: contact({}) };
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        { id: "recNS", phone: "5512345678", name: "Ana", trialDateTimeIso: null, result: "no asistio" },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  assert.equal(sent, false);
});
