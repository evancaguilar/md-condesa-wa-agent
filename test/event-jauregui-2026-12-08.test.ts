// Ticketed events (services/event.ts) — 2026-12-08. The Yazmin Jauregui
// seminar page went live and its WhatsApp buttons prefill «Hola, quiero mi
// lugar para el seminario con Yazmin Jáuregui (JAUREGUI)». Those chats have no
// campaign: before this the brain knew nothing about the seminar and treated
// the person as a free-trial lead.

import { test } from "node:test";
import assert from "node:assert/strict";

import { CLIENT } from "../src/client.gen.js";
import { eventContextLines, eventFor, eventStageOn, isEventLead, skipClaimsForEvent } from "../src/services/event.js";
import { conversationGate } from "../src/cron/followup-gate.js";
import { scheduleImageLines } from "../src/brain/prompt.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import type { Contact, StoredMessage } from "../src/types.js";

const NOW = cdmxToEpoch(2026, 12, 8, 18, 0, 0);
const inbound = (body: string, ts = NOW - 60): StoredMessage =>
  ({ wamid: `w${ts}`, phone: "5215500000000", direction: "in", body, ts, meta: null }) as StoredMessage;
const outbound = (body: string, ts = NOW - 30): StoredMessage =>
  ({ wamid: `o${ts}`, phone: "5215500000000", direction: "out_bot", body, ts, meta: null }) as StoredMessage;

const FULL = "Hola, quiero mi lugar para el seminario con Yazmin Jáuregui (JAUREGUI)";
const STRIKING = "Hola, quiero mi lugar solo para la parte de striking del seminario con Yazmin Jáuregui (JAUREGUI)";
const EV = CLIENT.events![0]!;

test("eventFor: the page's prefills and plain mentions, only from the person, only until the event day", () => {
  for (const b of [FULL, STRIKING, "Hola, quiero mi lugar para la cena con Yazmin Jáuregui (JAUREGUI)", "info del seminario porfa", "cuanto cuesta lo de yazmin?"]) {
    assert.equal(eventFor([inbound(b)], NOW)?.key, "jauregui-2027", b);
  }
  for (const b of ["Hola, quiero una clase de prueba", "info de jiu jitsu", ""]) {
    assert.equal(eventFor([inbound(b)], NOW), null, b);
  }
  // Our own message naming the seminar does not make the chat an event chat.
  assert.equal(eventFor([inbound("hola"), outbound("Tenemos seminario con Yazmin Jauregui")], NOW), null);
  assert.equal(isEventLead([inbound(FULL)], cdmxToEpoch(2027, 1, 7, 21, 0, 0)), true, "event day");
  assert.equal(isEventLead([inbound(FULL)], cdmxToEpoch(2027, 1, 8, 9, 0, 0)), false, "day after");
});

test("eventStageOn: the price stage follows the CDMX date", () => {
  assert.equal(eventStageOn(EV, "2026-12-08")?.full, 799);
  assert.equal(eventStageOn(EV, "2026-12-20")?.half, 479);
  assert.equal(eventStageOn(EV, "2026-12-21")?.full, 999);
  assert.equal(eventStageOn(EV, "2027-01-06")?.half, 599);
  assert.equal(eventStageOn(EV, "2027-01-07")?.full, 1200);
  assert.equal(eventStageOn(EV, "2027-01-08"), null);
});

test("eventContextLines: page link, today's price, no trial pitch, no members' code", () => {
  const block = eventContextLines(EV, NOW).join("\n");
  assert.match(block, /^<evento>/);
  assert.match(block, /https:\/\/mdcondesa\.com\/jauregui\/\?utm_source=whatsapp&utm_medium=bot/);
  assert.match(block, /Precio de HOY \(Preventa, hasta el 20 de diciembre\): seminario completo \$799; media sesión \(solo grappling o solo striking\) \$479\./);
  assert.match(block, /NO ofrezcas clase de prueba/);
  assert.match(block, /7:45 a 8:30 pm/);
  assert.doesNotMatch(block, /miembros\s+md\b/i, "the members' code never reaches the prompt");
  const later = eventContextLines(EV, cdmxToEpoch(2026, 12, 21, 10, 0, 0)).join("\n");
  assert.match(later, /Precio de HOY \(Precio normal, del 21 de diciembre al 6 de enero\): seminario completo \$999/);
  assert.doesNotMatch(later, /\$799/);
});

test("event facts quote only the owner's amounts", () => {
  for (const ev of CLIENT.events ?? []) {
    const allowed = new Set([...ev.prices, ...ev.stages.flatMap((s) => [s.full, s.half])]);
    for (const f of ev.facts) {
      for (const m of f.matchAll(/\$\s?([\d,]+)/g)) {
        assert.ok(allowed.has(Number(m[1]!.replace(/,/g, ""))), `${ev.key}: $${m[1]} is not in prices: "${f}"`);
      }
    }
    assert.ok(ev.stages.every((s, i, a) => i === 0 || a[i - 1]!.until < s.until), "stages in date order");
    assert.equal(ev.stages.at(-1)!.until, ev.endsOn);
  }
});

test("skipClaimsForEvent: the seminar's hours skip the class grid; trial-class talk does not", () => {
  const h = [inbound(STRIKING)];
  assert.equal(skipClaimsForEvent(h, "La parte de striking para adultos es de 7:45 a 8:30 pm el jueves 7 de enero.", NOW), true);
  assert.equal(skipClaimsForEvent(h, "Puedes venir a tu clase de prueba el jueves a las 7 pm.", NOW), false);
  assert.equal(skipClaimsForEvent([inbound("info de box")], "El seminario es de 7:00 a 8:30 pm.", NOW), false);
});

test("an event chat gets no class-grid image line and no free-trial follow-up", () => {
  const ctx = { history: [inbound(FULL)], nowCdmx: "2026-12-08T18:00:00-06:00", replySwitches: { scheduleImage: true } };
  assert.match(scheduleImageLines(ctx as never).join("\n"), /imagen del horario: DESACTIVADA/);
  const verdict = conversationGate({
    contact: { phone: "5215500000000", status: "lead" } as unknown as Contact,
    campaignName: null,
    recent: [{ direction: "in", body: FULL, ts: NOW - 3 * 3600 }],
    now: NOW,
  } as never);
  assert.deepEqual(verdict, { verdict: "stop", reason: "event_lead" });
});
