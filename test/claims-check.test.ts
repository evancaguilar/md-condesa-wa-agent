// Claims check (2026-12-01): what a reply CLAIMS about classes, judged against
// the real grid in code. Extractor outputs are written here as the model
// returned them in the live check (synthetic fixtures, no lead data).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  claimsCheckNote,
  claimsDraftReason,
  claimsRetryInstruction,
  constraintIssues,
  needsClaimsCheck,
  parseExtractorOutput,
  validateClaims,
  type ClaimLeadContext,
  type ClassClaim,
  type LeadConstraints,
} from "../src/brain/schedule-claims.js";
import { checkScheduleText, claimLeadContext, leadConstraintsFromHistory } from "../src/brain/claims-check.js";
import { createBrain, type ApiMessage } from "../src/brain/claude.js";
import type { AirtablePort, Contact, ConvoContext, StoredMessage } from "../src/types.js";
import type { ClaimsCheckEvent } from "../src/brain/schedule-claims.js";

// ---- fixtures -----------------------------------------------------------------

const PHONE = "5215500000001";
const MON_EVE = "2026-11-30T19:10:00-06:00"; // Monday
const TUE_AM = "2026-12-01T06:30:00-06:00"; // Tuesday
const TODAY = "2026-11-30";

function contact(qual: Record<string, unknown> | null = { program: "adults" }): Contact {
  return {
    phone: PHONE,
    name: "Lead A",
    lang: "es",
    status: "lead",
    qualification: qual ? JSON.stringify(qual) : null,
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
  } as Contact;
}

type Days = (string | number)[];
const WD = ["lun", "mar", "mie", "jue", "vie", "sab", "dom"];

/** A claim as the extractor emits it (raw JSON shape). */
function raw(o: {
  days?: Days;
  time?: string;
  ds?: string[];
  seq?: boolean;
  g?: string;
  p?: "exists" | "not_exists";
  ex?: boolean;
  nt?: boolean;
  amb?: boolean;
  pod?: string;
  q?: string;
}) {
  return {
    quote: o.q ?? "q",
    days: (o.days ?? []).map((d) => (typeof d === "number" ? WD[d] : d)),
    time: o.time ?? "",
    ampm_explicit: !o.amb,
    part_of_day: o.pod ?? "none",
    disciplines: o.ds ?? [],
    sequence: !!o.seq,
    group: o.g ?? "none",
    polarity: o.p ?? "exists",
    exclusive: !!o.ex,
    no_trial: !!o.nt,
  };
}

function claims(today: string, ...rs: ReturnType<typeof raw>[]): ClassClaim[] {
  const out = parseExtractorOutput({ claims: rs }, today);
  assert.ok(out);
  return out!;
}

function lead(band: ClaimLeadContext["band"] = "adults", over: Partial<ClaimLeadContext> = {}): ClaimLeadContext {
  return { todayYmd: TODAY, band, bandStated: true, ageMonths: null, mentionsAdults: false, ...over };
}

// ---- the three incidents --------------------------------------------------------

test("incident 1: «No hay Jiu-Jitsu a las 6 pm mañana» on a Monday evening is flagged (Tue 6 pm exists)", () => {
  const c = claims(
    TODAY,
    raw({ days: ["2026-12-01"], time: "18:00", ds: ["jiu"], p: "not_exists", q: "No hay Jiu-Jitsu a las 6 pm mañana" }),
    raw({ days: ["2026-12-01"], time: "19:00", ds: ["jiu"] }),
  );
  const issues = validateClaims(c, lead());
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.kind, "denied_but_exists");
  assert.match(issues[0]!.note, /SÍ hay 6:00 pm Jiu-Jitsu/);
});

test("incident 2: «7 am, 8 am, o 9 am (MMA y Jiu-Jitsu)» on Tuesday flags the 9 am Jiu-Jitsu", () => {
  const c = claims(
    "2026-12-01",
    raw({ days: ["2026-12-01"], time: "07:00", ds: ["jiu", "muay"] }),
    raw({ days: ["2026-12-01"], time: "08:00", ds: ["jiu", "muay"] }),
    raw({ days: ["2026-12-01"], time: "09:00", ds: ["mma", "jiu"], q: "9 am (MMA y Jiu-Jitsu)" }),
  );
  const issues = validateClaims(c, lead("adults", { todayYmd: "2026-12-01" }));
  assert.equal(issues.length, 1);
  assert.match(issues[0]!.note, /9 am \(MMA y Jiu-Jitsu\).*no hay MMA y Jiu-Jitsu a las 9 am/);
});

test("incident 3: «entre semana a las 9 o 10 am Jiu-Jitsu y Muay Thai seguidas» is flagged (no day named singly)", () => {
  const c = claims(
    TODAY,
    raw({ days: [0, 1, 2, 3, 4], time: "09:00", ds: ["jiu", "muay"], seq: true }),
    raw({ days: [0, 1, 2, 3, 4], time: "10:00", ds: ["jiu", "muay"], seq: true }),
  );
  const issues = validateClaims(c, lead());
  assert.equal(issues.length, 2);
  assert.match(issues[0]!.note, /no hay Jiu-Jitsu y luego Muay Thai a las 9 am/);
});

// ---- correct copy that must pass --------------------------------------------------

const CORRECT: { name: string; band: ClaimLeadContext["band"]; age?: number; claims: ReturnType<typeof raw>[] }[] = [
  { name: "mañana 7 u 8 am JJ y MT seguidas", band: "adults", claims: [raw({ days: ["2026-12-01"], time: "07:00", ds: ["jiu", "muay"], seq: true }), raw({ days: ["2026-12-01"], time: "08:00", ds: ["jiu", "muay"], seq: true })] },
  { name: "MMA Striking L–V 9 am counts as Muay Thai", band: "adults", claims: [raw({ days: [0, 1, 2, 3, 4], time: "09:00", ds: ["mma"] }), raw({ days: [0, 1, 2, 3, 4], time: "09:00", ds: ["muay"] })] },
  { name: "Box mar/jue 9 pm y sáb 2 pm", band: "adults", claims: [raw({ days: [1, 3], time: "21:00", ds: ["box"] }), raw({ days: [5], time: "14:00", ds: ["box"] })] },
  { name: "viernes solo en la mañana (list)", band: "adults", claims: [raw({ days: [4], time: "07:00", ds: ["jiu", "muay"], ex: true }), raw({ days: [4], time: "09:00", ds: ["mma"], ex: true }), raw({ days: [4], time: "10:00", ds: ["muay"], ex: true }), raw({ days: [4], pod: "morning", ex: true })] },
  { name: "Kids L–J llegar 4 pm: MT 4 y JJ 5", band: "kids", age: 96, claims: [raw({ days: [0, 1, 2, 3], time: "16:00", ds: ["muay"], g: "kids" }), raw({ days: [0, 1, 2, 3], time: "17:00", ds: ["jiu"], g: "kids", amb: true })] },
  { name: "Kids 4 pm arrival as a sequence", band: "kids", age: 96, claims: [raw({ days: [0, 1, 2, 3], time: "16:00", ds: ["muay", "jiu"], seq: true })] },
  { name: "Teens L–J 4 pm MMA Teens, 5 pm JJ Teens", band: "teens", age: 168, claims: [raw({ days: [0, 1, 2, 3], time: "16:00", ds: ["mma"], g: "teens" }), raw({ days: [0, 1, 2, 3], time: "17:00", ds: ["jiu"], g: "teens" })] },
  { name: "sábado 9 am Fundamentos y luego 10 am MT", band: "adults", claims: [raw({ days: ["2026-12-05"], time: "09:00", ds: ["jiu", "muay"], seq: true })] },
  { name: "sábado 12 pm Blindaje 8", band: "adults", claims: [raw({ days: ["2026-12-05"], time: "12:00", ds: ["blindaje"] })] },
  { name: "sábado 11 am MT es sparring, sin prueba", band: "adults", claims: [raw({ days: ["2026-12-05"], time: "11:00", ds: ["muay"], nt: true })] },
  { name: "Mini lun/mié 3:15 y sáb 1:15", band: "mini", age: 48, claims: [raw({ days: [0, 2], time: "15:15", ds: ["muay"], g: "mini" }), raw({ days: [5], time: "13:15", ds: ["muay"], g: "mini" })] },
  { name: "hoy 7 pm JJ o MT, 8 pm MMA", band: "adults", claims: [raw({ days: [TODAY], time: "19:00", ds: ["jiu", "muay"] }), raw({ days: [TODAY], time: "20:00", ds: ["mma"] })] },
  { name: "no hay Teens sáb/dom; adultos sáb 10 am", band: "teens", age: 168, claims: [raw({ days: [5, 6], g: "teens", p: "not_exists" }), raw({ days: [5], time: "10:00", g: "adults" })] },
  { name: "domingo MT 11 y JJ 12", band: "adults", claims: [raw({ days: [6], time: "11:00", ds: ["muay"] }), raw({ days: [6], time: "12:00", ds: ["jiu"] })] },
  { name: "MMA L/M/J 8 pm, llega 7 pm JJ o MT", band: "adults", claims: [raw({ days: [0, 1, 3], time: "20:00", ds: ["mma"], g: "adults" }), raw({ days: [0, 1, 3], time: "19:00", ds: ["jiu", "muay"], g: "adults" })] },
  { name: "BFC sábado 2:15 pm y miércoles 1 pm (2 años)", band: "baby", age: 24, claims: [raw({ days: ["2026-12-05"], time: "14:15", ds: ["baby"], g: "baby" }), raw({ days: ["2026-12-02"], time: "13:00", ds: ["baby"], g: "baby" })] },
  { name: "a las 9 no hay Muay Thai, es MMA Striking", band: "adults", claims: [raw({ days: [1], time: "09:00", ds: ["muay"], p: "not_exists" }), raw({ days: [1], time: "09:00", ds: ["mma"] })] },
  { name: "viernes no hay clases en la tarde", band: "adults", claims: [raw({ days: [4], pod: "afternoon", p: "not_exists" })] },
  { name: "ambiguous denial is never judged", band: "adults", claims: [raw({ days: ["2026-12-01"], time: "06:00", amb: true, ds: ["jiu"], p: "not_exists" })] },
  { name: "parent on a Kids ad asking for own class (guessed band)", band: "kids", claims: [raw({ days: ["2026-12-01"], time: "19:00", ds: ["muay"] })] },
  { name: "no day named, true some day", band: "adults", claims: [raw({ time: "21:00", ds: ["box"] })] },
  { name: "no hay Box el lunes", band: "adults", claims: [raw({ days: [0], ds: ["box"], p: "not_exists" })] },
];

for (const c of CORRECT) {
  test(`correct copy passes: ${c.name}`, () => {
    const guessed = c.name.includes("guessed");
    const issues = validateClaims(claims(TODAY, ...c.claims), lead(c.band, { ageMonths: c.age ?? null, bandStated: !guessed }));
    assert.deepEqual(issues.map((i) => i.note), []);
  });
}

// ---- other errors --------------------------------------------------------------------

test("staff errors: «Solo trabajamos por la mañana entre semana» and «sábado 12 pm Jiu-Jitsu»", () => {
  const a = validateClaims(claims(TODAY, raw({ days: [0, 1, 2, 3, 4], pod: "morning", ex: true })), lead());
  assert.equal(a[0]?.kind, "not_only");
  assert.match(a[0]!.note, /lunes también hay: 6:00 pm/);
  const b = validateClaims(claims(TODAY, raw({ days: ["2026-12-05"], time: "12:00", ds: ["jiu"] })), lead());
  assert.equal(b.length, 1);
  assert.match(b[0]!.note, /a esa hora es «Blindaje 8», no Jiu-Jitsu/);
});

test("sparring offered as a trial, Box on Monday, Sunday kids, a closed date", () => {
  const issues = validateClaims(
    claims(
      "2026-09-14",
      raw({ days: [5], time: "11:00", ds: ["muay"], q: "sab 11" }),
      raw({ days: [0], time: "21:00", ds: ["box"], q: "box lun" }),
      raw({ days: [6], time: "11:00", ds: ["muay"], g: "kids", q: "dom kids" }),
      raw({ days: ["2026-09-16"], time: "19:00", ds: ["jiu"], q: "16 sep" }),
    ),
    lead("adults", { todayYmd: "2026-09-14" }),
  );
  assert.deepEqual(issues.map((i) => i.quote), ["sab 11", "box lun", "dom kids", "16 sep"]);
  assert.match(issues[0]!.note, /sparring/);
  assert.equal(issues[3]!.kind, "closed");
});

test("Mini parent offered Monday 1:15 pm; a 2-year-old offered the Nivel 0 Friday row", () => {
  const mini = validateClaims(claims(TODAY, raw({ days: [0], time: "13:15", ds: ["muay"] })), lead("mini", { ageMonths: 48 }));
  assert.equal(mini.length, 1);
  const baby = validateClaims(claims(TODAY, raw({ days: [4], time: "12:00", ds: ["baby"] })), lead("baby", { ageMonths: 24 }));
  assert.equal(baby.length, 1);
});

test("special holiday schedule date is judged on its own slots", () => {
  // 2026-11-16 (lunes feriado): only 10 MT, 11 JJ, 18 MT, 19 JJ.
  const c = claims("2026-11-14", raw({ days: ["2026-11-16"], time: "07:00", ds: ["jiu"] }), raw({ days: ["2026-11-16"], time: "11:00", ds: ["jiu"] }));
  const issues = validateClaims(c, lead("adults", { todayYmd: "2026-11-14" }));
  assert.equal(issues.length, 1);
  assert.match(issues[0]!.note, /7 am/);
});

// ---- extractor output parsing -------------------------------------------------------

test("parseExtractorOutput: JSON string, fences, garbage, out-of-range dates, bad times", () => {
  assert.equal(parseExtractorOutput("not json", TODAY), null);
  assert.equal(parseExtractorOutput({ nope: 1 }, TODAY), null);
  assert.deepEqual(parseExtractorOutput('```json\n{"claims": []}\n```', TODAY), []);
  const out = parseExtractorOutput(
    {
      claims: [
        raw({ days: ["2027-06-01"], time: "07:00" }), // too far → dropped
        raw({ days: ["xyz"], time: "07:00" }), // bad day → dropped
        { ...raw({ days: ["mar"] }), time: "25:00" }, // bad time → dropped
        { ...raw({ days: ["miércoles"], time: "7:00", ds: ["jiu", "kickboxing"] }) }, // accent + unknown disc
        { ...raw({}), polarity: "maybe" }, // bad polarity → dropped
      ],
    },
    TODAY,
  );
  assert.equal(out!.length, 1);
  assert.deepEqual(out![0]!.days, [{ kind: "weekday", weekday: 2 }]);
  assert.equal(out![0]!.time, "07:00");
  assert.deepEqual(out![0]!.disciplines, ["jiu"]);
});

// ---- prefilter --------------------------------------------------------------------------

test("needsClaimsCheck: times, denials, day+class pairs run; chit-chat does not", () => {
  const yes = [
    "Mañana a las 7 pm tienes Jiu-Jitsu",
    "A las 9 o 10 am tenemos Jiu-Jitsu y Muay Thai seguidas.",
    "No hay Box el lunes",
    "Solo trabajamos por la mañana entre semana.",
    "El sábado hay Muay Thai 🙌",
    "Te esperamos a las 18:00",
    "Los viernes solo hay clases en la mañana",
  ];
  const no = [
    "¡Gracias! 🙌 ¿Me compartes tu nombre?",
    "Estamos en Av. México 49, Condesa.",
    "Solo necesito tu nombre para apartarte lugar",
    "",
  ];
  for (const t of yes) assert.equal(needsClaimsCheck(t), true, t);
  for (const t of no) assert.equal(needsClaimsCheck(t), false, t);
});

// ---- retry instruction / notes -----------------------------------------------------------

test("claimsRetryInstruction names each wrong claim with the real options; notes", () => {
  const issues = validateClaims(
    claims(TODAY, raw({ days: ["2026-12-01"], time: "18:00", ds: ["jiu"], p: "not_exists", q: "No hay Jiu-Jitsu a las 6 pm mañana" })),
    lead(),
  );
  const es = claimsRetryInstruction("es", "No hay Jiu-Jitsu a las 6 pm mañana <x>", issues);
  assert.match(es, /^<revision_horarios>/);
  assert.match(es, /<\/revision_horarios>$/);
  assert.match(es, /SÍ hay 6:00 pm Jiu-Jitsu/);
  assert.doesNotMatch(es, /<x>/);
  assert.match(claimsRetryInstruction("en", "x", issues), /Rewrite the reply with send_reply/);
  assert.match(claimsDraftReason(issues), /^⚠️ Horario que no coincide/);
  const ev: ClaimsCheckEvent = { phone: PHONE, ending: "fixed", issues: issues.map((i) => i.note), sent: "Mañana 6 pm sí hay", ms: 2100 };
  assert.match(claimsCheckNote(ev), /^🕒 Revisión de horarios .* corregido por el reintento en 2\.1 s\. Se envió: «Mañana 6 pm sí hay»/);
});

// ---- lead constraints --------------------------------------------------------------------

function hist(...bodies: [("in" | "out"), string][]): StoredMessage[] {
  const t0 = Math.floor(Date.parse("2026-11-30T12:00:00-06:00") / 1000) - 3600;
  return bodies.map(([direction, body], i) => ({ wamid: `w${i}`, phone: PHONE, direction, body, ts: t0 + i * 60, meta: null }) as StoredMessage);
}

const NOON = "2026-11-30T12:00:00-06:00";

test("leadConstraintsFromHistory: hard hours and «solo lunes» count; a plain «en la tarde» does not", () => {
  const after = leadConstraintsFromHistory(hist(["in", "Trabajo de 8 a 6, solo puedo después de las 6:30 pm"]), NOON);
  assert.deepEqual(after?.timeRanges, [[18 * 60 + 30, 24 * 60]]);
  assert.match(after!.label, /después de las 6:30 pm/);
  assert.equal(leadConstraintsFromHistory(hist(["in", "Me queda mejor en la tarde"]), NOON), null);
  const mon = leadConstraintsFromHistory(hist(["in", "Solo puedo los lunes"]), NOON);
  assert.deepEqual(mon?.preferredWeekdays, [0]);
  const maybe = leadConstraintsFromHistory(hist(["in", "¿Tienen el lunes?"]), NOON);
  assert.equal(maybe, null);
});

function cons(o: Partial<LeadConstraints>): LeadConstraints {
  return { timeRanges: null, preferredWeekdays: null, declinedWeekdays: [], excludeDates: [], label: "x", ...o };
}

const NOON_LEAD = lead("adults", { nowMin: 12 * 60 });

test("constraints: after 6:30 pm offered 9 am → flagged with options that fit; 7 pm passes", () => {
  const c = cons({ timeRanges: [[18 * 60 + 30, 24 * 60]], label: "que puede después de las 6:30 pm" });
  const bad = constraintIssues(claims(TODAY, raw({ days: ["2026-12-01"], time: "09:00", ds: ["muay"], q: "mañana 9 am" })), c, NOON_LEAD);
  assert.equal(bad.length, 1);
  assert.match(bad[0]!.note, /después de las 6:30 pm.*7:00 pm Muay Thai/);
  const ok = constraintIssues(claims(TODAY, raw({ days: ["2026-12-01"], time: "19:00", ds: ["jiu"] })), c, NOON_LEAD);
  assert.deepEqual(ok, []);
  // One offer that fits is enough.
  const mixed = constraintIssues(
    claims(TODAY, raw({ days: ["2026-12-01"], time: "09:00", ds: ["jiu"] }), raw({ days: ["2026-12-01"], time: "19:00", ds: ["jiu"] })),
    c,
    NOON_LEAD,
  );
  assert.deepEqual(mixed, []);
});

test("constraints: leaves work at 8 pm, offered the 8 pm Jiu-Jitsu → flagged; Box at 9 pm and the weekend fit", () => {
  const c = cons({ timeRanges: [[20 * 60 + 30, 24 * 60]], label: "que puede después de las 8:30 pm" }); // "salgo a las 8 pm"
  const bad = constraintIssues(claims(TODAY, raw({ days: ["2026-12-01"], time: "20:00", ds: ["jiu"], q: "hoy a las 8 pm Jiu-Jitsu" })), c, NOON_LEAD);
  assert.equal(bad.length, 1);
  // No later Jiu-Jitsu exists, so the options come from the whole adult grid.
  assert.match(bad[0]!.note, /9:00 pm Boxing/);
  // A Saturday class is a fine offer for someone whose limit is the work day.
  const sat = constraintIssues(claims(TODAY, raw({ days: ["2026-12-05"], time: "10:00", ds: ["jiu"] })), c, NOON_LEAD);
  assert.deepEqual(sat, []);
  // Box at 9 pm on Tuesday fits as is.
  assert.deepEqual(constraintIssues(claims(TODAY, raw({ days: ["2026-12-01"], time: "21:00", ds: ["box"] })), c, NOON_LEAD), []);
});

test("constraints: nothing on the grid fits → the reply is explaining, not flagged", () => {
  // After 10 pm on weekdays and no weekends: no class exists for that.
  const c = cons({ timeRanges: [[22 * 60, 24 * 60]], declinedWeekdays: [5, 6] });
  assert.deepEqual(constraintIssues(claims(TODAY, raw({ days: ["2026-12-01"], time: "20:00", ds: ["jiu"] })), c, NOON_LEAD), []);
});

test("constraints: child leaves school at 4, offered Mini Muay Thai Monday 3:15 pm → flagged with Saturday 1:15 pm", () => {
  const c = cons({ timeRanges: [[16 * 60 + 30, 24 * 60]], label: "que puede después de las 4:30 pm" });
  const mini = lead("mini", { nowMin: 12 * 60, ageMonths: 48 });
  const bad = constraintIssues(claims(TODAY, raw({ days: ["2026-12-07"], time: "15:15", ds: ["muay"], q: "el lunes a las 3:15 pm" })), c, mini);
  assert.equal(bad.length, 1);
  assert.match(bad[0]!.note, /1:15 pm/);
});

test("constraints: «solo lunes» offered Thursday; works at 8 am offered 7+8 back to back", () => {
  const mon = constraintIssues(claims(TODAY, raw({ days: ["2026-12-03"], time: "19:00", ds: ["jiu"] })), cons({ preferredWeekdays: [0] }), NOON_LEAD);
  assert.equal(mon.length, 1);
  const early = constraintIssues(
    claims(TODAY, raw({ days: ["2026-12-01"], time: "07:00", ds: ["jiu", "muay"], seq: true })),
    cons({ timeRanges: [[0, 8 * 60]] }),
    NOON_LEAD,
  );
  assert.equal(early.length, 1);
  assert.match(early[0]!.note, /7:00 am/);
});

test("claimLeadContext: band evidence like guardUnverifiedSlotClaim (qualification, then campaign guess)", () => {
  const q = claimLeadContext({ nowCdmx: NOON, contact: contact({ child_age_months: 50 }), campaign: { name: "Kids" } }, "x");
  assert.equal(q.band, "mini");
  assert.equal(q.bandStated, true);
  assert.equal(q.nowMin, 720);
  const g = claimLeadContext({ nowCdmx: NOON, contact: contact(null), campaign: { name: "Kids Muay Thai" } }, "clases de adultos");
  assert.equal(g.band, "kids");
  assert.equal(g.bandStated, false);
  assert.equal(g.mentionsAdults, true);
});

// ---- wiring through createBrain ------------------------------------------------------------

type Body = { model: string; system: unknown; tools: unknown; thinking: unknown; messages: ApiMessage[]; output_config?: unknown };

function extractorReply(rs: ReturnType<typeof raw>[]) {
  return { stop_reason: "end_turn", usage: { input_tokens: 2000, output_tokens: 200 }, content: [{ type: "text", text: JSON.stringify({ claims: rs }) }] };
}

function sendReply(message: string, sureness = 90) {
  return {
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 50 },
    content: [{ type: "tool_use", id: `s${Math.random()}`, name: "send_reply", input: { message, language: "es", sureness, confidence: sureness >= 75 ? "high" : "low", awaiting_reply: true } }],
  };
}

/** Routes by model: the extractor (haiku) and the brain have separate scripts. */
function fakeFetch(brain: unknown[], extractor: (unknown | "hang" | "fail")[]) {
  let bi = 0;
  let ei = 0;
  const bodies: Body[] = [];
  const fn = async (_url: unknown, init?: { body?: string; signal?: AbortSignal }): Promise<Response> => {
    const body = JSON.parse(init?.body ?? "{}") as Body;
    bodies.push(body);
    const isEx = /haiku/.test(body.model);
    const step = isEx ? extractor[Math.min(ei++, extractor.length - 1)] : brain[Math.min(bi++, brain.length - 1)];
    if (step === "hang") {
      return new Promise<Response>((_res, rej) => {
        const sig = init?.signal;
        if (sig?.aborted) return rej(new Error("aborted"));
        (sig as unknown as { addEventListener(t: string, f: () => void): void } | undefined)?.addEventListener("abort", () => rej(new Error("aborted")));
      });
    }
    if (step === "fail") return { ok: false, status: 500, json: async () => ({}), text: async () => "overloaded" } as unknown as Response;
    return { ok: true, status: 200, json: async () => step, text: async () => JSON.stringify(step) } as unknown as Response;
  };
  return { fetchImpl: fn as unknown as typeof fetch, bodies, brainCalls: () => bi, exCalls: () => ei };
}

function harness(brain: unknown[], extractor: (unknown | "hang" | "fail")[], over: { switches?: { claims: boolean; constraints: boolean }; exCap?: number } = {}) {
  const f = fakeFetch(brain, extractor);
  const events: ClaimsCheckEvent[] = [];
  const skips: string[] = [];
  const usage: number[] = [];
  const airtable: AirtablePort = { async bookTrial() { return "recX"; } };
  const b = createBrain({
    apiKey: "k",
    kb: "KB",
    airtable,
    accrueUsage: async (_d, i, _c, o, cost) => {
      usage.push(cost);
    },
    fetchImpl: f.fetchImpl,
    onClaimsCheck: async (ev) => {
      events.push(ev);
    },
    onClaimsCheckSkip: async (ev) => {
      skips.push(ev.reason);
    },
    claimsCheckSwitches: async () => over.switches ?? { claims: true, constraints: true },
    ...(over.exCap !== undefined ? { claimsExtractCapMs: over.exCap } : {}),
  });
  return { brain: b, events, skips, usage, ...f };
}

function ctx(over: Partial<ConvoContext> = {}): ConvoContext {
  const now = Math.floor(Date.parse(MON_EVE) / 1000);
  return {
    phone: PHONE,
    contact: contact(),
    history: [{ wamid: "w1", phone: PHONE, direction: "in", body: "¿Mañana a las 6 no tienen?", ts: now - 60, meta: null } as StoredMessage],
    nowCdmx: MON_EVE,
    weekday: "lunes",
    windowOpen: true,
    trainingWheels: false,
    ...over,
  } as ConvoContext;
}

const BAD1 = "No hay Jiu-Jitsu a las 6 pm mañana, pero sí a las 7 pm 🙌";
const BAD1_CLAIMS = [
  raw({ days: ["2026-12-01"], time: "18:00", ds: ["jiu"], p: "not_exists", q: "No hay Jiu-Jitsu a las 6 pm mañana" }),
  raw({ days: ["2026-12-01"], time: "19:00", ds: ["jiu"] }),
];
const GOOD1 = "¡Sí hay! 🙌 Mañana martes a las 6 pm tienes Jiu-Jitsu. ¿Te aparto lugar?";
const GOOD1_CLAIMS = [raw({ days: ["2026-12-01"], time: "18:00", ds: ["jiu"] })];

test("wiring: wrong claim → one corrective call → re-checked → the fixed reply sends; cache prefix intact", async () => {
  const h = harness([sendReply(BAD1), sendReply(GOOD1)], [extractorReply(BAD1_CLAIMS), extractorReply(GOOD1_CLAIMS)]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "send");
  if (r.action !== "send") return;
  assert.equal(r.message, GOOD1);
  assert.equal(h.brainCalls(), 2);
  assert.equal(h.exCalls(), 2);
  assert.deepEqual(h.events.map((e) => e.ending), ["fixed"]);
  assert.equal(h.events[0]!.sent, GOOD1);
  const brainBodies = h.bodies.filter((b) => !/haiku/.test(b.model));
  const [b0, b1] = brainBodies;
  assert.equal(JSON.stringify(b1!.system), JSON.stringify(b0!.system));
  assert.equal(JSON.stringify(b1!.tools), JSON.stringify(b0!.tools));
  assert.equal(JSON.stringify(b1!.thinking), JSON.stringify(b0!.thinking));
  const last = b1!.messages[b1!.messages.length - 1]!;
  const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
  assert.match(text, /<revision_horarios>[\s\S]*SÍ hay 6:00 pm Jiu-Jitsu[\s\S]*<\/revision_horarios>/);
  // Extractor request: fast model, no tools, structured output, no KB.
  const ex = h.bodies.find((b) => /haiku/.test(b.model))!;
  assert.equal(ex.model, "claude-haiku-5-5");
  assert.equal(ex.tools, undefined);
  assert.doesNotMatch(JSON.stringify(ex), /"KB"/);
  // Extractor usage accrued separately.
  assert.ok(h.usage.length >= 2);
});

test("wiring: still wrong after the retry → ⚠️ draft without sureness", async () => {
  const h = harness([sendReply(BAD1), sendReply(BAD1)], [extractorReply(BAD1_CLAIMS)]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "draft");
  if (r.action !== "draft") return;
  assert.match(r.reason ?? "", /^⚠️ Horario que no coincide/);
  assert.equal(r.sureness, undefined);
  assert.deepEqual(h.events.map((e) => e.ending), ["still_wrong"]);
});

test("wiring: the retry hangs → timeout → ⚠️ draft of the first reply", async () => {
  const h = harness([sendReply(BAD1), "hang"], [extractorReply(BAD1_CLAIMS)]);
  const b = createBrain({
    apiKey: "k",
    kb: "KB",
    airtable: { async bookTrial() { return "r"; } },
    accrueUsage: async () => {},
    fetchImpl: h.fetchImpl,
    bookingRetryCapMs: 50,
    claimsCheckSwitches: async () => ({ claims: true, constraints: true }),
    onClaimsCheck: async (ev) => {
      h.events.push(ev);
    },
  });
  const r = await b.respond(ctx());
  assert.equal(r.action, "draft");
  if (r.action !== "draft") return;
  assert.equal(r.message, BAD1);
  assert.deepEqual(h.events.map((e) => e.ending), ["timeout"]);
});

test("wiring: extractor error / hang / bad output → fail open, reply unchanged, skip counted", async () => {
  for (const step of ["fail", "hang", { stop_reason: "end_turn", content: [{ type: "text", text: "nope" }] }] as const) {
    const h = harness([sendReply(BAD1)], [step], { exCap: 50 });
    const r = await h.brain.respond(ctx());
    assert.equal(r.action, "send");
    assert.equal(h.brainCalls(), 1);
    assert.equal(h.skips.length, 1);
  }
});

test("wiring: kill switch off → no extractor call; prefilter miss → no extractor call", async () => {
  const off = harness([sendReply(BAD1)], [extractorReply(BAD1_CLAIMS)], { switches: { claims: false, constraints: false } });
  assert.equal((await off.brain.respond(ctx())).action, "send");
  assert.equal(off.exCalls(), 0);
  const chat = harness([sendReply("¡Gracias! 🙌 ¿Me compartes tu nombre?")], [extractorReply(BAD1_CLAIMS)]);
  assert.equal((await chat.brain.respond(ctx())).action, "send");
  assert.equal(chat.exCalls(), 0);
});

test("wiring: correct reply passes with one extractor call and no retry", async () => {
  const h = harness([sendReply(GOOD1)], [extractorReply(GOOD1_CLAIMS)]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "send");
  assert.equal(h.brainCalls(), 1);
  assert.equal(h.exCalls(), 1);
  assert.deepEqual(h.events, []);
});

test("wiring: a booking confirmation with a wrong claim gets a confirmationWarning, no retry", async () => {
  const book = {
    stop_reason: "tool_use",
    usage: { input_tokens: 100, output_tokens: 50 },
    content: [
      {
        type: "tool_use",
        id: "b1",
        name: "book_trial",
        input: {
          name: "Lead A",
          discipline: "jiu",
          audience: "adult",
          trial_date: "2026-12-01",
          trial_weekday: "mar",
          trial_time: "19:00",
          followup_message: "¡Listo! 🙌 Mañana martes a las 7 pm Jiu-Jitsu. Ojo: a las 6 pm no hay Jiu-Jitsu.",
        },
      },
    ],
  };
  const h = harness([book, sendReply("¡Listo! 🙌")], [extractorReply(BAD1_CLAIMS)]);
  const r = await h.brain.respond(ctx());
  assert.equal(r.action, "book");
  if (r.action !== "book") return;
  assert.match(r.confirmationWarning ?? "", /Horario que no coincide/);
  assert.equal(h.brainCalls(), 2);
  assert.deepEqual(h.events.map((e) => e.ending), ["booking_warned"]);
});

test("wiring: a lead constraint the offer ignores triggers the same retry", async () => {
  const now = Math.floor(Date.parse(MON_EVE) / 1000);
  const history = [
    { wamid: "w1", phone: PHONE, direction: "in", body: "Solo puedo después de las 6:30 pm", ts: now - 120, meta: null } as StoredMessage,
  ];
  const bad = "Mañana a las 9 am tienes Muay Thai 🙌";
  const good = "Mañana a las 7 pm tienes Muay Thai 🙌";
  const h = harness(
    [sendReply(bad), sendReply(good)],
    [extractorReply([raw({ days: ["2026-12-01"], time: "09:00", ds: ["muay"], q: "mañana 9 am" })]), extractorReply([raw({ days: ["2026-12-01"], time: "19:00", ds: ["muay"] })])],
  );
  const r = await h.brain.respond(ctx({ history }));
  assert.equal(r.action, "send");
  if (r.action === "send") assert.equal(r.message, good);
  assert.match(h.events[0]!.issues[0]!, /después de las 6:30 pm/);
  // Constraint switch off → the same reply is not touched.
  const off = harness([sendReply(bad)], [extractorReply([raw({ days: ["2026-12-01"], time: "09:00", ds: ["muay"] })])], { switches: { claims: true, constraints: false } });
  const r2 = await off.brain.respond(ctx({ history }));
  assert.equal(r2.action, "send");
  assert.equal(off.brainCalls(), 1);
});

// ---- the standalone export (staff-written text) -------------------------------------------

test("checkScheduleText: arbitrary text + lead context → issues with real options", async () => {
  const f = fakeFetch([], [extractorReply([raw({ days: ["2026-12-05"], time: "12:00", ds: ["jiu"], q: "sábado 12 pm Jiu-Jitsu" })])]);
  const r = await checkScheduleText({ apiKey: "k", text: "El sábado a las 12 pm tienes Jiu-Jitsu", nowCdmx: MON_EVE, contact: contact(), fetchImpl: f.fetchImpl });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.issues.length, 1);
  assert.match(r.issues[0]!.note, /Blindaje 8/);
  const down = await checkScheduleText({ apiKey: "k", text: "x a las 7", nowCdmx: MON_EVE, fetchImpl: fakeFetch([], ["fail"]).fetchImpl });
  assert.equal(down.ok, false);
});

void TUE_AM;
