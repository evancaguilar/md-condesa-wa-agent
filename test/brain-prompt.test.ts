import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSystem,
  buildContextBlock,
  saysAdult,
  systemText,
  PERSONA_AND_POLICIES,
  NO_REPLY_SENTINEL,
  isNoReplySentinel,
} from "../src/brain/prompt.js";
import type { Contact, ConvoContext } from "../src/types.js";

const KB_A = "## KB\n- horario: lunes 6pm jiu\n- precio: $499";

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    phone: "5215512345678",
    name: null,
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: null,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  };
}

function ctx(overrides: Partial<ConvoContext> = {}): ConvoContext {
  return {
    phone: "5215512345678",
    contact: contact(),
    history: [],
    nowCdmx: "2026-07-06T18:30:00-06:00",
    weekday: "lunes",
    windowOpen: true,
    trainingWheels: true,
    ...overrides,
  };
}

test("buildSystem returns one static block with 1h ephemeral cache_control", () => {
  const sys = buildSystem(KB_A);
  assert.equal(sys.length, 1);
  assert.equal(sys[0]!.type, "text");
  assert.deepEqual(sys[0]!.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.ok(sys[0]!.text.includes(PERSONA_AND_POLICIES));
  assert.ok(sys[0]!.text.includes(KB_A));
});

test("system block is stable across calls (no volatile content)", () => {
  // Same KB → byte-identical system text on repeated calls: the cache key holds.
  const a = buildSystem(KB_A)[0]!.text;
  const b = buildSystem(KB_A)[0]!.text;
  assert.equal(a, b);
  assert.equal(a, systemText(KB_A));
  // No date/time/name leaked into the frozen prefix.
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(PERSONA_AND_POLICIES), "no ISO date in persona");
  assert.ok(!PERSONA_AND_POLICIES.includes("5215512345678"), "no phone in persona");
});

test("context block carries CDMX datetime, weekday, and window status", () => {
  const block = buildContextBlock(ctx());
  assert.ok(block.startsWith("<context>"));
  assert.ok(block.includes("now (America/Mexico_City): 2026-07-06T18:30:00-06:00"));
  assert.ok(block.includes("weekday: lunes"));
  assert.ok(block.includes("24h window OPEN"));
  assert.ok(block.includes("phone: 5215512345678"));
});

test("context block renders qualification and closed-window status", () => {
  const block = buildContextBlock(
    ctx({
      windowOpen: false,
      contact: contact({
        name: "Ana",
        qualification: JSON.stringify({
          discipline: "jiu",
          audience: "adult",
          goal: "defensa personal",
        }),
      }),
    }),
  );
  assert.ok(block.includes("name: Ana"));
  assert.ok(block.includes("qual.discipline: jiu"));
  assert.ok(block.includes("qual.audience: adult"));
  assert.ok(block.includes("qual.goal: defensa personal"));
  assert.ok(block.includes("24h window CLOSED"));
});

test("context block survives malformed qualification JSON", () => {
  const block = buildContextBlock(ctx({ contact: contact({ qualification: "{bad" }) }));
  assert.ok(block.includes("<context>"));
  assert.ok(!block.includes("qual.discipline"));
});

// ---- two-block system (overlay) ------------------------------------------

test("buildSystem with empty/omitted overlay stays a single block (unchanged)", () => {
  const one = buildSystem(KB_A);
  const alsoOne = buildSystem(KB_A, "");
  assert.equal(one.length, 1);
  assert.equal(alsoOne.length, 1);
  assert.equal(one[0]!.text, alsoOne[0]!.text);
  assert.equal(one[0]!.text, systemText(KB_A));
});

test("buildSystem with a non-empty overlay appends a second cached block", () => {
  const overlay = "# ACTUALIZACIONES\n## Precios\nniños $450";
  const sys = buildSystem(KB_A, overlay);
  assert.equal(sys.length, 2);
  // Block 1 is byte-identical to the single-arg form (cache key preserved).
  assert.equal(sys[0]!.text, systemText(KB_A));
  assert.deepEqual(sys[0]!.cache_control, { type: "ephemeral", ttl: "1h" });
  // Block 2 carries the overlay with its own 1h ephemeral cache.
  assert.equal(sys[1]!.type, "text");
  assert.equal(sys[1]!.text, overlay);
  assert.deepEqual(sys[1]!.cache_control, { type: "ephemeral", ttl: "1h" });
});

// ---- campaign context block ----------------------------------------------

test("no campaign → no <campaign_info> block", () => {
  const block = buildContextBlock(ctx());
  assert.ok(!block.includes("<campaign_info>"));
});

test("campaign present → <campaign_info> with name and info", () => {
  const block = buildContextBlock(
    ctx({ campaign: { name: "Promo verano", info: "2x1 en clases de niños" } }),
  );
  assert.ok(block.includes("<campaign_info>"));
  assert.ok(block.includes("campaña: Promo verano"));
  assert.ok(block.includes("2x1 en clases de niños"));
  assert.ok(block.includes("El lead llegó por esta campaña; úsala para responder."));
  assert.ok(block.includes("</campaign_info>"));
  // The campaign block comes after the closed context block.
  assert.ok(block.indexOf("</context>") < block.indexOf("<campaign_info>"));
});

// ---- ad-referral context block --------------------------------------------

test("no adRef → no <ad_info> block", () => {
  const block = buildContextBlock(ctx());
  assert.ok(!block.includes("<ad_info>"));
});

test("adRef with only sourceId (no text) → no <ad_info> block", () => {
  const block = buildContextBlock(
    ctx({ adRef: { headline: null, body: null, sourceId: "120249684011870518" } }),
  );
  assert.ok(!block.includes("<ad_info>"));
});

test("adRef present → <ad_info> with headline, body and inference instruction", () => {
  const block = buildContextBlock(
    ctx({
      adRef: {
        headline: "¡Agenda tu Día Gratis!",
        body: "Así funciona el Reto Gladiador: tú eliges tu compromiso",
        sourceId: "120249684011870518",
      },
    }),
  );
  assert.ok(block.includes("<ad_info>"));
  assert.ok(block.includes("titular: ¡Agenda tu Día Gratis!"));
  assert.ok(block.includes("Reto Gladiador"));
  assert.ok(block.includes("No preguntes lo que el anuncio ya deja claro."));
  assert.ok(block.includes("</ad_info>"));
  assert.ok(block.indexOf("</context>") < block.indexOf("<ad_info>"));
});

test("adRef long body is truncated to keep the per-turn context small", () => {
  const block = buildContextBlock(
    ctx({ adRef: { headline: "H", body: "x".repeat(1000), sourceId: null } }),
  );
  const line = block.split("\n").find((l) => l.startsWith("texto: "))!;
  assert.ok(line.length <= "texto: ".length + 400);
  assert.ok(line.endsWith("…"));
});

test("campaign and adRef together → both blocks, campaign first", () => {
  const block = buildContextBlock(
    ctx({
      campaign: { name: "Reto Gladiador", info: "Programa para adultos" },
      adRef: { headline: "¡Agenda tu Día Gratis!", body: null, sourceId: "123" },
    }),
  );
  assert.ok(block.includes("<campaign_info>"));
  assert.ok(block.includes("<ad_info>"));
  assert.ok(block.indexOf("<campaign_info>") < block.indexOf("<ad_info>"));
});

// ---- welcome-aware turn (campaign first-reply fall-through) ---------------

test("context block has no welcome section on an ordinary turn", () => {
  const block = buildContextBlock(ctx());
  assert.ok(!block.includes("<bienvenida_ya_enviada>"));
  assert.ok(!block.includes(NO_REPLY_SENTINEL));
});

test("justSentWelcome briefs the model with the welcome text and the no-reply option", () => {
  const welcome = "¡Hola! Estamos en Av. México 49, Condesa. Agenda aquí: https://x/";
  const block = buildContextBlock(ctx({ justSentWelcome: welcome }));
  assert.ok(block.includes("<bienvenida_ya_enviada>"));
  assert.ok(block.includes(welcome), "welcome text is handed over verbatim");
  assert.ok(block.includes(NO_REPLY_SENTINEL), "the silent option is taught");
  assert.ok(/NO vuelvas a ofrecer horarios/.test(block), "re-offering is forbidden");
});

test("a very long welcome is truncated so it can't bloat the per-turn context", () => {
  const block = buildContextBlock(ctx({ justSentWelcome: "a".repeat(5000) }));
  // 4000 → 4500 (2026-11-11): the context now also carries the 14-day
  // calendario and the grid's combos line; the welcome itself is still capped.
  assert.ok(block.length < 4500);
  assert.ok(block.includes("…"));
});

test("isNoReplySentinel accepts the bare token and shrugs off stray punctuation", () => {
  assert.ok(isNoReplySentinel(NO_REPLY_SENTINEL));
  assert.ok(isNoReplySentinel(`  ${NO_REPLY_SENTINEL}  `));
  assert.ok(isNoReplySentinel(`${NO_REPLY_SENTINEL}.`));
  assert.ok(isNoReplySentinel(`${NO_REPLY_SENTINEL} 🙌`));
});

test("isNoReplySentinel rejects anything carrying real words — never drop a lead", () => {
  assert.ok(!isNoReplySentinel(""));
  assert.ok(!isNoReplySentinel("¡Hola! ¿Te late mañana 9 am?"));
  assert.ok(
    !isNoReplySentinel(`${NO_REPLY_SENTINEL} pero te comparto el link`),
    "sentinel plus a real message is a real message",
  );
  assert.ok(!isNoReplySentinel("sin_respuesta"), "bare word is not the token");
});

test("closureLines: today's closure is loud, near closures listed, far/past ones silent", async () => {
  const { closureLines } = await import("../src/brain/prompt.js");
  const closed = [
    { date: "2026-09-16", reason: "Día de la Independencia" },
    { date: "2026-09-20" },
    { date: "2026-11-02", reason: "Día de Muertos" },
    { date: "2026-09-01" },
  ];
  const lines = closureLines("2026-09-16T15:04", closed);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /CERRADO HOY 2026-09-16 \(Día de la Independencia\)/);
  assert.match(lines[1]!, /CERRADO el 2026-09-20/);
  assert.deepEqual(closureLines("2026-10-01T10:00", closed), []);
  assert.deepEqual(closureLines("garbage", closed), []);
});

// ---- soonest-first slot hints (2026-09-21) ----
//
// The model was resolving every date itself, which is where the "el sábado"
// default came from. The per-turn context now hands it the three nearest valid
// hours, soonest first — and ONLY the per-turn block, never the cached system
// prefix (cache stability is contractual).

test("context block lists the next valid hours, soonest first, with the 1h buffer", () => {
  // Monday 2026-07-06 18:30 + 1h ⇒ the 20:00 class is still offerable today,
  // so the list opens with "hoy" and runs in ascending order.
  const block = buildContextBlock(ctx());
  assert.match(block, /programa por edad: adultos/);
  const line = block.split("\n").find((l) => l.startsWith("próximos horarios"))!;
  assert.equal(line.split(" · ").length, 3, line);
  assert.ok(line.includes("hoy a las 8:00 pm"), "18:30 + 1h keeps the 8 pm class today: " + line);
  assert.ok(line.includes("mañana martes a las 7:00 am"), line);
  assert.ok(line.indexOf("hoy a las") < line.indexOf("mañana"), "soonest first");
  // The hint must not license an unverified offer.
  assert.match(block, /Ofrece SOLO filas de su grupo de edad/);
});

test("slot hints follow the lead's program — a kids campaign never sees adult hours", () => {
  const block = buildContextBlock(
    ctx({ campaign: { name: "Kids septiembre", info: "clases para niños" } }),
  );
  assert.match(block, /programa por edad: Kids \(6–12 años\)/);
  assert.ok(block.includes("mañana martes a las 4:00 pm"), block); // Kids Muay Thai
  assert.ok(!block.includes("7:00 am"), "7 am is an adults-only hour");
});

test("an adult writing from a kids ad gets the adult hours, soonest first (2026-11-16)", () => {
  // Holiday Monday 4:01 pm: Kids have no class today, adults have Jiu-Jitsu 7 pm.
  const msg = (body: string) => ({ wamid: "w", phone: "5215512345678", direction: "in" as const, body, ts: 1, meta: null });
  const base = {
    nowCdmx: "2026-11-16T16:01:00-06:00",
    contact: contact({ qualification: JSON.stringify({ discipline: "jiu" }) }),
    campaign: { name: "fw jiu-jitsu kids (anuncios generales)", info: "" },
  };
  const adult = buildContextBlock(ctx({ ...base, history: [msg("Para personas de 27-28 años de edad hay?")] }));
  const line = adult.split("\n").find((l) => l.startsWith("si quien va a entrenar es ADULTO"))!;
  assert.ok(line, adult);
  assert.ok(line.includes("hoy a las 7:00 pm (Jiu-Jitsu)"), line);
  assert.ok(line.indexOf("hoy a las 7:00 pm") < line.indexOf("mañana martes a las 7:00 am"), line);
  // A parent on the same ad still sees no adult row.
  const parent = buildContextBlock(ctx({ ...base, history: [msg("Hola! Quiero info de las clases de Jiu-Jitsu para niños")] }));
  assert.ok(!parent.includes("ADULTO"), parent);
});

test("saysAdult: adult word or an 18–69 age, never a child's age", () => {
  for (const t of ["Para personas de 27-28 años de edad hay?", "¿Tienen para adultos?", "tengo 31", "es para mi esposo de 40 años"]) {
    assert.ok(saysAdult(t), t);
  }
  for (const t of ["mi hijo tiene 7 años", "tiene 12 años", "es para mí y mi peque", "a las 7 pm", "son 2 niños de 10 y 8 años"]) {
    assert.ok(!saysAdult(t), t);
  }
});

test("a stated 3–5 age lists ONLY Mini Muay Thai hours, 'hoy' computed (2026-09-28 → bands 2026-10-11)", () => {
  // Monday 2026-07-06 10:51 (the Raquel case): today's 3:15 pm Mini class is
  // 4h away, so the list must open with "hoy", not Wednesday — and once the
  // age is known, the Kids rows are gone entirely.
  const block = buildContextBlock(
    ctx({
      nowCdmx: "2026-07-06T10:51",
      contact: contact({ qualification: JSON.stringify({ audience: "kid", child_age_months: 48 }) }),
      campaign: { name: "Kids septiembre", info: "clases para niños" },
    }),
  );
  assert.match(block, /programa por edad: Mini Muay Thai \(3–5 años\)/);
  const line = block.split("\n").find((l) => l.startsWith("próximos horarios"))!;
  assert.ok(line.includes("hoy a las 3:15 pm"), line);
  assert.ok(line.indexOf("hoy a las 3:15 pm") < line.indexOf("miércoles"), "soonest first: " + line);
  assert.ok(!block.includes("4:00 pm"), "no Kids row for a 4-year-old: " + block);
  assert.match(block, /el lead ya dijo: edad: 4 años/);
});

test("a kids band guessed from the campaign asks the age instead of listing Mini hours", () => {
  const block = buildContextBlock(
    ctx({
      nowCdmx: "2026-07-06T10:51",
      campaign: { name: "Kids septiembre", info: "clases para niños" },
    }),
  );
  assert.match(block, /edad aún no confirmada/);
  assert.match(block, /si el peque tiene 3–5 años su programa es Mini Muay Thai/);
  assert.ok(!block.includes("3:15 pm"), "never list another band's hours: " + block);
  // Adults never get the Mini line.
  assert.ok(!buildContextBlock(ctx()).includes("Mini Muay Thai"));
});

test("slot hints stay OUT of the cached system blocks", () => {
  assert.ok(!systemText(KB_A).includes("próximos horarios válidos"));
  assert.ok(
    !buildSystem(KB_A, "overlay").some((b) => b.text.includes("próximos horarios")),
  );
});

test("slot hints degrade to nothing when the clock can't be parsed", () => {
  const block = buildContextBlock(ctx({ nowCdmx: "garbage" }));
  assert.ok(!block.includes("próximos horarios válidos"));
  assert.ok(block.startsWith("<context>"));
});

test("context: <respuesta_tardia> only on a redriven turn", () => {
  const plain = buildContextBlock(ctx());
  assert.doesNotMatch(plain, /respuesta_tardia/);
  const late = buildContextBlock(
    ctx({ staleReply: { waitedHours: 17.4, lastInboundCdmx: "5/10/2026 22:14 (hora CDMX)" } }),
  );
  assert.match(late, /<respuesta_tardia>/);
  assert.match(late, /5\/10\/2026 22:14/);
  assert.match(late, /~17 h SIN respuesta/);
  assert.match(late, /disculpa breve/);
  assert.match(late, /NO agendes \(book_trial\)/);
  assert.match(late, /YA PASÓ/);
  assert.match(late, /<sin_respuesta>/);
  assert.match(late, /<\/respuesta_tardia>/);
});

test("context block names the renamed sáb 12:00 class (Blindaje 8), 2026-10-10", () => {
  // Saturday 2026-10-10 09:47 (the incident): the hint used to read a bare
  // "hoy a las 12:00 pm" and the model filled in "Jiu-Jitsu" from the grid.
  const block = buildContextBlock(
    ctx({ nowCdmx: "2026-10-10T09:47:00-06:00", weekday: "sábado" }),
  );
  const line = block.split("\n").find((l) => l.startsWith("próximos horarios"))!;
  assert.ok(line.includes("hoy a las 12:00 pm (Blindaje 8)"), line);
});

test("<cancelacion>: a lead who called off the trial gets an empathetic reschedule hint, once", () => {
  const plain = buildContextBlock(ctx());
  assert.ok(!plain.includes("<cancelacion>"));
  const cancel = buildContextBlock(ctx({ leadCancel: "cancel" }));
  assert.match(cancel, /<cancelacion>\nEl lead avisó que NO llegará/);
  assert.match(cancel, /no la vuelvas a confirmar/);
  assert.match(buildContextBlock(ctx({ leadCancel: "reschedule" })), /quiere cambiarla/);
  // The reminder button already carries <reschedule>: no second hint.
  const both = buildContextBlock(ctx({ leadCancel: "reschedule", reschedule: true }));
  assert.ok(both.includes("<reschedule>") && !both.includes("<cancelacion>"));
});

test("kids Jiu-Jitsu lead: the per-turn hours never offer 5 pm as the arrival (audit 2026-10)", () => {
  const block = buildContextBlock(
    ctx({
      nowCdmx: "2026-07-06T10:00:00-06:00",
      contact: contact({ qualification: JSON.stringify({ discipline: "jiu", audience: "kid", child_age_months: 96 }) }),
    }),
  );
  const soon = block.split("\n").find((l) => l.startsWith("próximos horarios"))!;
  assert.ok(soon.includes("hoy a las 4:00 pm (Muay Thai Kids + Jiu-Jitsu Kids 5:00 pm)"), soon);
  assert.ok(!/a las 5:00 pm/.test(soon), soon);
  const days = block.split("\n").find((l) => l.startsWith("todas las opciones"))!;
  assert.ok(!/(: |, )5:00 pm Jiu-Jitsu Kids/.test(days), days);
});

// ---- imminent class: the 1h buffer is for what the bot proposes, not for a lead who wants to come now (Evan, 2026-10-27) ----

function kidsCtxAt(nowCdmx: string): ConvoContext {
  return ctx({
    nowCdmx,
    contact: contact({ qualification: JSON.stringify({ discipline: "jiu", audience: "kid", child_age_months: 107 }) }),
  });
}

test("imminent class: 16:31 Monday, kids Jiu-Jitsu → the 5 pm Kids class is flagged as joinable, 4 pm (31 min in) is not", () => {
  // Claudia / Julieta, 2026-10-26: "perdón me refería a hoy!" at 16:31 was answered "ya no alcanzamos".
  const block = buildContextBlock(kidsCtxAt("2026-10-26T16:31:00-06:00"));
  const line = block.split("\n").find((l) => l.startsWith("clase inminente HOY"))!;
  assert.ok(line, block);
  assert.match(line, /5:00 pm Jiu-Jitsu Kids \(empieza en 29 min\)/, line);
  assert.ok(!/4:00 pm/.test(line), line);
  assert.match(line, /si el lead pide venir hoy\/ahorita SÍ puede llegar/);
  assert.match(line, /nunca digas "ya no alcanzamos"/);
  // The proposal list still respects the buffer: nothing for today at 5 pm.
  const soon = block.split("\n").find((l) => l.startsWith("próximos horarios"))!;
  assert.ok(!/hoy a las 5:00 pm/.test(soon), soon);
});

test("imminent class: 16:05 → both halves (4 pm started 5 min ago, 5 pm in 55 min); 15:20 → only the 4 pm arrival; 14:00 → no line", () => {
  const at1605 = buildContextBlock(kidsCtxAt("2026-10-26T16:05:00-06:00")).split("\n").find((l) => l.startsWith("clase inminente"))!;
  assert.match(at1605, /4:00 pm Muay Thai Kids \(empezó hace 5 min\)/, at1605);
  assert.match(at1605, /5:00 pm Jiu-Jitsu Kids \(empieza en 55 min\)/, at1605);
  const at1520 = buildContextBlock(kidsCtxAt("2026-10-26T15:20:00-06:00")).split("\n").find((l) => l.startsWith("clase inminente"))!;
  assert.match(at1520, /4:00 pm Muay Thai Kids \(empieza en 40 min\)/, at1520);
  assert.ok(!/5:00 pm/.test(at1520), at1520);
  const at1400 = buildContextBlock(kidsCtxAt("2026-10-26T14:00:00-06:00"));
  assert.ok(!/clase inminente/.test(at1400), at1400);
});

test("persona: the 1h buffer only governs the bot's own offers; a lead asking to come now is told yes", () => {
  assert.match(PERSONA_AND_POLICIES, /El buffer de 1 hora es SOLO para lo que TÚ propones/);
  assert.match(PERSONA_AND_POLICIES, /NUNCA digas "ya no alcanzamos"/);
});

test("<quiere_inscribirse>: a lead who asked to enrol is never pushed to a trial", () => {
  const msg = (body: string, direction: "in" | "out_bot" = "in") => ({
    wamid: body,
    phone: "5215512345678",
    direction,
    body,
    ts: 0,
    meta: null,
  });
  const wants = [msg("Hola, vi el anuncio de muay thai"), msg("¿te late el sábado?", "out_bot"), msg("Me quiero inscribir directo sin clase de prueba")];
  const block = buildContextBlock(ctx({ history: wants }));
  assert.match(block, /<quiere_inscribirse>[\s\S]*NO le ofrezcas clase de prueba[\s\S]*<\/quiere_inscribirse>/);
  // It comes after campaign_info, so a trial-first campaign can't outweigh it.
  const withCampaign = buildContextBlock(ctx({ history: wants, campaign: { name: "Muay Thai", info: "ofrece clase de prueba" } }));
  assert.ok(withCampaign.indexOf("<quiere_inscribirse>") > withCampaign.indexOf("</campaign_info>"));

  // Absent: no enrol words, a booked trial, a student, or the bot's own words.
  assert.ok(!buildContextBlock(ctx({ history: [msg("info de muay thai")] })).includes("quiere_inscribirse"));
  assert.ok(!buildContextBlock(ctx({ history: wants, recordedBooking: { ts: 0 } })).includes("quiere_inscribirse"));
  assert.ok(!buildContextBlock(ctx({ history: wants, contact: contact({ status: "student" }) })).includes("quiere_inscribirse"));
  assert.ok(!buildContextBlock(ctx({ history: [msg("¿Quieres inscribirte? quiero inscribirme", "out_bot")] })).includes("quiere_inscribirse"));
});

test("<quiere_inscribirse>: every program enrols online (kids, Mini, BFC, two people); a baby's price line closes on the sign-up, not a trial", () => {
  const msg = (body: string, direction: "in" | "out_bot" = "in") => ({ wamid: body, phone: "5215512345678", direction, body, ts: 0, meta: null });
  const history = [msg("Hola! Quiero más información"), msg("¿Qué edad tiene tu peque?", "out_bot"), msg("Queremos inscribir a nuestra bebé"), msg("De 1 año")];
  const block = buildContextBlock(ctx({ history }));
  const enrol = block.slice(block.indexOf("<quiere_inscribirse>"), block.indexOf("</quiere_inscribirse>"));
  assert.match(enrol, /Niños, teens, Mini Muay Thai y Baby Fight Club también se inscriben en línea/);
  assert.match(enrol, /personas=2/);
  // A minor is no longer a reason to hand the chat to a person, and no raw Stripe link is named.
  assert.doesNotMatch(enrol, /solo si es para un niño/);
  assert.doesNotMatch(block, /buy\.stripe\.com/);
  // BFC price line no longer says "sigue agendando" when the parent wants to enrol.
  const priced = buildContextBlock(
    ctx({ history: [...history, msg("¿Cuánto cuesta?")], campaign: { name: "Baby Fight Club", info: "" } }),
  );
  const line = priced.split("\n").find((l) => l.startsWith("precio Baby Fight Club"))!;
  assert.match(line, /cierra como dice <quiere_inscribirse>/);
  assert.doesNotMatch(line, /sigue agendando/);
  // Without enrol intent the BFC price line still books.
  const asking = buildContextBlock(ctx({ history: [msg("¿Cuánto cuesta?")], campaign: { name: "Baby Fight Club", info: "" } }));
  assert.match(asking.split("\n").find((l) => l.startsWith("precio Baby Fight Club"))!, /sigue agendando/);
});
