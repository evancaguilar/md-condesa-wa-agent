// Pure half of the schedule image (services/schedule-image.ts): constants,
// kv keys, the per-turn context line and the approval-card marker. No I/O, so
// brain/prompt.ts can use it.

import type { StoredMessage } from "../types.js";

/** Public path of the image (routes/media.ts serves it). */
export const SCHEDULE_IMAGE_PATH = "/media/horario-clases.jpg";

/**
 * First 12 hex of the SHA-256 of src/assets/horario-clases.jpg. Rides in the
 * link (?v=) so WhatsApp fetches a changed file instead of its cached copy.
 * test/schedule-image-2026-12-03.test.ts fails when the file changes without
 * this being updated.
 */
export const SCHEDULE_IMAGE_VERSION = "11dd8f9c929e";

/** The message row body of a sent schedule image (what the brain sees in history). */
export const SCHEDULE_IMAGE_BODY = "[imagen: horario de clases]";

/** One schedule image per conversation per this many seconds. */
export const SCHEDULE_IMAGE_WINDOW_SECONDS = 24 * 3600;

/** Shown on the Slack approval card and the panel card of a draft that carries the image. */
export const SCHEDULE_IMAGE_MARKER = "🖼️ Al enviar se adjunta la imagen del horario (máx. 1 cada 24 h).";

/** kv: this approval's draft asked for the image. */
export function scheduleImageApprovalKey(id: number): string {
  return `schedule_image:${id}`;
}

/** kv: epoch of the last schedule image sent to this phone (the 24 h claim). */
export function scheduleImageSentKey(phone: string): string {
  return `schedule_image_sent:${phone}`;
}

/** Pure. When we last sent the schedule image in this history (epoch), or null. */
export function lastScheduleImageAt(history: readonly Pick<StoredMessage, "direction" | "body" | "ts">[]): number | null {
  let at: number | null = null;
  for (const m of history) {
    if (m.direction !== "in" && m.body === SCHEDULE_IMAGE_BODY && (at === null || m.ts > at)) at = m.ts;
  }
  return at;
}

/**
 * Pure. The per-turn <context> line about the image, or null (the persona
 * covers the normal case). Off → never promise it; sent < 24 h ago → refer to
 * it, it will not go again.
 */
/**
 * Pure. Is the image on for this lead? Off with the switch, and for Baby Fight
 * Club leads until the image is redrawn (Evan 2026-12-03: its Saturday baby
 * times are the old ones — 3:00 / 3:45 instead of 2:15 / 3:00).
 */
export function scheduleImageOnFor(
  switchOn: boolean,
  band: string | null | undefined,
  /** Text that can give a baby lead away before the profile does: what the
   *  lead wrote this turn, or the reply about to go out. */
  text = "",
): boolean {
  return switchOn && band !== "baby" && !BABY_TEXT_RE.test(text);
}

const BABY_TEXT_RE = /\bbaby\b|\bbeb[eé]s?\b|\bbebit[oa]s?\b|\b\d{1,2}\s*mes(?:es)?\b|\b(?:1|un|2|dos)\s+a[ñn]i?(?:t)?os?\b/i;

export function scheduleImageContextLine(
  history: readonly Pick<StoredMessage, "direction" | "body" | "ts">[],
  nowSec: number,
  enabled: boolean,
): string | null {
  if (!enabled) {
    return "imagen del horario: DESACTIVADA — no pongas attach_schedule ni prometas mandarla; ofrece horas concretas de la lista.";
  }
  const at = lastScheduleImageAt(history);
  if (at === null || nowSec - at >= SCHEDULE_IMAGE_WINDOW_SECONDS) return null;
  const h = Math.max(1, Math.round((nowSec - at) / 3600));
  return `imagen del horario: ya se la mandaste hace ~${h} h — no la vuelvas a mandar (attach_schedule no tendría efecto); si la pide, dile que es la imagen de arriba y pregunta qué día le queda.`;
}

/**
 * Pure. Does this turn's reply carry the image? The model asked for it
 * (send/draft with attachSchedule), the switch is on, and this history shows
 * no schedule image in the last 24 h (the send-time kv claim enforces the
 * limit again; this keeps the approval marker honest).
 */
export function attachScheduleFor(
  result: { action: string; attachSchedule?: true },
  enabled: boolean,
  history: readonly Pick<StoredMessage, "direction" | "body" | "ts">[],
  nowSec: number,
): boolean {
  if (result.action !== "send" && result.action !== "draft") return false;
  if (result.attachSchedule !== true || !enabled) return false;
  const at = lastScheduleImageAt(history);
  return at === null || nowSec - at >= SCHEDULE_IMAGE_WINDOW_SECONDS;
}

/** Pure. The stored approval context with the marker line appended. */
export function withScheduleMarker(context: string): string {
  return context ? `${context}\n${SCHEDULE_IMAGE_MARKER}` : SCHEDULE_IMAGE_MARKER;
}
