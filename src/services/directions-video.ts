// "Cómo llegar" clip, sent automatically (owner, 2026-12-17: several trial
// leads got lost finding the entrance; the clip only went out when staff
// tapped 📹 by hand).
//
// CLIENT.directionsVideo points at a CLIENT.savedVideos row (one URL, one
// place). It goes out by link, as a BOT send, at three moments:
//   - "booking"  : right after the booking confirmation + booking video
//                  (services/cuestionario.afterBookingConfirmed);
//   - "same_day" : right after the day-of reminder (cron/followups) — lands
//                  only while the 24h window is open, a link can't ride on the
//                  template;
//   - "confirm"  : the lead tapped «Ahí estaré» on that reminder (inbound gate
//                  5b') — the tap reopens the window, so this is the send that
//                  reaches a lead who booked days ago.
// One kv timestamp claim per phone keeps it to one clip per COOLDOWN (a
// same-day booking + reminder + tap sends it once). A closed window or a
// failed send releases the claim so a later trigger can still deliver it.
//
// Best-effort: never throws, never blocks the confirmation or the reminder.
// Kill switch: kv `directions_video` = "0" (missing = ON).

import type { DirectionsVideoConfig, SavedVideo } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import type { Env } from "../types.js";
import { getContact, kvClaimIfAbsentOrOlder, kvDelete, kvGet } from "../db/queries.js";
import { sendVideo, WindowClosedError } from "./send.js";

export const DIRECTIONS_VIDEO_SWITCH = "directions_video";

/** One clip per phone per this long (booking today + reminder today = one). */
export const DIRECTIONS_VIDEO_COOLDOWN_SEC = 16 * 3600;

export type DirectionsTrigger = "booking" | "same_day" | "confirm";

export type DirectionsResult =
  | "sent"
  | "off"
  | "not_configured"
  | "no_contact"
  | "opted_out"
  | "already_sent"
  | "window_closed"
  | "failed";

export function directionsVideoKey(phone: string): string {
  return `directions_video:${phone}`;
}

/** Pure. The clip + caption for this lead's language, or null when not configured. */
export function resolveDirectionsVideo(
  cfg: DirectionsVideoConfig | undefined,
  videos: readonly SavedVideo[] | undefined,
  lang: string | null | undefined,
): { id: string; url: string; caption: string } | null {
  if (!cfg) return null;
  const video = (videos ?? []).find((v) => v.id === cfg.videoId);
  if (!video) return null;
  const caption = ((lang === "en" ? cfg.captionEn : cfg.captionEs) ?? cfg.captionEs ?? "").trim();
  return { id: video.id, url: video.url, caption };
}

export interface DirectionsDeps {
  config: DirectionsVideoConfig | undefined;
  videos: readonly SavedVideo[] | undefined;
  switchOn(): Promise<boolean>;
  contact(): Promise<{ status: string; lang: string | null } | null>;
  claim(key: string): Promise<boolean>;
  release(key: string): Promise<void>;
  send(url: string, caption: string | undefined, meta: Record<string, unknown>): Promise<string>;
  isWindowClosed(err: unknown): boolean;
}

function defaultDeps(env: Env, phone: string): DirectionsDeps {
  return {
    config: CLIENT.directionsVideo,
    videos: CLIENT.savedVideos,
    switchOn: async () => (await kvGet(env.DB, DIRECTIONS_VIDEO_SWITCH)) !== "0",
    contact: () => getContact(env.DB, phone),
    claim: (key) =>
      kvClaimIfAbsentOrOlder(env.DB, key, Math.floor(Date.now() / 1000), DIRECTIONS_VIDEO_COOLDOWN_SEC),
    release: (key) => kvDelete(env.DB, key),
    send: (url, caption, meta) => sendVideo(env, phone, url, caption, { metaExtra: meta }),
    isWindowClosed: (err) => err instanceof WindowClosedError,
  };
}

/**
 * Sends the directions clip once per cooldown. Order: config → switch →
 * contact/opt-out → claim → send. Never throws.
 */
export async function sendDirectionsVideo(
  env: Env,
  phone: string,
  trigger: DirectionsTrigger,
  deps: DirectionsDeps = defaultDeps(env, phone),
): Promise<DirectionsResult> {
  let key: string | null = null;
  try {
    if (!deps.config) return "not_configured";
    if (!(await deps.switchOn())) return "off";
    const contact = await deps.contact();
    if (!contact) return "no_contact";
    if (contact.status === "opted_out") return "opted_out";
    const clip = resolveDirectionsVideo(deps.config, deps.videos, contact.lang);
    if (!clip) return "not_configured";
    const k = directionsVideoKey(phone);
    if (!(await deps.claim(k))) return "already_sent";
    key = k;
    await deps.send(clip.url, clip.caption || undefined, { savedVideo: clip.id, directions: trigger });
    return "sent";
  } catch (err) {
    const closed = deps.isWindowClosed(err);
    if (!closed) console.error(`[directions-video] ${trigger} send failed for ${phone}: ${String(err)}`);
    if (key) {
      try {
        await deps.release(key);
      } catch (e) {
        console.error(`[directions-video] claim release failed for ${phone}: ${String(e)}`);
      }
    }
    return closed ? "window_closed" : "failed";
  }
}
