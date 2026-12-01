// Manual pins for «Esperando respuesta» (services/unanswered-pins.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addPins,
  mergePinned,
  parsePins,
  pinIsLive,
  removePin,
  PIN_LIMIT,
  PIN_MAX_AGE_SEC,
  type PinFacts,
} from "../src/services/unanswered-pins.js";
import type { UnansweredItem } from "../src/services/unanswered.js";

const NOW = 1_800_000_000;

test("pins: add dedupes, refreshes, caps and round-trips through parse", () => {
  let pins = addPins([], ["5215500000001", " 5215500000002 ", "5215500000001", "x"], "Anuncio Black Friday", "evan", NOW);
  assert.deepEqual(pins.map((p) => p.phone), ["5215500000001", "5215500000002"]);
  pins = addPins(pins, ["5215500000002"], "otra nota", "evan", NOW + 10);
  assert.equal(pins.length, 2);
  assert.equal(pins[0]!.phone, "5215500000002");
  assert.equal(pins[0]!.note, "otra nota");
  assert.deepEqual(parsePins(JSON.stringify(pins), NOW + 20), pins);
  assert.deepEqual(parsePins(JSON.stringify(pins), NOW + PIN_MAX_AGE_SEC + 11), []);
  assert.deepEqual(parsePins("garbage", NOW), []);
  assert.deepEqual(parsePins('{"a":1}', NOW), []);
  const many = addPins([], Array.from({ length: 80 }, (_, i) => `52155${String(i).padStart(8, "0")}`), "n", "evan", NOW);
  assert.equal(many.length, PIN_LIMIT);
  assert.deepEqual(removePin(pins, "5215500000002").map((p) => p.phone), ["5215500000001"]);
});

const fact = (phone: string, over: Partial<PinFacts> = {}): PinFacts => ({
  pin: { phone, note: "Anuncio Black Friday", at: NOW, by: "evan" },
  name: "Ana",
  status: "lead",
  lastInbound: { wamid: `w-${phone}`, body: "¡Hola!  Quiero más información", ts: NOW - 500 },
  humanReplyAfter: false,
  ...over,
});

test("pins: a human reply, an opt-out or no inbound spends the pin", () => {
  assert.equal(pinIsLive(fact("1")), true);
  assert.equal(pinIsLive(fact("1", { humanReplyAfter: true })), false);
  assert.equal(pinIsLive(fact("1", { status: "opted_out" })), false);
  assert.equal(pinIsLive(fact("1", { lastInbound: null })), false);
});

test("pins: merge appends pinned chats and tags ones already listed", () => {
  const listed: UnansweredItem = {
    phone: "2", name: "Beto", status: "lead", wamid: "w-x", lastBody: "¿precio?", lastTs: NOW - 100, since: NOW - 100,
    reasons: [{ code: "bot_off" }],
  };
  const out = mergePinned([listed], [fact("1"), fact("2"), fact("3", { humanReplyAfter: true })]);
  // 2026-12-01: class, then longest wait first (the pinned-only chat waited longer).
  assert.deepEqual(out.map((i) => i.phone), ["1", "2"]);
  assert.deepEqual(out[1]!.reasons.map((r) => r.code), ["pinned", "bot_off"]);
  assert.equal(out[1]!.wamid, "w-x");
  assert.equal(out[0]!.wamid, "w-1");
  assert.equal(out[0]!.lastBody, "¡Hola! Quiero más información");
  assert.deepEqual(out[0]!.reasons, [{ code: "pinned", note: "Anuncio Black Friday" }]);
  assert.equal(out[0]!.priority, "normal");
});
