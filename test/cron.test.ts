import { test } from "node:test";
import assert from "node:assert/strict";

import {
  clampToWindow,
  cdmxToEpoch,
  cdmxParts,
  cdmxIso,
  cdmxDateStr,
  cdmxMonthStr,
  CDMX_OFFSET_SECONDS,
} from "../src/cron/time.js";
import { computeTrialSequence, scheduleTrialSequence, syncBookings, runDueFollowups } from "../src/cron/followups.js";
import { normalizeMxPhone } from "../src/services/airtable.js";
import { runBudgetReport } from "../src/cron/budget.js";
import type { Env, Followup } from "../src/types.js";

// ---- a tiny scriptable fake D1 ----

type Handler = (sql: string, binds: unknown[]) => {
  first?: unknown;
  all?: unknown[];
  changes?: number;
};

function fakeDb(handler: Handler): { db: D1Database; calls: { sql: string; binds: unknown[] }[] } {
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

// A representative CDMX moment: 2026-07-12 (Sunday) 14:00 CDMX == 20:00 UTC.
const JUL12_1400 = cdmxToEpoch(2026, 7, 12, 14, 0, 0);

// ---- time math ----

test("CDMX offset is a fixed UTC-6", () => {
  assert.equal(CDMX_OFFSET_SECONDS, -6 * 3600);
  const p = cdmxParts(JUL12_1400);
  assert.equal(p.hour, 14);
  assert.equal(p.day, 12);
  // round-trip
  assert.equal(cdmxToEpoch(p.year, p.month, p.day, p.hour, 0, 0), JUL12_1400);
});

test("cdmxIso emits fixed -06:00 offset", () => {
  assert.equal(cdmxIso("2026-07-12", "18:30"), "2026-07-12T18:30:00-06:00");
});

test("cdmxDateStr / cdmxMonthStr", () => {
  assert.equal(cdmxDateStr(JUL12_1400), "2026-07-12");
  assert.equal(cdmxMonthStr(JUL12_1400), "2026-07");
  // 23:30 UTC on the 12th is still 17:30 CDMX same day
  const late = cdmxToEpoch(2026, 7, 12, 23, 30, 0);
  assert.equal(cdmxDateStr(late), "2026-07-12");
});

test("clampToWindow: before 09:00 pushes to 09:00 same day", () => {
  const early = cdmxToEpoch(2026, 7, 12, 6, 0, 0); // 6am CDMX
  assert.equal(clampToWindow(early), cdmxToEpoch(2026, 7, 12, 9, 0, 0));
});

test("clampToWindow: at/after 21:00 pushes to 09:00 next day", () => {
  const night = cdmxToEpoch(2026, 7, 12, 22, 0, 0);
  assert.equal(clampToWindow(night), cdmxToEpoch(2026, 7, 13, 9, 0, 0));
  const exactly9pm = cdmxToEpoch(2026, 7, 12, 21, 0, 0);
  assert.equal(clampToWindow(exactly9pm), cdmxToEpoch(2026, 7, 13, 9, 0, 0));
});

test("clampToWindow: inside window unchanged", () => {
  assert.equal(clampToWindow(JUL12_1400), JUL12_1400);
});

// ---- sequence timing ----

test("computeTrialSequence positions the steps in-window (no Slack attendance step since 2026-09-18)", () => {
  const trial = cdmxToEpoch(2026, 7, 15, 19, 0, 0); // Wed 7pm CDMX
  const booked = cdmxToEpoch(2026, 7, 13, 14, 0, 0); // booked Mon 2pm CDMX
  const steps = computeTrialSequence(trial, { nowEpoch: booked });
  const byKind = Object.fromEntries(
    steps.map((s) => [s.note === "attendance_check" ? "attendance" : s.kind, s]),
  );

  // trial_confirm at booking time (2pm is in-window so unchanged)
  assert.equal(byKind["trial_confirm"].dueAt, booked);
  // day_before 18:00 the previous day (14th)
  assert.equal(byKind["day_before"].dueAt, cdmxToEpoch(2026, 7, 14, 18, 0, 0));
  // same_day −4h == 15:00 CDMX, in-window
  assert.equal(byKind["same_day"].dueAt, cdmxToEpoch(2026, 7, 15, 15, 0, 0));
  // attendance is Airtable-only now: no attendance_check step is scheduled
  assert.ok(!steps.some((s) => s.kind === "attendance_check"));
});

test("computeTrialSequence clamps an out-of-window booking-time confirm", () => {
  const trial = cdmxToEpoch(2026, 7, 15, 7, 0, 0); // 7am class
  const booked = cdmxToEpoch(2026, 7, 13, 23, 0, 0); // booked at 11pm
  const steps = computeTrialSequence(trial, { nowEpoch: booked });
  const confirm = steps.find((s) => s.kind === "trial_confirm")!;
  assert.equal(confirm.dueAt, cdmxToEpoch(2026, 7, 14, 9, 0, 0)); // clamped to 9am next day
});

test("computeTrialSequence omits trial_confirm for chat bookings", () => {
  const trial = cdmxToEpoch(2026, 7, 15, 19, 0, 0);
  const booked = cdmxToEpoch(2026, 7, 13, 14, 0, 0);
  const steps = computeTrialSequence(trial, { includeConfirm: false, nowEpoch: booked });
  assert.equal(steps.length, 2);
  assert.ok(!steps.some((s) => s.kind === "trial_confirm"));
});

// The 2026-09-28 incident: a Google-ads lead booked at 13:06 for 18:00 the
// same day and got "te recordamos tu clase MAÑANA" at 13:10, because the
// day-before slot (18:00 yesterday) was already past and the cron fires
// anything past-due on its next tick.
test("computeTrialSequence: same-day booking gets NO day_before reminder", () => {
  const trial = cdmxToEpoch(2026, 9, 28, 18, 0, 0); // today 6 pm
  const booked = cdmxToEpoch(2026, 9, 28, 13, 6, 0); // booked 1:06 pm
  const steps = computeTrialSequence(trial, { includeConfirm: false, nowEpoch: booked });
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["same_day"],
  );
  // same_day still fires at class − 4h (14:00), which is ahead of the booking
  assert.equal(steps[0]!.dueAt, cdmxToEpoch(2026, 9, 28, 14, 0, 0));
});

test("computeTrialSequence: booked inside 4h of the class → no reminders at all", () => {
  const trial = cdmxToEpoch(2026, 9, 28, 18, 0, 0);
  const booked = cdmxToEpoch(2026, 9, 28, 15, 30, 0);
  const steps = computeTrialSequence(trial, { includeConfirm: false, nowEpoch: booked });
  assert.deepEqual(steps, []);
});

test("computeTrialSequence: booked after 18:00 for tomorrow → same_day only", () => {
  const trial = cdmxToEpoch(2026, 9, 29, 18, 0, 0);
  const booked = cdmxToEpoch(2026, 9, 28, 20, 0, 0);
  const steps = computeTrialSequence(trial, { includeConfirm: false, nowEpoch: booked });
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["same_day"],
  );
});

test("computeTrialSequence: nothing is scheduled at or after class start", () => {
  // 09:00 class booked the night before: day_before (18:00 yesterday) is behind
  // → dropped; the web-form confirm (clamped to 09:00 = class start) is dropped.
  // Since 2026-10-03 the same_day reminder goes 1 h before (08:00) instead of
  // being dropped, so it is the ONE step left — and it is before class.
  const trial = cdmxToEpoch(2026, 9, 29, 9, 0, 0);
  const booked = cdmxToEpoch(2026, 9, 28, 23, 0, 0);
  const steps = computeTrialSequence(trial, { nowEpoch: booked });
  assert.deepEqual(steps, [{ kind: "same_day", dueAt: cdmxToEpoch(2026, 9, 29, 8, 0, 0) }]);
  for (const s of steps) assert.ok(s.dueAt < trial);
});

test("computeTrialSequence: a web-form booking days ahead keeps all three steps", () => {
  const trial = cdmxToEpoch(2026, 10, 2, 18, 0, 0);
  const booked = cdmxToEpoch(2026, 9, 28, 13, 0, 0);
  const steps = computeTrialSequence(trial, { nowEpoch: booked });
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["trial_confirm", "day_before", "same_day"],
  );
});

test("scheduleTrialSequence: a rebook re-arms the reminders at the new slot and retires the dropped step", async () => {
  const upserts: { kind: string; dueAt: number; recordId: unknown; note?: unknown }[] = [];
  const cancelled: string[] = [];
  const cancelledOthers: unknown[][] = [];
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("ON CONFLICT(phone, kind, airtable_record_id)")) {
      upserts.push({ kind: String(binds[1]), dueAt: Number(binds[2]), recordId: binds[3], note: binds[4] });
      return {};
    }
    if (sql.includes("airtable_record_id NOT LIKE")) {
      cancelledOthers.push(binds);
      return {};
    }
    if (sql.includes("WHERE phone = ?1 AND kind = ?2 AND airtable_record_id = ?3")) {
      cancelled.push(String(binds[1]));
      return {};
    }
    return {};
  });
  // Moved to today 6 pm at 1 pm: same_day re-armed (upsert), day_before retired.
  const iso = "2026-09-28T18:00:00-06:00";
  await scheduleTrialSequence(envWith(db), "5215512345678", "recX", iso, {
    includeConfirm: false,
    nowEpoch: cdmxToEpoch(2026, 9, 28, 13, 0, 0),
  });
  const trial = cdmxToEpoch(2026, 9, 28, 18, 0, 0);
  assert.deepEqual(upserts, [
    // reminders remember the class they were armed for (send-time guard)
    { kind: "same_day", dueAt: cdmxToEpoch(2026, 9, 28, 14, 0, 0), recordId: "recX", note: `trial:${trial}` },
    // the second ask: 90 min after the reminder, only sent when nobody answers
    { kind: "reconfirm", dueAt: cdmxToEpoch(2026, 9, 28, 15, 30, 0), recordId: "recX", note: `trial:${trial}` },
    // the first no-show touch rides with the booking: class + 2 h, per phone + date
    { kind: "no_show_hoy", dueAt: trial + 2 * 3600, recordId: "ns:2026-09-28", note: `rec:recX;trial:${trial}` },
  ]);
  assert.deepEqual(cancelled, ["day_before"]);
  // reminders of any OTHER booking record for this phone are cancelled, and a
  // no-show touch armed for another date
  // (+ a second ask armed for that date under another record)
  assert.equal(cancelledOthers.length, 3);
  assert.deepEqual(cancelledOthers[0]!.slice(0, 3), ["5215512345678", "recX", "recX#%"]);
  assert.ok(
    cancelledOthers.some((b) => JSON.stringify(b.slice(0, 4)) === JSON.stringify(["5215512345678", "ns:2026-09-28", "ns:2026-09-28#%", "no_show_hoy"])),
    JSON.stringify(cancelledOthers),
  );
});

// ---- phone normalization ----

test("normalizeMxPhone shapes to 521 + 10 digits", () => {
  assert.equal(normalizeMxPhone("5512345678"), "5215512345678"); // bare local
  assert.equal(normalizeMxPhone("525512345678"), "5215512345678"); // 52 + 10
  assert.equal(normalizeMxPhone("5215512345678"), "5215512345678"); // already ok
  assert.equal(normalizeMxPhone("+52 55 1234 5678"), "5215512345678"); // punctuation
  assert.equal(normalizeMxPhone("0052 55 1234 5678"), "5215512345678"); // 00 intl prefix
});

// ---- sync cursor logic ----

test("syncBookings skips past/phoneless records, schedules future ones, advances cursor", async () => {
  const scheduled: { kind: string; recordId: unknown }[] = [];
  let cursorWritten: string | null = null;
  const nowEpoch = Math.floor(Date.now() / 1000);
  const futureIso = new Date((nowEpoch + 3 * 86400) * 1000).toISOString();
  const pastIso = new Date((nowEpoch - 86400) * 1000).toISOString();

  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) return { first: { value: "2026-07-01T00:00:00Z" } };
    if (sql.startsWith("INSERT INTO kv")) {
      cursorWritten = String(binds[1]);
      return {};
    }
    if (sql.includes("INSERT OR IGNORE INTO followups")) {
      scheduled.push({ kind: binds[1] as string, recordId: binds[3] });
      return {};
    }
    if (sql.includes("SELECT * FROM contacts")) return { first: null };
    return {};
  });

  const fakeAirtable = {
    async listRecentBookings() {
      return [
        { id: "recFUT", phone: "5512345678", name: "Ana", trialDateTimeIso: futureIso, result: null },
        { id: "recPAST", phone: "5512340000", name: "Beto", trialDateTimeIso: pastIso, result: null },
        { id: "recNOPHONE", phone: null, name: "X", trialDateTimeIso: futureIso, result: null },
      ];
    },
  };

  const count = await syncBookings(envWith(db), fakeAirtable);
  assert.equal(count, 1); // only the future, phone-bearing record
  assert.ok(scheduled.some((s) => s.kind === "trial_confirm" && s.recordId === "recFUT"));
  assert.ok(!scheduled.some((s) => s.recordId === "recPAST"));
  assert.ok(cursorWritten !== null); // cursor advanced
});

test("syncBookings writes the booking_recorded marker for a website-form booking (2026-09-30)", async () => {
  const kvWrites: { key: string; value: string }[] = [];
  const trialEpoch = Math.floor(Date.now() / 1000) + 2 * 86400;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT value FROM kv")) return { first: null };
    if (sql.startsWith("INSERT INTO kv")) {
      kvWrites.push({ key: String(binds[0]), value: String(binds[1]) });
      return {};
    }
    if (sql.includes("SELECT * FROM contacts")) return { first: null };
    return {};
  });
  const fakeAirtable = {
    async listRecentBookings() {
      return [
        {
          id: "recFORM",
          phone: "5540085609",
          name: "Ana",
          trialDateTimeIso: new Date(trialEpoch * 1000).toISOString(),
          result: null,
        },
      ];
    },
  };
  await syncBookings(envWith(db), fakeAirtable);
  const marker = kvWrites.find((w) => w.key === "booking_recorded:5215540085609");
  assert.ok(marker, JSON.stringify(kvWrites));
  const v = JSON.parse(marker!.value) as { trialDate: string; trialTime: string };
  const p = cdmxParts(trialEpoch);
  assert.equal(v.trialDate, `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`);
  assert.match(v.trialTime, /^\d{2}:\d{2}$/);
});

// ---- followup state transitions ----

// Stub the WA HTTP layer so sendText/sendTemplate succeed without real network.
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

function followupRow(over: Partial<Followup>): Followup {
  return {
    id: 1,
    phone: "5215512345678",
    kind: "day_before",
    due_at: 0,
    status: "scheduled",
    airtable_record_id: "recX",
    note: null,
    created_at: 0,
    ...over,
  };
}

test("runDueFollowups: opted-out contact → skipped_optout, no send", async () => {
  stubFetchOk();
  const marks: { id: unknown; status: unknown }[] = [];
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT * FROM followups WHERE status = 'scheduled'"))
      return { all: [followupRow({ kind: "day_before" })] };
    if (sql.includes("SELECT * FROM contacts"))
      return { first: { phone: "5215512345678", status: "opted_out", lang: "es", name: "Ana" } };
    if (sql.startsWith("UPDATE followups SET status = ?2")) {
      marks.push({ id: binds[0], status: binds[1] });
      return {};
    }
    return {};
  });
  await runDueFollowups(envWith(db), { slack: noopSlack() });
  assert.deepEqual(marks, [{ id: 1, status: "skipped_optout" }]);
});

test("runDueFollowups: no_show_1 with attendance=yes → cancelled (no template)", async () => {
  stubFetchOk();
  const marks: { status: unknown }[] = [];
  const { db } = fakeDb((sql) => {
    if (sql.includes("SELECT * FROM followups WHERE status = 'scheduled'"))
      return { all: [followupRow({ kind: "no_show_1" })] };
    if (sql.includes("SELECT * FROM contacts"))
      return { first: { phone: "5215512345678", status: "lead", lang: "es", name: "Ana" } };
    if (sql.includes("SELECT value FROM kv")) return { first: { value: "yes" } };
    if (sql.startsWith("UPDATE followups SET status = ?2")) {
      marks.push({ status: "cancelled" });
      return {};
    }
    return {};
  });
  await runDueFollowups(envWith(db), { slack: noopSlack() });
  assert.equal(marks.length, 1);
});

test("runDueFollowups: legacy attendance_check custom → posts NOTHING, row closed", async () => {
  stubFetchOk();
  let posted: { name: string; recordId: string } | null = null;
  let marked: unknown = null;
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SELECT * FROM followups WHERE status = 'scheduled'"))
      return { all: [followupRow({ kind: "custom", note: "attendance_check" })] };
    if (sql.includes("SELECT * FROM contacts"))
      return { first: { phone: "5215512345678", status: "lead", lang: "es", name: "Ana" } };
    if (sql.startsWith("UPDATE followups SET status = ?2")) {
      marked = binds[1];
      return {};
    }
    return {};
  });
  const slack = {
    ...noopSlack(),
    async postAttendanceCheck(a: { phone: string; name: string; recordId: string }) {
      posted = { name: a.name, recordId: a.recordId };
    },
  };
  await runDueFollowups(envWith(db), { slack });
  assert.equal(posted, null);
  assert.equal(marked, "sent");
});

test("runDueFollowups: send failure re-arms (stays scheduled), gives up after 3", async () => {
  (globalThis as { fetch: unknown }).fetch = async () => ({
    ok: false,
    status: 500,
    async json() {
      return { error: { message: "boom" } };
    },
    async text() {
      return "";
    },
  });
  const noteWrites: string[] = [];
  let cancelled = false;
  const attemptsSeen: number[] = [];
  const makeHandler = (startNote: string | null): Handler => (sql, binds) => {
    if (sql.includes("SELECT * FROM followups WHERE status = 'scheduled'"))
      return { all: [followupRow({ kind: "day_before", note: startNote })] };
    if (sql.includes("SELECT * FROM contacts"))
      return { first: { phone: "5215512345678", status: "lead", lang: "es", name: "Ana" } };
    if (sql.startsWith("UPDATE followups SET note")) {
      noteWrites.push(String(binds[1]));
      return {};
    }
    if (sql.startsWith("UPDATE followups SET status = ?2")) {
      if (binds[1] === "cancelled") cancelled = true;
      return {};
    }
    return {};
  };

  // attempt 1 (note null → attempts:1), should NOT cancel
  let h = fakeDb(makeHandler(null));
  await runDueFollowups(envWith(h.db), { slack: noopSlack() });
  attemptsSeen.push(1);
  assert.equal(cancelled, false);
  assert.ok(noteWrites.some((n) => n.includes("attempts:1")));

  // attempt 3 (note attempts:2 → bump to 3) should cancel
  cancelled = false;
  h = fakeDb(makeHandler("attempts:2"));
  await runDueFollowups(envWith(h.db), { slack: noopSlack() });
  assert.equal(cancelled, true);
});

// ---- budget report ----

test("runBudgetReport: posts daily note and fires $30 alert once", async () => {
  const notes: string[] = [];
  const kvWrites: string[] = [];
  const { db } = fakeDb((sql, binds) => {
    if (sql.includes("SUM(cost_usd)")) return { first: { cost: 34.5, days: 120 } };
    if (sql.includes("FROM usage_log WHERE day = ?1"))
      return { first: { cost: 1.2, input: 5000, output: 900 } };
    if (sql.includes("SELECT value FROM kv")) return { first: null }; // no marks yet
    if (sql.startsWith("INSERT INTO kv")) {
      kvWrites.push(String(binds[0]));
      return {};
    }
    return {};
  });
  const slack = {
    ...noopSlack(),
    async postNote(t: string) {
      notes.push(t);
    },
  };
  await runBudgetReport(envWith(db), { slack }, JUL12_1400);
  assert.ok(notes.some((n) => n.includes("a la fecha")));
  assert.ok(notes.some((n) => n.includes("$30")));
  assert.ok(kvWrites.some((k) => k.includes("budget_alert_30:2026-07")));
});

// ---- helpers ----

function noopSlack() {
  return {
    async postNote() {},
    async postAttendanceCheck() {},
  };
}

// ---- early-class same-day reminder (2026-10-03) ----
import { sameDayReminderAt } from "../src/cron/followups.js";

test("sameDayReminderAt: early classes get it 1 h before, never before 06:00; later classes unchanged", () => {
  const at = (h: number, m = 0) => cdmxToEpoch(2026, 10, 3, h, m, 0);
  assert.equal(sameDayReminderAt(at(9)), at(8));
  assert.equal(sameDayReminderAt(at(8)), at(7));
  assert.equal(sameDayReminderAt(at(7)), at(6));
  assert.equal(sameDayReminderAt(at(10)), at(9)); // clamp to 09:00, still before class
  assert.equal(sameDayReminderAt(at(11)), at(9));
  assert.equal(sameDayReminderAt(at(13, 15)), at(9, 15));
  assert.equal(sameDayReminderAt(at(14)), at(10));
  assert.equal(sameDayReminderAt(at(19)), at(15));
});

test("computeTrialSequence: a 9 am class booked the day before now carries a same_day step at 08:00", () => {
  const trial = cdmxToEpoch(2026, 10, 3, 9, 0, 0);
  const booked = cdmxToEpoch(2026, 10, 2, 19, 0, 0);
  const steps = computeTrialSequence(trial, { includeConfirm: false, nowEpoch: booked });
  const same = steps.find((s) => s.kind === "same_day");
  assert.ok(same, "same_day step exists");
  assert.equal(same!.dueAt, cdmxToEpoch(2026, 10, 3, 8, 0, 0));
});
