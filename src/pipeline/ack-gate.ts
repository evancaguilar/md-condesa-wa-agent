// Acknowledgement gate (2026-12-01). ackGate() is pure; skipAcknowledgementTurn()
// is its thin I/O half, called from ONE hunk in src/pipeline/inbound.ts
// runBrainTurn, immediately before the brain call.
//
// Why: a booking was confirmed, then the lead wrote "De acuerdo", "De acuerdo",
// "Primero Dios", "Amén", "Si", "Vale gracias", "Ok" over three hours and got
// seven "Nos vemos el miércoles a las 3:15 pm…" replies; another lead got the
// same goodbye twice for two thank-yous. Every inbound ran a brain turn, and
// the model answers a "gracias" with a goodbye every single time.
//
// Rule — no brain turn and nothing sent when ALL of these hold:
//   1. the lead's whole burst (every inbound since our last message) is a pure
//      acknowledgement / thanks / blessing / emoji (services/unanswered.ts
//      classifyInbound: "ack" | "thanks", reactions and stickers ignored);
//   2. our most recent message is a BOT message with no question in it (not a
//      template, not a holding line, not staff);
//   3. we already sent at least one closing reply — a bot message answering an
//      acknowledgement that itself followed a statement of ours — since the
//      lead's last substantive message (the first "gracias" after a booking
//      gets its one warm goodbye; the second gets nothing);
//   4. the burst's newest message is ≤ 12 h after our last message;
//   5. the newest message is not a template button tap.
// It never swallows a question or new information (classifyInbound "needs"),
// a "sí / ok / va" answering a question of ours (rule 2), students or
// human-owned chats (they never reach the brain step), welcome / redrive-with-
// hint / override-check turns (the caller skips the gate for those).
// Kill switch: kv `ack_gate_enabled` = "0" turns it off (missing = ON).
//
// Interplay: the `<sin_respuesta>` sentinel is the MODEL choosing silence on a
// welcome or redrive turn; this gate decides before any model call, so the two
// never meet. `awaiting_reply` (send_reply) only shapes the holding line /
// approval timeouts of a reply that exists — a skipped turn has none. The
// «Esperando respuesta» list (services/unanswered.ts judgeTail) already treats
// these acknowledgements as needing no answer, so a skipped one never shows.

import { classifyInbound, holdingTexts, isHoldingMessage, isQuestion, type InboundClass } from "../services/unanswered.js";
import { kvGet, kvSet } from "../db/queries.js";
import { rescueClaimKey } from "../cron/missed-turns.js";

/** kv kill switch: "0" = off; missing / anything else = on. */
export const ACK_GATE_KEY = "ack_gate_enabled";

/** A burst this long after our last message is a fresh conversation: the turn runs. */
export const ACK_GATE_MAX_GAP_SECONDS = 12 * 3600;

export interface AckGateMessage {
  direction: string;
  body: string | null;
  ts: number;
  meta?: string | null;
}

export type AckGateVerdict =
  | { skip: true; closingReplies: number }
  | {
      skip: false;
      why:
        | "no_burst"
        | "button"
        | "substantive"
        | "last_not_bot"
        | "last_is_question"
        | "last_is_template"
        | "long_gap"
        | "first_ack";
    };

/** "[template:…]" as stored, or the resolved "[Plantilla …]" text the brain history carries. */
function isTemplateBody(body: string | null | undefined): boolean {
  return /^\[(?:template:|Plantilla )/.test((body ?? "").trim());
}

function classOf(m: AckGateMessage): InboundClass {
  return classifyInbound({ body: m.body, meta: m.meta ?? null });
}

/**
 * Pure. Skip the brain turn for this burst? `history` is the lead's recent
 * thread (any order; the brain context's own read — no extra query), and
 * `newestKind` the newest inbound's webhook kind ("button" / "interactive" =
 * a template tap).
 */
export function ackGate(input: {
  history: readonly AckGateMessage[];
  newestKind?: string | null;
  holding?: ReadonlySet<string>;
}): AckGateVerdict {
  if (input.newestKind === "button" || input.newestKind === "interactive") return { skip: false, why: "button" };
  const holding = input.holding ?? holdingTexts();
  const sorted = [...input.history].sort((a, b) => a.ts - b.ts);
  let lastOut = -1;
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (sorted[i]!.direction !== "in") {
      lastOut = i;
      break;
    }
  }
  const burst = sorted.slice(lastOut + 1);
  if (burst.length === 0) return { skip: false, why: "no_burst" };

  // 1. The whole burst is acknowledgement / thanks (reactions and stickers ride along).
  let closers = 0;
  for (const m of burst) {
    const c = classOf(m);
    if (c === "ack" || c === "thanks") closers++;
    else if (c !== "ignore") return { skip: false, why: "substantive" };
  }
  if (closers === 0) return { skip: false, why: "substantive" };

  // 2. Our last word was a bot statement.
  if (lastOut < 0) return { skip: false, why: "last_not_bot" };
  const out = sorted[lastOut]!;
  if (out.direction !== "out_bot" || isHoldingMessage({ ...out, wamid: "", meta: out.meta ?? null }, holding)) {
    return { skip: false, why: "last_not_bot" };
  }
  if (isTemplateBody(out.body)) return { skip: false, why: "last_is_template" };
  if (isQuestion(out.body)) return { skip: false, why: "last_is_question" };

  // 4. Not after a long silence.
  if (burst[burst.length - 1]!.ts - out.ts > ACK_GATE_MAX_GAP_SECONDS) return { skip: false, why: "long_gap" };

  // 3. Closing replies already sent since the lead's last substantive message:
  // a bot message that answered acknowledgements which followed a statement
  // (not a question, not a template) of ours.
  let closingReplies = 0;
  let prevOut: AckGateMessage | null = null;
  let ackAfterStatement = false;
  for (const m of sorted.slice(0, lastOut + 1)) {
    if (m.direction === "in") {
      const c = classOf(m);
      if (c === "needs" || c === "optout") {
        closingReplies = 0;
        ackAfterStatement = false;
      } else if ((c === "ack" || c === "thanks") && prevOut && !isQuestion(prevOut.body) && !isTemplateBody(prevOut.body)) {
        ackAfterStatement = true;
      }
      continue;
    }
    if (isHoldingMessage({ ...m, wamid: "", meta: m.meta ?? null }, holding)) continue;
    if (m.direction === "out_bot" && ackAfterStatement) closingReplies++;
    ackAfterStatement = false;
    prevOut = m;
  }
  if (closingReplies === 0) return { skip: false, why: "first_ack" };
  return { skip: true, closingReplies };
}

/** Pure. The kill switch value → on? (missing / anything but "0" = on). */
export function ackGateEnabled(raw: string | null | undefined): boolean {
  return (raw ?? "").trim() !== "0";
}

/** The turn kinds the gate never touches (they carry a hint or are not the lead's own turn). */
export interface AckGateTurn {
  justSentWelcome?: string | undefined;
  overrideCheck?: boolean;
  reschedule?: boolean;
  leadCancel?: unknown;
  originAnswer?: unknown;
}

/**
 * The I/O half, called by runBrainTurn right before the brain: true ⇒ the
 * turn is over (nothing sent). On a skip it reads the kill switch (one kv PK
 * read, only then), writes the missed-turn rescue claim for this message (so
 * src/cron/missed-turns.ts never "answers" it later) and re-arms the drip the
 * way a delivered reply would (`rearm`; inbound step 1b cleared it). Fails
 * soft: any error ⇒ false (the normal turn runs).
 */
export async function skipAcknowledgementTurn(
  db: D1Database,
  input: {
    history: readonly AckGateMessage[];
    msg: { wamid: string; phone: string; kind?: string | undefined };
    nowSec: number;
    turn: AckGateTurn;
  },
  rearm: (phone: string) => Promise<void>,
): Promise<boolean> {
  const t = input.turn;
  if (t.justSentWelcome || t.overrideCheck || t.reschedule || t.leadCancel || t.originAnswer) return false;
  try {
    const v = ackGate({ history: input.history, newestKind: input.msg.kind ?? null });
    if (!v.skip) return false;
    if (!ackGateEnabled(await kvGet(db, ACK_GATE_KEY))) return false;
    console.log(`[ack-gate] no reply for ${input.msg.phone} (${v.closingReplies} closing reply already sent)`);
    await kvSet(db, rescueClaimKey(input.msg.wamid), String(input.nowSec));
  } catch (err) {
    console.warn(`[ack-gate] failed for ${input.msg.phone}, the turn runs: ${String(err)}`);
    return false;
  }
  await rearm(input.msg.phone).catch((err) => console.warn(`[ack-gate] re-arm failed for ${input.msg.phone}: ${String(err)}`));
  return true;
}
