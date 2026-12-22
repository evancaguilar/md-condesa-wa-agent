// Show-rate work (2026-12-15): reminders, confirmations, reschedules, the
// second ask and the front-desk list. Each defect found in two weeks of real
// sends is reproduced here from a NEUTRAL fixture (no real names or numbers):
//   - the duplicate day-before on a two-person booking;
//   - the wrong-weekday acknowledgement (a typed "sí" that waited in Aprobar);
//   - no reminders for a rebooked class because the row still said «No asistió»;
//   - English-speaking leads who never got a reminder.
// Pure tables first, then the D1 flows on real in-memory SQLite with the
// production schema (node:sqlite), a fake clock (CDMX) and a fetch stub in
// place of WhatsApp. Airtable is always a stub: nothing leaves the process.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  CONFIRM_WORDS_SWITCH,
  classifyReminderReply,
  confirmAckText,
  confirmsInWords,
  reminderReplyVerdict,
} from "../src/pipeline/reminder-reply.js";
import {
  REMINDER_COVERAGE_SWITCH,
  dayBeforeSentKey,
  isStaleNoShow,
  reminderAttempts,
  resultBlocksReminder,
  staleNoShowCovers,
  staleNoShowKey,
  staleNoShowValue,
} from "../src/cron/reminder-coverage.js";
import {
  MIN_LEAD_SEC,
  SECOND_ASK_STOP_LABEL,
  SECOND_ASK_STOP_REASONS,
  SECOND_ASK_SWITCH,
  secondAskAt,
  secondAskAttempts,
  secondAskGate,
  secondAskText,
  type SecondAskState,
} from "../src/cron/second-ask.js";
import {
  CANCEL_CRM_NOTE_LINE,
  RESCHEDULE_CRM_SWITCH,
  cancelCrmDueAt,
  cancelCrmKey,
  cancelCrmRecord,
  cancelCrmVerdict,
  clearTrialDateFields,
} from "../src/services/trial-cancel-crm.js";
import {
  CONFIRMATION_CRM_SWITCH,
  armedTrial,
  classWhen,
  clearConfirmFields,
  confirmFields,
  handleReminderReply,
  isConfirmedTrial,
  parseConfirmMarker,
  trialConfirmedKey,
} from "../src/services/trial-confirm.js";
import {
  UNCONFIRMED_LIST_SWITCH,
  agoLabel,
  inListHours,
  listAt,
  listDue,
  listNote,
  listVerdict,
  coverageDue,
  runUnconfirmedList,
  toCandidates,
  whenLabel,
  type ListEntry,
} from "../src/cron/unconfirmed-list.js";
import {
  runDueFollowups,
  sameDayReminderAt,
  scheduleTrialSequence,
  shouldSendReminder,
} from "../src/cron/followups.js";
import { chainKey, encodeChainNote } from "../src/cron/post-trial.js";
import { applyLeadCancellation } from "../src/services/trial-cancel.js";
import { isCancelledTrial, trialCancelledKey } from "../src/pipeline/lead-cancel.js";
import { RELEASE_SWITCHES, switchStates, switchValueOn } from "../src/services/switches.js";
import { leadsMap, type AirtableRecord, type BookingRecord } from "../src/services/airtable.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { Env } from "../src/types.js";

const H = 3600;
const MIN = 60;
const PHONE = "5215500000001";
const REC = "recLEADA00001";
// One neutral week, Mexico City time. 2026-10-18 is a Sunday.
const SUN_18 = cdmxToEpoch(2026, 10, 18, 18, 0, 0); // Sunday 18:00 — the day-before slot for Monday
const MON_20 = cdmxToEpoch(2026, 10, 19, 20, 0, 0); // Monday 20:00 class
const WED_19 = cdmxToEpoch(2026, 10, 21, 19, 0, 0); // Wednesday 19:00 class
const THU_7 = cdmxToEpoch(2026, 10, 22, 7, 0, 0); // Thursday 07:00 class (a morning class)
const iso = (epoch: number): string => new Date(epoch * 1000).toISOString();

// ===========================================================================
// 1. Pure rules
// ===========================================================================

test("confirmsInWords: a bare yes, a yes plus something, and everything that is not a yes", () => {
  const bare = ["Sipi", "Sí", "si", "Siii", "Sí confirmo", "Confirmo", "Claro, ahí nos vemos 🙌", "Va", "Ok gracias", "Sí, gracias!", "Ahí estaré", "Hola, sí", "Perfecto, nos vemos mañana", "Yes", "See you tomorrow, thanks!"];
  for (const b of bare) assert.equal(confirmsInWords(b), "bare", b);
  const plus = ["Sí! era a las 5, verdad?", "Sí, llevo a mi hijo también", "Claro que sí ¿hay estacionamiento?", "Ok ¿qué llevo?"];
  for (const b of plus) assert.equal(confirmsInWords(b), "plus", b);
  const none = [
    "Sí pero llego un poco tarde",
    "Creo que sí",
    "No voy a poder",
    "No sé si llego",
    "Si puedo llego",
    "Sí, pero mejor lo cambiamos al jueves",
    "Necesito reagendar",
    "¿A qué hora era?",
    "Gracias",
    "",
    "Sí quiero saber los precios de la mensualidad y los horarios de la tarde por favor gracias",
  ];
  for (const b of none) assert.equal(confirmsInWords(b), null, b);
});

test("wrong weekday (reproduced): a typed yes 7 min after the day-before reminder is a confirmation, acknowledged with the class from the booking", () => {
  // The reminder for a MONDAY 20:00 class went out Sunday 18:01. The lead typed
  // a confirmation at 18:08. It used to become a brain draft that sat in
  // Aprobar for 20 h and left saying "mañana martes".
  const reminders = [{ kind: "day_before", due_at: SUN_18 }];
  const at = SUN_18 + 8 * MIN;
  // The old classifier does not see it…
  assert.equal(classifyReminderReply({ body: "Sipi", kind: "text", reminders, now: at }), null);
  // …the verdict does: no brain turn, recorded as confirmed.
  assert.deepEqual(reminderReplyVerdict({ body: "Sipi", kind: "text", reminders, now: at, outboundSinceAsk: 1 }), {
    reply: "confirm",
    confirmed: true,
    via: "words",
  });
  // The acknowledgement names the class from the booking, whenever it is sent.
  const ack = (now: number) => confirmAckText("¡Listo {name}! Nos vemos {cuando}.", "Ana Ejemplo", classWhen(MON_20, now, "es"));
  assert.equal(ack(at), "¡Listo Ana! Nos vemos mañana lunes a las 8:00 pm.");
  assert.equal(ack(MON_20 - 5 * H), "¡Listo Ana! Nos vemos hoy a las 8:00 pm.");
  assert.equal(confirmAckText("See you {cuando}.", null, classWhen(MON_20, at, "en")), "See you tomorrow Monday at 8:00 pm.");
  // No class known ⇒ no acknowledgement rather than one without a date.
  assert.equal(confirmAckText("Nos vemos {cuando}.", "Ana", null), null);
});

test("reminderReplyVerdict: only while the reminder is the last thing we said, inside 12 h, and never a taken-back yes", () => {
  const reminders = [{ kind: "same_day", due_at: SUN_18 }];
  const base = { kind: "text", reminders, now: SUN_18 + 30 * MIN };
  const none = { reply: null, confirmed: false, via: null };
  // We said something else after the reminder (a question from the bot or staff): an ordinary turn.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Sí", outboundSinceAsk: 2 }), none);
  // The reminder never actually went out (row due, nothing sent): an ordinary turn.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Sí", outboundSinceAsk: 0 }), none);
  // 13 h later: an ordinary turn.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Sí", now: SUN_18 + 13 * H, outboundSinceAsk: 1 }), none);
  // No reminder at all: an ordinary turn.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Sí", reminders: [], outboundSinceAsk: null }), none);
  // Kill switch off: only the exact phrases count.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Sí", outboundSinceAsk: 1, wordsOn: false }), none);
  assert.equal(reminderReplyVerdict({ ...base, body: "Ahí estaré", outboundSinceAsk: 1, wordsOn: false }).reply, "confirm");
  // A yes with a question keeps its brain turn, and still counts as confirmed.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Sí! ¿qué llevo?", outboundSinceAsk: 1 }), {
    reply: null,
    confirmed: true,
    via: "words",
  });
  // "Sí pero…" is not a confirmation.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Sí pero llego tarde", outboundSinceAsk: 1 }), none);
  // The button and the reschedule phrase are unchanged.
  assert.deepEqual(reminderReplyVerdict({ ...base, body: "Ahí estaré", kind: "button", outboundSinceAsk: null }), {
    reply: "confirm",
    confirmed: true,
    via: "button",
  });
  assert.equal(reminderReplyVerdict({ ...base, body: "Necesito reagendar", kind: "button", outboundSinceAsk: null }).reply, "reschedule");
  // The second ask counts as a reminder to answer.
  assert.equal(
    reminderReplyVerdict({ ...base, body: "sí", reminders: [{ kind: "reconfirm", due_at: SUN_18 }], outboundSinceAsk: 1 }).reply,
    "confirm",
  );
});

test("stale «No asistió»: a no-show mark before the class is about an earlier class — it no longer blocks the reminder", () => {
  const row = { kind: "day_before" as const, note: `trial:${WED_19}`, created_at: WED_19 - 3 * DAY };
  const record = (result: string | null): BookingRecord => ({ id: REC, phone: PHONE, name: "Lead A", trialDateTimeIso: iso(WED_19), result });
  const at = WED_19 - DAY - H; // Tuesday 18:00
  // Rebooked after missing a class: the single Airtable row still says "No asistió".
  assert.deepEqual(shouldSendReminder(row, record("No asistió"), at), { send: true, trialEpoch: WED_19 });
  assert.deepEqual(shouldSendReminder(row, record("No asistió, Reprogramó"), at), { send: true, trialEpoch: WED_19 });
  // Kill switch off ⇒ the old rule.
  assert.deepEqual(shouldSendReminder(row, record("No asistió"), at, { coverageOn: false }), { send: false, why: "result_marked" });
  // Attended / enrolled still block, either way.
  for (const r of ["Asistió", "Se inscribió", "No asistió, Asistió"]) {
    assert.deepEqual(shouldSendReminder(row, record(r), at), { send: false, why: "result_marked" }, r);
  }
  assert.equal(resultBlocksReminder("Dijo que se va a inscribir", true), false);
  assert.equal(isStaleNoShow("No asistió", WED_19, at), true);
  assert.equal(isStaleNoShow("No asistió", WED_19, WED_19 + 1), false, "after class start the mark may be about this class");
  assert.equal(isStaleNoShow("Asistió", WED_19, at), false);
  assert.equal(staleNoShowCovers(staleNoShowValue(WED_19), WED_19), true);
  assert.equal(staleNoShowCovers(staleNoShowValue(WED_19), WED_19 + 2 * DAY), false, "a later class is not covered");
  assert.equal(staleNoShowCovers(null, WED_19), false);
});

test("reminderAttempts: English falls back to free-form, then the Spanish template", () => {
  assert.deepEqual(reminderAttempts({ lang: "es", preferFreeform: false, coverageOn: true }), ["template"]);
  assert.deepEqual(reminderAttempts({ lang: "es", preferFreeform: true, coverageOn: true }), ["freeform", "template"]);
  assert.deepEqual(reminderAttempts({ lang: "en", preferFreeform: false, coverageOn: true }), ["template", "freeform", "template_es"]);
  assert.deepEqual(reminderAttempts({ lang: "en", preferFreeform: true, coverageOn: true }), ["freeform", "template", "template_es"]);
  assert.deepEqual(reminderAttempts({ lang: "en", preferFreeform: false, coverageOn: false }), ["template"], "switch off ⇒ the old single attempt");
});

test("secondAskAt: morning classes are asked the evening before, others 90 min after the same-day reminder", () => {
  const booked = MON_20 - 3 * DAY;
  // Thursday 07:00 → Wednesday 19:30.
  assert.equal(secondAskAt(THU_7, sameDayReminderAt(THU_7), booked), cdmxToEpoch(2026, 10, 21, 19, 30, 0));
  // 11:00 is still a morning class.
  const thu11 = cdmxToEpoch(2026, 10, 22, 11, 0, 0);
  assert.equal(secondAskAt(thu11, sameDayReminderAt(thu11), booked), cdmxToEpoch(2026, 10, 21, 19, 30, 0));
  // Wednesday 19:00 → reminder 15:00 → ask 16:30.
  assert.equal(secondAskAt(WED_19, sameDayReminderAt(WED_19), booked), cdmxToEpoch(2026, 10, 21, 16, 30, 0));
  // 12:00 → reminder 09:00 (clamped) → ask 10:30.
  const wed12 = cdmxToEpoch(2026, 10, 21, 12, 0, 0);
  assert.equal(secondAskAt(wed12, sameDayReminderAt(wed12), booked), cdmxToEpoch(2026, 10, 21, 10, 30, 0));
  // Booked after the slot (20:00 the evening before a 07:00 class): no second ask.
  assert.equal(secondAskAt(THU_7, sameDayReminderAt(THU_7), cdmxToEpoch(2026, 10, 21, 20, 0, 0)), null);
  // Booked the same afternoon, after the slot: none.
  assert.equal(secondAskAt(WED_19, sameDayReminderAt(WED_19), cdmxToEpoch(2026, 10, 21, 17, 0, 0)), null);
});

test("secondAskGate: sends only to a reminded lead who has said nothing — every stop has a label", () => {
  const reminderAt = cdmxToEpoch(2026, 10, 21, 15, 0, 0);
  const ok: SecondAskState = {
    now: reminderAt + 90 * MIN,
    switchOn: true,
    trialEpoch: WED_19,
    contactStatus: "lead",
    humanOverrideUntil: null,
    confirmed: false,
    cancelled: false,
    declined: false,
    reminderWhy: null,
    reminderAt,
    messages: [{ direction: "out_bot", ts: reminderAt + 30 }],
    draftPending: false,
  };
  assert.deepEqual(secondAskGate(ok), { action: "send" });
  const stops: [Partial<SecondAskState>, string][] = [
    [{ switchOn: false }, "switch_off"],
    [{ confirmed: true }, "confirmed"],
    [{ cancelled: true }, "cancelled"],
    [{ declined: true }, "declined"],
    [{ contactStatus: "student" }, "not_lead"],
    [{ contactStatus: "opted_out" }, "not_lead"],
    [{ reminderWhy: "cancelled_in_chat" }, "cancelled"],
    [{ reminderWhy: "moved" }, "booking_changed"],
    [{ reminderWhy: "date_cleared" }, "booking_changed"],
    [{ reminderWhy: "record_gone" }, "booking_changed"],
    [{ reminderWhy: "result_marked" }, "result_marked"],
    [{ reminderWhy: "class_started" }, "too_late"],
    [{ now: WED_19 - MIN_LEAD_SEC + 1 }, "too_late"],
    [{ reminderAt: null, messages: [] }, "no_reminder_sent"],
    [{ messages: [{ direction: "in", ts: reminderAt + 600 }] }, "lead_wrote"],
    [{ messages: [{ direction: "out_human_echo", ts: reminderAt + 600 }] }, "staff_wrote"],
    [{ humanOverrideUntil: reminderAt + 5 * H }, "human_override"],
    [{ draftPending: true }, "draft_pending"],
  ];
  for (const [over, why] of stops) assert.deepEqual(secondAskGate({ ...ok, ...over }), { action: "stop", why }, why);
  // A message BEFORE the reminder is not an answer to it.
  assert.deepEqual(secondAskGate({ ...ok, messages: [{ direction: "in", ts: reminderAt - 600 }] }), { action: "send" });
  // Quiet hours: a morning class asked at 19:30 is fine; a row that slipped to 21:05 is not sent.
  const eve = cdmxToEpoch(2026, 10, 21, 18, 0, 0);
  const morning = { ...ok, trialEpoch: THU_7, reminderAt: eve, messages: [] };
  assert.deepEqual(secondAskGate({ ...morning, now: eve + 90 * MIN }), { action: "send" });
  assert.deepEqual(secondAskGate({ ...morning, now: cdmxToEpoch(2026, 10, 21, 21, 5, 0) }), { action: "stop", why: "quiet_hours" });
  for (const r of SECOND_ASK_STOP_REASONS) assert.ok(SECOND_ASK_STOP_LABEL[r], r);
});

test("secondAskAttempts + text: free-form when configured, a template only once Meta approved it", () => {
  const status = (m: Record<string, string>) => (l: "es" | "en") => m[l] ?? null;
  assert.deepEqual(secondAskAttempts({ lang: "es", hasCopy: true, templateStatus: status({}) }), [{ how: "freeform" }]);
  assert.deepEqual(secondAskAttempts({ lang: "es", hasCopy: false, templateStatus: status({ es: "PENDING" }) }), []);
  assert.deepEqual(secondAskAttempts({ lang: "es", hasCopy: false, templateStatus: status({ es: "APPROVED" }) }), [{ how: "template", lang: "es" }]);
  assert.deepEqual(secondAskAttempts({ lang: "en", hasCopy: false, templateStatus: status({ es: "APPROVED" }) }), [{ how: "template", lang: "es" }]);
  assert.deepEqual(secondAskAttempts({ lang: "en", hasCopy: false, templateStatus: status({ es: "APPROVED", en: "APPROVED" }) }), [
    { how: "template", lang: "en" },
    { how: "template", lang: "es" },
  ]);
  assert.equal(secondAskText("Hola {name} 👋 ¿Sigues en pie para tu clase de {cuando}?", "Ana", "hoy a las 7:00 pm"), "Hola Ana 👋 ¿Sigues en pie para tu clase de hoy a las 7:00 pm?");
  assert.equal(secondAskText("Hola {name} 👋 ¿Sigues?", "", "x"), "Hola 👋 ¿Sigues?");
  assert.equal(secondAskText(undefined, "Ana", "x"), null);
});

test("cancel_crm: when the date is cleared, and when it is left alone", () => {
  const now = WED_19 - 5 * H;
  assert.equal(cancelCrmDueAt(WED_19, now), now + 30 * MIN);
  assert.equal(cancelCrmDueAt(WED_19, WED_19 - 25 * MIN), WED_19 - 10 * MIN, "pulled forward to 10 min before class");
  assert.equal(cancelCrmDueAt(WED_19, WED_19 - 5 * MIN), WED_19 - 5 * MIN, "never earlier than now");
  assert.equal(cancelCrmDueAt(WED_19, WED_19 + 1), null, "the class already started: not an advance cancellation");
  assert.equal(cancelCrmRecord(cancelCrmKey(REC)), REC);
  assert.equal(cancelCrmRecord("recX"), null);
  const rec = (trial: number | null, result: string | null = null) => ({ trialDateTimeIso: trial === null ? null : iso(trial), result });
  const base: Parameters<typeof cancelCrmVerdict>[0] = { switchOn: true, record: rec(WED_19), cancelledTrial: WED_19, rebooked: false, stillCancelled: true };
  assert.deepEqual(cancelCrmVerdict(base), { action: "clear" });
  assert.deepEqual(cancelCrmVerdict({ ...base, record: rec(WED_19, "No asistió") }), { action: "clear" }, "an old no-show mark does not keep the date");
  const skips: [Partial<Parameters<typeof cancelCrmVerdict>[0]>, string][] = [
    [{ switchOn: false }, "switch_off"],
    [{ rebooked: true }, "rebooked"],
    [{ stillCancelled: false }, "uncancelled"],
    [{ record: null }, "record_gone"],
    [{ record: rec(null) }, "already_cleared"],
    [{ record: rec(WED_19 + 2 * DAY) }, "date_changed"],
    [{ record: rec(WED_19, "Asistió") }, "result_marked"],
    [{ record: rec(WED_19, "Se inscribió") }, "result_marked"],
  ];
  for (const [over, why] of skips) assert.deepEqual(cancelCrmVerdict({ ...base, ...over }), { action: "skip", why }, why);
  assert.deepEqual(clearTrialDateFields("Fecha X"), { "Fecha X": null });
});

test("confirmation fields come from the client config, and the night-before tick only for an earlier day", () => {
  const cols = { confirmed: "Col A", confirmedNightBefore: "Col B" };
  assert.deepEqual(confirmFields(cols, MON_20, SUN_18 + 8 * MIN), { "Col A": true, "Col B": true });
  assert.deepEqual(confirmFields(cols, MON_20, MON_20 - 4 * H), { "Col A": true });
  assert.deepEqual(confirmFields({ confirmed: "Col A" }, MON_20, SUN_18), { "Col A": true });
  assert.deepEqual(confirmFields({}, MON_20, SUN_18), {}, "no columns configured ⇒ nothing written");
  assert.deepEqual(clearConfirmFields(cols), { "Col A": false, "Col B": false });
  // The md-condesa config names both columns (never hardcoded in src/).
  const m = leadsMap();
  assert.ok(m.confirmed && m.confirmedNightBefore, "client.mjs airtableLeads.confirmed / confirmedNightBefore");
  const src = ["src/services/trial-confirm.ts", "src/cron/unconfirmed-list.ts", "src/services/trial-cancel-crm.ts", "src/cron/second-ask.ts"]
    .map((p) => readFileSync(p, "utf8"))
    .join("\n");
  for (const col of [m.confirmed, m.confirmedNightBefore, m.trialDateTime]) {
    assert.ok(!src.replace(/^\s*\/\/.*$/gm, "").includes(`"${col}"`), `column «${col}» is hardcoded in src/`);
  }
});

test("armedTrial + marker: the soonest class that has not started, with its record", () => {
  const rows = [
    { kind: "day_before", due_at: SUN_18, status: "sent", note: `trial:${MON_20}`, airtable_record_id: `${REC}#1` },
    { kind: "same_day", due_at: MON_20 - 4 * H, status: "scheduled", note: `trial:${MON_20}`, airtable_record_id: REC },
    { kind: "no_show_hoy", due_at: MON_20 + 2 * H, status: "scheduled", note: encodeChainNote({ rec: REC, trial: MON_20 }), airtable_record_id: chainKey("ns", MON_20) },
  ];
  assert.deepEqual(armedTrial(rows, SUN_18 + 60), { trial: MON_20, rec: REC });
  assert.equal(armedTrial(rows, MON_20 + 1), null, "class started");
  assert.equal(armedTrial([], SUN_18), null);
  const marker = JSON.stringify({ trial: MON_20, at: SUN_18, via: "words", rec: REC });
  assert.deepEqual(parseConfirmMarker(marker), { trial: MON_20, at: SUN_18, via: "words", rec: REC });
  assert.equal(isConfirmedTrial(marker, MON_20), true);
  assert.equal(isConfirmedTrial(marker, MON_20 + 2 * DAY), false, "a later class is not confirmed by an old yes");
  assert.equal(isConfirmedTrial("garbage", MON_20), false);
});

test("switches: the six new ones are listed; only the bug fixes start ON — new messages, the staff list and CRM writes start OFF", () => {
  const by = new Map(RELEASE_SWITCHES.map((s) => [s.key, s]));
  const startsOff = [SECOND_ASK_SWITCH, CONFIRM_WORDS_SWITCH, UNCONFIRMED_LIST_SWITCH, CONFIRMATION_CRM_SWITCH, RESCHEDULE_CRM_SWITCH];
  for (const k of [...startsOff, REMINDER_COVERAGE_SWITCH]) assert.ok(by.has(k), k);
  for (const k of startsOff) assert.equal(by.get(k)?.startsOff, true, k);
  assert.equal(by.get(REMINDER_COVERAGE_SWITCH)?.startsOff ?? false, false);
  // Every switch that existed before keeps "missing = ON".
  assert.deepEqual(RELEASE_SWITCHES.filter((s) => s.startsOff).map((s) => s.key).sort(), [...startsOff].sort());
  assert.equal(switchValueOn({ startsOff: true }, null), false);
  assert.equal(switchValueOn({ startsOff: true }, "0"), false);
  assert.equal(switchValueOn({ startsOff: true }, "1"), true);
  assert.equal(switchValueOn({}, null), true);
  assert.equal(switchValueOn({}, "0"), false);
  const states = new Map(switchStates([{ key: SECOND_ASK_SWITCH, value: "1" }]).map((s) => [s.key, s.on]));
  assert.equal(states.get(SECOND_ASK_SWITCH), true);
  assert.equal(states.get(RESCHEDULE_CRM_SWITCH), false);
  assert.equal(states.get(REMINDER_COVERAGE_SWITCH), true);
});

test("staff list rules: when a trial enters the list and who is left out", () => {
  // Thursday 07:00 → Wednesday 20:15 (after the 18:00 reminder and the 19:30 second ask).
  assert.equal(listAt(THU_7, sameDayReminderAt(THU_7)), cdmxToEpoch(2026, 10, 21, 20, 15, 0));
  // Wednesday 19:00 → 15:00 + 90 + 45 min = 17:15.
  assert.equal(listAt(WED_19, sameDayReminderAt(WED_19)), cdmxToEpoch(2026, 10, 21, 17, 15, 0));
  // 12:00 → 09:00 + 135 min = 11:15, capped at one hour before class.
  const wed12 = cdmxToEpoch(2026, 10, 21, 12, 0, 0);
  assert.equal(listAt(wed12, sameDayReminderAt(wed12)), cdmxToEpoch(2026, 10, 21, 11, 0, 0));
  assert.equal(inListHours(cdmxToEpoch(2026, 10, 21, 8, 59, 0)), false);
  assert.equal(inListHours(cdmxToEpoch(2026, 10, 21, 9, 0, 0)), true);
  assert.equal(inListHours(cdmxToEpoch(2026, 10, 21, 20, 59, 0)), true);
  assert.equal(inListHours(cdmxToEpoch(2026, 10, 21, 21, 0, 0)), false);

  const [cand] = toCandidates([airtableRow("recA", THU_7)], leadsMap(), "Resultado Clase Prueba");
  const sd = sameDayReminderAt(THU_7);
  const at = cdmxToEpoch(2026, 10, 21, 20, 15, 0);
  assert.deepEqual(listDue(cand!, sd, at), { due: true });
  assert.deepEqual(listDue(cand!, sd, at - 60), { due: false, why: "not_due" });
  assert.deepEqual(listDue(cand!, sd, THU_7 - 10 * MIN), { due: false, why: "too_late" });
  assert.deepEqual(listDue({ ...cand!, crmConfirmed: true }, sd, at), { due: false, why: "confirmed" });
  assert.deepEqual(listDue({ ...cand!, row: { ...cand!.row, lost: true } }, sd, at), { due: false, why: "lost" });
  assert.deepEqual(listDue({ ...cand!, row: { ...cand!.row, resultClass: "attended" } }, sd, at), { due: false, why: "result_marked" });
  // A stale "No asistió" does not hide a rebooked trial from the list.
  assert.deepEqual(listDue({ ...cand!, row: { ...cand!.row, resultClass: "no_show" } }, sd, at), { due: true });

  const chat = { confirmed: false, cancelled: false, contactStatus: "lead", lastInboundAt: at - 5 * H };
  assert.deepEqual(listVerdict(chat, at), { list: true });
  assert.deepEqual(listVerdict({ ...chat, confirmed: true }, at), { list: false, why: "confirmed", final: true });
  assert.deepEqual(listVerdict({ ...chat, cancelled: true }, at), { list: false, why: "cancelled", final: true });
  assert.deepEqual(listVerdict({ ...chat, contactStatus: "student" }, at), { list: false, why: "student", final: true });
  assert.deepEqual(listVerdict({ ...chat, lastInboundAt: at - 30 * MIN }, at), { list: false, why: "active_chat", final: false });
  // The coverage net waits 30 min for the booking sync before arming an unseen record.
  assert.equal(coverageDue(null, at), false);
  assert.equal(coverageDue(at - 29 * MIN, at), false);
  assert.equal(coverageDue(at - 30 * MIN, at), true);
  // A lead with no bot chat at all is listed.
  assert.deepEqual(listVerdict({ confirmed: false, cancelled: false, contactStatus: null, lastInboundAt: null }, at), { list: true });
});

test("staff list note: class time, programme, first name, chat link, what the lead last said", () => {
  const now = cdmxToEpoch(2026, 10, 21, 20, 15, 0);
  const entries: ListEntry[] = [
    { trialEpoch: WED_19 + DAY, programme: "Kids · Jiu-Jitsu", firstName: "Laura", child: "Leo", chatUrl: null, phoneRaw: "55 0000 0002", lastSaid: null, optedOut: false },
    { trialEpoch: THU_7, programme: "Adultos · Muay Thai", firstName: "Ana", child: null, chatUrl: "https://example.test/admin#chats/5215500000001", phoneRaw: null, lastSaid: { body: "ok   gracias\nnos vemos", ts: now - 3 * H }, optedOut: false },
  ];
  const note = listNote(entries, now)!;
  const lines = note.split("\n");
  assert.equal(lines[0], "📋 *2 clases de prueba sin confirmar* — llámenle o mándenle nota de voz:");
  // Soonest class first.
  assert.equal(
    lines[1],
    "• *Mañana 7:00 am* · Adultos · Muay Thai — *Ana* · <https://example.test/admin#chats/5215500000001|abrir chat> · última: «ok gracias nos vemos» (hace 3 h)",
  );
  assert.equal(lines[2], "• *Mañana 7:00 pm* · Kids · Jiu-Jitsu — *Laura* (entrena: Leo) · tel. 55 0000 0002 (sin chat con el bot) · nunca ha escrito al bot");
  assert.equal(listNote([], now), null);
  assert.equal(whenLabel(WED_19, cdmxToEpoch(2026, 10, 21, 17, 15, 0)), "Hoy 7:00 pm");
  assert.equal(agoLabel(now - 20 * MIN, now), "hace 20 min");
  assert.equal(agoLabel(now - 26 * H, now), "ayer");
  assert.equal(agoLabel(now - 4 * DAY, now), "hace 4 días");
  assert.match(listNote([entries[1]!], now)!, /^📋 \*1 clase de prueba sin confirmar\*/);
});

// ===========================================================================
// 2. D1 flows on real SQLite
// ===========================================================================

function schemaStatements(): string[] {
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  return text
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function openDb(): { raw: DatabaseSync; env: Env } {
  const raw = new DatabaseSync(":memory:");
  for (const stmt of schemaStatements()) raw.exec(stmt);
  for (const sql of INDEX_SQL) raw.exec(sql);
  const make = (sql: string): D1PreparedStatement => {
    let binds: unknown[] = [];
    const stmt = {
      bind(...v: unknown[]) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        return (raw.prepare(sql).get(...(binds as never[])) ?? null) as T | null;
      },
      async run() {
        const r = raw.prepare(sql).run(...(binds as never[]));
        return { results: [], meta: { changes: Number(r.changes) } };
      },
      async all<T>() {
        return { results: raw.prepare(sql).all(...(binds as never[])) as T[], meta: {} };
      },
    } as unknown as D1PreparedStatement;
    return stmt;
  };
  const db = {
    prepare: make,
    async batch(stmts: D1PreparedStatement[]) {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    },
  } as unknown as D1Database;
  return { raw, env: { DB: db, AIRTABLE_TRIALS_TABLE: "Leads", WA_PHONE_NUMBER_ID: "0", WA_ACCESS_TOKEN: "test" } as unknown as Env };
}

function seedContact(raw: DatabaseSync, over: { name?: string; lang?: string; status?: string; lastInboundAt?: number | null; phone?: string } = {}): void {
  raw
    .prepare(`INSERT INTO contacts(phone, name, lang, status, last_inbound_at, created_at, updated_at) VALUES(?, ?, ?, ?, ?, 1, 1)`)
    .run(over.phone ?? PHONE, over.name ?? "Ana Ejemplo", over.lang ?? "es", over.status ?? "lead", over.lastInboundAt ?? null);
}

let seq = 0;
function seedMessage(raw: DatabaseSync, direction: string, body: string, ts: number, phone = PHONE): void {
  raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`).run(`wamid.seed${++seq}`, phone, direction, body, ts);
}

const kv = (raw: DatabaseSync, key: string): string | null =>
  ((raw.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null);
const setKv = (raw: DatabaseSync, key: string, value: string): void =>
  void raw.prepare(`INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
const rowsOf = (raw: DatabaseSync, phone = PHONE): { kind: string; status: string; due_at: number; rec: string }[] =>
  raw.prepare(`SELECT kind, status, due_at, airtable_record_id AS rec FROM followups WHERE phone = ? ORDER BY kind, airtable_record_id`).all(phone) as never;
const statusOf = (raw: DatabaseSync, kind: string): string[] => rowsOf(raw).filter((r) => r.kind === kind).map((r) => r.status);

const noopSlack = () => {
  const notes: string[] = [];
  const tasks: string[] = [];
  return {
    notes,
    tasks,
    slack: {
      postNote: async (t: string) => void notes.push(t),
      postAttendanceCheck: async () => {},
      postPostTrialCard: async () => {},
      postTaskNote: async (t: string) => void tasks.push(t),
    },
  };
};

/** Runs `fn` with a fixed clock and a fetch stub standing in for WhatsApp. `fail` names templates Meta "does not have". */
async function withWorld<T>(now: number, fn: (sent: { template?: string; text?: string }[]) => Promise<T>, fail: RegExp | null = null): Promise<T> {
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  const sent: { template?: string; text?: string }[] = [];
  Date.now = () => now * 1000;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { template?: { name?: string }; text?: { body?: string } };
    const template = body.template?.name;
    if (template && fail?.test(template)) {
      const err = { error: { code: 132001, message: "(#132001) Template name does not exist in the translation" } };
      return { ok: false, status: 404, async json() { return err; }, async text() { return JSON.stringify(err); } };
    }
    sent.push(template ? { template } : { text: body.text?.body ?? "" });
    return { ok: true, status: 200, async json() { return { messages: [{ id: `wamid.out${sent.length}.${now}` }] }; }, async text() { return ""; } };
  }) as unknown as typeof fetch;
  try {
    return await fn(sent);
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
}

const record = (trial: number | null, result: string | null = null): BookingRecord => ({
  id: REC,
  phone: PHONE,
  name: "Ana Ejemplo",
  trialDateTimeIso: trial === null ? null : iso(trial),
  result,
});

function airtableRow(id: string, trial: number, over: Record<string, unknown> = {}): AirtableRecord {
  const m = leadsMap();
  return {
    id,
    fields: {
      [m.trialDateTime]: iso(trial),
      [m.name]: "Ana Ejemplo",
      [m.phone]: "+52 55 0000 0001",
      [m.audience]: "Adultos",
      [m.discipline]: ["Muay Thai"],
      ...over,
    },
  };
}

test("duplicate day-before (reproduced): a two-person booking arms two rows — only ONE «mañana es tu clase» goes out", async () => {
  const BOOKED = WED_19 - 2 * DAY - 9 * H; // Monday 10:00
  const TUE_18 = WED_19 - DAY - H + 60; // Tuesday 18:01
  for (const coverage of [null, "0"] as const) {
    const { raw, env } = openDb();
    seedContact(raw);
    if (coverage) setKv(raw, REMINDER_COVERAGE_SWITCH, coverage);
    // book_trial for two people: the same Airtable record, a sibling "#1" slot.
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_19), { nowEpoch: BOOKED, includeConfirm: false });
    await scheduleTrialSequence(env, PHONE, `${REC}#1`, iso(WED_19), { nowEpoch: BOOKED, includeConfirm: false });
    assert.deepEqual(statusOf(raw, "day_before"), ["scheduled", "scheduled"]);
    const { slack } = noopSlack();
    await withWorld(TUE_18, async (sent) => {
      await runDueFollowups(env, { slack, getRecord: async () => record(WED_19) });
      if (coverage === "0") {
        // The switch off shows the defect: both rows send, one second apart.
        assert.deepEqual(sent, [{ template: "trial_reminder_day_before_es" }, { template: "trial_reminder_day_before_es" }]);
      } else {
        assert.deepEqual(sent, [{ template: "trial_reminder_day_before_es" }]);
        assert.deepEqual(statusOf(raw, "day_before").sort(), ["cancelled", "sent"]);
        assert.ok(kv(raw, dayBeforeSentKey(PHONE, WED_19)));
      }
    });
  }
});

test("rebook after a no-show: the row still says «No asistió» — both reminders go out, and the no-show touch does not take the old mark as the answer", async () => {
  const WED_12 = cdmxToEpoch(2026, 10, 21, 12, 0, 0); // same_day at 09:00, no-show touch at 14:00
  const BOOKED = WED_12 - 2 * DAY - 2 * H; // Monday 10:00
  const stale = async () => record(WED_12, "No asistió");
  // Switch off: the defect — the reminder is dropped as "result marked".
  {
    const { raw, env } = openDb();
    seedContact(raw);
    setKv(raw, REMINDER_COVERAGE_SWITCH, "0");
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_12), { nowEpoch: BOOKED, includeConfirm: false });
    await withWorld(cdmxToEpoch(2026, 10, 20, 18, 1, 0), async (sent) => {
      await runDueFollowups(env, { slack: noopSlack().slack, getRecord: stale });
      assert.deepEqual(sent, []);
      assert.deepEqual(statusOf(raw, "day_before"), ["cancelled"]);
    });
  }
  // Switch on (default): the reminder goes, and the mark is remembered as stale.
  const { raw, env } = openDb();
  seedContact(raw);
  await scheduleTrialSequence(env, PHONE, REC, iso(WED_12), { nowEpoch: BOOKED, includeConfirm: false });
  await withWorld(cdmxToEpoch(2026, 10, 20, 18, 1, 0), async (sent) => {
    await runDueFollowups(env, { slack: noopSlack().slack, getRecord: stale });
    assert.deepEqual(sent, [{ template: "trial_reminder_day_before_es" }]);
  });
  assert.equal(kv(raw, staleNoShowKey(PHONE)), staleNoShowValue(WED_12));
  await withWorld(cdmxToEpoch(2026, 10, 21, 9, 1, 0), async (sent) => {
    await runDueFollowups(env, { slack: noopSlack().slack, getRecord: stale });
    assert.deepEqual(sent, [{ template: "trial_reminder_same_day_es" }]);
  });
  // The lead confirms with the button; two hours after class Airtable STILL
  // says "No asistió" (the old mark). It is treated as unmarked: the
  // confirmation holds the touch for staff instead of "no pudiste llegar".
  seedMessage(raw, "in", "Ahí estaré", WED_12 - 2 * H);
  raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(WED_12 - 2 * H, PHONE);
  const w = noopSlack();
  await withWorld(WED_12 + 2 * H + 5 * MIN, async (sent) => {
    await runDueFollowups(env, { slack: w.slack, getRecord: stale });
    assert.deepEqual(sent, [], "no «no pudiste llegar» on the strength of a stale mark");
    assert.deepEqual(statusOf(raw, "no_show_hoy"), ["cancelled"]);
    assert.equal(w.tasks.length, 1);
    assert.match(w.tasks[0]!, /confirmó que venía/);
  });
});

test("English lead: the `_en` template Meta does not have falls back to free-form (window open) or the Spanish template (closed)", async () => {
  const BOOKED = WED_19 - 2 * DAY - 9 * H;
  const TUE_18 = WED_19 - DAY - H + 60;
  const run = async (lastInboundAt: number | null, coverage: string | null) => {
    const { raw, env } = openDb();
    seedContact(raw, { lang: "en", lastInboundAt });
    if (coverage) setKv(raw, REMINDER_COVERAGE_SWITCH, coverage);
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_19), { nowEpoch: BOOKED, includeConfirm: false });
    return withWorld(
      TUE_18,
      async (sent) => {
        await runDueFollowups(env, { slack: noopSlack().slack, getRecord: async () => record(WED_19) });
        return { sent, status: statusOf(raw, "day_before") };
      },
      /_en$/,
    );
  };
  // Window closed → the Spanish template.
  assert.deepEqual(await run(null, null), { sent: [{ template: "trial_reminder_day_before_es" }], status: ["sent"] });
  // Window open → free-form English.
  const open = await run(TUE_18 - 2 * H, null);
  assert.equal(open.sent.length, 1);
  assert.ok(open.sent[0]!.text && /tomorrow/i.test(open.sent[0]!.text), JSON.stringify(open.sent));
  assert.deepEqual(open.status, ["sent"]);
  // Switch off: the defect — nothing goes out and the row waits for a retry that will fail again.
  assert.deepEqual(await run(null, "0"), { sent: [], status: ["scheduled"] });
});

test("a confirmation in words: no brain turn, kv marker, Airtable ticks through the config, second ask retired", async () => {
  const { raw, env } = openDb();
  seedContact(raw, { lastInboundAt: SUN_18 + 8 * MIN });
  for (const k of [SECOND_ASK_SWITCH, CONFIRM_WORDS_SWITCH, CONFIRMATION_CRM_SWITCH]) setKv(raw, k, "1");
  await scheduleTrialSequence(env, PHONE, REC, iso(MON_20), { nowEpoch: SUN_18 - 5 * H, includeConfirm: false });
  assert.deepEqual(statusOf(raw, "reconfirm"), ["scheduled"]);
  raw.prepare(`UPDATE followups SET status = 'sent' WHERE phone = ? AND kind = 'day_before'`).run(PHONE);
  seedMessage(raw, "out_bot", "[plantilla] mañana es tu clase", SUN_18 + 60);
  const patches: { table: string; rec: string; fields: Record<string, unknown> }[] = [];
  const updateRecord = (async (_e: Env, table: string, rec: string, fields: Record<string, unknown>) => {
    patches.push({ table, rec, fields });
    return { id: rec, fields };
  }) as never;
  const m = leadsMap();

  const res = await handleReminderReply(env, { phone: PHONE, body: "Sipi", kind: "text", lang: "es", name: "Ana Ejemplo", now: SUN_18 + 8 * MIN }, { updateRecord });
  assert.equal(res.reply, "confirm");
  assert.equal(res.confirmed, true);
  // The acknowledgement (when the client configured one) names Monday — from the booking, not from a model.
  if (res.ack) assert.match(res.ack, /mañana lunes a las 8:00 pm/);
  assert.deepEqual(patches, [{ table: "Leads", rec: REC, fields: { [m.confirmed!]: true, [m.confirmedNightBefore!]: true } }]);
  assert.equal(isConfirmedTrial(kv(raw, trialConfirmedKey(PHONE)), MON_20), true);
  assert.deepEqual(statusOf(raw, "reconfirm"), ["cancelled"], "no second ask for someone who said yes");

  // The class moves: the ticks we wrote are cleared, the marker goes.
  // (Airtable is stubbed: the untick is one PATCH with both columns set to false.)
  const realFetch = globalThis.fetch;
  const unticks: unknown[] = [];
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: string }) => {
    unticks.push({ url: String(url).replace(/^.*\/v0\/[^/]+\//, ""), method: init?.method, body: JSON.parse(String(init?.body ?? "{}")) });
    return { ok: true, status: 200, async json() { return { id: REC, fields: {} }; }, async text() { return ""; } };
  }) as unknown as typeof fetch;
  try {
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_19), { nowEpoch: SUN_18 + H, includeConfirm: false });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(unticks, [
    { url: `Leads/${REC}`, method: "PATCH", body: { fields: { [m.confirmed!]: false, [m.confirmedNightBefore!]: false }, typecast: true } },
  ]);
  assert.equal(kv(raw, trialConfirmedKey(PHONE)), null);
});

test("a confirmation in words: same-day only ticks «confirmed»; a later question of ours, a 'sí pero', and both switches", async () => {
  const setup = async (on: readonly string[] = [CONFIRM_WORDS_SWITCH, CONFIRMATION_CRM_SWITCH]) => {
    const { raw, env } = openDb();
    seedContact(raw);
    for (const k of on) setKv(raw, k, "1");
    await scheduleTrialSequence(env, PHONE, REC, iso(MON_20), { nowEpoch: SUN_18 - 5 * H, includeConfirm: false });
    raw.prepare(`UPDATE followups SET status = 'sent' WHERE phone = ? AND kind IN ('day_before', 'same_day')`).run(PHONE);
    seedMessage(raw, "out_bot", "[plantilla] hoy es tu clase", MON_20 - 4 * H + 30);
    const patches: Record<string, unknown>[] = [];
    const updateRecord = (async (_e: Env, _t: string, rec: string, fields: Record<string, unknown>) => {
      patches.push(fields);
      return { id: rec, fields };
    }) as never;
    const at = MON_20 - 4 * H + 10 * MIN;
    const reply = (body: string, kind = "text") => handleReminderReply(env, { phone: PHONE, body, kind, lang: "es", name: "Ana", now: at }, { updateRecord });
    return { raw, env, patches, reply, at };
  };
  const m = leadsMap();
  {
    const { patches, reply } = await setup();
    assert.equal((await reply("Claro, ahí nos vemos")).reply, "confirm");
    assert.deepEqual(patches, [{ [m.confirmed!]: true }], "confirmed on the class day: not «la noche anterior»");
  }
  {
    // We wrote something else after the reminder: "sí" answers THAT — an ordinary turn.
    const { raw, patches, reply, at } = await setup();
    seedMessage(raw, "out_human_echo", "¿Vienes con alguien más?", at - 2 * MIN);
    assert.deepEqual(await reply("Sí"), { reply: null, ack: null, confirmed: false });
    assert.deepEqual(patches, []);
    assert.equal(kv(raw, trialConfirmedKey(PHONE)), null);
  }
  {
    const { patches, reply } = await setup();
    assert.deepEqual(await reply("Sí pero llego 10 min tarde"), { reply: null, ack: null, confirmed: false });
    assert.equal((await reply("Necesito reagendar", "button")).reply, "reschedule");
    assert.deepEqual(patches, []);
  }
  {
    // A yes with a question: recorded, and the brain still answers.
    const { raw, patches, reply } = await setup();
    assert.deepEqual(await reply("Sí! ¿qué tengo que llevar?"), { reply: null, ack: null, confirmed: true });
    assert.equal(patches.length, 1);
    assert.equal(isConfirmedTrial(kv(raw, trialConfirmedKey(PHONE)), MON_20), true);
  }
  {
    // reminder_confirm_words off (the resting state): a typed yes keeps its brain turn — and is
    // still recorded as a confirmation. The button confirms as it always did.
    const { raw, patches, reply } = await setup([CONFIRMATION_CRM_SWITCH]);
    assert.deepEqual(await reply("Sí"), { reply: null, ack: null, confirmed: true });
    assert.equal(patches.length, 1);
    assert.equal(isConfirmedTrial(kv(raw, trialConfirmedKey(PHONE)), MON_20), true);
    assert.equal((await reply("Ahí estaré", "button")).reply, "confirm");
  }
  {
    // confirmation_crm off (the resting state): the marker is still written, Airtable is not touched.
    const { raw, patches, reply } = await setup([CONFIRM_WORDS_SWITCH]);
    assert.equal((await reply("Confirmo")).reply, "confirm");
    assert.deepEqual(patches, []);
    assert.equal(isConfirmedTrial(kv(raw, trialConfirmedKey(PHONE)), MON_20), true);
  }
  {
    // Nothing switched on: exactly the old conversation — no fixed reply, no Airtable write.
    const { patches, reply } = await setup([]);
    assert.deepEqual(await reply("Sipi"), { reply: null, ack: null, confirmed: true });
    assert.deepEqual(patches, []);
  }
});

test("advance cancellation: the Airtable date is cleared 30 min later — unless the lead rebooked; off by default", async () => {
  const BOOKED = WED_19 - 2 * DAY - 9 * H;
  const CANCEL_AT = WED_19 - DAY - 7 * H; // Tuesday 12:00
  const m = leadsMap();
  const arm = async (switchValue: string | null) => {
    const { raw, env } = openDb();
    seedContact(raw);
    if (switchValue) setKv(raw, RESCHEDULE_CRM_SWITCH, switchValue);
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_19), { nowEpoch: BOOKED, includeConfirm: false });
    const notes: string[] = [];
    const res = await applyLeadCancellation(env, PHONE, "Ya no voy a poder ir mañana", "cancel", { postTaskNote: async (t) => void notes.push(t) }, CANCEL_AT);
    return { raw, env, notes, res };
  };
  // Default (switch off): exactly the old behaviour — staff are told to fix Airtable by hand.
  {
    const { raw, notes, res } = await arm(null);
    assert.deepEqual(res, { cancelled: 3, trials: [WED_19] });
    assert.deepEqual(statusOf(raw, "cancel_crm"), []);
    assert.ok(!notes[0]!.includes(CANCEL_CRM_NOTE_LINE));
    assert.match(notes[0]!, /mueve o borra la fecha de prueba/);
  }
  // Switch on, no rebook: the date is cleared through the config column; nothing is sent.
  {
    const { raw, env, notes } = await arm("1");
    assert.ok(notes[0]!.includes(CANCEL_CRM_NOTE_LINE));
    const row = rowsOf(raw).find((r) => r.kind === "cancel_crm")!;
    assert.deepEqual({ status: row.status, due: row.due_at, rec: row.rec }, { status: "scheduled", due: CANCEL_AT + 30 * MIN, rec: cancelCrmKey(REC) });
    const patches: { rec: string; fields: Record<string, unknown> }[] = [];
    const updateRecord = (async (_e: Env, _t: string, rec: string, fields: Record<string, unknown>) => {
      patches.push({ rec, fields });
      return { id: rec, fields };
    }) as never;
    const w = noopSlack();
    await withWorld(CANCEL_AT + 31 * MIN, async (sent) => {
      await runDueFollowups(env, { slack: w.slack, getRecord: async () => record(WED_19), updateRecord });
      assert.deepEqual(sent, [], "a CRM step sends nothing to the lead");
    });
    assert.deepEqual(patches, [{ rec: REC, fields: { [m.trialDateTime]: null } }]);
    assert.deepEqual(statusOf(raw, "cancel_crm"), ["sent"]);
    assert.equal(isCancelledTrial(kv(raw, trialCancelledKey(PHONE)), WED_19), true, "the no-show chain stays blocked for that class");
  }
  // Switch on, the lead rebooks inside the 30 min: book_trial already moved the date — nothing is cleared,
  // and the NEW class gets its own reminders.
  {
    const { raw, env } = await arm("1");
    const NEW = cdmxToEpoch(2026, 10, 23, 19, 0, 0);
    await scheduleTrialSequence(env, PHONE, REC, iso(NEW), { nowEpoch: CANCEL_AT + 10 * MIN, includeConfirm: false });
    const live = rowsOf(raw).filter((r) => r.status === "scheduled" && r.kind !== "cancel_crm").map((r) => r.kind);
    assert.deepEqual(live.sort(), ["day_before", "no_show_hoy", "same_day"]);
    const patches: unknown[] = [];
    const updateRecord = (async (_e: Env, _t: string, rec: string, fields: Record<string, unknown>) => {
      patches.push(fields);
      return { id: rec, fields };
    }) as never;
    await withWorld(CANCEL_AT + 31 * MIN, async () => {
      await runDueFollowups(env, { slack: noopSlack().slack, getRecord: async () => record(NEW), updateRecord });
    });
    assert.deepEqual(patches, []);
    assert.deepEqual(statusOf(raw, "cancel_crm"), ["cancelled"]);
    assert.equal(isCancelledTrial(kv(raw, trialCancelledKey(PHONE)), NEW), false, "the new class is not a cancelled one");
  }
  // Staff changed the date by hand in the meantime: left alone.
  {
    const { raw, env } = await arm("1");
    const patches: unknown[] = [];
    const updateRecord = (async (_e: Env, _t: string, rec: string, fields: Record<string, unknown>) => {
      patches.push(fields);
      return { id: rec, fields };
    }) as never;
    await withWorld(CANCEL_AT + 31 * MIN, async () => {
      await runDueFollowups(env, { slack: noopSlack().slack, getRecord: async () => record(WED_19 + 2 * DAY), updateRecord });
    });
    assert.deepEqual(patches, []);
    assert.deepEqual(statusOf(raw, "cancel_crm"), ["cancelled"]);
  }
});

test("second ask: off by default; on ⇒ one «¿sigues en pie?» to a reminded lead who said nothing, never to one who answered", async () => {
  const BOOKED = WED_19 - 2 * DAY - 9 * H;
  const ASK_AT = cdmxToEpoch(2026, 10, 21, 16, 30, 0);
  const REMINDER_AT = cdmxToEpoch(2026, 10, 21, 15, 0, 0);
  // Off (default): no row is armed at all.
  {
    const { raw, env } = openDb();
    seedContact(raw);
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_19), { nowEpoch: BOOKED, includeConfirm: false });
    assert.deepEqual(statusOf(raw, "reconfirm"), []);
  }
  const setup = async (over: { lastInboundAt?: number | null } = {}) => {
    const { raw, env } = openDb();
    seedContact(raw, { lastInboundAt: over.lastInboundAt === undefined ? REMINDER_AT - 2 * H : over.lastInboundAt });
    setKv(raw, SECOND_ASK_SWITCH, "1");
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_19), { nowEpoch: BOOKED, includeConfirm: false });
    // A two-person booking still asks once.
    await scheduleTrialSequence(env, PHONE, `${REC}#1`, iso(WED_19), { nowEpoch: BOOKED, includeConfirm: false });
    assert.deepEqual(rowsOf(raw).filter((r) => r.kind === "reconfirm").map((r) => [r.status, r.due_at, r.rec]), [["scheduled", ASK_AT, REC]]);
    // The reminders went out earlier (simulated), unanswered.
    raw.prepare(`UPDATE followups SET status = 'sent' WHERE phone = ? AND kind IN ('day_before', 'same_day')`).run(PHONE);
    seedMessage(raw, "out_bot", "[plantilla] hoy es tu clase", REMINDER_AT + 30);
    return { raw, env };
  };
  const run = async (env: Env, catalog: { name: string; language: string; status: string }[] = []) => {
    const w = noopSlack();
    const sent = await withWorld(ASK_AT + 60, async (s) => {
      await runDueFollowups(env, {
        slack: w.slack,
        getRecord: async () => record(WED_19),
        templateCatalog: async () => ({ ok: true, wabaId: "0", templates: catalog as never, error: null }),
      });
      return s;
    });
    return { sent, notes: w.notes };
  };
  // Window open, nothing said since the reminder → the free-form ask (when the client configured the copy).
  {
    const { raw, env } = await setup();
    const { sent } = await run(env);
    assert.equal(sent.length, 1);
    assert.ok(sent[0]!.text && /hoy a las 7:00 pm/.test(sent[0]!.text), JSON.stringify(sent));
    assert.deepEqual(statusOf(raw, "reconfirm"), ["sent"]);
    // …and never twice: the row is done, a re-sync of the same slot does not revive it.
    await scheduleTrialSequence(env, PHONE, REC, iso(WED_19), { nowEpoch: ASK_AT + 120, includeConfirm: false });
    assert.deepEqual(statusOf(raw, "reconfirm"), ["sent"]);
  }
  // The lead answered the reminder (anything) → no ask.
  {
    const { raw, env } = await setup();
    seedMessage(raw, "in", "¿Hay estacionamiento?", REMINDER_AT + 10 * MIN);
    const { sent, notes } = await run(env);
    assert.deepEqual(sent, []);
    assert.deepEqual(statusOf(raw, "reconfirm"), ["cancelled"]);
    assert.ok(notes.some((n) => /ya escribió después del recordatorio \(reconfirm\) 1/.test(n)), notes.join("|"));
  }
  // Confirmed (button earlier in the day) → no ask.
  {
    const { raw, env } = await setup();
    setKv(raw, trialConfirmedKey(PHONE), JSON.stringify({ trial: WED_19, at: REMINDER_AT + 60, via: "button", rec: null }));
    assert.deepEqual((await run(env)).sent, []);
    assert.deepEqual(statusOf(raw, "reconfirm"), ["cancelled"]);
  }
  // Cancelled / rescheduled → the row is retired with the reminders, nothing is due.
  {
    const { raw, env } = await setup();
    await applyLeadCancellation(env, PHONE, "Necesito reagendar", "reschedule", { postTaskNote: async () => {} }, REMINDER_AT + 20 * MIN);
    assert.deepEqual(statusOf(raw, "reconfirm"), ["cancelled"]);
    assert.deepEqual((await run(env)).sent, []);
  }
  // Opted out → never.
  {
    const { raw, env } = await setup();
    raw.prepare(`UPDATE contacts SET status = 'opted_out' WHERE phone = ?`).run(PHONE);
    assert.deepEqual((await run(env)).sent, []);
    assert.deepEqual(statusOf(raw, "reconfirm"), ["skipped_optout"]);
  }
  // Window closed + template not approved yet → skips cleanly, no send, no retry.
  {
    const { raw, env } = await setup({ lastInboundAt: REMINDER_AT - 3 * DAY });
    const { sent, notes } = await run(env, [{ name: "trial_reconfirm_es", language: "es", status: "PENDING" }]);
    assert.deepEqual(sent, []);
    assert.deepEqual(statusOf(raw, "reconfirm"), ["cancelled"]);
    assert.ok(notes.some((n) => /plantilla trial_reconfirm sin aprobar \(reconfirm\) 1/.test(n)), notes.join("|"));
  }
  // Window closed + template APPROVED → the template.
  {
    const { raw, env } = await setup({ lastInboundAt: REMINDER_AT - 3 * DAY });
    const { sent } = await run(env, [{ name: "trial_reconfirm_es", language: "es", status: "APPROVED" }]);
    assert.deepEqual(sent, [{ template: "trial_reconfirm_es" }]);
    assert.deepEqual(statusOf(raw, "reconfirm"), ["sent"]);
  }
  // Switched off after the row was armed → closes without sending.
  {
    const { raw, env } = await setup();
    setKv(raw, SECOND_ASK_SWITCH, "0");
    assert.deepEqual((await run(env)).sent, []);
    assert.deepEqual(statusOf(raw, "reconfirm"), ["cancelled"]);
  }
});

test("staff list: a morning class appears the evening before, once; confirmed and not-yet-due trials stay out; an unseen booking gets armed", async () => {
  const { raw, env } = openDb();
  setKv(raw, UNCONFIRMED_LIST_SWITCH, "1");
  const P2 = "5215500000002";
  const P3 = "5215500000003";
  const P4 = "5215500000004";
  seedContact(raw, { lastInboundAt: THU_7 - 2 * DAY });
  seedMessage(raw, "in", "Perfecto, gracias", THU_7 - 2 * DAY);
  seedContact(raw, { phone: P2, name: "Beto Ejemplo" });
  seedContact(raw, { phone: P3, name: "Caro Ejemplo" });
  setKv(raw, trialConfirmedKey(P2), JSON.stringify({ trial: THU_7, at: THU_7 - 13 * H, via: "words", rec: null }));
  // The booking sync knows recA / recB / recC (their rows exist); recD it never saw.
  for (const [p, r, t] of [[PHONE, "recA", THU_7], [P2, "recB", THU_7], [P3, "recC", WED_19 + DAY]] as const) {
    await scheduleTrialSequence(env, p, r, iso(t), { nowEpoch: THU_7 - 2 * DAY, includeConfirm: false });
  }
  const m = leadsMap();
  const trials: AirtableRecord[] = [
    airtableRow("recA", THU_7), // unconfirmed, morning class tomorrow → listed
    airtableRow("recB", THU_7, { [m.phone]: "+52 55 0000 0002", [m.name]: "Beto Ejemplo" }), // confirmed in chat
    airtableRow("recC", WED_19 + DAY, { [m.phone]: "+52 55 0000 0003", [m.name]: "Caro Ejemplo" }), // tomorrow 19:00: not due yet
    airtableRow("recD", THU_7, { [m.phone]: "+52 55 0000 0004", [m.name]: "Dani Ejemplo", [m.audience]: "Kids", [m.childName]: "Leo" }), // no bot chat
    airtableRow("recE", THU_7, { [m.phone]: "+52 55 0000 0005", [m.name]: "Eli Ejemplo", [m.confirmed!]: true }), // staff ticked it
  ];
  const tasks: string[] = [];
  const armed: string[] = [];
  const deps = {
    postTaskNote: async (t: string) => void tasks.push(t),
    sameDayAt: sameDayReminderAt,
    arm: async (phone: string, rec: string) => void armed.push(`${phone}:${rec}`),
    listTrials: async () => trials,
  };
  // 20:00 — not yet (the list is at 20:15). The net sees two unarmed bookings and
  // gives the booking sync 30 min before stepping in (it owns the confirmation).
  const at2000 = cdmxToEpoch(2026, 10, 21, 20, 0, 0);
  assert.deepEqual(await runUnconfirmedList(env, deps, at2000), { trials: 5, listed: 0, armed: 0 });
  assert.equal(tasks.length, 0);
  // Less than 15 min later: gated.
  assert.equal(await runUnconfirmedList(env, deps, at2000 + 5 * MIN), null);
  // 20:15 — the two unconfirmed morning trials, soonest first; the lead with no bot chat is there too.
  const at2015 = cdmxToEpoch(2026, 10, 21, 20, 15, 0);
  const res = await runUnconfirmedList(env, deps, at2015);
  assert.deepEqual(res, { trials: 5, listed: 2, armed: 0 });
  assert.equal(tasks.length, 1);
  const lines = tasks[0]!.split("\n");
  assert.match(lines[0]!, /^📋 \*2 clases de prueba sin confirmar\*/);
  assert.match(lines[1]!, /^• \*Mañana 7:00 am\* · Adultos · Muay Thai — \*Ana\* · <https:\/\/[^|]+\/admin#chats\/5215500000001\|abrir chat> · última: «Perfecto, gracias» \(hace 2 días\)$/);
  assert.match(lines[2]!, /^• \*Mañana 7:00 am\* · Kids · Muay Thai — \*Dani\* \(entrena: Leo\) · tel\. \+52 55 0000 0004 \(sin chat con el bot\) · nunca ha escrito al bot$/);
  assert.ok(!/Beto|Caro|Eli/.test(tasks[0]!), "confirmed and not-yet-due trials are not listed");
  // 20:30 — nothing new on the list (each trial is listed once); the two bookings the
  // sync still has not armed after 30 min get their sequence from the net.
  assert.deepEqual(await runUnconfirmedList(env, deps, at2015 + 15 * MIN), { trials: 5, listed: 0, armed: 2 });
  assert.deepEqual(armed.sort(), [`${P4}:recD`, "5215500000005:recE"]);
  assert.equal(tasks.length, 1);
  // Outside 09:00–21:00 the sweep does not run.
  assert.equal(await runUnconfirmedList(env, deps, cdmxToEpoch(2026, 10, 21, 21, 30, 0)), null);
  // Next day 17:15 — the evening class enters the list.
  const next = cdmxToEpoch(2026, 10, 22, 17, 15, 0);
  const res2 = await runUnconfirmedList(env, { ...deps, listTrials: async () => [trials[2]!] }, next);
  assert.equal(res2?.listed, 1);
  assert.match(tasks[1]!, /\*Hoy 7:00 pm\* · Adultos · Muay Thai — \*Caro\*/);
  // Switch off (its resting state): no list (the coverage net is its own switch).
  raw.prepare(`DELETE FROM kv WHERE key = ?`).run(UNCONFIRMED_LIST_SWITCH);
  raw.prepare(`DELETE FROM kv WHERE key LIKE 'unconfirmed_listed:%'`).run();
  assert.equal((await runUnconfirmedList(env, { ...deps, listTrials: async () => [trials[2]!] }, next + 20 * MIN))?.listed, 0);
  assert.equal(tasks.length, 2);
});
