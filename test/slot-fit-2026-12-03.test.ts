// The hour list the model sees fits what the lead said (2026-12-03).
// brain/slot-fit.ts (limits + hours we offered that the lead turned down) and
// brain/prompt.ts upcomingSlotLines / fittedSlotLines. Fake CDMX clock, the
// real grid (slots.gen.ts), neutral fixtures.

import { test } from "node:test";
import assert from "node:assert/strict";

import { declinedOfferKeys, declinesOffer, leadSlotLimits, offeredSlotKeys } from "../src/brain/slot-fit.js";
import { upcomingSlotLines } from "../src/brain/prompt.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import { replySwitchesFromRows, SCHEDULE_IMAGE_SWITCH, SLOTS_FIT_LEAD_SWITCH } from "../src/services/reply-switches.js";
import type { Contact, ConvoContext, StoredMessage } from "../src/types.js";

// Monday 2026-12-07, 12:00 CDMX. Adults that evening: 6, 7, 8 pm; Tuesday 7, 8, 9 am …
const NOW = cdmxToEpoch(2026, 12, 7, 12, 0);
const NOW_ISO = "2026-12-07T12:00";

let seq = 0;
function msg(direction: "in" | "out_bot", body: string, ago: number): StoredMessage {
  return { wamid: `w${++seq}`, phone: "5215500000009", direction, body, ts: NOW - ago, meta: null };
}

function contact(qual: Record<string, unknown> = { audience: "adult" }): Contact {
  return {
    phone: "5215500000009",
    name: "Lead",
    lang: "es",
    status: "lead",
    qualification: JSON.stringify(qual),
    human_override_until: null,
    last_inbound_at: NOW - 60,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: NOW - 3600,
    updated_at: NOW - 60,
  };
}

function ctx(history: StoredMessage[], over: Partial<ConvoContext> = {}, qual?: Record<string, unknown>): ConvoContext {
  return {
    phone: "5215500000009",
    contact: contact(qual),
    history,
    nowCdmx: NOW_ISO,
    weekday: "lunes",
    windowOpen: true,
    trainingWheels: true,
    ...over,
  };
}

const first = (lines: string[]): string => lines.find((l) => l.startsWith("próximos horarios") || l.startsWith("ningún horario")) ?? "";
const nextLine = (lines: string[]): string => lines.find((l) => l.startsWith("si dice que no")) ?? "";

// ---- limits -----------------------------------------------------------------------

test("leadSlotLimits: nothing said → no filters, no label", () => {
  const l = leadSlotLimits([msg("in", "Hola, info de las clases", 300)], NOW);
  assert.equal(l.label, null);
  assert.deepEqual(l.opts, {});
});

test("leadSlotLimits: 'salgo a las 8' → after 8:30 pm; 'hoy no puedo' → today excluded; 'la próxima semana' → from Monday", () => {
  const a = leadSlotLimits([msg("in", "Salgo del trabajo a las 8", 300)], NOW);
  assert.deepEqual(a.opts.timeRanges, [[20 * 60 + 30, 24 * 60]]);
  assert.match(a.label!, /después de las 8:30 pm/);
  const b = leadSlotLimits([msg("in", "Hoy no puedo", 300)], NOW);
  assert.deepEqual([...b.opts.excludeDates!], ["2026-12-07"]);
  assert.match(b.label!, /no hoy/);
  const c = leadSlotLimits([msg("in", "Mejor la próxima semana", 300)], NOW);
  assert.equal(c.opts.notBefore, cdmxToEpoch(2026, 12, 14, 0, 0));
  assert.match(c.label!, /desde el lunes 14/);
});

test("leadSlotLimits: 'solo lunes y miércoles' restricts days; a merely named day does not", () => {
  const only = leadSlotLimits([msg("in", "Solo puedo lunes y miércoles", 300)], NOW);
  assert.deepEqual([...only.opts.onlyWeekdays!].sort(), [0, 2]);
  assert.match(only.label!, /solo lunes, miércoles/);
  const named = leadSlotLimits([msg("in", "¿El miércoles hay clase?", 300)], NOW);
  assert.equal(named.opts.onlyWeekdays, undefined);
});

test("leadSlotLimits: stored declined days are kept; the named discipline is reported", () => {
  const l = leadSlotLimits([msg("in", "Me interesa box", 300)], NOW, new Set([1]));
  assert.deepEqual([...l.opts.excludeWeekdays!], [1]);
  assert.equal(l.discipline, "box");
});

// ---- offered hours ----------------------------------------------------------------

test("offeredSlotKeys: the context phrasing and common variants", () => {
  assert.deepEqual(offeredSlotKeys("¿Te late hoy a las 7:00 pm?", NOW), ["2026-12-07 19:00"]);
  assert.deepEqual(offeredSlotKeys("Te espero mañana martes a las 8:00 am 💪", NOW), ["2026-12-08 08:00"]);
  assert.deepEqual(offeredSlotKeys("Tenemos el sábado a las 10 am o el jueves 10 a las 6 pm", NOW), [
    "2026-12-12 10:00",
    "2026-12-10 18:00",
  ]);
  assert.deepEqual(offeredSlotKeys("Hoy hay a las 6 pm y a las 7 pm", NOW), ["2026-12-07 18:00", "2026-12-07 19:00"]);
  assert.deepEqual(offeredSlotKeys("Hoy a las 19:00", NOW), ["2026-12-07 19:00"]);
});

test("offeredSlotKeys: no day, an ambiguous hour or 'en la mañana' is never guessed", () => {
  assert.deepEqual(offeredSlotKeys("Las clases son a las 7 pm", NOW), []);
  assert.deepEqual(offeredSlotKeys("Hoy a las 8", NOW), []);
  assert.deepEqual(offeredSlotKeys("Por la mañana a las 8 am hay Muay Thai", NOW), []);
  assert.deepEqual(offeredSlotKeys("", NOW), []);
});

test("declinesOffer", () => {
  for (const s of ["No puedo a esa hora", "no", "No, gracias, otro día", "Más tarde no hay?", "Esa no me queda", "Ninguno me queda"]) {
    assert.equal(declinesOffer(s), true, s);
  }
  for (const s of ["Sí, perfecto", "Va, ahí nos vemos", "¿Cuánto cuesta?", "Me late"]) assert.equal(declinesOffer(s), false, s);
});

test("declinedOfferKeys: an offer followed by a 'no' is turned down; an accepted or unanswered one is not", () => {
  const h = [
    msg("out_bot", "¿Te late hoy a las 6:00 pm?", 900),
    msg("in", "No puedo a esa hora", 800),
    msg("out_bot", "¿Y mañana martes a las 7:00 am?", 700),
    msg("in", "Sí, perfecto", 600),
    msg("out_bot", "También hay el jueves a las 8:00 pm", 500),
  ];
  assert.deepEqual([...declinedOfferKeys(h, NOW)], ["2026-12-07 18:00"]);
});

test("declinedOfferKeys: the hour the lead names back in the same 'no' is kept", () => {
  const h = [msg("out_bot", "Hoy hay a las 6:00 pm o a las 7:00 pm", 900), msg("in", "No puedo temprano, mejor a las 7 pm", 800)];
  assert.deepEqual([...declinedOfferKeys(h, NOW)], ["2026-12-07 18:00"]);
});

test("declinedOfferKeys: offers older than the window or already past are ignored", () => {
  const old = [msg("out_bot", "¿Te late hoy a las 6:00 pm?", 3 * 86400), msg("in", "no puedo", 3 * 86400 - 60)];
  assert.equal(declinedOfferKeys(old, NOW).size, 0);
});

// ---- the context lines ------------------------------------------------------------------

test("no limits: soonest three today, then the next three as the 'si dice que no' line", () => {
  const lines = upcomingSlotLines(ctx([msg("in", "Hola, quiero info", 120)]));
  const l1 = first(lines);
  assert.match(l1, /^próximos horarios válidos \(más próximo primero, con buffer de 1h\): hoy a las 6:00 pm .* · hoy a las 7:00 pm .* · hoy a las 8:00 pm/, l1);
  assert.ok(!/YA filtrados/.test(l1));
  assert.match(nextLine(lines), /mañana martes a las 7:00 am .* · mañana martes a las 8:00 am .* · mañana martes a las 9:00 am/);
});

test("'salgo a las 8' → the first hour is 8:30 pm or later, labelled as filtered", () => {
  const lines = upcomingSlotLines(ctx([msg("in", "Me interesa pero salgo de trabajar a las 8", 120)]));
  const l1 = first(lines);
  assert.match(l1, /YA filtrados por lo que dijo el lead \(después de las 8:30 pm\)/, l1);
  const firstHour = /\): (?:solo \d cabe[n]?: )?(.+?) \(/.exec(l1)?.[1] ?? "";
  assert.match(firstHour, /9:00 pm/, l1);
  assert.ok(!/hoy a las/.test(l1), l1);
});

test("'hoy no puedo' → nothing today", () => {
  const l1 = first(upcomingSlotLines(ctx([msg("in", "Hoy no puedo", 120)])));
  assert.match(l1, /YA filtrados .*no hoy/);
  assert.match(l1, /: mañana martes a las 7:00 am/);
});

test("an hour we offered and the lead turned down is not offered again", () => {
  const lines = upcomingSlotLines(
    ctx([msg("in", "Hola", 1000), msg("out_bot", "¿Te late hoy a las 6:00 pm?", 900), msg("in", "No puedo a esa hora", 800)]),
  );
  const l1 = first(lines);
  assert.match(l1, /sin las que ya rechazó/);
  assert.match(l1, /: hoy a las 7:00 pm/, l1);
  assert.ok(!/6:00 pm/.test(l1), l1);
});

test("fewer than three fit → 'solo N caben' + the nearest outside the limit, labelled", () => {
  // Sundays in the afternoon: only the 12 pm class, two Sundays in the search window.
  const l1 = first(upcomingSlotLines(ctx([msg("in", "Solo los domingos en la tarde", 120)])));
  assert.match(l1, /solo 2 caben: el domingo a las 12:00 pm/, l1);
  assert.match(l1, /FUERA de lo que dijo \(si las ofreces, dilo así\): hoy a las 6:00 pm/, l1);
});

test("nothing fits → an honest line with the closest real options", () => {
  const lines = upcomingSlotLines(ctx([msg("in", "Solo los domingos después de las 6", 120)]));
  const l1 = first(lines);
  assert.match(l1, /^ningún horario de su grupo cabe en lo que dijo el lead \(después de las 6 pm; solo domingo\)/, l1);
  assert.match(l1, /díselo con honestidad .*: hoy a las 6:00 pm/, l1);
  assert.equal(nextLine(lines), "");
});

test("an adult who named a discipline gets only that discipline (no fallback)", () => {
  const l1 = first(upcomingSlotLines(ctx([msg("in", "Quiero probar box", 120)])));
  assert.match(l1, /^próximos horarios válidos de Box/, l1);
  assert.match(l1, /mañana martes a las 9:00 pm \(Boxing\)/, l1);
  assert.ok(!/Jiu-Jitsu|Muay Thai/.test(l1), l1);
});

test("kill switch ctx_slots_fit_lead off → the pre-2026-12-03 line, no 'next' line", () => {
  const h = [msg("in", "Salgo a las 8 y hoy no puedo", 120)];
  const off = upcomingSlotLines(ctx(h, { replySwitches: { slotsFitLead: false, scheduleImage: true } }));
  assert.match(first(off), /^próximos horarios válidos \(más próximo primero, con buffer de 1h\): hoy a las 6:00 pm/);
  assert.equal(nextLine(off), "");
});

test("replySwitchesFromRows: missing = on, '0' = off", () => {
  assert.deepEqual(replySwitchesFromRows([]), { slotsFitLead: true, scheduleImage: true });
  assert.deepEqual(
    replySwitchesFromRows([
      { key: SLOTS_FIT_LEAD_SWITCH, value: "0" },
      { key: SCHEDULE_IMAGE_SWITCH, value: "1" },
    ]),
    { slotsFitLead: false, scheduleImage: true },
  );
});
