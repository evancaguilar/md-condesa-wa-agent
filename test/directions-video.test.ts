// The entrance clip goes out on its own, ONCE per lead, on the day of the
// class (owner, 2026-12-17: trial leads got lost finding the door): on the
// day-of confirmation, else through the fallback row — by link with an open
// window, by the como_llegar template (clip = video header) with a closed one.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DIRECTIONS_VIDEO_SWITCH,
  directionsFallbackAt,
  directionsTemplateComponents,
  directionsVideoKey,
  isSameDayConfirm,
  resolveDirectionsVideo,
  sendDirectionsVideo,
  type DirectionsDeps,
} from "../src/services/directions-video.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { directionsTemplateInputs } from "../src/cron/template-seed-directions.js";
import { buildCreateTemplatePayload } from "../src/services/blast-templates.js";
import { sameDayReminderAt, shouldSendReminder } from "../src/cron/followups.js";
import { cdmxToEpoch } from "../src/cron/time.js";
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
  const templates: { url: string; name: string | null; lang: string }[] = [];
  const deps: DirectionsDeps = {
    config: CFG,
    videos: VIDEOS,
    switchOn: async () => true,
    contact: async () => ({ status: "lead", lang: "es", name: "Ana López" }),
    claim: async (k) => (claims.has(k) ? false : (claims.add(k), true)),
    release: async (k) => void claims.delete(k),
    send: async (url, caption, meta) => {
      sent.push({ url, caption, meta });
      return "wamid.1";
    },
    sendTemplate: async (url, name, lang) => {
      templates.push({ url, name, lang });
      return "wamid.t";
    },
    isWindowClosed: (e) => e instanceof Closed,
    ...over,
  };
  return { deps, claims, sent, templates };
}

test("directions video: sends the configured clip with the Spanish caption", async () => {
  const h = harness();
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "sent");
  assert.deepEqual(h.sent, [
    { url: "https://example.test/tour.mp4", caption: "Así llegas 📍", meta: { savedVideo: "tour", directions: "confirm" } },
  ]);
});

test("directions video: English lead gets the English caption; missing EN falls back to ES", async () => {
  const h = harness({ contact: async () => ({ status: "lead", lang: "en", name: null }) });
  await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps);
  assert.equal(h.sent[0]?.caption, "How to find us 📍");
  assert.equal(resolveDirectionsVideo({ videoId: "tour", captionEs: "ES" }, VIDEOS, "en")?.caption, "ES");
});

test("directions video: sent once — a confirmed lead gets nothing from the fallback row", async () => {
  const h = harness();
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "sent");
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "fallback", h.deps), "already_sent");
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "already_sent");
  assert.equal(h.sent.length, 1);
  assert.equal(h.templates.length, 0);
});

test("directions video: fallback with an open window goes by link, no template", async () => {
  const h = harness();
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "fallback", h.deps), "sent");
  assert.equal(h.sent.length, 1);
  assert.equal(h.templates.length, 0);
});

test("directions video: fallback with a closed window sends the template with the clip, once", async () => {
  const h = harness({
    send: async () => {
      throw new Closed();
    },
  });
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "fallback", h.deps), "sent_template");
  assert.deepEqual(h.templates, [{ url: "https://example.test/tour.mp4", name: "Ana López", lang: "es" }]);
  assert.equal(h.claims.has(directionsVideoKey(PHONE)), true, "the claim stays: nothing more goes out");
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "already_sent");
});

test("directions video: template refused (not approved yet) → failed, claim released", async () => {
  const h = harness({
    send: async () => {
      throw new Closed();
    },
    sendTemplate: async () => {
      throw new Error("Graph 132001 template does not exist");
    },
  });
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "fallback", h.deps), "failed");
  assert.equal(h.claims.size, 0);
});

test("directions video: a channel with no template (IG/FB) and a closed window sends nothing", async () => {
  const h = harness({
    sendTemplate: null,
    send: async () => {
      throw new Closed();
    },
  });
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "fallback", h.deps), "window_closed");
  assert.equal(h.claims.size, 0);
});

test("directions video: a closed window on confirm releases the claim so the fallback delivers it", async () => {
  let closed = true;
  const h = harness();
  const send = h.deps.send;
  h.deps.send = async (...a) => {
    if (closed) throw new Closed();
    return send(...a);
  };
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "window_closed");
  assert.equal(h.templates.length, 0, "confirm never uses the template");
  assert.equal(h.claims.has(directionsVideoKey(PHONE)), false);
  closed = false;
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "fallback", h.deps), "sent");
  assert.equal(h.sent[0]?.meta.directions, "fallback");
});

test("directions video: a failed send never throws and releases the claim", async () => {
  const h = harness({
    send: async () => {
      throw new Error("graph 500");
    },
  });
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "failed");
  assert.equal(h.claims.size, 0);
});

test("directions video: off switch, opt-out, unknown contact and missing config send nothing", async () => {
  const cases: [Partial<DirectionsDeps>, string][] = [
    [{ switchOn: async () => false }, "off"],
    [{ contact: async () => ({ status: "opted_out", lang: "es", name: null }) }, "opted_out"],
    [{ contact: async () => null }, "no_contact"],
    [{ config: undefined }, "not_configured"],
    [{ config: { videoId: "nope", captionEs: "x" } }, "not_configured"],
  ];
  for (const [over, want] of cases) {
    const h = harness(over);
    assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), want);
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
  assert.equal(await sendDirectionsVideo(ENV, PHONE, "confirm", h.deps), "failed");
});

test("directions video: shipped config points at a real saved clip and has a switch", () => {
  const clip = resolveDirectionsVideo(CLIENT.directionsVideo, CLIENT.savedVideos, "es");
  assert.ok(clip, "CLIENT.directionsVideo must resolve");
  if (!clip) return;
  assert.match(clip.url, /^https:\/\/.+\.mp4$/);
  assert.ok(clip.caption.length > 0 && clip.caption.length <= 1024);
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === DIRECTIONS_VIDEO_SWITCH));
});

test("isSameDayConfirm: only an answer to today's reminder counts", () => {
  const now = 1_800_000_000;
  assert.equal(isSameDayConfirm([{ kind: "same_day", due_at: now - 600 }], now), true);
  assert.equal(isSameDayConfirm([{ kind: "day_before", due_at: now - 600 }], now), false, "day-before reply");
  assert.equal(isSameDayConfirm([{ kind: "same_day", due_at: now + 600 }], now), false, "reminder not sent yet");
  assert.equal(isSameDayConfirm([{ kind: "same_day", due_at: now - 13 * 3600 }], now), false, "stale");
  assert.equal(isSameDayConfirm([], now), false);
});

test("directionsFallbackAt: 2 h before class, after the reminder, never too close to class", () => {
  const at = (h: number, m = 0) => cdmxToEpoch(2026, 12, 18, h, m, 0);
  const early = at(0);
  // 6 pm class: reminder 2 pm → clip 4 pm.
  assert.equal(directionsFallbackAt(at(18), sameDayReminderAt(at(18)), early), at(16));
  // 7 am class: reminder 6 am → clip 6:30 am.
  assert.equal(directionsFallbackAt(at(7), sameDayReminderAt(at(7)), early), at(6, 30));
  // 11 am class: reminder clamped to 9 am → clip 9:30 am.
  assert.equal(directionsFallbackAt(at(11), sameDayReminderAt(at(11)), early), at(9, 30));
  // Booked at 5 pm for 6 pm today: 5 min from now.
  assert.equal(directionsFallbackAt(at(18), sameDayReminderAt(at(18)), at(17)), at(17, 5));
  // Booked 15 min before class: nothing.
  assert.equal(directionsFallbackAt(at(18), sameDayReminderAt(at(18)), at(17, 45)), null);
});

test("directions_video row: same send-time guard as the day-of reminder", () => {
  const trial = cdmxToEpoch(2026, 12, 18, 18, 0, 0);
  const row = { kind: "directions_video" as const, note: `trial:${trial}`, created_at: trial - 3 * 86400 };
  const rec = (over: Record<string, unknown> = {}) =>
    ({ trialDateTimeIso: new Date(trial * 1000).toISOString(), result: null, ...over }) as never;
  assert.equal(shouldSendReminder(row, rec(), trial - 7200).send, true);
  assert.deepEqual(shouldSendReminder(row, rec(), trial - 86400 - 7200), { send: false, why: "not_class_day" });
  assert.deepEqual(shouldSendReminder(row, rec(), trial + 60), { send: false, why: "class_started" });
  assert.deepEqual(
    shouldSendReminder(row, rec({ trialDateTimeIso: new Date((trial + 86400) * 1000).toISOString() }), trial - 7200),
    { send: false, why: "moved" },
  );
  assert.deepEqual(
    shouldSendReminder(row, rec(), trial - 7200, { lastInbound: { body: "ya no voy a poder ir", ts: trial - 9000 } }),
    { send: false, why: "cancelled_in_chat" },
  );
});

test("como_llegar template: VIDEO header with the sample, {{1}} not at either end, send components carry the clip", () => {
  const inputs = directionsTemplateInputs("4::handle");
  assert.deepEqual(inputs.map((t) => t.name), ["como_llegar_es", "como_llegar_en"]);
  for (const t of inputs) {
    assert.equal(t.category, "UTILITY");
    assert.ok(!t.body.startsWith("{{1}}") && !t.body.endsWith("{{1}}"));
    assert.equal((t.body.match(/\{\{\d+\}\}/g) ?? []).length, 1);
    assert.ok(t.body.length <= 1024);
    const payload = buildCreateTemplatePayload(t) as { components: Record<string, unknown>[] };
    assert.deepEqual(payload.components[0], { type: "HEADER", format: "VIDEO", example: { header_handle: ["4::handle"] } });
  }
  assert.deepEqual(directionsTemplateComponents("https://example.test/tour.mp4", "Ana López", "es"), [
    { type: "header", parameters: [{ type: "video", video: { link: "https://example.test/tour.mp4" } }] },
    { type: "body", parameters: [{ type: "text", text: "Ana" }] },
  ]);
});
