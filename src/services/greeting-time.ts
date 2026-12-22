// A time-of-day greeting is true when it is WRITTEN, not when it is sent
// (2026-12-15).
//
// A draft written at 23:18 opened with «¡Buenas noches!»; a person approved it
// as-is at 07:15 the next morning and that is what the lead read. The text was
// right when the brain wrote it — the wait made it wrong. So the fix is at send
// time: an approved draft's OPENING greeting is rewritten to the hour it
// actually goes out, in Mexico City time. Only an opening greeting that is
// clearly off is touched; a goodbye ("¡Buenas noches, descansa!" at the end)
// and anything a person typed in an edit are left alone.
// Pure.

import { cdmxParts } from "../cron/time.js";

type Part = "morning" | "afternoon" | "night";

/** The greeting that fits a CDMX hour. */
export function dayPart(hour: number): Part {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 19) return "afternoon";
  return "night";
}

/** Hours (CDMX) at which each greeting still reads fine — wider than dayPart on purpose. */
function fits(part: Part, hour: number): boolean {
  if (part === "morning") return hour >= 4 && hour < 13;
  if (part === "afternoon") return hour >= 11 && hour < 20;
  return hour >= 18 || hour < 5;
}

const ES: Record<Part, string> = { morning: "buenos días", afternoon: "buenas tardes", night: "buenas noches" };
const EN: Record<Part, string> = { morning: "good morning", afternoon: "good afternoon", night: "good evening" };

// The greeting must OPEN the text (optionally after "Hola" / "Hola Ana,").
const OPENING_RE =
  /^(\s*(?:¡?\s*(?:hola|hi|hello|hey)\b[^.!?\n]{0,30}?[,!.]?\s*)?[¡]?\s*)(buenos\s+d[ií]as|buen\s+d[ií]a|buenas\s+tardes|buenas\s+noches|good\s+morning|good\s+afternoon|good\s+evening)/i;

function partOf(greeting: string): { part: Part; en: boolean } {
  const g = greeting.toLowerCase().replace(/\s+/g, " ");
  if (g.startsWith("good")) return { part: g.endsWith("morning") ? "morning" : g.endsWith("afternoon") ? "afternoon" : "night", en: true };
  return { part: /d[ií]as?$/.test(g) ? "morning" : g.endsWith("tardes") ? "afternoon" : "night", en: false };
}

/**
 * Pure. `text` with its opening time-of-day greeting matched to `now` (epoch
 * seconds, read in Mexico City time). Unchanged when there is no opening
 * greeting or it still fits the hour.
 */
export function greetingForNow(text: string, now: number): string {
  const m = OPENING_RE.exec(text);
  if (!m) return text;
  const hour = cdmxParts(now).hour;
  const { part, en } = partOf(m[2]!);
  if (fits(part, hour)) return text;
  const next = (en ? EN : ES)[dayPart(hour)];
  const first = m[2]![0]!;
  const cased = first === first.toUpperCase() ? next[0]!.toUpperCase() + next.slice(1) : next;
  return text.slice(0, m[1]!.length) + cased + text.slice(m[0].length);
}
