// Paid-course follow-ups (2026-12-07, src/services/course.ts +
// src/cron/course-followups.ts). The winter course campaign («Guerreros de
// Invierno», kids from 3) went live and its leads fell into the free-trial drip:
// with no age said yet, the campaign name named no kids word, so the drip filed
// the parent as an ADULT (adult trial hours, adults booking page).
//
//  1. the root cause, reproduced on the shipped copy path;
//  2. the course rules (track, exits, timing, copy, send decision);
//  3. the brain's <curso> block;
//  4. end to end on in-memory SQLite through armNudges / processNudge /
//     processExtendedNudge / processCourseFollowup with a sample lead.
// Neutral fixtures; fake CDMX clocks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import {
  COURSE_KINDS,
  activeCourseFor,
  courseChildAgeMonths,
  courseCopyProblems,
  courseEarlyPriceText,
  courseEarlyReminderDue,
  courseExit,
  courseFollowupPlan,
  courseForCampaign,
  courseNextDayDue,
  courseNextDayText,
  courseSendDecision,
  courseTrack,
  isCourseCopy,
  phoneSpreadMinutes,
  pricesInText,
  type CourseMessage,
} from "../src/services/course.js";
import { CLIENT } from "../src/client.gen.js";
import { classifyProgram, isKidsCampaign, nudgeCopy, programLink } from "../src/cron/nudge-copy.js";
import { followupGate, type FollowupGateInput } from "../src/cron/followup-gate.js";
import { armNudges, hasPendingApproval, loadFollowupState, processExtendedNudge, processNudge } from "../src/cron/nudges.js";
import { armCourseForPhone, processCourseFollowup } from "../src/cron/course-followups.js";
import { FULL_CHAIN_POLICY } from "../src/cron/nudge-policy.js";
import { isOwnNudge } from "../src/cron/nudge-context.js";
import { isDeclineCancelKind } from "../src/pipeline/decline.js";
import { isHandoffHoldKind } from "../src/pipeline/handoff.js";
import { CEILING_ENFORCED_KINDS } from "../src/cron/send-ceiling.js";
import { RELEASE_SWITCHES } from "../src/services/switches.js";
import { courseLines } from "../src/brain/prompt.js";
import { INDEX_SQL } from "../src/db/indexes.js";
import { cdmxToEpoch, DAY } from "../src/cron/time.js";
import type { Contact, Env, StoredMessage } from "../src/types.js";

const H = 3600;
const PHONE = "5215500000077";
const CAMPAIGN = "Guerreros de Invierno";
/** CDMX wall clock in December 2026 (day, hour, minute); January via month. */
const at = (day: number, h: number, m = 0, month = 12, year = 2026) => cdmxToEpoch(year, month, day, h, m, 0);
const COURSE = courseForCampaign(CAMPAIGN)!;

const lead = (body: string, ts: number): CourseMessage => ({ direction: "in", body, ts });
const bot = (body: string, ts: number): CourseMessage => ({ direction: "out_bot", body, ts });
const staff = (body: string, ts: number): CourseMessage => ({ direction: "out_human_echo", body, ts });

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: "Ana",
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: at(7, 10),
    campaign_id: 1,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...over,
  };
}

/** The guide's first-contact message (asks the age), as the bot would send it. */
const FIRST_CONTACT =
  "Hola, gracias por escribirnos. Nuestro Curso de Invierno es del 21 de diciembre al 6 de enero, de lunes a miércoles, para niños desde 3 años y adolescentes. Qué edad tiene tu hijo o hija?";
const PREFILL = "Hola, quiero información del curso de invierno";

// ---- 1. root cause ---------------------------------------------------------------

test("root cause: the campaign name named no kids word, so a parent with no age yet was filed as an adult", () => {
  // The pre-fix classifier fell to "adults" for any name without kids/niños/peques/infantil.
  const PRE_FIX_KIDS_RE = /\bkids?\b|ni[ñn]os?|peques?|infantil/i;
  assert.equal(PRE_FIX_KIDS_RE.test(CAMPAIGN), false, "the old rule never saw a kids campaign here");
  // Now: a course campaign is a kids campaign.
  assert.equal(isKidsCampaign(CAMPAIGN), true);
  assert.equal(classifyProgram(contact(), CAMPAIGN), "kids");
  // The drip copy for such a lead (what the cron would have sent) now points at the
  // KIDS booking page, never the adults one…
  const copy = nudgeCopy(contact(), "nudge_8h", CAMPAIGN, at(7, 18));
  assert.doesNotMatch(copy, /clase-prueba-adultos/);
  // …and the gate never lets that copy out anyway: the course has its own follow-ups.
  const v = followupGate(gateInput({ recent: [lead(PREFILL, at(7, 10)), bot(FIRST_CONTACT, at(7, 10, 1))] }));
  assert.deepEqual(v, { verdict: "stop", reason: "course_lead" });
  // A stated age still wins over the campaign (unchanged rule).
  assert.equal(classifyProgram(contact({ qualification: JSON.stringify({ child_age_months: 30 }) }), CAMPAIGN), "baby");
  assert.equal(programLink("kids"), CLIENT.links.bookingKids);
});

function gateInput(over: Partial<FollowupGateInput> = {}): FollowupGateInput {
  return {
    contact: contact(),
    now: at(8, 8),
    declined: false,
    bookingLive: false,
    attended: false,
    bookedBefore: false,
    pendingApproval: false,
    underCap: true,
    step: { day1: true, isFinal: false },
    campaignName: CAMPAIGN,
    recent: [lead(PREFILL, at(7, 10))],
    handoffMarker: null,
    ...over,
  };
}

// ---- 2. the rules ----------------------------------------------------------------

test("config: the shipped winter course quotes only its own prices, every kind is a chasing kind, and it has a kill switch", () => {
  assert.ok(COURSE, "client.mjs courses has the winter course");
  assert.deepEqual(courseCopyProblems(COURSE), []);
  assert.deepEqual(pricesInText("queda en $4,970 y después $7,970"), [4970, 7970]);
  assert.deepEqual(courseCopyProblems({ ...COURSE, copy: { ...COURSE.copy, nextDayNoAge: "Cuesta $9,999 {x}" } }), [
    "nextDayNoAge: $9999 no está en prices",
    "nextDayNoAge: marcador desconocido {x}",
  ]);
  for (const k of COURSE_KINDS) {
    assert.equal(isDeclineCancelKind(k), true, `${k} stops on a decline`);
    assert.equal(isHandoffHoldKind(k), true, `${k} stops on a hand-off`);
    assert.ok(CEILING_ENFORCED_KINDS.includes(k), `${k} counts against the per-lead send ceiling`);
  }
  assert.ok(RELEASE_SWITCHES.some((s) => s.key === "course_followups"));
});

test("which campaigns: name match, only while the course runs", () => {
  assert.equal(courseForCampaign("Guerreros de Invierno")?.key, "invierno-2026");
  assert.equal(courseForCampaign("Curso de invierno niños")?.key, "invierno-2026");
  assert.equal(courseForCampaign("Kids Jiu-Jitsu"), null);
  assert.equal(courseForCampaign(null), null);
  assert.ok(activeCourseFor(CAMPAIGN, at(6, 18, 0, 1, 2027)));
  assert.equal(activeCourseFor(CAMPAIGN, at(7, 9, 0, 1, 2027)), null, "the day after the last day");
});

test("off the track only when the parent asks for a trial or an adult class, or the child is under 3", () => {
  const base = [lead(PREFILL, at(7, 10)), bot(FIRST_CONTACT, at(7, 10, 1))];
  assert.equal(courseExit(contact(), base, COURSE), null);
  assert.equal(courseExit(contact(), [...base, lead("Tiene 8 años", at(7, 10, 5))], COURSE), null);
  assert.equal(courseExit(contact(), [...base, lead("¿Tienen clase de prueba gratis?", at(7, 10, 5))], COURSE), "asked_trial");
  assert.equal(courseExit(contact(), [...base, lead("Y para adultos qué horarios tienen?", at(7, 10, 5))], COURSE), "asked_adult");
  assert.equal(courseExit(contact(), [...base, lead("en realidad es para mí", at(7, 10, 5))], COURSE), "asked_adult");
  assert.equal(courseExit(contact(), [...base, lead("2", at(7, 10, 5))], COURSE), "under_age", "a bare 2 answering our age question");
  assert.equal(courseExit(contact({ qualification: JSON.stringify({ child_age_months: 20 }) }), base, COURSE), "under_age");
  // "Quiero probar primero" is answered with a paid single day in the guide — still the course.
  assert.equal(courseExit(contact(), [...base, lead("Quiero probar primero", at(7, 10, 5))], COURSE), null);
  // Our own words never count.
  assert.equal(courseExit(contact(), [...base, bot("No es clase de prueba, es un curso", at(7, 10, 6))], COURSE), null);
  assert.equal(courseChildAgeMonths(contact(), [...base, lead("6", at(7, 10, 5))]), 72);
  assert.equal(courseTrack({ contact: contact(), campaignName: CAMPAIGN, recent: base, now: at(8, 8), enabled: false }), null);
});

test("timing: the day after (inside 24 h, never in quiet hours) and 11:00 on the eve of the early-price deadline", () => {
  assert.equal(courseNextDayDue(at(7, 10), at(7, 10, 1)), at(8, 8));
  assert.equal(courseNextDayDue(at(7, 23), at(7, 23, 1)), at(8, 20, 30), "21:00 is quiet: pulled back to 20:30");
  assert.equal(courseNextDayDue(at(7, 8, 30), at(7, 8, 31)), at(8, 8), "06:30 moves to 08:00");
  assert.equal(courseEarlyReminderDue(COURSE, at(7, 10)), at(14, 11));
  assert.equal(courseEarlyReminderDue(COURSE, at(14, 12)), at(15, 11), "after the eve, the deadline day");
  assert.equal(courseEarlyReminderDue(COURSE, at(15, 12)), null);
  const plan = (now: number, over: Partial<Parameters<typeof courseFollowupPlan>[0]> = {}) =>
    courseFollowupPlan({ course: COURSE, lastInbound: now, now, deferred: false, sent: [], ...over });
  // (2026-12-08: + same_day at +2 h and the last call on Dec 18; no phone ⇒ no per-phone offset.)
  assert.deepEqual(plan(at(7, 10)), [
    { kind: "course_same_day", dueAt: at(7, 12) },
    { kind: "course_next_day", dueAt: at(8, 8) },
    { kind: "course_early_price", dueAt: at(14, 11) },
    { kind: "course_last_call", dueAt: at(18, 11) },
  ]);
  // Wrote on the 13th at 13:00: the day-after one would land at 11:00 on the 14th next to the reminder — only the reminder.
  assert.deepEqual(plan(at(13, 13)), [
    { kind: "course_same_day", dueAt: at(13, 15) },
    { kind: "course_early_price", dueAt: at(14, 11) },
    { kind: "course_last_call", dueAt: at(18, 11) },
  ]);
  assert.deepEqual(plan(at(7, 10), { deferred: true }), [
    { kind: "course_early_price", dueAt: at(14, 11) },
    { kind: "course_last_call", dueAt: at(18, 11) },
  ]);
  assert.deepEqual(plan(at(7, 10), { sent: [...COURSE_KINDS] }), []);
  // After the deadline and the last call: same day + day after only; on the last day, only the same-day one.
  assert.deepEqual(plan(at(20, 10)), [
    { kind: "course_same_day", dueAt: at(20, 12) },
    { kind: "course_next_day", dueAt: at(21, 8) },
  ]);
  assert.deepEqual(plan(at(6, 10, 0, 1, 2027)), [{ kind: "course_same_day", dueAt: at(6, 12, 0, 1, 2027) }]);
  assert.deepEqual(plan(at(7, 10, 0, 1, 2027)), [], "nothing once the course ended");
});

test("copy: age question, group pitch, and the deadline reminder that names the right day", () => {
  assert.match(courseNextDayText(COURSE, "Ana", null), /^Hola Ana, te escribo para seguir con el Curso de Invierno\..*Qué edad tiene tu hijo o hija\?$/);
  assert.match(courseNextDayText(COURSE, "", 96), /^Hola, .*grupo de 6 a 12 años\./);
  assert.match(courseNextDayText(COURSE, "", 40), /grupo de 3 a 5 años/);
  assert.match(courseNextDayText(COURSE, "", 14 * 12), /grupo de 13 años en adelante/);
  for (const t of [courseNextDayText(COURSE, "", null), courseNextDayText(COURSE, "", 96)]) {
    assert.doesNotMatch(t, /prueba|gratis|adult/i, t);
    assert.equal(isCourseCopy(t), true);
    assert.equal(isOwnNudge(t), true);
  }
  assert.match(courseEarlyPriceText(COURSE, "Ana", at(14, 11))!, /^Hola Ana, te escribo porque mañana es el último día/);
  assert.match(courseEarlyPriceText(COURSE, "", at(15, 11))!, /porque hoy es el último día/);
  assert.equal(courseEarlyPriceText(COURSE, "", at(13, 11)), null);
  assert.equal(courseEarlyPriceText(COURSE, "", at(16, 11)), null);
});

test("send decision: spacing, deferrals, a deadline already said, a live chat", () => {
  const track = { course: COURSE, ageMonths: 96 };
  const d = (over: Partial<Parameters<typeof courseSendDecision>[0]>) =>
    courseSendDecision({
      kind: "course_early_price",
      track,
      name: "",
      recent: [],
      now: at(14, 11),
      deferred: false,
      lastCourseSendTs: null,
      lastInbound: at(8, 9),
      ...over,
    });
  assert.equal(d({}).act, "send");
  assert.deepEqual(d({ track: null }), { act: "stop", reason: "off_track" });
  assert.deepEqual(d({ lastCourseSendTs: at(14, 8) }), { act: "wait", retryAt: at(15, 2) }, "the reminder waits out the 18 h gap");
  assert.deepEqual(d({ kind: "course_next_day", lastCourseSendTs: at(14, 8) }), { act: "stop", reason: "too_soon" });
  assert.deepEqual(d({ kind: "course_next_day", deferred: true }), { act: "stop", reason: "deferred" });
  assert.equal(d({ deferred: true }).act, "send", "a 'lo pienso' still gets the dated reminder the guide asks for");
  assert.deepEqual(d({ recent: [staff("Te recuerdo que el pronto pago vence el 15 de diciembre", at(14, 9))] }), {
    act: "stop",
    reason: "already_said",
  });
  assert.deepEqual(d({ lastInbound: at(14, 10, 30) }), { act: "wait", retryAt: at(14, 12, 30) });
  assert.deepEqual(d({ now: at(16, 11) }), { act: "stop", reason: "past_deadline" });
});

// ---- 3. the brain ------------------------------------------------------------------

test("brain: the <curso> block for a course parent; gone once they ask for a trial, or with the switch off", () => {
  const hist = (bodies: [string, string][]): StoredMessage[] =>
    bodies.map(([d, b], i) => ({ wamid: `w${i}`, phone: PHONE, direction: d as StoredMessage["direction"], body: b, ts: at(7, 10, i), meta: null }));
  const ctx = (history: StoredMessage[], over: object = {}) => ({
    contact: contact(),
    campaign: { name: CAMPAIGN, info: "" },
    history,
    nowCdmx: "2026-12-07T10:10:00-06:00",
    ...over,
  });
  const lines = courseLines(ctx(hist([["in", PREFILL]])));
  assert.equal(lines[0], "<curso>");
  assert.match(lines.join("\n"), /NO ofrezcas clase de prueba, día gratis ni clases de adultos/);
  assert.match(lines.join("\n"), /Baby Fight Club/);
  assert.deepEqual(courseLines(ctx(hist([["in", PREFILL], ["in", "¿Tienen clase de prueba?"]]))), []);
  assert.deepEqual(courseLines(ctx(hist([["in", PREFILL]]), { courseGate: false })), []);
  assert.deepEqual(courseLines(ctx(hist([["in", PREFILL]]), { campaign: { name: "fw mma", info: "" } })), []);
});

// ---- 4. end to end on SQLite -------------------------------------------------------

function sqliteDb(): { raw: DatabaseSync; db: D1Database } {
  const raw = new DatabaseSync(":memory:");
  const text = readFileSync("src/db/schema.sql", "utf8")
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
  for (const stmt of text.split(";").map((s) => s.trim()).filter(Boolean)) {
    try {
      raw.exec(stmt);
    } catch {
      /* ALTERs re-adding a column already in the CREATE */
    }
  }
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
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return { raw, db: { prepare: make } as unknown as D1Database };
}
const envWith = (db: D1Database): Env => ({ DB: db }) as unknown as Env;
async function withClock(now: number, fn: () => Promise<void>): Promise<void> {
  const real = Date.now;
  Date.now = () => now * 1000;
  try {
    await fn();
  } finally {
    Date.now = real;
  }
}

let seq = 0;
function setup(campaignName = CAMPAIGN, qualification: object | null = null) {
  const { raw, db } = sqliteDb();
  raw
    .prepare(
      `INSERT INTO campaigns(id, name, trigger_phrase, trigger_norm, info, status, created_at, updated_at) VALUES(1, ?, ?, ?, '', 'active', 0, 0)`,
    )
    .run(campaignName, PREFILL, PREFILL.toLowerCase());
  raw
    .prepare(
      `INSERT INTO contacts(phone, name, lang, status, qualification, last_inbound_at, campaign_id, created_at, updated_at) VALUES(?, 'Ana', 'es', 'lead', ?, NULL, 1, 0, 0)`,
    )
    .run(PHONE, qualification ? JSON.stringify(qualification) : null);
  const env = envWith(db);
  /** A message lands; an inbound cancels pending chasers (as inbound.ts cancelNudges does). */
  const say = (m: CourseMessage) => {
    raw.prepare(`INSERT INTO messages(wamid, phone, direction, body, ts) VALUES(?, ?, ?, ?, ?)`).run(`c${++seq}`, PHONE, m.direction, m.body, m.ts);
    if (m.direction === "in") {
      raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(m.ts, PHONE);
      raw
        .prepare(`UPDATE followups SET status = 'cancelled' WHERE phone = ? AND status = 'scheduled' AND (kind LIKE 'nudge_%' OR kind LIKE 'course_%')`)
        .run(PHONE);
    }
  };
  /** The bot replies (and armNudges runs, as after every sent reply). */
  const botSays = async (body: string, ts: number) => {
    say(bot(body, ts));
    await withClock(ts, () => armNudges(env, PHONE));
  };
  const rows = () =>
    raw.prepare(`SELECT kind, status, due_at FROM followups WHERE phone = ? AND status = 'scheduled' ORDER BY due_at, id`).all(PHONE) as {
      kind: string;
      due_at: number;
    }[];
  const markSent = (kind: string) => raw.prepare(`UPDATE followups SET status = 'sent' WHERE phone = ? AND kind = ? AND status = 'scheduled'`).run(PHONE, kind);
  return { raw, db, env, say, botSays, rows, markSent };
}

const sentTexts: string[] = [];
const courseDeps = (sent: string[], stops: string[] = [], windowClosed = false) => ({
  async sendText(_e: Env, _p: string, body: string) {
    if (windowClosed) throw new Error("window closed");
    sent.push(body);
    return "wamid";
  },
  isWindowClosed: () => windowClosed,
  loadState: loadFollowupState,
  pendingApproval: hasPendingApproval,
  onStop: (r: string) => void stops.push(r),
});

test("end to end — sample winter-course lead: course follow-ups only, the right texts, at the right times", async () => {
  const s = setup();
  // The pre-trial-first texts (2026-12-11: kv `course_trial_first` "0"; the
  // trial-first path is test/course-trial-first.test.ts).
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES('course_trial_first', '0')`).run();
  s.say(lead(PREFILL, at(7, 10)));
  await s.botSays(FIRST_CONTACT, at(7, 10, 1));
  // No free-trial drip at all; the course follow-ups instead (dated ones at 11:00 + the phone's offset).
  const off = phoneSpreadMinutes(PHONE) * 60;
  assert.deepEqual(
    s.rows().map((r) => [r.kind, r.due_at]),
    [
      ["course_same_day", at(7, 12)],
      ["course_next_day", at(8, 8)],
      ["course_early_price", at(14, 11) + off],
      ["course_last_call", at(18, 11) + off],
    ],
  );
  // Day after, 08:00: the age question.
  const sent: string[] = [];
  await withClock(at(8, 8), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_next_day", courseDeps(sent)), "sent");
  });
  s.markSent("course_next_day");
  assert.equal(sent[0], courseNextDayText(COURSE, "Ana", null));
  // The parent answers with the age; the bot replies — the day-after step is not armed again.
  s.say(lead("Tiene 8 años", at(8, 9)));
  await s.botSays("Perfecto, entraría al grupo de 6 a 12 años. El curso completo de 9 am a 2 pm…", at(8, 9, 1));
  assert.deepEqual(s.rows().map((r) => r.kind), ["course_same_day", "course_early_price", "course_last_call"]);
  // Eve of the deadline, 11:00: the early-price reminder, free-form while the
  // 24 h window is open (2026-12-08: a closed one goes to the template path,
  // test/course-ventas-2026-12-08.test.ts) — the parent wrote again on the 13th.
  s.raw.prepare(`UPDATE contacts SET last_inbound_at = ? WHERE phone = ?`).run(at(13, 12), PHONE);
  await withClock(at(14, 11), async () => {
    assert.equal(await processCourseFollowup(s.env, PHONE, "course_early_price", courseDeps(sent)), "sent");
  });
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /^Hola Ana, te escribo porque mañana es el último día del precio de pronto pago del Curso de Invierno\./);
  for (const t of sent) assert.doesNotMatch(t, /prueba|gratis|adult|clase-prueba/i, t);
  sentTexts.push(...sent);
});

test("end to end — rows already queued in the generic sequence are stopped at send time and replaced by the course's", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(7, 10)));
  s.say(bot(FIRST_CONTACT, at(7, 10, 1)));
  // What production queued before the fix (old armNudges): day-1 + extended drip rows.
  for (const [kind, due] of [
    ["nudge_1h", at(7, 11, 1)],
    ["nudge_8h", at(7, 18, 1)],
    ["nudge_d2", at(8, 18, 1)],
  ] as const) {
    s.raw.prepare(`INSERT INTO followups(phone, kind, due_at, status, airtable_record_id, created_at) VALUES(?, ?, ?, 'scheduled', ?, 0)`).run(PHONE, kind, due, `seq:${kind}`);
  }
  const sent: string[] = [];
  const stops: string[] = [];
  const nudgeDeps = {
    async sendText(_e: Env, _p: string, body: string) {
      sent.push(body);
      return "wamid";
    },
    isWindowClosed: () => false,
    campaignName: async () => CAMPAIGN,
    onStop: (r: string) => void stops.push(r),
  };
  await withClock(at(7, 11, 1), async () => {
    assert.equal(await processNudge(s.env, PHONE, "nudge_1h", nudgeDeps), "cancelled");
    s.raw.prepare(`UPDATE followups SET status = 'cancelled' WHERE kind = 'nudge_1h'`).run();
    await armCourseForPhone(s.env, PHONE); // what processOne does after a course_lead stop
  });
  await withClock(at(8, 18, 1), async () => {
    const r = await processExtendedNudge(s.env, PHONE, "nudge_d2", {
      ...nudgeDeps,
      async sendTemplate() {
        sent.push("[template]");
        return "wamid";
      },
      templateName: (b: string, l: string) => `${b}_${l}`,
      policy: FULL_CHAIN_POLICY,
    });
    assert.deepEqual(r, { outcome: "cancelled" });
  });
  assert.deepEqual(sent, [], "no free-trial / adult nudge reached the parent");
  assert.deepEqual(stops, ["course_lead", "course_lead"]);
  const kinds = s.rows().map((r) => r.kind);
  assert.ok(kinds.includes("course_next_day") && kinds.includes("course_early_price"), kinds.join());
});

// 2026-12-08: with the free day live (kv `course_free_day`, missing = on) a
// trial ask keeps the lead on the course track (test/course-free-day.test.ts).
// This is the switch-off case: the behavior before the free day.
test("end to end — free day switched off: the parent asks for a trial, the ordinary drip resumes, for a CHILD (never adult copy)", async () => {
  const s = setup();
  s.raw.prepare(`INSERT INTO kv(key, value) VALUES('course_free_day', '0')`).run();
  s.say(lead(PREFILL, at(7, 10)));
  s.say(bot(FIRST_CONTACT, at(7, 10, 1)));
  s.say(lead("Tiene 8 años, ¿tienen clase de prueba?", at(7, 10, 5)));
  await s.botSays("Claro 🙌 Para su edad tenemos clase de prueba de Jiu-Jitsu niños.", at(7, 10, 6));
  const kinds = s.rows().map((r) => r.kind);
  assert.ok(kinds.includes("nudge_1h"), kinds.join());
  assert.ok(!kinds.some((k) => k.startsWith("course_")), kinds.join());
  const sent: string[] = [];
  await withClock(at(7, 12, 10), async () => {
    assert.equal(
      await processNudge(s.env, PHONE, "nudge_1h", {
        async sendText(_e: Env, _p: string, body: string) {
          sent.push(body);
          return "wamid";
        },
        isWindowClosed: () => false,
        campaignName: async () => CAMPAIGN,
      }),
      "sent",
    );
  });
  assert.doesNotMatch(sent[0]!, /clase-prueba-adultos/, sent[0]);
});

test("end to end — a 2-year-old is not a course child: no course follow-ups (Baby Fight Club drip instead)", async () => {
  const s = setup();
  s.say(lead(PREFILL, at(7, 10)));
  s.say(bot(FIRST_CONTACT, at(7, 10, 1)));
  s.say(lead("2", at(7, 10, 5)));
  await s.botSays("El curso es desde 3 años, pero tenemos Baby Fight Club (6 a 36 meses) 🙌", at(7, 10, 6));
  assert.ok(!s.rows().some((r) => r.kind.startsWith("course_")));
});

test("end to end — only contacts who can receive it: opted out, enrolling, handed to a person, or outside the window ⇒ nothing", async () => {
  // Window closed at send time: no template fallback, the row just closes.
  {
    const s = setup();
    s.say(lead(PREFILL, at(7, 10)));
    await s.botSays(FIRST_CONTACT, at(7, 10, 1));
    const sent: string[] = [];
    const stops: string[] = [];
    await withClock(at(8, 8), async () => {
      assert.equal(await processCourseFollowup(s.env, PHONE, "course_next_day", courseDeps(sent, stops, true)), "cancelled");
    });
    assert.deepEqual([sent, stops], [[], ["course_window_closed"]]);
  }
  // Opted out.
  {
    const s = setup();
    s.say(lead(PREFILL, at(7, 10)));
    await s.botSays(FIRST_CONTACT, at(7, 10, 1));
    s.raw.prepare(`UPDATE contacts SET status = 'opted_out'`).run();
    const sent: string[] = [];
    await withClock(at(8, 8), async () => {
      assert.equal(await processCourseFollowup(s.env, PHONE, "course_next_day", courseDeps(sent)), "skipped_optout");
    });
    assert.deepEqual(sent, []);
  }
  // "Quiero inscribirlo" → a person closes it.
  {
    const s = setup();
    s.say(lead(PREFILL, at(7, 10)));
    s.say(bot(FIRST_CONTACT, at(7, 10, 1)));
    s.say(lead("Quiero inscribirlo al curso completo", at(7, 10, 5)));
    await s.botSays("¡Excelente! En un momento alguien de nuestro equipo te escribe para completar la inscripción.", at(7, 10, 6));
    assert.deepEqual(s.rows(), [], "a promised contact arms nothing");
  }
});

test("preview — the messages a parent receives (printed for review)", () => {
  assert.equal(sentTexts.length, 2);
  const withGroup = courseNextDayText(COURSE, "Ana", 96);
  const hoy = courseEarlyPriceText(COURSE, "Ana", at(15, 11))!;
  console.log(
    ["", "── course_next_day (edad desconocida) ──", sentTexts[0], "── course_next_day (edad conocida, 8 años) ──", withGroup, "── course_early_price (14 dic) ──", sentTexts[1], "── course_early_price (15 dic) ──", hoy, ""].join("\n"),
  );
  void DAY;
  void H;
});
