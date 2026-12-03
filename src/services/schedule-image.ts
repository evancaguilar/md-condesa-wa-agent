// The schedule image (2026-12-03, owner flow): first offer = the soonest class
// that fits; a "no" → the next 3 that fit; a second "no", or "¿me mandas el
// horario?" → the "HORARIO DE CLASES" image + one short question. The brain
// asks for it with send_reply.attach_schedule; the image goes out right AFTER
// the reply text, by link, on every path a reply takes:
//   - direct sends (pipeline/inbound.ts deliverOrDraft: auto-send, gated
//     auto-send lane, override check);
//   - approved / edited drafts (Slack or panel) and the best-bet timeout, day
//     and night (services/approvals.ts runPostSendEffects) — the flag rides in
//     kv `schedule_image:<approvalId>`, like the booking-origin marker.
// At most one per conversation per 24 h (atomic kv claim
// `schedule_image_sent:<phone>`); a repeat inside the window sends the text
// only. Kill switch kv `schedule_image_enabled` ("0" = off: the flag is
// ignored). The file is served by the worker itself (routes/media.ts).

import type { Env } from "../types.js";
import { kvClaimIfAbsentOrOlder, kvDelete, kvGet } from "../db/queries.js";
import { workerBaseUrl } from "./dashboard-link.js";
import { SCHEDULE_IMAGE_SWITCH } from "./reply-switches.js";
import { sendImage } from "./send.js";
import {
  SCHEDULE_IMAGE_BODY,
  SCHEDULE_IMAGE_PATH,
  SCHEDULE_IMAGE_VERSION,
  SCHEDULE_IMAGE_WINDOW_SECONDS,
  scheduleImageApprovalKey,
  scheduleImageSentKey,
} from "./schedule-image-core.js";

export * from "./schedule-image-core.js";

/** The public link WhatsApp fetches (content-hash versioned). */
export function scheduleImageUrl(env: Env): string {
  return `${workerBaseUrl(env)}${SCHEDULE_IMAGE_PATH}?v=${SCHEDULE_IMAGE_VERSION}`;
}

export type ScheduleImageOutcome = "sent" | "off" | "recent" | "failed";

export interface ScheduleImageDeps {
  sendImage?: (env: Env, phone: string, url: string) => Promise<string>;
  now?: () => number;
}

/**
 * Sends the schedule image to `phone` (the exact wa_id the reply went to),
 * right after a reply text that asked for it. Never throws: the text already
 * reached the lead. Switch off → nothing; already sent in the last 24 h →
 * nothing; a failed send gives the 24 h claim back.
 */
export async function sendScheduleImageAfterText(
  env: Env,
  phone: string,
  deps: ScheduleImageDeps = {},
): Promise<ScheduleImageOutcome> {
  const now = deps.now ? deps.now() : Math.floor(Date.now() / 1000);
  const key = scheduleImageSentKey(phone);
  try {
    if ((await kvGet(env.DB, SCHEDULE_IMAGE_SWITCH).catch(() => null)) === "0") return "off";
    if (!(await kvClaimIfAbsentOrOlder(env.DB, key, now, SCHEDULE_IMAGE_WINDOW_SECONDS))) return "recent";
  } catch (err) {
    console.error("[schedule-image] claim failed", phone, err);
    return "failed";
  }
  try {
    const send =
      deps.sendImage ??
      ((e: Env, p: string, url: string) =>
        sendImage(e, p, url, undefined, { body: SCHEDULE_IMAGE_BODY, metaExtra: { schedule: 1 } }));
    await send(env, phone, scheduleImageUrl(env));
    return "sent";
  } catch (err) {
    console.error("[schedule-image] send failed", phone, String(err));
    await kvDelete(env.DB, key).catch(() => {});
    return "failed";
  }
}

/**
 * After an approval's text reached the lead: the image too when the draft
 * asked for it (kv `schedule_image:<id>`, one primary-key read). Never throws.
 */
export async function sendScheduleImageForApproval(
  env: Env,
  id: number,
  phone: string,
  deps: ScheduleImageDeps = {},
): Promise<ScheduleImageOutcome | null> {
  const flagged = await kvGet(env.DB, scheduleImageApprovalKey(id)).catch(() => null);
  if (flagged !== "1") return null;
  return sendScheduleImageAfterText(env, phone, deps);
}
