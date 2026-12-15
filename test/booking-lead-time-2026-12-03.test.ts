import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateBookingLead,
  BOOKING_LEAD_KIND,
  bookingLeadMeta,
  cdmxYmdOf,
  leadBucket,
  leadNamedDay,
  leadWindowStart,
  parseLeadDays,
  slotEpoch,
} from "../src/services/booking-lead-time.js";
import { bookingLeadTimeReport } from "../src/services/booking-lead-report.js";
import { OPS_KINDS } from "../src/services/ops-log.js";

// Fake clock: Monday 2026-12-07 12:00 CDMX = 18:00 UTC.
const NOW = Date.parse("2026-12-07T12:00:00-06:00") / 1000;
const H = 3600;

test("cdmxYmdOf / slotEpoch: fixed UTC-6, late-night CDMX stays on its own day", () => {
  assert.equal(cdmxYmdOf(NOW), "2026-12-07");
  assert.equal(cdmxYmdOf(Date.parse("2026-12-07T23:30:00-06:00") / 1000), "2026-12-07"); // 05:30 UTC next day
  assert.equal(slotEpoch("2026-12-07", "19:00"), NOW + 7 * H);
  assert.equal(slotEpoch("2026-12-07", "7pm"), null);
});

test("leadBucket: same day / next day / 2+ by CDMX calendar day", () => {
  assert.equal(leadBucket("2026-12-07", NOW), "same_day");
  assert.equal(leadBucket("2026-12-08", NOW), "next_day");
  assert.equal(leadBucket("2026-12-09", NOW), "2plus");
  assert.equal(leadBucket("2026-12-19", NOW), "2plus");
  // 23:30 CDMX booking for tomorrow 7 am: next day, though only 7.5 h ahead.
  const late = Date.parse("2026-12-07T23:30:00-06:00") / 1000;
  assert.equal(leadBucket("2026-12-08", late), "next_day");
});

test("leadNamedDay: the lead's own date words, read against the day they wrote them", () => {
  const hist = [
    { direction: "out", body: "¿Te agendamos hoy a las 6 pm?", ts: NOW - 30 * 60 },
    { direction: "in", body: "mejor el miércoles", ts: NOW - 60 },
  ];
  assert.equal(leadNamedDay(hist, "2026-12-09", NOW), true);
  assert.equal(leadNamedDay(hist, "2026-12-07", NOW), false, "'hoy' was OUR word");
  // "mañana" said yesterday (Sunday) means today.
  const y = [{ direction: "in", body: "mañana puedo", ts: NOW - 20 * H }];
  assert.equal(leadNamedDay(y, "2026-12-07", NOW), true);
  assert.equal(leadNamedDay(y, "2026-12-08", NOW), false);
  // A plain yes to our offer is not the lead naming the day.
  assert.equal(leadNamedDay([{ direction: "in", body: "sí va", ts: NOW }], "2026-12-08", NOW), false);
  // Older than the window: ignored.
  assert.equal(leadNamedDay([{ direction: "in", body: "el miércoles", ts: NOW - 8 * 86400 }], "2026-12-09", NOW), false);
});

test("bookingLeadMeta: bucket, hours ahead (1 decimal), band, discipline, named day", () => {
  const m = bookingLeadMeta(
    { trialDate: "2026-12-08", trialTime: "07:00", discipline: "jiu", band: "adults" },
    [{ direction: "in", body: "mañana temprano", ts: NOW - 120 }],
    NOW,
  );
  assert.deepEqual(m, {
    bucket: "next_day",
    hoursAhead: 19,
    band: "adults",
    discipline: "jiu",
    trialDate: "2026-12-08",
    trialTime: "07:00",
    bookedYmd: "2026-12-07",
    leadNamedDay: true,
  });
  assert.equal(bookingLeadMeta({ trialDate: "2026-12-07", trialTime: "18:30" }, [], NOW).hoursAhead, 6.5);
  assert.equal(bookingLeadMeta({ trialDate: "2026-12-07", trialTime: "bad" }, [], NOW).hoursAhead, null);
});

test("booking_lead is a known ops kind (Logs tab filter)", () => {
  assert.ok((OPS_KINDS as readonly string[]).includes(BOOKING_LEAD_KIND));
});

test("parseLeadDays: default 14, clamped to 1..30 (the ops_log retention)", () => {
  assert.equal(parseLeadDays(null), 14);
  assert.equal(parseLeadDays("abc"), 14);
  assert.equal(parseLeadDays("0"), 14);
  assert.equal(parseLeadDays("7"), 7);
  assert.equal(parseLeadDays("90"), 30);
});

test("aggregateBookingLead: every day of the window, zeros included, counts per bucket + totals", () => {
  const row = (ymdHm: string, meta: object | string | null) => ({
    ts: Date.parse(`${ymdHm}:00-06:00`) / 1000,
    meta: meta === null || typeof meta === "string" ? meta : JSON.stringify(meta),
  });
  const rows = [
    row("2026-12-05T10:00", { bucket: "same_day", hoursAhead: 3, leadNamedDay: true }),
    row("2026-12-05T22:00", { bucket: "next_day", hoursAhead: 9 }),
    row("2026-12-07T09:00", { bucket: "2plus", hoursAhead: 50 }),
    row("2026-12-07T09:30", "{broken"),
    row("2026-12-07T09:40", { bucket: "weird" }),
    row("2026-12-01T09:00", { bucket: "same_day", hoursAhead: 1 }), // before the window
  ];
  const r = aggregateBookingLead(rows, NOW, 3);
  assert.deepEqual(
    r.days.map((d) => d.date),
    ["2026-12-05", "2026-12-06", "2026-12-07"],
  );
  assert.deepEqual(r.days[0], { date: "2026-12-05", same_day: 1, next_day: 1, "2plus": 0, total: 2, leadNamedDay: 1 });
  assert.equal(r.days[1]!.total, 0);
  assert.equal(r.days[2]!["2plus"], 1);
  assert.equal(r.totals.total, 3);
  assert.equal(r.totals.sameDayShare, 0.333);
  assert.equal(r.totals.medianHoursAhead, 9);
  assert.equal(leadWindowStart(NOW, 3), Date.parse("2026-12-05T00:00:00-06:00") / 1000);
});

test("bookingLeadTimeReport: one bounded kind+ts read (idx_ops_log_kind_ts), retention in the response, fails soft", async () => {
  const seen: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async all() {
              seen.push({ sql, args });
              return {
                results: [
                  { ts: NOW - H, meta: JSON.stringify({ bucket: "same_day", hoursAhead: 4 }) },
                ],
              };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  const r = await bookingLeadTimeReport(db, 7, NOW);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.sql, /FROM ops_log WHERE kind = \?1 AND ts >= \?2 ORDER BY ts LIMIT \d+/);
  assert.deepEqual(seen[0]!.args, [BOOKING_LEAD_KIND, leadWindowStart(NOW, 7)]);
  assert.equal(r.ok, true);
  assert.equal(r.retentionDays, 30);
  assert.equal(r.windowDays, 7);
  assert.equal(r.from, "2026-12-01");
  assert.equal(r.to, "2026-12-07");
  assert.equal(r.days.length, 7);
  assert.equal(r.totals.same_day, 1);

  const broken = {
    prepare() {
      throw new Error("no such table: ops_log");
    },
  } as unknown as D1Database;
  const b = await bookingLeadTimeReport(broken, 7, NOW);
  assert.equal(b.ok, false);
  assert.equal(b.totals.total, 0);
  assert.equal(b.retentionDays, 30);
});
