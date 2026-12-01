// Overlay section meta (2026-12-01): an optional END DATE and an optional
// PROMO AUDIENCE per kb_sections row, kept without a schema change in ONE kv
// JSON map (`kb_section_meta`, keyed by section id). Pure module — the D1 side
// lives in ./kb-meta.ts.
//
// Why: a Black Friday note lived in the overlay as prose ("$999 ONLY for people
// who already came to a trial…"), the model broke it both ways on the same day,
// and it stayed switched on the morning after the promo ended. Older notes rot
// silently (one from 9 Oct still announced a launch long past). Now:
//   - `endsOn` (YYYY-MM-DD, Mexico City): the note applies THROUGH the end of
//     that day. The overlay loader skips it from 00:00 the next day, and the
//     cron sweep switches it off (enabled = 0 + a revision + one owner note).
//   - `promo`: who the promo is for, from a closed list. Code decides per lead
//     whether it applies (services/promo-eligibility.ts) — the section text is
//     never varied per lead (it is a cached system block shared by all leads).

import { cdmxDateStr, DAY } from "../cron/time.js";
import type { KbSection } from "../types.js";

/** kv key of the meta map. */
export const KB_META_KEY = "kb_section_meta";

/** Who a promo section is for (closed list). */
export const PROMO_AUDIENCES = ["all", "attended", "new", "team"] as const;
export type PromoAudience = (typeof PROMO_AUDIENCES)[number];

/** Panel labels (es-MX) — the same strings the admin select shows. */
export const PROMO_AUDIENCE_LABEL: Record<PromoAudience, string> = {
  all: "para todos",
  attended: "vino a su prueba y no se inscribió",
  new: "aún no ha venido",
  team: "la maneja el equipo",
};

export interface SectionMeta {
  /** Last day the note applies, YYYY-MM-DD in Mexico City. */
  endsOn?: string;
  /** Present ⇒ the section is a promo for this audience. */
  promo?: PromoAudience;
  /** Epoch s when the expiry sweep switched the section off (idempotence mark). */
  swept?: number;
}

export type MetaMap = Record<string, SectionMeta>;

/** An enabled section not edited for this long gets a quiet «revisar» badge. */
export const STALE_AFTER_SECONDS = 45 * DAY;

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Pure. A real calendar date in YYYY-MM-DD form. */
export function isValidYmd(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = YMD_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function isPromoAudience(s: unknown): s is PromoAudience {
  return typeof s === "string" && (PROMO_AUDIENCES as readonly string[]).includes(s);
}

/** Pure. Garbage-tolerant parse of the kv map (bad entries dropped, never throws). */
export function parseMetaMap(raw: string | null | undefined): MetaMap {
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: MetaMap = {};
  for (const [id, e] of Object.entries(v as Record<string, unknown>)) {
    if (!/^\d+$/.test(id) || !e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    const m: SectionMeta = {};
    if (isValidYmd(r.endsOn)) m.endsOn = r.endsOn;
    if (isPromoAudience(r.promo)) m.promo = r.promo;
    if (typeof r.swept === "number" && Number.isFinite(r.swept)) m.swept = r.swept;
    if (m.endsOn || m.promo) out[id] = m;
  }
  return out;
}

/** Pure. Map → kv value (empty entries dropped). */
export function encodeMetaMap(map: MetaMap): string {
  const out: MetaMap = {};
  for (const [id, m] of Object.entries(map)) {
    if (!m.endsOn && !m.promo) continue;
    const e: SectionMeta = {};
    if (m.endsOn) e.endsOn = m.endsOn;
    if (m.promo) e.promo = m.promo;
    if (m.swept && m.endsOn) e.swept = m.swept;
    out[id] = e;
  }
  return JSON.stringify(out);
}

/**
 * Pure. Has a note that applies through `endsOn` (CDMX) expired at `nowSec`?
 * The note is live for the WHOLE end day: 23:59:59 CDMX on that day is still
 * live, 00:00:00 the next day is expired. No end date ⇒ never expires.
 */
export function isExpired(endsOn: string | null | undefined, nowSec: number): boolean {
  if (!endsOn || !isValidYmd(endsOn)) return false;
  return cdmxDateStr(nowSec) > endsOn;
}

/** Pure. Sections the loader may put in the overlay: expired ones are dropped
 *  right away, before any sweep has switched them off. */
export function liveSections(sections: KbSection[], meta: MetaMap, nowSec: number): KbSection[] {
  return sections.filter((s) => !isExpired(meta[String(s.id)]?.endsOn, nowSec));
}

/** Pure. «revisar»: an ENABLED section with no edit for > 45 days. */
export function isStale(s: Pick<KbSection, "enabled" | "updated_at">, nowSec: number): boolean {
  return s.enabled === 1 && nowSec - s.updated_at > STALE_AFTER_SECONDS;
}

const MONTHS_ES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/** Pure. "2026-11-30" → "30 nov". */
export function shortDateEs(ymd: string): string {
  const m = YMD_RE.exec(ymd);
  if (!m) return ymd;
  return `${Number(m[3])} ${MONTHS_ES[Number(m[2]) - 1] ?? ""}`.trim();
}

/** Pure. The list label: "vence 30 nov" / "venció 30 nov" / null. */
export function expiryLabel(endsOn: string | null | undefined, nowSec: number): string | null {
  if (!endsOn || !isValidYmd(endsOn)) return null;
  return `${isExpired(endsOn, nowSec) ? "venció" : "vence"} ${shortDateEs(endsOn)}`;
}

/** A section as the panel sees it: the row + its meta + computed badges. */
export type DecoratedSection = KbSection & {
  endsOn: string | null;
  promo: PromoAudience | null;
  expired: boolean;
  /** "vence 30 nov" / "venció 30 nov" / null */
  expiryLabel: string | null;
  /** «revisar»: enabled and not edited for > 45 days. */
  stale: boolean;
};

/** Pure. GET /admin/api/kb section list with meta + badges. */
export function decorateSections(sections: KbSection[], meta: MetaMap, nowSec: number): DecoratedSection[] {
  return sections.map((s) => {
    const m = meta[String(s.id)];
    return {
      ...s,
      endsOn: m?.endsOn ?? null,
      promo: m?.promo ?? null,
      expired: isExpired(m?.endsOn, nowSec),
      expiryLabel: expiryLabel(m?.endsOn, nowSec),
      stale: isStale(s, nowSec),
    };
  });
}

// ---- API input validation ---------------------------------------------------

export type MetaInputError = "bad_ends_on" | "ends_on_past" | "bad_promo";

/**
 * Pure. Validates the meta fields of a section create/update body.
 *  - `endsOn`: undefined = unchanged; null / "" = clear; else a real
 *    YYYY-MM-DD not before today (CDMX).
 *  - `promo`: undefined = unchanged; null / "" = not a promo; else one of
 *    PROMO_AUDIENCES.
 *  - `enabling`: the update switches the section ON (or it stays on with a new
 *    date). An expired effective end date then fails with `ends_on_past` so a
 *    lapsed promo cannot be revived by the toggle alone — set a new date first.
 * Returns the next meta entry (sweep mark reset when the date changes).
 */
export function applyMetaInput(
  prev: SectionMeta | undefined,
  body: { endsOn?: unknown; promo?: unknown },
  o: { nowSec: number; enabling: boolean },
): { ok: true; meta: SectionMeta } | { ok: false; error: MetaInputError } {
  const next: SectionMeta = { ...(prev ?? {}) };
  if (body.endsOn !== undefined) {
    if (body.endsOn === null || body.endsOn === "") {
      delete next.endsOn;
      delete next.swept;
    } else {
      if (!isValidYmd(body.endsOn)) return { ok: false, error: "bad_ends_on" };
      if (isExpired(body.endsOn, o.nowSec)) return { ok: false, error: "ends_on_past" };
      if (body.endsOn !== next.endsOn) delete next.swept;
      next.endsOn = body.endsOn;
    }
  }
  if (body.promo !== undefined) {
    if (body.promo === null || body.promo === "") delete next.promo;
    else if (isPromoAudience(body.promo)) next.promo = body.promo;
    else return { ok: false, error: "bad_promo" };
  }
  if (o.enabling && isExpired(next.endsOn, o.nowSec)) return { ok: false, error: "ends_on_past" };
  return { ok: true, meta: next };
}

// ---- expiry sweep plan ---------------------------------------------------------

export interface SweepPlan {
  /** Enabled + expired + not yet swept: switch off, revision, owner note. */
  disable: number[];
  /** Expired, already off, not yet marked: mark only (no note, no revision). */
  markOnly: number[];
  /** Meta for a section that no longer exists: drop. */
  drop: string[];
}

/**
 * Pure. What the sweep must do. `sections` = id → enabled for the ids the map
 * names (absent ⇒ deleted). Idempotent by construction: a swept entry is never
 * planned again.
 */
export function planExpirySweep(meta: MetaMap, sections: Map<number, { enabled: number }>, nowSec: number): SweepPlan {
  const plan: SweepPlan = { disable: [], markOnly: [], drop: [] };
  for (const [id, m] of Object.entries(meta)) {
    if (!m.endsOn || m.swept || !isExpired(m.endsOn, nowSec)) continue;
    const s = sections.get(Number(id));
    if (!s) plan.drop.push(id);
    else if (s.enabled === 1) plan.disable.push(Number(id));
    else plan.markOnly.push(Number(id));
  }
  return plan;
}

/** Pure. Does the map hold anything the sweep must look at right now? (Cheap
 *  pre-check so a tick touches kb_sections only when a note is due.) */
export function sweepDue(meta: MetaMap, nowSec: number): boolean {
  return Object.values(meta).some((m) => !!m.endsOn && !m.swept && isExpired(m.endsOn, nowSec));
}

/** Pure. The owner's note for one switched-off section. */
export function expiryNote(title: string): string {
  return `Nota del KB desactivada por fecha: «${title}»`;
}
