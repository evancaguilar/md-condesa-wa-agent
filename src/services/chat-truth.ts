// What the system believes about a lead must follow the chat (2026-12-01).
//
// The stored qualification (audience, program, child age, discipline, declined
// days) feeds follow-ups, reminders, no-show copy and the brain's own context.
// It went stale with no way to correct it: a lead on the Baby Fight Club ad who
// said "mi interés es para el de adultos" got two follow-ups asking her baby's
// age; a lead who once said Thursday did not work was told "El jueves ya quedó
// descartado" when he asked about Thursday. This module holds the pure rules
// that correct it, plus the three kill switches of the package.
//
// Pure except loadChatTruthSwitches (one kv read, three primary-key rows).

import type { ChatTruthSwitches, Contact, Qualification, QualUpdate, StoredMessage } from "../types.js";
import { saysAdult } from "../brain/prompt.js";
import { adultInText } from "../cron/nudge-context.js";
import { setQualification } from "../db/queries.js";
import { childAgeMonthsFromText } from "./age-band.js";
import { mergeQualUpdate, programSignalFromText } from "./program-signal.js";

// ---- kill switches -----------------------------------------------------------

/** kv keys; missing = ON, "0" = off. */
export const CHAT_TRUTH_KEYS = {
  profile: "profile_follows_chat",
  priceReask: "price_reask_line",
  movedBooking: "moved_booking_retry",
} as const;

export const CHAT_TRUTH_ALL_ON: ChatTruthSwitches = { profile: true, priceReask: true, movedBooking: true };

/** Pure. kv rows → switches (a key set to "0" is off; anything else / missing is on). */
export function chatTruthFromRows(rows: readonly { key: string; value: string | null }[]): ChatTruthSwitches {
  const off = (k: string) => rows.some((r) => r.key === k && (r.value ?? "").trim() === "0");
  return {
    profile: !off(CHAT_TRUTH_KEYS.profile),
    priceReask: !off(CHAT_TRUTH_KEYS.priceReask),
    movedBooking: !off(CHAT_TRUTH_KEYS.movedBooking),
  };
}

/** ONE query, three primary-key rows. A failed read means "on" (fail soft). */
export async function loadChatTruthSwitches(db: D1Database): Promise<ChatTruthSwitches> {
  try {
    const { results } = await db
      .prepare(`SELECT key, value FROM kv WHERE key IN (?1, ?2, ?3)`)
      .bind(CHAT_TRUTH_KEYS.profile, CHAT_TRUTH_KEYS.priceReask, CHAT_TRUTH_KEYS.movedBooking)
      .all<{ key: string; value: string | null }>();
    return chatTruthFromRows(results ?? []);
  } catch (err) {
    console.warn("[chat-truth] switch read failed", err);
    return CHAT_TRUTH_ALL_ON;
  }
}

// ---- the lead's latest words ----------------------------------------------

/** Pure. The lead's trailing run of messages (after our last outbound), oldest first. */
export function leadRunBodies(history: readonly Pick<StoredMessage, "direction" | "body">[] | undefined): string[] {
  const out: string[] = [];
  const h = history ?? [];
  for (let i = h.length - 1; i >= 0 && h[i]!.direction === "in"; i--) out.unshift(h[i]!.body ?? "");
  return out;
}

function parseQual(json: string | null): Qualification {
  if (!json) return {};
  try {
    const v = JSON.parse(json) as Qualification;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function norm(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

// ---- 1. adult backstop -------------------------------------------------------

/** Someone other than the writer, or a child, is in the message. */
const CHILD_MENTION_RE =
  /\b(?:hij[oa]s?|nin[oa]s?|peques?|pequen[oa]s?|bebes?|bebit[oa]s?|nen[ea]s?|sobrin[oa]s?|niet[oa]s?|chamac[oa]s?|chiquit[oa]s?|kids?|infantil|mini|baby|bfc|adolescentes?|teens?)\b/;
/** Both of them ("yo también", "los dos", "con mi esposa"): never flip. */
const BOTH_RE = /\btambien\b|\bambos\b|\blos dos\b|\blas dos\b|\by yo\b|\bjunto con\b|\bcon mi\b|\bfamilia\b/;
/** "no es para mí", "no son para adultos". */
const NEGATED_ADULT_RE = /\bno\s+(?:es|son|seria|sera)?\s*(?:para\s+)?(?:mi|adult)/;
/** Years the writer spent doing something ("hace 20 años", "llevo 20 años"): not an age. */
const PAST_YEARS_RE = /\b(?:hace|llevo|llevamos|desde hace|durante|por|tenia|entrene)\s+(?:mas de\s+|como\s+|unos\s+|casi\s+)?\d{1,2}\s*a[ñn]os\b/g;

/**
 * Pure. Do the lead's latest messages say, unambiguously, that the class is for
 * an ADULT? Yes for "es para mí", "para adultos", "el de adultos", "tengo 20
 * años". No as soon as a child, a second person or a negation is in the same
 * run ("yo también quiero entrenar", "para mi hijo y para mí", "no es para mí"):
 * the child facts stay and nothing is cleared.
 */
export function leadSaysAdult(bodies: readonly string[]): boolean {
  if (bodies.length === 0) return false;
  const adult = bodies.some((b) => adultInText(b) || saysAdult(b.toLowerCase().replace(PAST_YEARS_RE, " ")));
  if (!adult) return false;
  const all = norm(bodies.join("\n"));
  if (CHILD_MENTION_RE.test(all) || BOTH_RE.test(all) || NEGATED_ADULT_RE.test(all)) return false;
  if (bodies.some((b) => programSignalFromText(b) !== null || childAgeMonthsFromText(b) !== null)) return false;
  return true;
}

/**
 * Pure. The qualification update to merge after a reply: the model's own
 * fields, plus the deterministic adult backstop when the model said nothing
 * about who the class is for nor about a child this turn. `enabled` false
 * (kv switch off) drops class_for and the backstop — today's behaviour.
 */
export function profileUpdateForTurn(
  u: QualUpdate | undefined,
  leadBodies: readonly string[],
  enabled: boolean,
): QualUpdate | undefined {
  if (!enabled) {
    if (!u?.audience) return u;
    const { audience: _drop, ...rest } = u;
    return Object.keys(rest).length ? rest : undefined;
  }
  if (u?.audience) return u;
  if (u && (typeof u.child_age_months === "number" || u.child_name)) return u;
  if (leadSaysAdult(leadBodies)) return { ...(u ?? {}), audience: "adult" };
  return u;
}

/**
 * Pure. The contact as THIS turn will leave it: the reply's own profile fields
 * (class_for, child age…) and the lead's unambiguous adult words, applied to
 * the stored qualification exactly as routeResult will persist them. The
 * schedule guards judge a reply against this instead of the stale stored
 * profile — on the very turn the profile flips (adult on a Baby Fight Club ad;
 * "es para mi hijo de 8" on an adult profile) a correct reply was being
 * demoted to a ⚠️ draft because its hours "do not exist" for the old band.
 */
export function contactForThisTurn<C extends Pick<Contact, "qualification">>(
  contact: C,
  update: QualUpdate | undefined,
  history: readonly Pick<StoredMessage, "direction" | "body">[] | undefined,
  enabled = true,
): C {
  const u = profileUpdateForTurn(update, leadRunBodies(history), enabled);
  if (!u) return contact;
  let current: Qualification = {};
  try {
    const parsed: unknown = contact.qualification ? JSON.parse(contact.qualification) : {};
    if (parsed && typeof parsed === "object") current = parsed as Qualification;
  } catch {
    /* unreadable stored profile: start from empty */
  }
  const merged = mergeQualUpdate(current, u);
  return merged ? { ...contact, qualification: JSON.stringify(merged) } : contact;
}

// ---- 2. a declined day the lead now asks about -------------------------------

const DAY_RES: readonly [string, RegExp][] = [
  ["lun", /\blunes\b/],
  ["mar", /\bmartes\b/],
  ["mie", /\bmiercoles\b/],
  ["jue", /\bjueves\b/],
  ["vie", /\bviernes\b/],
  ["sab", /\bsabados?\b/],
  ["dom", /\bdomingos?\b/],
];
const WEEKDAYS = ["lun", "mar", "mie", "jue", "vie"];
/** A clause that turns the day down ("el jueves no", "tampoco el jueves"). */
const NEG_RE = /\b(?:no|tampoco|nunca|imposible|ni|jamas)\b/;

/**
 * Pure. The weekday keys the lead asks about or proposes in these messages
 * ("¿El día jueves qué hay?", "¿y el jueves?", "puedo el jueves", "¿entre
 * semana?"). A clause that declines the day ("el jueves no puedo", "tampoco
 * el jueves") does not count; "no hay" (asking availability) is not a decline.
 */
export function daysLeadAsksAbout(bodies: readonly string[]): string[] {
  const out: string[] = [];
  for (const body of bodies) {
    const clauses = norm(body).split(/[.;:!?¿¡,\n]|\bpero\b|\by\b(?=\s+(?:el|la|los|las)\b)/);
    for (const raw of clauses) {
      const c = raw.replace(/\bno\s+hay\b/g, " hay ");
      const days: string[] = [];
      for (const [k, re] of DAY_RES) if (re.test(c)) days.push(k);
      if (/\bentre\s+semana\b/.test(c)) days.push(...WEEKDAYS);
      if (/\bfines?\s+de\s+semana\b/.test(c)) days.push("sab", "dom");
      if (days.length === 0 || NEG_RE.test(c)) continue;
      for (const d of days) if (!out.includes(d)) out.push(d);
    }
  }
  return out;
}

/**
 * Pure. The stored qualification with every declined day the lead now asks
 * about removed, or null when nothing changes. A day the lead turned down
 * once is not a standing veto once they bring it up themselves.
 */
export function reviveAskedDays(q: Qualification, leadBodies: readonly string[]): Qualification | null {
  const declined = q.declined_days ?? [];
  if (declined.length === 0) return null;
  const asked = daysLeadAsksAbout(leadBodies);
  const keep = declined.filter((d) => !asked.includes(d));
  if (keep.length === declined.length) return null;
  const next: Qualification = { ...q };
  if (keep.length) next.declined_days = keep;
  else delete next.declined_days;
  return next;
}

/**
 * Before the turn's context is built: drop the declined days the lead's latest
 * messages ask about, persist it, and return the contact as the brain should
 * see it. Fail-soft: any error returns the contact unchanged. One UPDATE, and
 * only when a day actually comes back.
 */
export async function reviveAskedDaysFor<C extends Pick<Contact, "phone" | "qualification">>(
  db: D1Database,
  contact: C,
  history: readonly Pick<StoredMessage, "direction" | "body">[],
): Promise<C> {
  try {
    const next = reviveAskedDays(parseQual(contact.qualification), leadRunBodies(history));
    if (!next) return contact;
    const q = JSON.stringify(next);
    await setQualification(db, contact.phone, q);
    return { ...contact, qualification: q };
  } catch (err) {
    console.warn("[chat-truth] declined-day revival failed", contact.phone, err);
    return contact;
  }
}
