// IO half of services/booking-lead-time.ts: the owner report behind
// GET /admin/api/metrics/booking-lead-time?days=N.
//
// One bounded read: `kind = ? AND ts >= ?` on ops_log → idx_ops_log_kind_ts
// (ops_log(kind, ts), ensured by OPS_LOG_INDEX_SQL), so rows read ≈ the
// booking_lead rows in the window (a few a day), never a table scan.

import { OPS_LOG_RETENTION_DAYS } from "./ops-log.js";
import {
  aggregateBookingLead,
  BOOKING_LEAD_KIND,
  BOOKING_LEAD_ROW_LIMIT,
  cdmxYmdOf,
  leadWindowStart,
  type LeadReport,
} from "./booking-lead-time.js";

export interface BookingLeadTimeResponse extends LeadReport {
  ok: boolean;
  windowDays: number;
  from: string;
  to: string;
  /** ops_log keeps this many days; older bookings are gone, not zero. */
  retentionDays: number;
  note: string;
  error?: string;
}

export async function bookingLeadTimeReport(
  db: D1Database,
  days: number,
  nowSec: number,
): Promise<BookingLeadTimeResponse> {
  const start = leadWindowStart(nowSec, days);
  const base = {
    windowDays: days,
    from: cdmxYmdOf(start),
    to: cdmxYmdOf(nowSec),
    retentionDays: OPS_LOG_RETENTION_DAYS,
    note:
      `Bot bookings only (book_trial), one row per booked person, bucketed by CDMX calendar day from booking to class. ` +
      `Rows live in ops_log for ${OPS_LOG_RETENTION_DAYS} days; logging started with this release, so earlier days read 0.`,
  };
  try {
    const res = await db
      .prepare(`SELECT ts, meta FROM ops_log WHERE kind = ?1 AND ts >= ?2 ORDER BY ts LIMIT ${BOOKING_LEAD_ROW_LIMIT}`)
      .bind(BOOKING_LEAD_KIND, start)
      .all<{ ts: number; meta: string | null }>();
    return { ok: true, ...base, ...aggregateBookingLead(res.results ?? [], nowSec, days) };
  } catch (err) {
    return { ok: false, ...base, ...aggregateBookingLead([], nowSec, days), error: String(err) };
  }
}
