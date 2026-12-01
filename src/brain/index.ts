// Brain integration entry. This is the ONE place that binds the compiled KB
// text module to the (KB-free, testable) brain factory. The integrator (E)
// imports createBrainWithKb from here and injects the AirtablePort + a
// db-bound accrueUsage closure.

import type { AirtablePort, BookingFailureNotifier, BrainPort } from "../types.js";
import { KB } from "../kb.js";
import { createBrain, type AccrueUsage } from "./claude.js";
import type { BookingRetryEvent } from "./booking-retry.js";
import type { ClaimsCheckEvent } from "./schedule-claims.js";
import { loadLiveOverlay } from "../services/kb-meta.js";

export { createBrain } from "./claude.js";
export type { BrainDeps, AccrueUsage } from "./claude.js";

/** Construct the brain with the compiled KB already bound. */
export function createBrainWithKb(deps: {
  apiKey: string;
  airtable: AirtablePort;
  accrueUsage: AccrueUsage;
  loadOverlay?: () => Promise<string>;
  /** Slack/log sink for failed book_trial attempts. Live wiring only — the
   *  admin sandbox constructs its own deps without one. */
  onBookingFailure?: BookingFailureNotifier;
  /** ops_log sink for promised-but-unbooked retries (brain/booking-retry.ts). */
  onBookingRetry?: (ev: BookingRetryEvent) => Promise<void>;
  /** Claims check (brain/schedule-claims.ts): kv switches, ops_log sink, skip counter. */
  claimsCheckSwitches?: () => Promise<{ claims: boolean; constraints: boolean }>;
  onClaimsCheck?: (ev: ClaimsCheckEvent) => Promise<void>;
  onClaimsCheckSkip?: (ev: { phone: string; reason: string; ms: number }) => Promise<void>;
  fetchImpl?: typeof fetch;
}): BrainPort {
  return createBrain({ ...deps, kb: KB });
}

/**
 * Build the overlay loader for a given D1 binding: reads the live kb_sections
 * and assembles the second cached system block. Injected as `loadOverlay` into
 * createBrainWithKb so overlay edits take effect on the next brain turn without
 * a redeploy. Returns "" when there are no enabled sections. A section whose
 * end date (kv `kb_section_meta`, services/kb-meta-core.ts) has passed is
 * skipped at once, before the cron sweep switches it off.
 */
export function makeOverlayLoader(db: D1Database): () => Promise<string> {
  return () => loadLiveOverlay(db, Math.floor(Date.now() / 1000));
}
