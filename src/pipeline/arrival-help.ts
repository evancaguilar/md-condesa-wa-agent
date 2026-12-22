// Arrival help: a lead at the door on the day of their trial gets the
// directions at once (2026-12-15).
//
// Deep dive Dec 1–14: «¿El acceso es por el restaurante?» and «¿Es la puerta
// blanca o negra?» arrived while a person on the team held the chat (a staff
// message that morning pauses the bot for hours), and «Está cerrado, ¿me
// podrían abrir?» at night waited until the next morning. Those leads were at
// the door, and nobody answered.
//
// The gate (inbound.ts step 4b, kv `arrival_help`, missing = on) sits AFTER
// the student gate and BEFORE the human-override pause, so it answers even
// when a person holds the chat or a draft waits for approval. It is narrow on
// purpose:
//  - text messages from a lead only;
//  - the message is an arrival or access question (isArrivalQuestion);
//  - the lead has a trial TODAY (CDMX) that has not ended;
//  - at most once per ARRIVAL_COOLDOWN_SECONDS per phone.
// It sends one fixed text (clients/<id>/client.mjs `copy.arrivalHelp*`, filled
// from the same `arrival*` keys the booking confirmation uses — facts copied
// from the site, nothing composed here), posts a task note so someone goes to
// the door, and ends the turn: no brain, no approval. Anything else falls
// through to the gates below, untouched.
// Pure; the kv/D1 reads live in inbound.ts.

import type { ClientCopy } from "../client-config.js";
import { cdmxDateStr, cdmxParts, cdmxToEpoch } from "../cron/time.js";

export const ARRIVAL_COOLDOWN_SECONDS = 20 * 60;
/** A class that started more than this long ago is over. */
export const ARRIVAL_AFTER_START_SECONDS = 2 * 3600;
/** Longer messages are about something else. */
const MAX_LEN = 220;

export function arrivalHelpKey(phone: string): string {
  return `arrival_help:${phone}`;
}

const norm = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const PLACE = "(?:entrada|puerta|lugar|local|academia|gimnasio|gym|estudio|numero|edificio)";

/** Arrival and access only — where the door is, how to get in, "I'm outside", "it's closed". */
const ARRIVAL: readonly RegExp[] = [
  // I'm here / outside
  /\bya (?:llegue|llegamos)\b/,
  /\b(?:estoy|estamos|ando|andamos) (?:aqui|aca|afuera|abajo|en la (?:puerta|entrada|esquina)|en el (?:edificio|lugar))\b/,
  // closed / let me in
  /\besta (?:todo )?cerrad[oa]\b|\b(?:la puerta|el local|la entrada) (?:esta )?cerrad[oa]\b/,
  /\b(?:me|nos) (?:abren|abres|pueden abrir|podrian abrir|puedes abrir|podrias abrir)\b|\bquien (?:me|nos) abre\b/,
  /\bno (?:me |nos )?(?:abren|abre nadie|contestan el timbre)\b|\bno hay nadie\b|\btimbre\b|\binterfon\b/,
  // which way in
  /\bpor donde (?:entro|entramos|se entra|es|subo|subimos|paso|pasamos|llego|accedo|es la entrada)\b/,
  /\b(?:donde|cual) (?:es|esta|queda) (?:la|su) (?:entrada|puerta)\b/,
  /\b(?:que|cual) puerta\b|\bpuerta (?:blanca|negra|gris|azul|roja|verde|cafe|de (?:metal|vidrio|madera|cristal))\b/,
  /\b(?:el |la )?(?:acceso|entrada) es por\b|\bse entra por\b/,
  /\b(?:es|entro|entramos|subo|subimos|paso) por (?:el|la|las|los|un|una) (?:restaurante|panaderia|cafe|cafeteria|escaleras?|elevador|local|tienda|negocio|estacionamiento)\b/,
  /\bcomo (?:entro|entramos|subo|subimos|le hago para (?:entrar|subir))\b/,
  /\ben que piso\b|\bes (?:en el|el) (?:primer|segundo) piso\b/,
  new RegExp(`\\bno (?:encuentro|encontramos|veo|vemos|doy con|damos con|ubico|ubicamos) (?:la |el |su )?${PLACE}\\b`),
  /\bno (?:se|sabemos) (?:por donde|como) (?:entrar|subir|llegar|acceder)\b|\b(?:estoy|estamos|ando) perdid[oa]s?\b/,
  // address on the day
  /\b(?:cual es|me (?:pasas|mandas|compartes|das)|pasame|mandame|comparteme) (?:la|su|tu) (?:direccion|ubicacion)\b/,
  /\bdonde (?:estan|es|queda|se ubican)\b|\bcomo llego\b/,
  // English
  /\b(?:im|i am|were|we are) (?:here|outside|downstairs|at the (?:door|entrance))\b/,
  /\bwhere(?:s| is) the (?:entrance|door)\b|\bwhich door\b|\bhow do (?:i|we) get in\b/,
  /\b(?:its|it is|the door is|door is) (?:closed|locked)\b|\bcant find (?:the|it|you)\b|\bwhats the address\b/,
];

/** Pure. An arrival or access question / statement, and nothing else. */
export function isArrivalQuestion(body: string | null | undefined): boolean {
  const text = (body ?? "").trim();
  if (!text || text.length > MAX_LEN) return false;
  const n = norm(text);
  return n !== "" && ARRIVAL.some((re) => re.test(n));
}

// ---- does this lead have a trial today? -------------------------------------

export interface TrialRow {
  kind: string;
  note: string | null;
  due_at: number;
}

export interface TrialToday {
  /** Epoch seconds of the class start, when known. */
  start: number | null;
}

const NOTE_TRIAL_RE = /(?:^|;)trial:(\d+)/;

/**
 * Pure. The lead's trial of TODAY (CDMX) that has not ended, or null.
 *  - `rows`: the phone's live pre-class rows (scheduled / sent); the row note
 *    carries the class start ("trial:<epoch>"), and a `same_day` row due today
 *    means "today" even without it;
 *  - `marker`: the booking the bot recorded (kv booking_recorded), as a second
 *    source when the rows say nothing;
 *  - `cancelled(epoch)`: the lead called that class off.
 */
export function trialToday(
  rows: readonly TrialRow[],
  marker: { trialDate?: string; trialTime?: string } | null,
  now: number,
  cancelled: (trialEpoch: number) => boolean = () => false,
): TrialToday | null {
  const today = cdmxDateStr(now);
  const live = (start: number): boolean =>
    cdmxDateStr(start) === today && now <= start + ARRIVAL_AFTER_START_SECONDS && !cancelled(start);

  const starts = [
    ...new Set(
      rows
        .map((r) => NOTE_TRIAL_RE.exec(r.note ?? "")?.[1])
        .filter((t): t is string => !!t)
        .map(Number),
    ),
  ].sort((a, b) => a - b);
  const hit = starts.find(live);
  if (hit !== undefined) return { start: hit };
  // Rows that name a class, none of them today's: trust them over the rest.
  if (starts.length > 0) return null;

  if (marker?.trialDate === today) {
    const m = /^(\d{1,2}):(\d{2})/.exec(marker.trialTime ?? "");
    if (!m) return { start: null };
    const p = cdmxParts(now);
    const start = cdmxToEpoch(p.year, p.month, p.day, Number(m[1]), Number(m[2]));
    return live(start) ? { start } : null;
  }
  if (rows.some((r) => r.kind === "same_day" && cdmxDateStr(r.due_at) === today)) return { start: null };
  return null;
}

// ---- the fixed text + the task note -----------------------------------------

type ArrivalCopy = Pick<
  ClientCopy,
  | "arrivalHelpEs"
  | "arrivalHelpEn"
  | "arrivalWhereEs"
  | "arrivalWhereEn"
  | "arrivalHowEs"
  | "arrivalHowEn"
  | "arrivalDoorEs"
  | "arrivalDoorEn"
  | "arrivalMapUrl"
>;

const sentence = (s: string): string => (s && !/[.!?]$/.test(s) ? `${s}.` : s);

/**
 * Pure. The pre-approved arrival text in the lead's language, or null when the
 * client has not written one (then the gate does nothing). {donde} = address,
 * {como} = how to get up + the owner's door hint (empty until he writes it),
 * {mapa} = the maps link.
 */
export function arrivalHelpText(copy: ArrivalCopy, lang: string): string | null {
  const en = lang === "en";
  const tpl = ((en ? copy.arrivalHelpEn : "") || copy.arrivalHelpEs || "").trim();
  const where = ((en ? copy.arrivalWhereEn : "") || copy.arrivalWhereEs || "").trim();
  if (!tpl || !where) return null;
  const how = ((en ? copy.arrivalHowEn : "") || copy.arrivalHowEs || "").trim();
  const door = ((en ? copy.arrivalDoorEn : "") || copy.arrivalDoorEs || "").trim();
  const como = [how, door].filter(Boolean).map(sentence).join(" ");
  return tpl
    .replace(/\{donde\}/g, where)
    .replace(/\{como\}/g, como)
    .replace(/\{mapa\}/g, (copy.arrivalMapUrl ?? "").trim())
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ Mapa: *(?=\n|$)| Map: *(?=\n|$)/g, "")
    .trim();
}

/** "7:00 pm" in CDMX. */
function hora(epoch: number): string {
  const p = cdmxParts(epoch);
  const h = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h}:${String(p.minute).padStart(2, "0")} ${p.hour < 12 ? "am" : "pm"}`;
}

/** Pure. The #wa-leads task: someone goes to the door. */
export function arrivalTaskNote(opts: { who: string; body: string; start: number | null; held: boolean }): string {
  const quote = opts.body.length > 200 ? `${opts.body.slice(0, 200)}…` : opts.body;
  const when = opts.start !== null ? ` (clase de prueba hoy ${hora(opts.start)})` : " (clase de prueba hoy)";
  return (
    `<!here> 🚪 ${opts.who} está llegando y pregunta cómo entrar${when}: «${quote}»\n` +
    `Ya le mandé la dirección y cómo subir. *Que alguien salga a recibirl@ o le conteste ahora.*` +
    (opts.held ? " _(El chat sigue en pausa para la IA.)_" : "")
  );
}
