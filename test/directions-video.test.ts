// The entrance clip goes out on its own (owner, 2026-12-17: trial leads got
// lost finding the door). Decision logic with injected deps; then the shipped
// config resolves to a real saved clip.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DIRECTIONS_VIDEO_SWITCH,
  directionsVideoKey,
  resolveDirectionsVideo,
  sendDirectionsVideo,
  type DirectionsDeps,
} from "../src/services/directions-video.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { CLIENT } from "../src/client.gen.js";
import type { SavedVideo } from "../src/client-config.js";
import type { Env } from "../src/types.js";

const ENV = {} as Env;
const PHONE = "5215512345678";
const VIDEOS: SavedVideo[] = [{ id: "tour", label: "Tour", url: "https://example.test/tour.mp4" }];
const CFG = { videoId: "tour", captionEs: "Así llegas 📍", captionEn: "How to find us 📍" };

class Closed extends Error {}

function harness(over: Partial<DirectionsDeps> = {}) {
  const claims = new Set<string>();
  const sent: { url: string; caption: string | undefined; meta: Record<string, unknown> }[] = [];
  const deps: DirectionsDeps = {
    config: CFG,
    videos: VIDEOS,
    switchOn: async () => true,
    contact: async () => ({ status: "lead", lang: "es" }),
    claim: async (k) => (claims.has(k) ? false : (claims.add(k), true)),
    release: async (k) => void claims.delete(k),
    send: async (url, caption, meta) => {
      sent.push({ url, caption, meta });
      return "wamid.1";
    },
    isWindowClosed: (e) => e instanceof Closed,
    ...over,
  };
  return { deps, claims, sent };
}

test("directions video: sends the configured clip with the Spanish caption", async () => {
  const h = harness();
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "booking", h.deps), "sent");
  assert.deepEqual(h.sent, [
    { url: "https://example.test/tour.mp4", caption: "Así llegas 📍", meta: { savedVideo: "tour", directions: "booking" } },
  ]);
});

test("directions video: English lead gets the English caption; missing EN falls back to ES", async () => {
  const h = harness({ contact: async () => ({ status: "lead", lang: "en" }) });
  await sendDirectionsVideo(ENV, PHONE, "booking", h.deps);
  assert.equal(h.sent[0]?.caption, "How to find us 📍");
  assert.equal(resolveDirectionsVideo({ videoId: "tour", captionEs: "ES" }, VIDEOS, "en")?.caption, "ES");
});

test("directions video: one clip per cooldown — booking, reminder and tap send it once", async () => {
  const h = harness();
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "booking", h.deps), "sent");
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "same_day", h.deps), "already_sent");
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "already_sent");
  assert.equal(h.sent.length, 1);
});

test("directions video: a closed window releases the claim so the «Ahí estaré» tap delivers it", async () => {
  let closed = true;
  const h = harness();
  const send = h.deps.send;
  h.deps.send = async (...a) => {
    if (closed) throw new Closed();
    return send(...a);
  };
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "same_day", h.deps), "window_closed");
  assert.equal(h.claims.has(directionsVideoKey(PHONE)), false);
  closed = false;
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "sent");
  assert.equal(h.sent[0]?.meta.directions, "confirm");
});

test("directions video: a failed send never throws and releases the claim", async () => {
  const h = harness({
    send: async () => {
      throw new Error("graph 500");
    },
  });
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "booking", h.deps), "failed");
  assert.equal(h.claims.size, 0);
});

test("directions video: off switch, opt-out, unknown contact and missing config send nothing", async () => {
  const cases: [Partial<DirectionsDeps>, string][] = [
    [{ switchOn: async () => false }, "off"],
    [{ contact: async () => ({ status: "opted_out", lang: "es" }) }, "opted_out"],
    [{ contact: async () => null }, "no_contact"],
    [{ config: undefined }, "not_configured"],
    [{ config: { videoId: "nope", captionEs: "x" } }, "not_configured"],
  ];
  for (const [over, want] of cases) {
    const h = harness(over);
    assert.equal(await sendDirectionsVideo(ENV, PHONE, "booking", h.deps), want);
    assert.equal(h.sent.length, 0);
    assert.equal(h.claims.size, 0);
  }
});

test("directions video: a throwing switch read never escapes", async () => {
  const h = harness({
    switchOn: async () => {
      throw new Error("d1 down");
    },
  });
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "booking", h.deps), "failed");
});

test("directions video: shipped config points at a real saved clip and has a switch", () => {
  const clip = resolveDirectionsVideo(CLIENT.directionsVideo, CLIENT.savedVideos, "es");
  assert.ok(clip, "CLIENT.directionsVideo must resolve");
  if (!clip) return;
  assert.match(clip.url, /^https:\/\/.+\.mp4$/);
  assert.ok(clip.caption.length > 0 && clip.caption.length <= 1024);
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === DIRECTIONS_VIDEO_SWITCH));
});
