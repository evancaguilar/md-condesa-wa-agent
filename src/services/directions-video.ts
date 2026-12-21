// "Cómo llegar" clip, sent automatically ONCE per lead (owner, 2026-12-17:
// several trial leads got lost finding the entrance; the clip only went out
// when staff tapped 📹 by hand).
//
// CLIENT.directionsVideo points at a CLIENT.savedVideos row (one URL, one
// place). Two ways it reaches the lead, both on the day of the class:
//   - "confirm"  : the lead confirmed on the day-of reminder («Ahí estaré»,
//                  inbound gate 5b'). The tap opens the 24h window, so the
//                  clip goes by link with the caption.
//   - "fallback" : the `directions_video` followup row (cron/followups), due a
//                  while after the reminder. No-op when the lead already has
//                  the clip. Window open → by link; closed → the approved
//                  `como_llegar_*` template, which carries the same clip as
//                  its VIDEO header (cron/template-seed-directions.ts).
// A kv timestamp claim per phone keeps it to one clip per COOLDOWN. A failed
// send releases the claim so the other path can still deliver it.
//
// Best-effort: never throws. Kill switch: kv `directions_video` = "0".

import type { DirectionsVideoConfig, SavedVideo } from "../client-config.js";
import { CLIENT } from "../client.gen.js";
import type { Env } from "../types.js";
import { getContact, kvClaimIfAbsentOrOlder, kvDelete, kvGet } from "../db/queries.js";
import { sendTemplate, sendVideo, WindowClosedError } from "./send.js";
import { channelOf } from "./channel.js";
import { nameParam, tpl } from "./template-params.js";

export const DIRECTIONS_VIDEO_SWITCH = "directions_video";
export const DIRECTIONS_FOLLOWUP_KIND = "directions_video" as const;
export const DIRECTIONS_TEMPLATE = "como_llegar";

/** One clip per phone per this long — in practice, once per lead. */
export const DIRECTIONS_VIDEO_COOLDOWN_SEC = 30 * 86400;

/** A typed «ahí estaré» counts as the day-of confirmation this long after the reminder. */
export const SAME_DAY_CONFIRM_WINDOW_SEC = 12 * 3600;

export type DirectionsTrigger = "confirm" | "fallback";

export type DirectionsResult =
  | "sent"
  | "sent_template"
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

/**
 * Pure. Is this confirmation the answer to TODAY's reminder? True only when a
 * same_day reminder went out within the last 12 h (a reply to the day-before
 * reminder is not the day-of confirmation).
 */
export function isSameDayConfirm(
  reminders: readonly { kind: string; due_at: number }[],
  now: number,
): boolean {
  return reminders.some(
    (r) => r.kind === "same_day" && r.due_at <= now && now - r.due_at <= SAME_DAY_CONFIRM_WINDOW_SEC,
  );
}

/**
 * Pure. When the fallback row fires: 2 h before class, never sooner than 30 min
 * after the day-of reminder (the lead gets a chance to confirm first), never
 * later than 20 min before class. A booking made after that moment gets it
 * 5 min from now; null when the class is less than 20 min away.
 */
export function directionsFallbackAt(trialEpoch: number, reminderAt: number, now: number): number | null {
  const latest = trialEpoch - 20 * 60;
  if (now + 5 * 60 > latest) return null;
  const planned = Math.min(Math.max(trialEpoch - 2 * 3600, reminderAt + 30 * 60), latest);
  return Math.max(planned, now + 5 * 60);
}

/** Pure. Graph components of the `como_llegar_*` template: the clip + the name. */
export function directionsTemplateComponents(url: string, name: string | null, lang: string): unknown[] {
  return [
    { type: "header", parameters: [{ type: "video", video: { link: url } }] },
    nameParam(name, lang),
  ];
}

export interface DirectionsDeps {
  config: DirectionsVideoConfig | undefined;
  videos: readonly SavedVideo[] | undefined;
  switchOn(): Promise<boolean>;
  contact(): Promise<{ status: string; lang: string | null; name: string | null } | null>;
  claim(key: string): Promise<boolean>;
  release(key: string): Promise<void>;
  send(url: string, caption: string | undefined, meta: Record<string, unknown>): Promise<string>;
  /** The approved template with the clip as its header; null = this channel has none. */
  sendTemplate: ((url: string, name: string | null, lang: string) => Promise<string>) | null;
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
    sendTemplate:
      channelOf(phone) === "wa"
        ? (url, name, lang) =>
            sendTemplate(env, phone, tpl(DIRECTIONS_TEMPLATE, lang), lang, directionsTemplateComponents(url, name, lang))
        : null,
    isWindowClosed: (err) => err instanceof WindowClosedError,
  };
}

/**
 * Sends the directions clip once. Order: config → switch → contact/opt-out →
 * claim → by link; on a closed window the "fallback" trigger uses the
 * template. Never throws.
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
    try {
      await deps.send(clip.url, clip.caption || undefined, { savedVideo: clip.id, directions: trigger });
      return "sent";
    } catch (err) {
      if (!deps.isWindowClosed(err) || trigger !== "fallback" || !deps.sendTemplate) throw err;
    }
    await deps.sendTemplate(clip.url, contact.name, contact.lang === "en" ? "en" : "es");
    return "sent_template";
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
