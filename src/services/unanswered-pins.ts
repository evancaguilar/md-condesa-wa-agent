// Manual pins for «💬 Esperando respuesta» (2026-11-30).
//
// The list is rule-based (services/unanswered.ts): the lead wrote last and
// nobody answered. Sometimes the owner wants chats there that the rules call
// answered — e.g. Black Friday AD leads the bot answered with the generic
// free-trial pitch, which a human should follow up with the promo. A pin is a
// kv entry (one JSON row, UNANSWERED_PINS_KEY) that forces a phone into the
// list with a note until someone taps «Ya lo atendí», a human message goes out
// after the pin, the contact opts out, or the pin is PIN_MAX_AGE_SEC old.
//
// Pure; the route (admin-api.ts) does the point reads.

import type { UnansweredItem } from "./unanswered.js";
import { comparePriority } from "./unanswered-priority.js";

export const UNANSWERED_PINS_KEY = "unanswered_pins";
/** Pins kept at once (each costs three point reads per panel poll). */
export const PIN_LIMIT = 60;
export const PIN_MAX_AGE_SEC = 7 * 86400;
export const PIN_NOTE_MAX = 80;

export interface UnansweredPin {
  phone: string;
  note: string;
  at: number;
  by: string;
}

/** Pure. Tolerant parse; drops malformed and too-old entries. */
export function parsePins(raw: string | null, now: number): UnansweredPin[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter(
      (p): p is UnansweredPin =>
        !!p &&
        typeof (p as UnansweredPin).phone === "string" &&
        typeof (p as UnansweredPin).note === "string" &&
        typeof (p as UnansweredPin).at === "number" &&
        typeof (p as UnansweredPin).by === "string" &&
        now - (p as UnansweredPin).at <= PIN_MAX_AGE_SEC,
    );
  } catch {
    return [];
  }
}

/** Pure. Adds/refreshes pins (newest first), capped at PIN_LIMIT. */
export function addPins(
  pins: readonly UnansweredPin[],
  phones: readonly string[],
  note: string,
  by: string,
  now: number,
): UnansweredPin[] {
  const clean = [...new Set(phones.map((p) => p.trim()).filter((p) => /^[\w.:-]{6,64}$/.test(p)))];
  const fresh = clean.map((phone) => ({ phone, note: note.trim().slice(0, PIN_NOTE_MAX), at: now, by }));
  const keep = pins.filter((p) => !clean.includes(p.phone));
  return [...fresh, ...keep].slice(0, PIN_LIMIT);
}

/** Pure. */
export function removePin(pins: readonly UnansweredPin[], phone: string): UnansweredPin[] {
  return pins.filter((p) => p.phone !== phone);
}

export interface PinFacts {
  pin: UnansweredPin;
  name: string | null;
  status: string | null;
  /** Newest inbound message of the chat, if any. */
  lastInbound: { wamid: string; body: string | null; ts: number } | null;
  /** A human message went out after the pin was set. */
  humanReplyAfter: boolean;
}

/** Pure. A pin is spent when a human answered after it or the contact opted out. */
export function pinIsLive(f: PinFacts): boolean {
  return !f.humanReplyAfter && f.status !== "opted_out" && f.lastInbound !== null;
}

/**
 * Pure. The rule-based list plus the live pins: a pinned chat already listed
 * only gains the `pinned` reason; the rest are appended as their own rows.
 * Same order as the rule-based list: class, then longest wait.
 */
export function mergePinned(items: readonly UnansweredItem[], pinned: readonly PinFacts[]): UnansweredItem[] {
  const live = pinned.filter(pinIsLive);
  const byPhone = new Map(live.map((f) => [f.pin.phone, f]));
  const out: UnansweredItem[] = items.map((it) => {
    const f = byPhone.get(it.phone);
    if (!f) return it;
    byPhone.delete(it.phone);
    return { ...it, reasons: [{ code: "pinned", note: f.pin.note }, ...it.reasons] };
  });
  for (const f of byPhone.values()) {
    const m = f.lastInbound!;
    out.push({
      phone: f.pin.phone,
      name: f.name,
      status: f.status,
      wamid: m.wamid,
      lastBody: (m.body ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
      lastTs: m.ts,
      since: m.ts,
      reasons: [{ code: "pinned", note: f.pin.note }],
      priority: "normal",
      priorityWhy: "",
    });
  }
  out.sort(comparePriority);
  return out;
}
