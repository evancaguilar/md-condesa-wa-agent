// send_reply.attach_schedule → BrainResult.attachSchedule (2026-12-03).
//
// Applied ONCE, to whatever respond() is about to return, instead of threading
// the flag through every guard / retry / claims-check rewrite that rebuilds a
// send/draft result: the lead asked for the schedule (or said no twice) in
// this turn whatever the final wording is. Only send/draft results carry it —
// a booking or an escalation never sends the image. Pure.

import type { BrainResult } from "../types.js";

/** Pure. The model's send_reply input asked for the schedule image. */
export function wantsScheduleImage(input: unknown): boolean {
  return !!input && typeof input === "object" && (input as { attach_schedule?: unknown }).attach_schedule === true;
}

/** Pure. `result` with attachSchedule set when the send_reply input asked for it. */
export function withAttachSchedule(result: BrainResult, sendReplyInput: unknown): BrainResult {
  if (result.action !== "send" && result.action !== "draft") return result;
  if (!wantsScheduleImage(sendReplyInput)) return result;
  return { ...result, attachSchedule: true };
}
