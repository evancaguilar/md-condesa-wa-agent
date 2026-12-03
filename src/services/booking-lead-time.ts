// Booking lead time: how far ahead the bot books trials (same day / next day /
// 2+ days). Shows within 24 h are ~50 % vs ~30 % for bookings days out
// (persona "POR QUÉ importa"), so this is the number the slot-list work should
// move. One ops_log row per bot booking (kind BOOKING_LEAD_KIND, written by
// pipeline/inbound.ts routeResult after finalizeBooking); the owner route
// /admin/api/metrics/booking-lead-time aggregates them. Pure: no I/O.
//
// Time is CDMX, fixed UTC-6 (Mexico has had no DST since 2022, same as the
// rest of the repo).

import { findDateRefs } from "../brain/stated-date.js";

export const BOOKING_LEAD_KIND = "booking_lead";

export type LeadBucket = "same_day" | "next_day" | "2plus";
export const LEAD_BUCKETS: readonly LeadBucket[] = ["same_day", "next_day", "2plus"];

const CDMX_OFFSET_SEC = 6 * 3600;
const DAY = 86400;

/** CDMX calendar date (YYYY-MM-DD) of an epoch second. */
export function cdmxYmdOf(epochSec: number): string {
  return new Date((epochSec - CDMX_OFFSET_SEC) * 1000).toISOString().slice(0, 10);
}

/** Epoch second of a CDMX date + HH:mm, or null when malformed. */
export function slotEpoch(ymd: string, hhmm: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const ms = Date.parse(`${ymd}T${hhmm}:00-06:00`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function dayDiff(fromYmd: string, toYmd: string): number {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / (DAY * 1000));
}

/** Calendar-day bucket of a trial date seen from the booking moment (CDMX). */
export function leadBucket(trialDate: string, nowSec: number): LeadBucket {
  const d = dayDiff(cdmxYmdOf(nowSec), trialDate);
  if (!Number.isFinite(d) || d <= 0) return "same_day";
  return d === 1 ? "next_day" : "2plus";
}

export interface LeadMessage {
  direction: string;
  body: string;
  ts: number;
}

/**
 * Did the lead name the booked day themselves? True when one of their inbound
 * messages in the last `windowSec` names a date ("mañana", "el sábado",
 * "el 14") that, read against that message's own CDMX day, is the trial date.
 * A "sí" to a day WE offered is false. Pure, cheap (the turn's history).
 */
export function leadNamedDay(
  history: readonly LeadMessage[],
  trialDate: string,
  nowSec: number,
  windowSec = 7 * DAY,
): boolean {
  for (const m of history) {
    if (m.direction !== "in" || nowSec - m.ts > windowSec || !m.body) continue;
    if (findDateRefs(m.body, cdmxYmdOf(m.ts)).some((r) => r.ymd === trialDate)) return true;
  }
  return false;
}

export interface BookingLeadInput {
  trialDate: string;
  trialTime: string;
  discipline?: string;
  /** Age band (cron/nudge-copy classifyProgram): adults / teens / kids / mini / baby. */
  band?: string;
}

export interface BookingLeadMeta {
  bucket: LeadBucket;
  /** Hours from booking to class start, one decimal; null when the slot is malformed. */
  hoursAhead: number | null;
  band: string | null;
  discipline: string | null;
  trialDate: string;
  trialTime: string;
  bookedYmd: string;
  leadNamedDay: boolean;
}

/** The ops_log meta for one bot booking. Pure. */
export function bookingLeadMeta(
  b: BookingLeadInput,
  history: readonly LeadMessage[],
  nowSec: number,
): BookingLeadMeta {
  const at = slotEpoch(b.trialDate, b.trialTime);
  return {
    bucket: leadBucket(b.trialDate, nowSec),
    hoursAhead: at === null ? null : Math.round(((at - nowSec) / 3600) * 10) / 10,
    band: b.band ?? null,
    discipline: b.discipline ?? null,
    trialDate: b.trialDate,
    trialTime: b.trialTime,
    bookedYmd: cdmxYmdOf(nowSec),
    leadNamedDay: leadNamedDay(history, b.trialDate, nowSec),
  };
}

/** One-line ops_log message for the Logs tab. */
export function bookingLeadMessage(m: BookingLeadMeta): string {
  const h = m.hoursAhead === null ? "?" : String(m.hoursAhead);
  return `booking ${m.bucket} (${h} h ahead) ${m.trialDate} ${m.trialTime} ${m.band ?? ""}${m.leadNamedDay ? " · lead named the day" : ""}`.trim();
}

// ---- the owner report -------------------------------------------------------

/** Max window: ops_log keeps OPS_LOG_RETENTION_DAYS (30) days. */
export const BOOKING_LEAD_MAX_DAYS = 30;
/** Row cap of the read (a few bookings a day; this is far above it). */
export const BOOKING_LEAD_ROW_LIMIT = 5000;

/** `?days=` → 1..30, default 14. */
export function parseLeadDays(raw: string | null): number {
  const n = Math.floor(Number(raw ?? ""));
  if (!Number.isFinite(n) || n < 1) return 14;
  return Math.min(n, BOOKING_LEAD_MAX_DAYS);
}

/** First second of the window: CDMX midnight `days - 1` days before today. */
export function leadWindowStart(nowSec: number, days: number): number {
  const today = cdmxYmdOf(nowSec);
  return (slotEpoch(today, "00:00") ?? nowSec) - (days - 1) * DAY;
}

export interface LeadDayRow {
  date: string;
  same_day: number;
  next_day: number;
  "2plus": number;
  total: number;
  leadNamedDay: number;
}

export interface LeadReport {
  days: LeadDayRow[];
  totals: Omit<LeadDayRow, "date"> & { sameDayShare: number | null; medianHoursAhead: number | null };
}

function emptyRow(date: string): LeadDayRow {
  return { date, same_day: 0, next_day: 0, "2plus": 0, total: 0, leadNamedDay: 0 };
}

/**
 * Counts per bucket per CDMX booking day (every day of the window, zeros
 * included, oldest first) + totals. Rows with unparseable meta are skipped.
 */
export function aggregateBookingLead(
  rows: readonly { ts: number; meta: string | null }[],
  nowSec: number,
  days: number,
): LeadReport {
  const start = leadWindowStart(nowSec, days);
  const byDay = new Map<string, LeadDayRow>();
  for (let i = 0; i < days; i++) {
    const d = cdmxYmdOf(start + i * DAY + 12 * 3600);
    byDay.set(d, emptyRow(d));
  }
  const hours: number[] = [];
  for (const r of rows) {
    if (r.ts < start) continue;
    let meta: Partial<BookingLeadMeta> | null = null;
    try {
      meta = r.meta ? (JSON.parse(r.meta) as Partial<BookingLeadMeta>) : null;
    } catch {
      meta = null;
    }
    if (!meta || !LEAD_BUCKETS.includes(meta.bucket as LeadBucket)) continue;
    const day = byDay.get(cdmxYmdOf(r.ts));
    if (!day) continue;
    day[meta.bucket as LeadBucket]++;
    day.total++;
    if (meta.leadNamedDay === true) day.leadNamedDay++;
    if (typeof meta.hoursAhead === "number") hours.push(meta.hoursAhead);
  }
  const list = [...byDay.values()];
  const sum = (k: keyof Omit<LeadDayRow, "date">) => list.reduce((a, d) => a + d[k], 0);
  const total = sum("total");
  hours.sort((a, b) => a - b);
  const median =
    hours.length === 0
      ? null
      : hours.length % 2
        ? hours[(hours.length - 1) / 2]!
        : Math.round(((hours[hours.length / 2 - 1]! + hours[hours.length / 2]!) / 2) * 10) / 10;
  return {
    days: list,
    totals: {
      same_day: sum("same_day"),
      next_day: sum("next_day"),
      "2plus": sum("2plus"),
      total,
      leadNamedDay: sum("leadNamedDay"),
      sameDayShare: total ? Math.round((sum("same_day") / total) * 1000) / 1000 : null,
      medianHoursAhead: median,
    },
  };
}
