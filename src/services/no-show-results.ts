// No-show rebook chain: did it work? (owner request 2026-12-03)
//
// PURE. Given per-lead facts the loader (no-show-results-db.ts) read from D1,
// computes per step (hoy / d2 / d7) and per audience variant (adult / kids /
// baby): how many rows were armed, sent as free-form text, sent as a template,
// skipped (and why, when D1 knows), cancelled — and the outcomes attributed to
// the LAST chain message the lead had received before the outcome.
//
// What D1 does and does not record (see the report in the commit message):
//   - A chain step is a `followups` row (kind no_show_hoy|d2|d7|d3-legacy,
//     airtable_record_id `ns:<trial date>`, note `rec:<id>;trial:<epoch>`).
//     Its status ends `sent` ONLY when a message really went out; EVERY other
//     terminal path (stop condition, template missing/unapproved, staff pause,
//     held for lack of a mark, give-up after retries) ends `cancelled`.
//     The reason is NOT stored on the row.
//   - Template vs free-form is only visible in `messages`: a template send is
//     recorded with body `[template:<name>]`; free-form has the real text.
//   - Skip reasons exist only in ops_log (30-day retention): the staff-pause
//     note and the held-for-no-mark note. A template that Meta does not know is
//     a console.log line only; it is INFERRED here (cancelled, due, nothing
//     sent, no recorded reason, no inbound in the 24 h before it was due, so
//     free-form was impossible).
//   - Attendance / sign-up of the rebooked class is not stored with a time; the
//     only trace is kv `resultado:<airtable record>` (current value).
//
// Everything unknowable is `null` plus a reason in `notMeasured`, never 0.

import { cdmxDateStr, cdmxParts, DAY } from "../cron/time.js";

export const STEPS = ["hoy", "d2", "d7"] as const;
export type Step = (typeof STEPS)[number];
export const VARIANTS = ["adult", "kids", "baby"] as const;
export type Variant = (typeof VARIANTS)[number];

/** Followup kinds of the chain, in the order the loader queries them. */
export const CHAIN_KINDS = ["no_show_hoy", "no_show_d2", "no_show_d7", "no_show_d3"] as const;

const HOUR = 3600;
/** A reply counts when it lands within this long after the chain message. */
export const REPLY_WINDOW = 48 * HOUR;
/** A rebooking counts when made within this long after the missed class. */
export const REBOOK_WINDOW = 14 * DAY;
/** Window slack for matching a `sent` row to its outbound message. */
const SEND_LEAD = 120; // cron tick may fire a hair early relative to due_at? never, but clocks drift
const SEND_LAG_TEMPLATE = 3 * DAY; // quiet-hours shifts + retries
const SEND_LAG_TEXT = 12 * HOUR;
const WINDOW_24H = 24 * HOUR;

export function stepOfKind(kind: string): Step | null {
  switch (kind) {
    case "no_show_hoy":
      return "hoy";
    case "no_show_d2":
    case "no_show_d3": // legacy second touch, sent as a d2-style touch
      return "d2";
    case "no_show_d7":
      return "d7";
    default:
      return null;
  }
}

// ---- input ----

export interface StepRow {
  step: Step;
  status: string; // scheduled|sending|sent|cancelled|skipped_optout
  dueAt: number;
}

export interface LeadMsg {
  ts: number;
  direction: string; // in | out_bot | out_human_echo | out_human
  /** First ~48 chars of the body: enough to tell `[template:no_show_…]`. */
  body: string;
}

/** "staff_pause" | "held_no_mark" | a reason recorded by post-trial's skipNote
 *  ("template_error", "rebooked", "enrolled", "lead_cancelled", …). */
export type OpsReason = string;

export interface LeadChain {
  /** Start of the missed class (epoch s). */
  trialAt: number;
  variant: Variant;
  rows: StepRow[];
  /** Reasons ops_log recorded for a step (30-day retention; may be empty). */
  ops: { step: Step; reason: OpsReason }[];
  /** The lead's messages, oldest first, from 2 days before the class. */
  messages: LeadMsg[];
  /** created_at of the first booking-kind followup row made after the class. */
  rebookAt: number | null;
  /** kv `resultado:<rebooked record>`: attended|enrolled|no_show, "unmarked"
   *  when there is none yet, null when it could not be read at all. */
  rebookResult: "attended" | "enrolled" | "no_show" | "unmarked" | null;
  /** contacts.status is `student` now (no date: not attributable). */
  studentNow: boolean;
}

// ---- output ----

export interface Cell {
  /** Rows of this step that exist for chains in the cohort (any status). */
  armed: number;
  /** Still `scheduled` / `sending`: not due yet or in flight. */
  pending: number;
  sentFreeForm: number;
  sentTemplate: number;
  /** Not sent although nothing stopped the chain (reason → count). */
  skipped: Record<string, number>;
  /** Stopped before sending (reason → count). */
  cancelled: Record<string, number>;
  /** Lead opted out (row status skipped_optout). */
  optedOut: number;
  outcomes: {
    /** Lead wrote within 48 h of this step and it was the last chain message. */
    replied48h: number;
    /** Booked again within 14 days of the missed class. */
    rebooked14d: number;
    /** Rebooked class marked Asistió/Se inscribió. null = not readable. */
    showedAtRebook: number | null;
    /** Rebooked class marked Se inscribió. null = not readable. */
    signedUp: number | null;
  };
}

export interface NotMeasured {
  outcome: string;
  reason: string;
}

export interface Totals {
  /** No-shows that entered the chain (a touch was sent / held / armed after a miss). */
  entered: number;
  /** Rows armed for a booking whose lead then came (or was stopped) — not no-shows. */
  stoppedBeforeFirstTouch: number;
  receivedMessage: number;
  replied48h: number;
  rebooked14d: number;
  /** rebooked14d / entered, 0..1, null when nobody entered. */
  rebookShare: number | null;
  /** Chains whose class is ≥ 14 days old (the rebook window is closed). */
  matureEntered: number;
  matureRebooked: number;
  rebookShareMature: number | null;
  /** Rebooked before any chain message went out (not credited to a step). */
  rebookedBeforeAnyMessage: number;
  /** Rebooked class still without an Airtable result (future or not marked). */
  rebookedUnmarked: number;
  medianHoursToRebook: number | null;
  /** Sum over steps of skipped.template_not_sent_inferred. */
  templatesNotSentInferred: number;
  /** Chains whose contact is a student NOW (sign-up date unknown). */
  studentNow: number;
  /** …of those, the ones who rebooked within 14 days (the sign-up is not on the
   *  rebooked class's result unless staff pressed «Se inscribió» there). */
  studentNowRebooked: number;
}

export interface NoShowChainSummary {
  window: { fromDate: string; toDate: string; from: number; to: number };
  steps: Record<Step, Record<Variant | "all", Cell>>;
  totals: Totals;
  notMeasured: NotMeasured[];
}

export const NOT_MEASURED: readonly NotMeasured[] = [
  {
    outcome: "signedUpWithoutRebook",
    reason:
      "A lead who pays without booking again leaves no dated trace in D1 (contacts.status has no timestamp; the Airtable result is only kv resultado:<record> for a record, not a phone).",
  },
  {
    outcome: "templateMissingExact",
    reason:
      "A template Meta does not know is only a console.log line; D1 shows a cancelled row. Counted as template_not_sent_inferred (cancelled, due, no reason recorded, no inbound in the 24 h before it was due).",
  },
  {
    outcome: "skipReasonsOlderThan30Days",
    reason: "staff_pause / held_no_mark come from ops_log, which keeps 30 days; older rows fall under unknown_stop.",
  },
  {
    outcome: "stopConditionDetail",
    reason:
      "cancelled rows do not store why (attended, enrolled, lead wrote, new booking, lead called the class off, retry give-up): grouped as unknown_stop.",
  },
  {
    outcome: "freeFormSendTime",
    reason: "sendText records no marker for the chain; the send is matched to the first outbound message after due_at (inferred).",
  },
  {
    outcome: "variantOfFreeFormSends",
    reason: "followups carry no program; adult/kids/baby comes from the template name when one was sent, else from the contact's qualification (inferred).",
  },
];

// ---- helpers (pure) ----

function emptyCell(): Cell {
  return {
    armed: 0,
    pending: 0,
    sentFreeForm: 0,
    sentTemplate: 0,
    skipped: {},
    cancelled: {},
    optedOut: 0,
    outcomes: { replied48h: 0, rebooked14d: 0, showedAtRebook: 0, signedUp: 0 },
  };
}

function bump(m: Record<string, number>, k: string): void {
  m[k] = (m[k] ?? 0) + 1;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

/** One row per step: a sent row wins, otherwise the latest due. */
function rowPerStep(rows: StepRow[]): Map<Step, StepRow> {
  const out = new Map<Step, StepRow>();
  for (const r of rows) {
    const cur = out.get(r.step);
    if (!cur || (cur.status !== "sent" && (r.status === "sent" || r.dueAt > cur.dueAt))) out.set(r.step, r);
  }
  return out;
}

type Disposition =
  | { kind: "pending" }
  | { kind: "optedOut" }
  | { kind: "sent"; template: boolean; sentAt: number; templateName: string | null }
  | { kind: "skipped"; reason: string }
  | { kind: "cancelled"; reason: string };

/** Template body marker: `[template:no_show_d2_kids_es]`. */
function templateName(body: string): string | null {
  const m = /^\[template:(no_show_[a-z0-9_]+)\]/.exec(body);
  return m ? (m[1] as string) : null;
}

function classify(lead: LeadChain, row: StepRow, now: number): Disposition {
  if (row.status === "scheduled" || row.status === "sending") return { kind: "pending" };
  if (row.status === "skipped_optout") return { kind: "optedOut" };
  if (row.status === "sent") {
    const prefix = `no_show_${row.step}`;
    const tpl = lead.messages.find((m) => {
      if (m.direction === "in") return false;
      const n = templateName(m.body);
      return n !== null && (n === prefix || n.startsWith(`${prefix}_`)) && m.ts >= row.dueAt - SEND_LEAD && m.ts <= row.dueAt + SEND_LAG_TEMPLATE;
    });
    if (tpl) return { kind: "sent", template: true, sentAt: tpl.ts, templateName: templateName(tpl.body) };
    const txt = lead.messages.find(
      (m) => m.direction === "out_bot" && templateName(m.body) === null && m.ts >= row.dueAt - SEND_LEAD && m.ts <= row.dueAt + SEND_LAG_TEXT,
    );
    // `sent` without a matching outbound row (message insert lost): still sent
    // as text — a template always leaves its [template:] row.
    return { kind: "sent", template: false, sentAt: txt?.ts ?? row.dueAt, templateName: null };
  }
  // cancelled (or anything else terminal)
  if (row.dueAt > now) return { kind: "cancelled", reason: "before_due" };
  const ops = lead.ops.find((o) => o.step === row.step);
  if (ops?.reason === "staff_pause") return { kind: "skipped", reason: "staff_pause" };
  if (ops?.reason === "held_no_mark") return { kind: "skipped", reason: "held_no_mark" };
  if (ops) return { kind: "skipped", reason: ops.reason };
  if (lead.rebookAt !== null && lead.rebookAt <= row.dueAt) return { kind: "cancelled", reason: "rebooked_before_due" };
  const windowOpen = lead.messages.some((m) => m.direction === "in" && m.ts > row.dueAt - WINDOW_24H && m.ts <= row.dueAt);
  if (!windowOpen) return { kind: "skipped", reason: "template_not_sent_inferred" };
  return { kind: "cancelled", reason: "unknown_stop" };
}

export interface SummaryOpts {
  from: number;
  to: number;
  now: number;
  /** false when the kv result markers could not be read at all. */
  resultsAvailable: boolean;
}

/** Pure. See the module header for what is measured and how. */
export function summarizeNoShowChain(leads: LeadChain[], o: SummaryOpts): NoShowChainSummary {
  const steps = {} as NoShowChainSummary["steps"];
  for (const s of STEPS) {
    steps[s] = { all: emptyCell() } as Record<Variant | "all", Cell>;
    for (const v of VARIANTS) steps[s][v] = emptyCell();
  }
  const totals: Totals = {
    entered: 0,
    stoppedBeforeFirstTouch: 0,
    receivedMessage: 0,
    replied48h: 0,
    rebooked14d: 0,
    rebookShare: null,
    matureEntered: 0,
    matureRebooked: 0,
    rebookShareMature: null,
    rebookedBeforeAnyMessage: 0,
    rebookedUnmarked: 0,
    medianHoursToRebook: null,
    templatesNotSentInferred: 0,
    studentNow: 0,
    studentNowRebooked: 0,
  };
  const hoursToRebook: number[] = [];

  for (const lead of leads) {
    const per = rowPerStep(lead.rows);
    const disp = new Map<Step, Disposition>();
    for (const [s, r] of per) disp.set(s, classify(lead, r, o.now));

    // Entered the chain = a miss is evident: a d2/d7 exists (armed after the
    // first touch or by the result watcher), or the first touch was sent /
    // held / skipped for a recorded reason. A booking's hoy row that was
    // simply stopped (they came, enrolled, rebooked) is not a no-show.
    const hoy = disp.get("hoy");
    const entered =
      per.has("d2") ||
      per.has("d7") ||
      (hoy !== undefined && (hoy.kind === "sent" || (hoy.kind === "skipped" && hoy.reason !== "template_not_sent_inferred")));
    if (!entered) {
      totals.stoppedBeforeFirstTouch++;
      continue;
    }
    totals.entered++;
    if (lead.studentNow) totals.studentNow++;

    // The template name is the one place the variant is exact.
    let variant = lead.variant;
    for (const d of disp.values()) {
      if (d.kind === "sent" && d.templateName) {
        variant = /_baby(_|$)/.test(d.templateName) ? "baby" : /_kids(_|$)/.test(d.templateName) ? "kids" : "adult";
      }
    }

    // Per-step dispositions into cells.
    const sent: { step: Step; ts: number }[] = [];
    for (const [s, d] of disp) {
      for (const cell of [steps[s].all, steps[s][variant]]) {
        cell.armed++;
        switch (d.kind) {
          case "pending":
            cell.pending++;
            break;
          case "optedOut":
            cell.optedOut++;
            break;
          case "sent":
            if (d.template) cell.sentTemplate++;
            else cell.sentFreeForm++;
            break;
          case "skipped":
            bump(cell.skipped, d.reason);
            break;
          case "cancelled":
            bump(cell.cancelled, d.reason);
            break;
        }
      }
      if (d.kind === "sent") sent.push({ step: s, ts: d.sentAt });
    }
    sent.sort((a, b) => a.ts - b.ts);
    const lastBefore = (ts: number): { step: Step; ts: number } | null => {
      let hit: { step: Step; ts: number } | null = null;
      for (const m of sent) if (m.ts <= ts) hit = m;
      return hit;
    };
    const credit = (step: Step, field: "replied48h" | "rebooked14d" | "showedAtRebook" | "signedUp"): void => {
      for (const cell of [steps[step].all, steps[step][variant]]) {
        const cur = cell.outcomes[field];
        if (cur !== null) cell.outcomes[field] = cur + 1;
      }
    };

    if (sent.length) totals.receivedMessage++;

    // Reply: first inbound that lands within 48 h of the chain message that
    // was the latest one before it.
    for (const m of lead.messages) {
      if (m.direction !== "in") continue;
      const prev = lastBefore(m.ts);
      if (prev && m.ts - prev.ts <= REPLY_WINDOW && m.ts > prev.ts) {
        credit(prev.step, "replied48h");
        totals.replied48h++;
        break;
      }
    }

    // Rebook within 14 days of the missed class.
    if (lead.rebookAt !== null && lead.rebookAt > lead.trialAt && lead.rebookAt - lead.trialAt <= REBOOK_WINDOW) {
      totals.rebooked14d++;
      if (lead.studentNow) totals.studentNowRebooked++;
      hoursToRebook.push((lead.rebookAt - lead.trialAt) / HOUR);
      const mature = o.now - lead.trialAt >= REBOOK_WINDOW;
      if (mature) totals.matureRebooked++;
      const by = lastBefore(lead.rebookAt);
      if (!by) totals.rebookedBeforeAnyMessage++;
      else credit(by.step, "rebooked14d");
      const res = lead.rebookResult;
      if (res === "unmarked") totals.rebookedUnmarked++;
      if (by && o.resultsAvailable && res !== null) {
        if (res === "attended" || res === "enrolled") credit(by.step, "showedAtRebook");
        if (res === "enrolled") credit(by.step, "signedUp");
      }
    }
    if (o.now - lead.trialAt >= REBOOK_WINDOW) totals.matureEntered++;
  }

  if (!o.resultsAvailable) {
    for (const s of STEPS)
      for (const v of ["all", ...VARIANTS] as const) {
        steps[s][v].outcomes.showedAtRebook = null;
        steps[s][v].outcomes.signedUp = null;
      }
  }

  totals.rebookShare = totals.entered ? totals.rebooked14d / totals.entered : null;
  totals.rebookShareMature = totals.matureEntered ? totals.matureRebooked / totals.matureEntered : null;
  totals.medianHoursToRebook = median(hoursToRebook) === null ? null : Math.round((median(hoursToRebook) as number) * 10) / 10;
  totals.templatesNotSentInferred = STEPS.reduce((n, s) => n + (steps[s].all.skipped["template_not_sent_inferred"] ?? 0), 0);

  const notMeasured = [...NOT_MEASURED];
  if (!o.resultsAvailable) {
    notMeasured.push({
      outcome: "showedAtRebook,signedUp",
      reason: "kv resultado:<record> could not be read (feature off or D1 error); returned as null.",
    });
  }
  return {
    window: { fromDate: cdmxDateStr(o.from), toDate: cdmxDateStr(o.to - 1), from: o.from, to: o.to },
    steps,
    totals,
    notMeasured,
  };
}

// ---- weekly Slack line ----

/** True when `epoch` is a Monday in Mexico City. */
export function isMondayCdmx(epoch: number): boolean {
  const p = cdmxParts(epoch);
  return new Date(Date.UTC(p.year, p.month - 1, p.day, 12)).getUTCDay() === 1;
}

/**
 * One compact Spanish line for the Monday brief. Pure.
 * "🔁 No-shows (7 días): 31 entraron a la cadena · 24 recibieron mensaje ·
 *  6 respondieron · 3 reagendaron (10%) · ~5 plantillas no enviadas"
 */
export function formatNoShowWeeklyLine(t: Totals, days = 7): string {
  const head = `🔁 No-shows (${days} días):`;
  if (t.entered === 0) return `${head} ninguno entró a la cadena`;
  const parts = [
    `${t.entered} entraron a la cadena`,
    `${t.receivedMessage} recibieron mensaje`,
    `${t.replied48h} respondieron`,
    `${t.rebooked14d} reagendaron${t.rebookShare === null ? "" : ` (${Math.round(t.rebookShare * 100)}%)`}`,
  ];
  // Inferred from D1 (Meta's "unknown template" leaves no row): marked with ~.
  if (t.templatesNotSentInferred > 0) parts.push(`~${t.templatesNotSentInferred} plantillas no enviadas`);
  return `${head} ${parts.join(" · ")}`;
}
