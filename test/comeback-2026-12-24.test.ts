// Comeback follow-up (review 2026-12-24): 11 of 13 leads who gave a date
// ("hasta enero", "la siguiente semana") had nothing scheduled, and every
// follow-up promised more than 24 h ahead was marked sent without going out.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Contact } from "../src/types.js";
import {
  alreadyCovered,
  backfillPicks,
  comebackDueAt,
  comebackGate,
  comebackKey,
  comebackNote,
  comebackTargetAt,
  comebackTemplateBody,
  comebackText,
  comebackVariantOf,
  COMEBACK_KIND,
  type ComebackGateInput,
} from "../src/cron/comeback.js";
import { comebackTemplateInputs } from "../src/cron/template-seed-comeback.js";
import { CLEAR_STATE, gateStopNoteText } from "../src/cron/followup-gate.js";
import { CEILING_ENFORCED_KINDS } from "../src/cron/send-ceiling.js";
import { isDeclineCancelKind } from "../src/pipeline/decline.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";

const PHONE = "5215500000001";
const at = (y: number, m: number, d: number, h = 0, mi = 0) => cdmxToEpoch(y, m, d, h, mi, 0);
/** Thursday 24 Dec 2026, 2 pm CDMX. */
const THU = at(2026, 12, 24, 14);
const CLOSED = [
  { date: "2026-12-24", reason: "x" },
  { date: "2026-12-25", reason: "x" },
  { date: "2026-12-31", reason: "x" },
  { date: "2027-01-01", reason: "x" },
];

// ---- arming ----------------------------------------------------------------------------

test("month-level dates land on the first Monday once the month is under way", () => {
  const jan4 = at(2027, 1, 4, 10);
  assert.equal(comebackDueAt("Gracias, hasta enero", THU, CLOSED), jan4);
  assert.equal(comebackDueAt("Mejor el próximo año", THU, CLOSED), jan4);
  assert.equal(comebackDueAt("Yo creo que el próximo mes", THU, CLOSED), jan4);
  assert.equal(comebackDueAt("En enero", THU, CLOSED), jan4);
});

test("week-level and relative dates keep their day, at 10 am", () => {
  assert.equal(comebackDueAt("La siguiente semana les aviso", THU, CLOSED), at(2026, 12, 28, 10));
  assert.equal(comebackDueAt("Regreso en dos semanas", THU, CLOSED), at(2027, 1, 7, 10));
});

test("never a Sunday or a closed day", () => {
  // "en un mes" on Fri 4 Dec → Sun 3 Jan → Mon 4 Jan.
  assert.equal(comebackDueAt("Empiezo en un mes", at(2026, 12, 4, 12), CLOSED), at(2027, 1, 4, 10));
  // "regreso el 31" → closed 31 and 1 → Sat 2 Jan.
  assert.equal(comebackDueAt("Regreso el 31", THU, CLOSED), at(2027, 1, 2, 10));
});

for (const s of [
  "¿Tienen curso en enero?",
  "tienen clases en enero",
  "el curso es en enero",
  "Hay promo el próximo mes?",
  "En un mes cumple 4 años",
  "Mi hermana me dijo que el próximo mes abren otra sucursal por mi casa",
  "Hola, quiero información",
  "",
]) {
  test(`arms nothing: ${s || "(empty)"}`, () => assert.equal(comebackDueAt(s, THU, CLOSED), null));
}

test("a question next to a statement: only the statement counts", () => {
  assert.equal(comebackDueAt("¿Tienen clases en febrero? Yo regreso hasta enero", THU, CLOSED), at(2027, 1, 4, 10));
});

test("too near (the drip covers it) and too far (nobody remembers) arm nothing", () => {
  // Sunday 8 pm, "la próxima semana" → Monday 10 am is 14 h away.
  assert.equal(comebackDueAt("la próxima semana", at(2026, 12, 27, 20), CLOSED), null);
  assert.equal(comebackDueAt("Mejor hasta junio", THU, CLOSED), null);
});

test("row key and note", () => {
  const due = at(2027, 1, 4, 10);
  assert.equal(comebackKey(due), "cb:2027-01-04");
  assert.equal(comebackTargetAt({ airtable_record_id: "cb:2027-01-04", due_at: due + 3 * DAY }), due);
  assert.equal(comebackTargetAt({ airtable_record_id: "", due_at: 5 }), 5);
  assert.equal(comebackVariantOf(comebackNote("enrol", "en enero\nnos inscribimos")), "enrol");
  assert.equal(comebackVariantOf(comebackNote("trial", "hasta enero")), "trial");
  assert.equal(comebackVariantOf(null), "trial");
});

// ---- the gate --------------------------------------------------------------------------

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: "Lead A",
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    ...over,
  } as Contact;
}

const NOW = at(2027, 1, 4, 10, 5);
function gate(over: Partial<ComebackGateInput> = {}, state: Partial<ComebackGateInput["state"]> = {}) {
  return comebackGate({
    state: { ...CLEAR_STATE, contact: contact({ last_inbound_at: THU }), now: NOW, ...state },
    variant: "trial",
    targetAt: at(2027, 1, 4, 10),
    handoffMarker: null,
    recent: [],
    pendingApproval: false,
    others: [],
    ...over,
  });
}

test("a lead who went quiet after 'hasta enero' gets it", () => {
  assert.deepEqual(gate(), { act: "send", variant: "trial" });
});

test("a lead who booked before and did not come still gets it", () => {
  assert.deepEqual(gate({}, { bookedBefore: true }), { act: "send", variant: "trial" });
});

test("contact state stops it", () => {
  const reason = (v: ReturnType<typeof gate>) => (v.act === "cancel" ? v.reason : v.act);
  assert.equal(reason(gate({}, { contact: null })), "no_contact");
  assert.equal(reason(gate({}, { contact: contact({ status: "student" }) })), "not_lead");
  assert.equal(reason(gate({}, { contact: contact({ status: "opted_out" }) })), "opted_out");
  assert.equal(reason(gate({}, { contact: contact({ human_override_until: NOW + 60 }) })), "human_override");
  assert.equal(reason(gate({}, { declined: true })), "declined");
  assert.equal(reason(gate({}, { bookingLive: true })), "booking_live");
  assert.equal(reason(gate({}, { coursePaid: true })), "course_paid");
  assert.equal(
    reason(gate({}, { contact: contact({ qualification: JSON.stringify({ residency: "visitor" }) }) })),
    "visitor",
  );
});

test("came to the trial after a trial comeback was armed: the post-trial chain owns them", () => {
  assert.deepEqual(gate({}, { attended: true }), { act: "cancel", reason: "attended_trial" });
  assert.deepEqual(gate({ variant: "enrol" }, { attended: true }), { act: "send", variant: "enrol" });
});

test("a running course, a hand-off, a chat that moved on, a date long gone", () => {
  assert.deepEqual(gate({ courseLead: true }), { act: "cancel", reason: "course_lead" });
  assert.deepEqual(gate({ handoffMarker: { ts: NOW - 3600, source: "escalation" } as ComebackGateInput["handoffMarker"] }), {
    act: "cancel",
    reason: "handoff",
  });
  assert.deepEqual(gate({}, { contact: contact({ last_inbound_at: NOW - DAY }) }), { act: "cancel", reason: "recent_chat" });
  assert.deepEqual(gate({ targetAt: NOW - 11 * DAY }), { act: "cancel", reason: "stale" });
});

test("waits for a draft in Aprobar and keeps its distance from other follow-ups", () => {
  const pending = gate({ pendingApproval: true });
  assert.equal(pending.act, "defer");
  // A blast went out yesterday: wait, do not stack.
  const sent = gate({ others: [{ kind: "blast", status: "sent", due_at: NOW - DAY }] });
  assert.equal(sent.act, "defer");
  if (sent.act === "defer") assert.ok(sent.retryAt >= NOW + 3 * DAY);
  // Another row is about to go: look again the day after it.
  const waits = gate({ others: [{ kind: "nudge_d7", status: "scheduled", due_at: NOW + DAY }] });
  assert.equal(waits.act, "defer");
  if (waits.act === "defer") {
    assert.equal(waits.reason, "waiting_other");
    assert.ok(waits.retryAt >= NOW + 2 * DAY);
  }
  assert.equal(gate({ others: [{ kind: "custom", status: "scheduled", due_at: NOW + 60 }] }).act, "defer");
  // Class reminders and old rows do not count.
  assert.equal(gate({ others: [{ kind: "day_before", status: "sent", due_at: NOW - DAY }] }).act, "send");
  assert.equal(gate({ others: [{ kind: "nudge_d2", status: "sent", due_at: NOW - 5 * DAY }] }).act, "send");
  assert.equal(gate({ others: [{ kind: "nudge_d7", status: "cancelled", due_at: NOW - DAY }] }).act, "send");
});

test("the same promise is not kept twice", () => {
  // The bot also promised a follow-up for these days (set_followup) and it went out.
  assert.deepEqual(gate({ others: [{ kind: "custom", status: "sent", due_at: NOW - 6 * DAY }] }), { act: "cancel", reason: "covered" });
  assert.equal(alreadyCovered([{ kind: "comeback", status: "sent", due_at: NOW - 2 * DAY }], NOW), true);
  // The drip waits for the lead's date too: whichever goes first, only one speaks.
  assert.deepEqual(gate({ others: [{ kind: "nudge_d7", status: "sent", due_at: NOW - 60 }] }), { act: "cancel", reason: "covered" });
  assert.equal(alreadyCovered([{ kind: "nudge_d2", status: "sent", due_at: NOW - 5 * DAY }], NOW), false);
  // Long ago, far ahead, cancelled, or another kind: not the same promise.
  assert.equal(alreadyCovered([{ kind: "custom", status: "sent", due_at: NOW - 20 * DAY }], NOW), false);
  assert.equal(alreadyCovered([{ kind: "custom", status: "scheduled", due_at: NOW + 20 * DAY }], NOW), false);
  assert.equal(alreadyCovered([{ kind: "custom", status: "cancelled", due_at: NOW - DAY }], NOW), false);
  assert.equal(alreadyCovered([{ kind: "blast", status: "sent", due_at: NOW - DAY }], NOW), false);
});

// ---- copy and templates ------------------------------------------------------------------

test("free-form copy: name, no leftovers, the sign-up page only for someone who came", () => {
  const trial = comebackText("trial", "es", "Ana");
  assert.ok(trial?.startsWith("¡Hola Ana! 👋"));
  assert.ok(trial?.includes("clase de prueba gratis"));
  assert.ok(!trial?.includes("inscripcion"));
  const noName = comebackText("trial", "es", null);
  assert.ok(noName?.startsWith("¡Hola! 👋"));
  const enrol = comebackText("enrol", "es", "Ana");
  assert.ok(enrol?.includes("https://mdcondesa.com/inscripcion/"));
  for (const t of [trial, noName, enrol, comebackText("trial", "en", "Ana"), comebackText("enrol", "en", "Ana")]) {
    assert.ok(t && !/[{}]/.test(t), t ?? "missing copy");
    assert.ok(!/\$\s?\d/.test(t!), "no prices in a comeback");
  }
});

test("four Marketing templates, bodies from the same copy", () => {
  const inputs = comebackTemplateInputs();
  assert.deepEqual(
    inputs.map((i) => i.name).sort(),
    ["comeback_enrol_en", "comeback_enrol_es", "comeback_trial_en", "comeback_trial_es"],
  );
  for (const i of inputs) {
    assert.equal(i.category, "MARKETING");
    assert.equal((i.body.match(/\{\{1\}\}/g) ?? []).length, 1);
    assert.ok(!/\{who\}|\{enrol\}|\{\{2\}\}/.test(i.body), i.body);
    assert.ok(!i.body.startsWith("{{") && !i.body.endsWith("}}"), "Meta rejects a variable at either end");
    assert.deepEqual(i.bodyExamples, ["Ana"]);
    assert.ok(i.footer);
    assert.ok((i.buttons ?? []).length >= 1, "the opt-out button");
  }
  assert.equal(comebackTemplateBody("trial", "es"), inputs.find((i) => i.name === "comeback_trial_es")!.body);
});

// ---- wiring ------------------------------------------------------------------------------

test("a decline cancels it, the send ceiling bounds it, a switch turns it off", () => {
  assert.equal(isDeclineCancelKind(COMEBACK_KIND), true);
  assert.ok(CEILING_ENFORCED_KINDS.includes(COMEBACK_KIND));
  const sw = RELEASE_SWITCHES.find((s) => s.key === "comeback_followups");
  assert.ok(sw && !sw.startsOff);
});

test("its stops read in Spanish in the tick's note", () => {
  const note = gateStopNoteText(new Map([["recent_chat comeback", 2], ["booking_live comeback", 1]]));
  assert.ok(note?.includes("retomar: el lead escribió hace menos de 3 días (comeback) 2"));
  assert.ok(note?.includes("clase agendada (comeback) 1"));
});

// ---- backfill ----------------------------------------------------------------------------

test("backfill picks each lead's latest dated deferral that is still ahead", () => {
  const rows = [
    { phone: "a", body: "la próxima semana", ts: at(2026, 12, 3, 12) }, // Dec 7: long gone
    { phone: "b", body: "hasta enero", ts: at(2026, 12, 10, 12) },
    { phone: "c", body: "el próximo mes", ts: at(2026, 12, 12, 12) },
    { phone: "c", body: "mejor hasta febrero", ts: at(2026, 12, 20, 12) },
    { phone: "d", body: "¿tienen curso en enero?", ts: at(2026, 12, 20, 12) },
  ];
  const { picks, past } = backfillPicks(rows, THU);
  assert.equal(past, 1);
  assert.deepEqual([...picks.keys()].sort(), ["b", "c"]);
  assert.equal(picks.get("b")!.dueAt, at(2027, 1, 4, 10));
  // Mon 1 Feb 2027 is itself a Monday, but "the 2nd or later": Mon 8 Feb.
  assert.equal(picks.get("c")!.dueAt, at(2027, 2, 8, 10));
});
