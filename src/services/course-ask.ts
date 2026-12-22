// A lead OUTSIDE the course campaign asks about a holiday course (2026-12-15).
//
// Deep dive Dec 1–14: a lead from a regular-classes ad asked for the
// «campamento de vacaciones» and was told, twice, "por ahora no tenemos" —
// while the Curso de Invierno was on sale. Another was told the summer course
// had ended and the option was the regular classes. The course's facts reach
// the brain only through its own campaign (the D1 campaign info and the
// <curso> block, services/course.ts); everyone else's turn knew nothing.
//
// This adds one small per-turn block for that lead (kv `course_ask_any`,
// missing = on): the live course's name, dates, ages and page — every fact
// from clients/<id>/client.mjs `courses`, nothing composed here. Prices and
// hours are NOT in it on purpose: they live on the page (and in the campaign's
// own track), and the class-grid checks only know the course's hours for a
// lead of its campaign. A lead on the course track keeps <curso> and gets
// nothing from here. No live course ⇒ no block.
// Pure. Kept apart from services/course.ts so the two can change separately.

import { CLIENT } from "../client.gen.js";
import type { CourseConfig } from "../client-config.js";
import type { ConvoContext, StoredMessage } from "../types.js";
import { cdmxIsoEpoch, courseLink, courseLive, courseTrackOfTurn, endOfCdmxDay, type CourseTurnInput } from "./course.js";

type Msg = Pick<StoredMessage, "direction" | "body">;

const norm = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const SEASON = "(?:invierno|verano|vacaciones|vacacional(?:es)?|navidad|navideñ[oa]s?|decembrin[oa]s?|pascua|semana santa)";
const KIND = "(?:cursos?|cursito|campamentos?|camp|talleres|taller|clinicas?|programa|actividades?)";

const HOLIDAY_COURSE: readonly RegExp[] = [
  new RegExp(`\\b${KIND}\\b(?: [a-zñ0-9]+){0,3}? (?:de|del|en|para|por)? ?(?:las |la |el )?${SEASON}\\b`),
  new RegExp(`\\b${SEASON} \\b${KIND}\\b`),
  /\bcampamentos?\b|\bcurso (?:vacacional|intensivo)\b|\bcursos? para (?:las )?vacaciones\b/,
  /\b(?:winter|summer|holiday|vacation|christmas|easter|spring) (?:camp|course|program|classes|break (?:camp|course|program))\b/,
];

/** Pure. The message asks about a holiday / vacation course or camp. */
export function asksHolidayCourse(body: string | null | undefined): boolean {
  const n = norm(body ?? "");
  return n !== "" && HOLIDAY_COURSE.some((re) => re.test(n));
}

/** Pure. One of the lead's messages in this chat asks about a holiday course. */
export function leadAskedHolidayCourse(history: readonly Msg[] | undefined): boolean {
  return (history ?? []).some((m) => m.direction === "in" && asksHolidayCourse(m.body));
}

/** Pure. The course a lead would be asking about now: the live one that ends soonest, or null. */
export function liveCourse(now: number, courses: readonly CourseConfig[] = CLIENT.courses ?? []): CourseConfig | null {
  const live = courses.filter((c) => courseLive(c, now));
  live.sort((a, b) => endOfCdmxDay(a.endsOn) - endOfCdmxDay(b.endsOn));
  return live[0] ?? null;
}

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** "2026-12-21" → "21 de diciembre" (no weekday: nothing here is a class slot). */
function dayMonth(date: string): string {
  const [, m, d] = date.split("-").map(Number) as [number, number, number];
  return `${d} de ${MONTHS[m - 1]}`;
}

function ageLabel(months: number): string {
  return months % 12 === 0 ? `${months / 12} años` : `${months} meses`;
}

/** Pure. The course's facts as the block states them (every one from config). */
export function courseFacts(course: CourseConfig): string[] {
  const out: string[] = [];
  const dates = course.startsOn ? `del ${dayMonth(course.startsOn)} al ${dayMonth(course.endsOn)}` : `hasta el ${dayMonth(course.endsOn)}`;
  out.push(`«${course.name}», ${dates}.`);
  const groups = course.groups.map((g) => g.label).join(", ");
  out.push(`Para niños y jóvenes desde ${ageLabel(course.minAgeMonths)}${groups ? ` (grupos: ${groups})` : ""}.`);
  const link = courseLink(course, "bot");
  if (link) out.push(`Página con fotos, fechas, horarios, lo que incluye y precios: ${link}`);
  return out;
}

export type CourseAskCtx = Pick<ConvoContext, "history" | "nowCdmx" | "contact"> &
  Partial<Pick<ConvoContext, "bookingQuality">> &
  Omit<CourseTurnInput, "contact" | "history" | "nowCdmx">;

/**
 * Pure. The <curso_vigente> block for a lead who is not on the course track
 * and asked about a holiday course while one is live; [] otherwise.
 */
export function courseAskLines(ctx: CourseAskCtx, courses: readonly CourseConfig[] = CLIENT.courses ?? []): string[] {
  if (ctx.bookingQuality?.courseAsk !== true) return [];
  if (!leadAskedHolidayCourse(ctx.history)) return [];
  const now = cdmxIsoEpoch(ctx.nowCdmx);
  if (now === null) return [];
  const course = liveCourse(now, courses);
  if (!course) return [];
  if (courseTrackOfTurn(ctx as CourseTurnInput)) return []; // <curso> already carries it
  const started = course.startsOn ? now > endOfCdmxDay(course.startsOn) : false;
  return [
    "<curso_vigente>",
    `El lead preguntó por un curso o campamento de vacaciones. SÍ tenemos uno ${started ? "en curso" : "abierto a inscripción"}: ${courseFacts(course).join(" ")}`,
    "- NUNCA digas que no hay curso o campamento de vacaciones, ni que ya terminó. Si preguntó por otra temporada (por ejemplo «curso de verano»), dile cuál es el que tenemos ahora.",
    "- Contesta con esos datos y manda la página. Los horarios y los precios del curso están en la página: no los cites de memoria ni los inventes, y no los mezcles con los horarios de las clases regulares.",
    "- Pregunta la edad del niño o niña si no la sabes. Menor de la edad mínima: dilo claro y ofrece lo que sí hay para su edad.",
    "- Si quiere inscribirse o tiene una duda que la página no resuelve, pásalo con una persona (escalate_to_human).",
    "</curso_vigente>",
  ];
}
