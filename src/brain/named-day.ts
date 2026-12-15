// A bare "sí" after the lead named a day books THAT day (2026-12-03). Pure.
//
// Lead: "viernes". Bot: "El viernes tenemos MMA a las 9 am… ¿Te apunto ahí? Y
// si quieres venir antes, mañana miércoles o el jueves también hay MMA a las
// 9 am". Lead: "si", then "Puedes anotarme". The bot booked WEDNESDAY.
// stated-date.leadRequestedDate did not help: a bare weekday is a weak
// reference (only "viernes 5" pins a date), and our own message named three
// days, so "the offer they accepted" was ambiguous.
//
// Rule: walk back from the newest message. The lead's trailing messages must be
// acknowledgements only ("sí", "va", "anótame", "puedes anotarme"); the first
// lead message before them that names a day is the day they asked for. When
// the booking's date is not that day, book_trial is refused once (claude.ts
// handleBookTrial, same "insisted" rule as the other date refusals).
// Not refused: the lead names no day, names the booked day ("sí, el
// miércoles", "mejor el miércoles"), or our message in between never offered
// their day / said it has no class ("El viernes no hay MMA; ¿te late el
// jueves?" + "sí" is a yes to Thursday).

import { findDateRefs, normDate, weekdayOfYmd, WEEKDAY_NAMES_ES, type DateRef } from "./stated-date.js";

/** Messages shape the pipeline stores (subset). `ts` = epoch seconds. */
export interface NamedDayMessage {
  direction: string;
  body: string;
  ts?: number;
}

export interface LeadNamedDay {
  /** The lead's message that named the day. */
  text: string;
  /** Weekdays named loosely (bare weekday / hoy / mañana), 0=Mon. */
  weekdays: number[];
  /** Exact dates named ("viernes 5", "el 12"). */
  ymds: string[];
  /** The lead's acknowledgements after it, oldest first. */
  acks: string[];
}

const ACK_WORDS = new Set(
  (
    "si sii siii sip simon ok oki okay okey va vale dale sale claro perfecto perfect listo bien bueno de acuerdo me late " +
    "porfa por favor porfavor plis please gracias ahi ahí esa ese eso entonces anotame apuntame agendame reservame " +
    "anotar anotarme apuntarme agendarme reservarme registrame registrarme puedes podrias puede podria " +
    "yes sure andale orale venga genial excelente super ya y a en la el lo hazlo hagamoslo confirmo confirmado " +
    "quiero voy ir asisto ahi nos vemos estoy porfis muchas mil"
  ).split(/\s+/),
);

/** Pure. A short message made only of acknowledgement words ("Sí 👍", "Puedes anotarme"). */
export function isAcknowledgement(body: string): boolean {
  const words = normDate(body)
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return /[👍👌🙌✅🙏]/u.test(body);
  return words.length <= 8 && words.every((w) => ACK_WORDS.has(w));
}

/** The CDMX calendar day a message was written (Mexico City is UTC−6 all year since 2022). */
function messageYmd(m: NamedDayMessage, todayYmd: string): string {
  if (typeof m.ts !== "number" || !Number.isFinite(m.ts) || m.ts <= 0) return todayYmd;
  return new Date(m.ts * 1000 - 6 * 3600_000).toISOString().slice(0, 10);
}

const STRONG = new Set<DateRef["kind"]>(["dom", "day_month", "next_week", "after_next"]);

function dayRefs(body: string, ymd: string): DateRef[] {
  return findDateRefs(body, ymd).filter((r) => r.kind !== "week");
}

/** Our message says the lead's day has no class ("el viernes no hay…", "no hay … el viernes"). */
function deniesDay(body: string, wd: number): boolean {
  const day = normDate(WEEKDAY_NAMES_ES[wd]!);
  const t = normDate(body);
  return (
    new RegExp(`\\b${day}s?\\s+no\\s+(?:hay|tenemos|damos|abrimos)\\b`).test(t) ||
    new RegExp(`\\bno\\s+(?:hay|tenemos|damos|abrimos)\\b[^.!?\\n]{0,40}\\b${day}s?\\b`).test(t)
  );
}

/**
 * Pure. The day the lead last named, when every lead message after it is an
 * acknowledgement, else null. Looks back at most 4 lead messages and 2 of ours.
 */
export function leadNamedDayBeforeAck(history: readonly NamedDayMessage[], todayYmd: string): LeadNamedDay | null {
  const acks: string[] = [];
  const ours: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.direction !== "in") {
      ours.unshift(m.body ?? "");
      if (ours.length > 2) return null;
      continue;
    }
    const refs = dayRefs(m.body ?? "", messageYmd(m, todayYmd));
    if (refs.length > 0) {
      if (acks.length === 0 && ours.length > 0) return null; // our message is the newest: nothing to book on
      const weekdays = [...new Set(refs.filter((r) => !STRONG.has(r.kind)).map((r) => r.statedWeekday ?? weekdayOfYmd(r.ymd)))];
      const ymds = [...new Set(refs.filter((r) => STRONG.has(r.kind)).map((r) => r.ymd))];
      // Our messages in between must have offered that day, and not denied it.
      if (ours.length > 0 && weekdays.length > 0 && ymds.length === 0) {
        const offered = weekdays.some((wd) =>
          ours.some((o) => dayRefs(o, todayYmd).some((r) => (r.statedWeekday ?? weekdayOfYmd(r.ymd)) === wd) && !deniesDay(o, wd)),
        );
        if (!offered) return null;
      }
      return { text: m.body ?? "", weekdays, ymds, acks };
    }
    if (!isAcknowledgement(m.body ?? "")) return null;
    acks.unshift(m.body ?? "");
    if (acks.length > 4) return null;
  }
  return null;
}

/**
 * Pure. Why book_trial must not book `trialDate` (the lead asked for another
 * day and only said "sí" after), or null.
 */
export function namedDayBookingError(
  history: readonly NamedDayMessage[],
  todayYmd: string,
  trialDate: string,
): string | null {
  const wd = weekdayOfYmd(trialDate);
  if (wd < 0) return null;
  const named = leadNamedDayBeforeAck(history, todayYmd);
  if (!named) return null;
  if (named.ymds.includes(trialDate) || named.weekdays.includes(wd)) return null;
  const asked = [
    ...named.weekdays.map((d) => WEEKDAY_NAMES_ES[d]!),
    ...named.ymds,
  ].join(" / ");
  const said = named.acks.length ? `, and after that only acknowledged (${named.acks.map((a) => `«${a.trim().slice(0, 40)}»`).join(", ")})` : "";
  return `the lead asked for ${asked} («${named.text.trim().slice(0, 60)}»)${said}, but trial_date ${trialDate} is a ${WEEKDAY_NAMES_ES[wd]}. Their yes is to ${asked}: book that day, or ask which day they want (one short line), and end with send_reply.`;
}
