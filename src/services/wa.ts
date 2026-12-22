// Meta Graph API (WhatsApp Cloud) client. Every send records to outbound_wamids
// (echo detection) + messages, and returns the wamid.

import type { Env, MessageDirection } from "../types.js";
import { getContact, recordOutboundWamid, insertMessageIfNew } from "../db/queries.js";

const GRAPH_VERSION = "v21.0";
const WINDOW_SECONDS = 24 * 3600;

/** Thrown by sendText when the 24h customer-service window is closed.
 *  `message` override lets non-WA channels state their own escape hatch
 *  (IG/FB have no templates — see services/messenger.ts). */
export class WindowClosedError extends Error {
  readonly phone: string;
  constructor(phone: string, message?: string) {
    super(message ?? `24h window closed for ${phone}; a template message is required`);
    this.name = "WindowClosedError";
    this.phone = phone;
  }
}

/**
 * Thrown by sendTemplate when the contact is opted out (baja). Templates are
 * proactive by construction, so this guard is the universal backstop for every
 * proactive path — present and future (drips, broadcasts). Only a caller that
 * has an explicit human-authorized reason passes {force:true}.
 */
export class OptedOutError extends Error {
  readonly phone: string;
  constructor(phone: string) {
    super(`${phone} is opted out (baja); proactive sends are blocked`);
    this.name = "OptedOutError";
    this.phone = phone;
  }
}

interface WaSendResponse {
  messages?: { id: string }[];
  error?: { message: string; code: number };
}

function graphUrl(env: Env, path: string): string {
  return `https://graph.facebook.com/${GRAPH_VERSION}/${env.WA_PHONE_NUMBER_ID}/${path}`;
}

/**
 * Parse a Graph response body. A body that is not JSON is an edge/proxy error
 * page ("error code: 522"), not Meta's answer: throw it under the caller's own
 * label and status so the outage alarm names the right service, instead of a
 * bare SyntaxError that could have come from any fetch in the turn.
 */
async function jsonOrLabel<T>(res: Response, label: string): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`${label} (${res.status}): non-JSON response body`);
  }
}

async function post(env: Env, body: unknown): Promise<string> {
  const res = await fetch(graphUrl(env, "messages"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.WA_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = await jsonOrLabel<WaSendResponse>(res, "WA send failed");
  if (!res.ok || data.error || !data.messages?.[0]?.id) {
    // The Graph error code rides in brackets so callers can classify without
    // parsing Meta's prose (blast drain: template vs. recipient vs. transient).
    const code = data.error?.code ? ` [${data.error.code}]` : "";
    throw new Error(
      `WA send failed (${res.status})${code}: ${data.error?.message ?? "no wamid returned"}`,
    );
  }
  return data.messages[0].id;
}

async function recordOutbound(
  env: Env,
  phone: string,
  wamid: string,
  body: string,
  meta: unknown,
  direction: MessageDirection = "out_bot",
): Promise<void> {
  await recordOutboundWamid(env.DB, wamid);
  await insertMessageIfNew(env.DB, {
    wamid,
    phone,
    direction,
    body,
    ts: Math.floor(Date.now() / 1000),
    meta: JSON.stringify(meta),
  });
}

/** Options for sendText. Staff sends pass direction:"out_human" + {by}. */
export interface SendTextOpts {
  direction?: MessageDirection;
  metaExtra?: Record<string, unknown>;
  /** Send even to an opted-out contact. ONLY for the baja confirmation itself
   *  (pipeline/inbound.ts); every other caller must let OptedOutError stop it. */
  force?: boolean;
}

/**
 * Free-form text send. Throws WindowClosedError if the contact's last inbound
 * is older than 24h (callers must switch to sendTemplate).
 */
/**
 * Text send that touches NOTHING but the Graph API — no window check, no
 * outbound row. Only for the D1-outage fallback (routes/whatsapp.ts): the lead
 * just wrote (window open by definition) and the DB that would record the
 * send is the thing that is down. Returns the wamid.
 */
export async function sendTextRaw(env: Env, phone: string, body: string): Promise<string> {
  return post(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "text",
    text: { preview_url: false, body },
  });
}

export async function sendText(
  env: Env,
  phone: string,
  body: string,
  opts?: SendTextOpts,
): Promise<string> {
  const contact = await getContact(env.DB, phone);
  // Opt-out is enforced HERE, not only in the callers (security review
  // 2026-10-27): a new caller that forgets its own check can no longer text a
  // contact who asked for the baja.
  if (opts?.force !== true && contact?.status === "opted_out") {
    throw new OptedOutError(phone);
  }
  const last = contact?.last_inbound_at ?? 0;
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - last >= WINDOW_SECONDS) {
    throw new WindowClosedError(phone);
  }
  const wamid = await post(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "text",
    text: { preview_url: false, body },
  });
  await recordOutbound(
    env,
    phone,
    wamid,
    body,
    { type: "text", ...(opts?.metaExtra ?? {}) },
    opts?.direction ?? "out_bot",
  );
  return wamid;
}

/**
 * Video send (Graph `type:"video"`, `video:{link, caption?}`). Records the wamid +
 * message row like sendText and enforces the identical 24h-window guard. Bookings
 * are always in-window, so this only throws when misused out-of-window.
 */
export async function sendVideo(
  env: Env,
  phone: string,
  videoUrl: string,
  caption?: string,
  opts?: { metaExtra?: Record<string, unknown> },
): Promise<string> {
  const contact = await getContact(env.DB, phone);
  const last = contact?.last_inbound_at ?? 0;
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - last >= WINDOW_SECONDS) {
    throw new WindowClosedError(phone);
  }
  const video: Record<string, unknown> = { link: videoUrl };
  if (caption) video.caption = caption;
  const wamid = await post(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "video",
    video,
  });
  await recordOutbound(env, phone, wamid, caption || "[video]", {
    type: "video",
    link: videoUrl,
    ...(caption ? { caption } : {}),
    ...(opts?.metaExtra ?? {}),
  });
  return wamid;
}

/**
 * Image send by link (Graph `type:"image"`, `image:{link, caption?}`). Same
 * 24h-window guard and opt-out stop as sendText; records the wamid + message
 * row with `body` (default "[imagen]") and {type:"image", link} meta.
 */
export async function sendImage(
  env: Env,
  phone: string,
  imageUrl: string,
  caption?: string,
  opts?: { body?: string; metaExtra?: Record<string, unknown> },
): Promise<string> {
  const contact = await getContact(env.DB, phone);
  if (contact?.status === "opted_out") throw new OptedOutError(phone);
  const last = contact?.last_inbound_at ?? 0;
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - last >= WINDOW_SECONDS) {
    throw new WindowClosedError(phone);
  }
  const image: Record<string, unknown> = { link: imageUrl };
  if (caption) image.caption = caption;
  const wamid = await post(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "image",
    image,
  });
  await recordOutbound(env, phone, wamid, caption || opts?.body || "[imagen]", {
    type: "image",
    link: imageUrl,
    ...(caption ? { caption } : {}),
    ...(opts?.metaExtra ?? {}),
  });
  return wamid;
}

// ---- staff media (dashboard inbox attachments) ----

/** Media kinds the dashboard can send. */
export type OutboundMediaKind = "image" | "video" | "document" | "audio";

/**
 * Graph `audio.voice` flag. Meta's audio-messages doc documents `voice: true`
 * (examples on v26.0) but does not say which API versions accept it, and we
 * pin GRAPH_VERSION v21.0 — so it is NOT sent. Flip this once GRAPH_VERSION is
 * bumped to a version where the field is documented.
 */
const SEND_AUDIO_VOICE_FLAG = false;

/**
 * Uploads a file to the number's Graph /media endpoint. Returns the media id.
 * FormData per Cloud API: messaging_product=whatsapp + the file blob.
 */
export async function uploadMedia(
  env: Env,
  file: Blob,
  filename: string,
  mimeType?: string,
): Promise<string> {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  if (mimeType) form.append("type", mimeType);
  form.append("file", file, filename);
  const res = await fetch(graphUrl(env, "media"), {
    method: "POST",
    headers: { Authorization: `Bearer ${env.WA_ACCESS_TOKEN}` },
    body: form,
  });
  const data = await jsonOrLabel<{ id?: string; error?: { message?: string } }>(res, "WA media upload failed");
  if (!res.ok || !data.id) {
    throw new Error(
      `WA media upload failed (${res.status}): ${data.error?.message ?? "no id returned"}`,
    );
  }
  return data.id;
}

/**
 * Sends an uploaded media object (by id) as image/video/document/audio. Same 24h
 * window guard as sendText. Records the row with the caption (or a
 * placeholder) as body and {type, mediaId, caption, filename} meta.
 */
export async function sendMedia(
  env: Env,
  phone: string,
  kind: OutboundMediaKind,
  mediaId: string,
  opts?: {
    caption?: string;
    filename?: string;
    direction?: MessageDirection;
    metaExtra?: Record<string, unknown>;
  },
): Promise<string> {
  const contact = await getContact(env.DB, phone);
  const last = contact?.last_inbound_at ?? 0;
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - last >= WINDOW_SECONDS) {
    throw new WindowClosedError(phone);
  }
  const isAudio = kind === "audio";
  // Audio: id only — Graph accepts no caption/filename on audio objects.
  const caption = isAudio ? undefined : opts?.caption;
  const mediaObj: Record<string, unknown> = { id: mediaId };
  if (caption) mediaObj.caption = caption;
  if (kind === "document" && opts?.filename) mediaObj.filename = opts.filename;
  if (isAudio && SEND_AUDIO_VOICE_FLAG) mediaObj.voice = true;
  const wamid = await post(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: kind,
    [kind]: mediaObj,
  });
  const placeholder =
    kind === "image"
      ? "[imagen]"
      : kind === "video"
        ? "[video]"
        : kind === "audio"
          ? "[nota de voz]"
          : "[documento]";
  const meta: Record<string, unknown> = {
    type: kind,
    mediaId,
    ...(isAudio ? { voice: true } : {}),
    ...(opts?.metaExtra ?? {}),
  };
  if (caption) meta.caption = caption;
  if (opts?.filename && !isAudio) meta.filename = opts.filename;
  await recordOutbound(
    env,
    phone,
    wamid,
    caption || placeholder,
    meta,
    opts?.direction ?? "out_bot",
  );
  return wamid;
}

/**
 * Trial-QR image send (services/trial-qr.ts) — Graph POST of an uploaded
 * image with a caption, split in two phases so the caller can tell "nothing
 * was delivered" from "delivered, bookkeeping failed":
 *  - the POST throws ⇒ nothing reached the lead (the caller may fall back);
 *  - the POST returned a wamid ⇒ this function NEVER throws: the outbound row
 *    is best-effort and `recorded:false` says it failed (logged).
 * NO window / opt-out check here: the caller (sendTrialQrWithCaption) checks
 * both with sendText's exact semantics before drawing the PNG. sendMedia is
 * left untouched so no other caller changes behaviour.
 */
export async function postImageWithCaption(
  env: Env,
  phone: string,
  mediaId: string,
  caption: string,
  opts?: { direction?: MessageDirection; metaExtra?: Record<string, unknown> },
): Promise<{ wamid: string; recorded: boolean }> {
  const image: Record<string, unknown> = { id: mediaId };
  if (caption) image.caption = caption;
  const wamid = await post(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "image",
    image,
  });
  try {
    const meta: Record<string, unknown> = { type: "image", mediaId, ...(opts?.metaExtra ?? {}) };
    if (caption) meta.caption = caption;
    await recordOutbound(env, phone, wamid, caption || "[imagen]", meta, opts?.direction ?? "out_bot");
    return { wamid, recorded: true };
  } catch (err) {
    console.error(`[wa] image ${wamid} to ${phone} delivered but not recorded: ${String(err)}`);
    return { wamid, recorded: false };
  }
}

/** Default booking-confirmation video (already live). Overridable via env. */
export const DEFAULT_BOOKING_VIDEO_URL =
  "https://mdcondesa.com/media/confirmar-reserva.mp4";

/**
 * Fire-and-forget booking video: sends the confirmation clip right after a
 * booking-confirmation text. Best-effort — never throws (video must never block
 * or fail the confirmation). Uses env.BOOKING_VIDEO_URL or the default.
 */
export async function sendBookingVideo(env: Env, phone: string): Promise<void> {
  const url = env.BOOKING_VIDEO_URL || DEFAULT_BOOKING_VIDEO_URL;
  try {
    await sendVideo(env, phone, url);
  } catch (err) {
    console.error(`[wa] booking video send failed for ${phone}: ${String(err)}`);
  }
}

/**
 * Template send (allowed even when the window is closed). Throws OptedOutError
 * for an opted-out contact unless {force:true} — see OptedOutError.
 */
export async function sendTemplate(
  env: Env,
  phone: string,
  name: string,
  lang: string,
  components?: unknown[],
  opts?: { force?: boolean },
): Promise<string> {
  if (opts?.force !== true) {
    const contact = await getContact(env.DB, phone);
    if (contact?.status === "opted_out") throw new OptedOutError(phone);
  }
  const template: Record<string, unknown> = {
    name,
    language: { code: lang },
  };
  if (components && components.length > 0) template.components = components;
  const wamid = await post(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "template",
    template,
  });
  // Body params are recorded so the brain can later see the exact text the
  // lead received (services/template-text.ts resolves the placeholder).
  const params = templateBodyParams(components);
  await recordOutbound(env, phone, wamid, `[template:${name}]`, {
    type: "template",
    name,
    lang,
    ...(params.length ? { params } : {}),
  });
  return wamid;
}

/** Pure. Text params of the BODY component, in {{n}} order. */
export function templateBodyParams(components: unknown[] | undefined): string[] {
  if (!components) return [];
  for (const c of components as { type?: string; parameters?: { type?: string; text?: string }[] }[]) {
    if ((c?.type ?? "").toLowerCase() !== "body") continue;
    return (c.parameters ?? []).map((p) => (p?.type === "text" ? String(p.text ?? "") : ""));
  }
  return [];
}

/** Best-effort read receipt; never throws. */
export async function markRead(env: Env, wamid: string): Promise<void> {
  try {
    await fetch(graphUrl(env, "messages"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.WA_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: wamid,
      }),
    });
  } catch {
    // best-effort
  }
}
