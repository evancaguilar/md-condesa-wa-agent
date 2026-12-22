// Raw-fetch Airtable REST client (PAT bearer auth). Zero deps. Base + table
// come from env. Tolerant of schema drift (unknown-field 422 → minimal retry)
// and of the Students table not existing yet (404 → []).

import type { Env, BookTrialInput, RuleAction } from "../types.js";
import type { AirtableLeadsMap } from "../client-config.js";
import { clickTimeIso, gclidColumnValue, type GoogleClick } from "./google-click.js";
import { CLIENT } from "../client.gen.js";
import { cdmxIso } from "../cron/time.js";
import { kvGet, kvSet } from "../db/queries.js";
import { channelOf } from "./channel.js";
import { bandAirtableKey } from "./age-band.js";
import { F_META, F_MOTIVO, F_SENT, F_VERSION } from "./cuestionario-core.js";
// Function-level use only (booking-core imports bookTrial from here).
import { bookingRecordedKey, bookingRecordedValue } from "./booking-core.js";

const API = "https://api.airtable.com/v0";
const MAX_429_RETRIES = 4;

export interface AirtableRecord {
  id: string;
  fields: Record<string, unknown>;
}

export interface BookingRecord {
  id: string;
  phone: string | null;
  name: string | null;
  trialDateTimeIso: string | null;
  /** Value of the trial-outcome field (env.AIRTABLE_RESULT_FIELD), if present. */
  result: string | null;
  /**
   * Enrolment amount from the `initialPayment` column (MXN), when the client
   * maps one and the cell holds a number. Only consumer: the Purchase value
   * sent to Meta's Conversions API (docs/meta-capi.md). null/absent = no value.
   * Optional so existing fakes/consumers need not know about it.
   */
  initialPayment?: number | null;
  /**
   * Lifetime revenue of the lead (`leadIncome` rollup, MXN) when > 0. Preferred
   * over initialPayment as the Purchase value (docs/meta-capi.md).
   */
  leadIncome?: number | null;
  /**
   * Pre-trial questionnaire answers the day-before reminder quotes
   * (docs/cuestionario.md): `Motivo principal` / `Meta 6 meses`, raw cells.
   * Optional so existing fakes/consumers need not know about them.
   */
  motivoPrincipal?: unknown;
  meta6Meses?: unknown;
  /** `Cuestionario enviado` cell — the sync loop's cheap "already sent" filter. */
  cuestionarioEnviado?: unknown;
  /** `Cuestionario versión` and the child-name cell — the reminder picks the
   *  adult vs parent wording from them. */
  cuestionarioVersion?: unknown;
  childName?: unknown;
  /** `Programa` (leadsMap().audience) raw cell — the no-show / post-trial
   *  chains read the booked class's program from it (cron/no-show-evidence.ts). */
  audience?: unknown;
}

/** Default name of the Airtable trial-outcome field (env-overridable). */
export const DEFAULT_RESULT_FIELD = "Resultado clase prueba";

/**
 * Legacy English column names — the fallback when a client doesn't declare
 * `airtableLeads` in its client.mjs. md-condesa maps these onto its real
 * Spanish CRM columns (# de Teléfono, Nombre de Lead, Fecha Clase Prueba…).
 */
export const DEFAULT_LEADS_MAP: AirtableLeadsMap = {
  phone: "Phone E164",
  name: "Name",
  source: "Source",
  sourceValue: "WhatsApp",
  ad: "Ad",
  campaign: "Campaña",
  trialDateTime: "Trial DateTime",
  discipline: "Discipline",
  disciplineIsMulti: false,
  audience: "Audience",
  result: DEFAULT_RESULT_FIELD,
  disciplineValues: {},
  audienceValues: {},
  tags: "Tags",
  optOutTag: "Baja",
  childName: "Child Name",
};

/** The active client's Leads-table map (client overrides merged over defaults). */
export function leadsMap(): AirtableLeadsMap {
  return { ...DEFAULT_LEADS_MAP, ...(CLIENT.airtableLeads ?? {}) };
}

/**
 * Value for the `source` (Canal) column by contact channel. IG/FB fall back to
 * "IG"/"FB" when the client map doesn't override them — Evan must add those
 * options to the Canal select; until then the write fails and surfaces via the
 * existing sync-failure Slack note (fail-soft, never a silent wrong "WA").
 */
export function sourceValueFor(
  contactId: string,
  map: AirtableLeadsMap = leadsMap(),
): string {
  const ch = channelOf(contactId);
  if (ch === "ig") return map.sourceValueIg ?? "IG";
  if (ch === "fb") return map.sourceValueFb ?? "FB";
  return map.sourceValue;
}

/** The configured result field name: env override > client map > default. */
export function resultFieldName(env: Env): string {
  return env.AIRTABLE_RESULT_FIELD || leadsMap().result;
}

/**
 * Normalize a result value for matching: lowercase, NFD-decompose, strip accents,
 * collapse whitespace. So "No asistió", "no asistio", "  NO   ASISTIÓ " all
 * normalize to "no asistio". Pure.
 */
export function normalizeResult(raw: string | null | undefined): string {
  return (raw ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** What the front desk's `Resultado Clase Prueba` value means for the bot. */
export type TrialResult = "no_show" | "attended" | "enrolled";

/**
 * A BARE "asistio" — one that is NOT the tail of "no asistio". The normalized
 * string contains "asistio" in both cases, so a plain includes() would read
 * every no-show as an attendance. Matches each occurrence with its optional
 * "no " prefix and asks whether any occurrence came without one; the leading
 * `(?:^|[^a-z])` keeps "inasistio"-style words out.
 */
const ASISTIO_OCCURRENCE = /(?:^|[^a-z])(no\s+)?asistio/g;

function hasBareAsistio(normalized: string): boolean {
  for (const m of normalized.matchAll(ASISTIO_OCCURRENCE)) {
    if (!m[1]) return true;
  }
  return false;
}

/**
 * Classify a normalized result value into an action bucket.
 *
 * The live options of the `Resultado Clase Prueba` multi-select (verified
 * 2026-09-21): "No asistió", "Reprogramó", "Asistió", "Dijo que se va a
 * inscribir", "Perdido", "Se inscribió". Staff tick several at once.
 *
 * Precedence for the joins they actually produce: enrollment always wins (a
 * no-show who later signed up is a student), then attendance, then the
 * no-show. "Asistió, No asistió" therefore reads as attended — someone ticked
 * both, and the touch that assumes they came is the safe one (the post-trial
 * sequence opens with "¿cómo te sentiste?").
 *
 * Note the two lookalikes that must NOT collide: "Se inscribió" (done) vs
 * "Dijo que se va a inscribir" (an intention — the hottest lead there is, and
 * still `attended` when it rides next to "Asistió"). They differ by exactly one
 * letter after normalization, "inscribio" vs "inscribir".
 *
 * "Reprogramó" and "Perdido" are orthogonal to the outcome and are read
 * elsewhere — see isLostResult and the rebooking guard in cron/followups.ts.
 */
export function classifyResult(
  raw: string | null | undefined,
): TrialResult | null {
  const n = normalizeResult(raw);
  if (!n) return null;
  if (n.includes("se inscribio")) return "enrolled";
  if (hasBareAsistio(n)) return "attended";
  if (n.includes("no asistio")) return "no_show";
  return null;
}

/**
 * True when staff marked the lead "Perdido" — they gave up on them. It rides
 * ALONGSIDE the outcome in the multi-select ("Asistió, Perdido"), so it is a
 * separate signal rather than a member of TrialResult: the bot stops every
 * automated chase, silently, whatever the outcome says.
 */
export function isLostResult(raw: string | null | undefined): boolean {
  return normalizeResult(raw).includes("perdido");
}

export interface StudentRecord {
  name: string | null;
  phone: string | null;
}

/** Alumnos columns the student sync reads (client.mjs airtableMetrics). */
export interface StudentSyncColumns {
  table: string;
  name: string;
  phone: string;
  /** 0/1 "currently active" formula (Vigencia por Fecha Activa). */
  activeFlag: string;
  /** Status single select + the values that are not customers (staff, …). */
  status: string | null;
  excludedStatuses: string[];
}

/**
 * The student sync's columns from the generated client config, or null when
 * the client does not name an Alumnos table + phone + active flag (then the
 * sync refuses to run rather than guess which rows are current students).
 */
export function studentSyncColumns(
  m: { tables: { students: string }; students: { name: string; phone: string; activeFlag?: string; status?: string; excludedStatuses?: string[] } } | null | undefined = CLIENT.airtableMetrics,
): StudentSyncColumns | null {
  if (!m) return null;
  const s = m.students;
  const table = m.tables.students;
  if (!table || !s.phone || !s.activeFlag) return null;
  return {
    table,
    name: s.name,
    phone: s.phone,
    activeFlag: s.activeFlag,
    status: s.status ?? null,
    excludedStatuses: s.excludedStatuses ?? [],
  };
}

export type ListStudentsResult =
  | { ok: true; students: StudentRecord[]; scanned: number }
  | { ok: false; reason: "config_missing" | "table_missing" | "field_missing"; detail: string };

/** Pure. Airtable 0/1 formula cell → active? (number, numeric string or checkbox). */
export function isActiveFlag(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v === "string") return v.trim() === "1";
  if (Array.isArray(v)) return v.length === 1 && isActiveFlag(v[0]);
  return false;
}

/**
 * Pure. The rows of an Alumnos page that are CURRENT students: active flag = 1,
 * a phone, and a Status that is not in the config's excluded list.
 */
export function activeStudentRecords(
  rows: readonly { fields: Record<string, unknown> }[],
  c: StudentSyncColumns,
): StudentRecord[] {
  const excluded = new Set(c.excludedStatuses.map((x) => x.trim().toLowerCase()));
  const out: StudentRecord[] = [];
  for (const r of rows) {
    if (!isActiveFlag(r.fields[c.activeFlag])) continue;
    if (c.status && excluded.has((asString(r.fields[c.status]) ?? "").trim().toLowerCase())) continue;
    const phone = (asString(r.fields[c.phone]) ?? "").trim();
    if (!phone) continue;
    out.push({ name: asString(r.fields[c.name]), phone });
  }
  return out;
}

/**
 * Normalize a phone to Mexican E.164 digits. WhatsApp/Meta gives us digits like
 * 5215512345678 (52 + 1 mobile marker + 10). We ensure the "521…" mobile shape:
 * strip non-digits, drop a leading +/00, and for a bare 52 + 10-digit number
 * insert the 1. Idempotent for already-normalized input.
 */
export function normalizeMxPhone(raw: string): string {
  // Namespaced IG/FB contact ids ("ig:<IGSID>" / "fb:<PSID>") are NOT phones:
  // pass them through untouched. Stripping non-digits here would turn an IG id
  // into a fake phone whose last 10 digits can cross-match (and corrupt) a real
  // lead's CRM row.
  if (channelOf(raw || "") !== "wa") return raw;
  let d = (raw || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 10) return `521${d}`; // bare local mobile
  if (d.startsWith("52")) {
    const rest = d.slice(2);
    if (rest.length === 10) return `521${rest}`; // 52 + 10 → add mobile 1
    return d; // 521 + 10 (already correct) or other lengths untouched
  }
  return d;
}

export function baseUrl(env: Env, table: string): string {
  return `${API}/${env.AIRTABLE_BASE_ID}/${encodeURIComponent(table)}`;
}

export async function airtableFetch(
  env: Env,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const headers = {
    Authorization: `Bearer ${env.AIRTABLE_PAT}`,
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string> | undefined),
  };
  let attempt = 0;
  for (;;) {
    const res = await fetch(url, { ...init, headers });
    if (res.status !== 429 || attempt >= MAX_429_RETRIES) return res;
    attempt++;
    // Airtable rate limit is 5 rps; back off exponentially from ~300ms.
    await sleep(300 * 2 ** (attempt - 1));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Book a trial. Upserts the Leads row BY PHONE (structurally killing duplicate
 * rows from bot vs web-form vs lead-sync) and returns the record id — contract
 * unchanged. Trial details (Discipline/Audience/Trial DateTime) are always
 * written; Name/Source/Ad are fill-if-empty so manual Airtable edits survive.
 * createWithDriftRetry inside upsertLead tolerates unknown fields.
 */
export async function bookTrial(
  env: Env,
  input: BookTrialInput,
): Promise<string> {
  const m = leadsMap();
  const phone = normalizeMxPhone(input.phone);
  const trialDateTime = cdmxIso(input.trialDate, input.trialTime);
  const current = await findLeadByPhone(env, phone);
  const cur = current?.fields ?? null;

  // Map the service key (jiu/muay/…) to the table's real select option,
  // preferring a kid-specific variant ("jiu:kid" → "BJJ Kids") when present.
  const discKey = input.discipline;
  const discOpt =
    (input.audience === "kid" ? m.disciplineValues[`${discKey}:kid`] : undefined) ??
    m.disciplineValues[discKey] ??
    input.discipline;
  // Programa from the AGE BAND when the booking carries one (mini → "Mini Muay
  // Thai", teens → "Teens"); legacy fallback: baby discipline → BFC, else audience.
  const audKey = input.program
    ? bandAirtableKey(input.program)
    : discKey === "baby"
      ? "baby"
      : input.audience;
  const audOpt = m.audienceValues[audKey] ?? input.audience;

  const fields: Record<string, unknown> = {
    [m.phone]: storedPhone(phone),
    [m.audience]: audOpt,
    [m.trialDateTime]: trialDateTime,
  };
  // multipleSelects PATCH replaces the whole array — union with current values.
  fields[m.discipline] = m.disciplineIsMulti
    ? [...new Set([...toStringArray(cur?.[m.discipline]), discOpt])]
    : discOpt;
  if (shouldWriteName(cur?.[m.name], input.name, input.replaceName)) {
    fields[m.name] = input.name;
  }
  if (input.childName && isEmpty(cur?.[m.childName])) {
    fields[m.childName] = input.childName;
  }
  if (isEmpty(cur?.[m.source])) fields[m.source] = sourceValueFor(phone, m);
  if (input.ad && isEmpty(cur?.[m.ad])) fields[m.ad] = input.ad;
  // A visitor's paid drop-in (services/residency.ts): tag the row so the front
  // desk charges it. multipleSelects replaces the array — union with current.
  if (input.visitor && m.visitorTag) {
    fields[m.tags] = [...new Set([...toStringArray(cur?.[m.tags]), m.visitorTag])];
  }

  const res = await upsertLead(env, phone, fields, fields, current);
  return res.id;
}

/**
 * Phone value written on NEW rows: "+<normalized digits>" (e.g. +5215534260813).
 * Reads never rely on this exact shape — findLeadByPhone matches the last 10
 * digits, so legacy rows in any format ("(556) 979-4387", "55 4019 4997") match.
 */
function storedPhone(normalized: string): string {
  // IG/FB namespaced ids are stored verbatim (no "+"); reads use exact match.
  if (channelOf(normalized) !== "wa") return normalized;
  return `+${normalized}`;
}

interface CreateResult {
  ok: boolean;
  id: string;
  fields: Record<string, unknown>;
  unknownField: boolean;
  detail: string;
}

/** Shape of an Airtable JSON error body (or a bare string in odd cases). */
export type AirtableErrorBody = {
  error?: { type?: string; message?: string } | string;
};

export interface ParsedAirtableError {
  detail: string;
  unknownField: boolean; // 422 UNKNOWN_FIELD_NAME
  invalidFormula: boolean; // 422 INVALID_FILTER_BY_FORMULA
}

/** Shared error extractor for createRecord/updateRecord/findLeadByPhone. */
export function parseAirtableError(status: number, data: AirtableErrorBody): ParsedAirtableError {
  const errObj = typeof data.error === "object" ? data.error : undefined;
  const detail =
    errObj?.message ??
    (typeof data.error === "string" ? data.error : `HTTP ${status}`);
  const type = errObj?.type;
  const unknownField =
    status === 422 &&
    (type === "UNKNOWN_FIELD_NAME" || /unknown field name/i.test(detail));
  const invalidFormula =
    status === 422 &&
    (type === "INVALID_FILTER_BY_FORMULA" || /invalid.*formula/i.test(detail));
  return { detail, unknownField, invalidFormula };
}

/** Thrown by updateRecord on a non-ok PATCH; carries the unknown-field flag. */
export class AirtableWriteError extends Error {
  constructor(
    message: string,
    readonly unknownField: boolean,
    readonly status: number,
  ) {
    super(message);
    this.name = "AirtableWriteError";
  }
}

/**
 * Pull the offending field name out of an UNKNOWN_FIELD_NAME detail string
 * (e.g. `Unknown field name: "Actividad"`), or null if not parseable. Lets the
 * caller drop just that field and retry (schema-drift tolerance).
 */
export function extractUnknownFieldName(detail: string): string | null {
  const m = detail.match(/unknown field name[s]?:?\s*"?([^"]+?)"?\s*$/i);
  return m ? m[1]!.trim() : null;
}

/** True when an Airtable field value is absent/blank (fill-if-empty guard). */
export function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

async function createRecord(
  env: Env,
  table: string,
  fields: Record<string, unknown>,
): Promise<CreateResult> {
  const res = await airtableFetch(env, baseUrl(env, table), {
    method: "POST",
    body: JSON.stringify({ fields, typecast: true }),
  });
  const data = (await res.json().catch(() => ({}))) as AirtableErrorBody & {
    id?: string;
    fields?: Record<string, unknown>;
  };
  if (res.ok && data.id) {
    return {
      ok: true,
      id: data.id,
      fields: data.fields ?? fields,
      unknownField: false,
      detail: "",
    };
  }
  const err = parseAirtableError(res.status, data);
  return { ok: false, id: "", fields: {}, unknownField: err.unknownField, detail: err.detail };
}

/**
 * PATCH an existing record (typecast:true so new select options are created).
 * Returns the full updated record. Throws AirtableWriteError on any non-ok
 * response so callers can inspect `unknownField` and drop/attribute the field.
 */
export async function updateRecord(
  env: Env,
  table: string,
  recordId: string,
  fields: Record<string, unknown>,
): Promise<AirtableRecord> {
  const res = await airtableFetch(env, `${baseUrl(env, table)}/${recordId}`, {
    method: "PATCH",
    body: JSON.stringify({ fields, typecast: true }),
  });
  const data = (await res.json().catch(() => ({}))) as AirtableErrorBody & {
    id?: string;
    fields?: Record<string, unknown>;
  };
  if (res.ok && data.id) return { id: data.id, fields: data.fields ?? {} };
  const err = parseAirtableError(res.status, data);
  throw new AirtableWriteError(err.detail, err.unknownField, res.status);
}

/**
 * Columns a booking is MEANINGLESS without: who it's for, and when the class
 * is. Dropping either one and reporting success is worse than failing loudly —
 * it produces a "booked" lead with no date that nobody ever shows up for.
 */
export function essentialLeadFields(map: AirtableLeadsMap = leadsMap()): Set<string> {
  return new Set([map.phone, map.trialDateTime]);
}

/**
 * POST a new record, tolerating schema drift: on an UNKNOWN_FIELD_NAME 422 we
 * drop the named field and retry (a few times) rather than failing outright —
 * UNLESS the missing column is an essential one (see above), which aborts the
 * write with a message naming the field so the base (or the client map) gets
 * fixed. Returns the created record's id + fields.
 */
export async function createWithDriftRetry(
  env: Env,
  table: string,
  fields: Record<string, unknown>,
): Promise<{ id: string; fields: Record<string, unknown> }> {
  const attempt: Record<string, unknown> = { ...fields };
  const essential = essentialLeadFields();
  for (let i = 0; i < 4; i++) {
    const r = await createRecord(env, table, attempt);
    if (r.ok) return { id: r.id, fields: r.fields };
    if (r.unknownField) {
      const bad = extractUnknownFieldName(r.detail);
      if (bad && essential.has(bad)) {
        throw new AirtableWriteError(
          `Airtable no longer has field "${bad}" — booking aborted, fix the base or client.gen mapping`,
          true,
          422,
        );
      }
      if (bad && bad in attempt) {
        console.warn(
          `[airtable] create dropping unknown field "${bad}" (${r.detail})`,
        );
        delete attempt[bad];
        continue;
      }
    }
    throw new Error(`airtable create failed: ${r.detail}`);
  }
  throw new Error("airtable create failed after drift retries");
}

/**
 * Airtable formula that strips " ", "-", "(", ")", "+" from the phone column —
 * the CRM holds every historical format ("+525513805999", "(556) 979-4387",
 * "55 4019 4997"), so lookups compare the LAST 10 DIGITS of the cleaned value.
 * Pure + exported for tests.
 */
export function phoneMatchFormula(fieldName: string, last10: string): string {
  const cleaned =
    `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(` +
    `{${fieldName}}&""` +
    `," ",""),"-",""),"(",""),")",""),"+","")`;
  return `RIGHT(${cleaned},10)="${last10}"`;
}

/**
 * Find a Leads row by phone, matching the last 10 digits of the mapped phone
 * column regardless of stored format. Digits-only interpolation (guards against
 * formula injection). On a 422 INVALID_FILTER_BY_FORMULA (field renamed/removed)
 * we warn and return null so the caller degrades to create rather than throwing.
 */
export async function findLeadByPhone(
  env: Env,
  phone: string,
): Promise<AirtableRecord | null> {
  const m = leadsMap();
  let formula: string;
  if (channelOf(phone) !== "wa") {
    // IG/FB contact id: EXACT string match only. The last-10-digit fuzzy match
    // below would let a numeric IGSID cross-match a real lead's phone row.
    // IGSIDs/PSIDs are numeric — anything else is malformed, don't query.
    if (!/^(ig|fb):\d+$/.test(phone)) return null;
    formula = `{${m.phone}}&""="${phone}"`;
  } else {
    const digits = normalizeMxPhone(phone).replace(/\D/g, "");
    if (!digits) return null;
    formula =
      digits.length >= 10
        ? phoneMatchFormula(m.phone, digits.slice(-10))
        : `{${m.phone}}&""="${digits}"`;
  }
  const url = new URL(baseUrl(env, env.AIRTABLE_TRIALS_TABLE));
  url.searchParams.set("filterByFormula", formula);
  url.searchParams.set("pageSize", "1");
  const res = await airtableFetch(env, url.toString(), { method: "GET" });
  if (res.ok) {
    const data = (await res.json().catch(() => ({}))) as { records?: AirtableRecord[] };
    return data.records?.[0] ?? null;
  }
  const data = (await res.json().catch(() => ({}))) as AirtableErrorBody;
  const err = parseAirtableError(res.status, data);
  if (err.invalidFormula) {
    console.warn(`[airtable] findLeadByPhone invalid formula (${err.detail}); returning null`);
    return null;
  }
  throw new Error(`airtable findLeadByPhone failed: ${err.detail}`);
}

export interface UpsertLeadResult {
  id: string;
  created: boolean;
  fields: Record<string, unknown>;
}

/**
 * Upsert a Leads row by phone: find → PATCH patchFields, else POST createFields
 * (with drift retry). Pass `current` (from a prior findLeadByPhone) to skip the
 * internal find. Returns the record id, whether it was created, and its fields
 * (authoritative post-write values, for downstream multi-select unions).
 */
export async function upsertLead(
  env: Env,
  phone: string,
  patchFields: Record<string, unknown>,
  createFields: Record<string, unknown>,
  current?: AirtableRecord | null,
): Promise<UpsertLeadResult> {
  const existing = current !== undefined ? current : await findLeadByPhone(env, phone);
  if (existing) {
    const updated = await updateRecord(
      env,
      env.AIRTABLE_TRIALS_TABLE,
      existing.id,
      patchFields,
    );
    return { id: updated.id, created: false, fields: updated.fields };
  }
  const made = await createWithDriftRetry(env, env.AIRTABLE_TRIALS_TABLE, createFields);
  return { id: made.id, created: true, fields: made.fields };
}

/** Input to buildLeadFields — the base CRM columns every lead-sync writes. */
export interface LeadFieldsInput {
  phone: string;
  name?: string | null;
  /** See BookTrialInput.replaceName — the push name we wrote, ours to replace. */
  replaceName?: string | null;
  campaignName?: string | null;
  ad?: string | null; // "headline (id)" attribution label
  /** Click-to-WhatsApp click id (contacts.ad_ref.ctwaClid); fill-if-empty. */
  ctwaClid?: string | null;
  /** Google Ads click from the site's WhatsApp prefill (kv gclick:<phone>);
   *  gclid + gclid_time, fill-if-empty as a pair. */
  googleClick?: GoogleClick | null;
  /** The child's name the parent told us (qualification.child_name; e.g. after a booking made
   *  without it, 2026-12-15). Fill-if-empty: a name staff typed is never replaced. */
  childName?: string | null;
}

/** Case/space-insensitive name equality for the replace rule. */
function sameName(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): string =>
    typeof v === "string" ? v.trim().replace(/\s+/g, " ").toLowerCase() : "";
  const x = norm(a);
  return x !== "" && x === norm(b);
}

/**
 * Pure. Should the CRM name column be written with `name`?
 *  - empty column ⇒ yes (fill-if-empty, the historic rule);
 *  - column equals `replaceName` — the WhatsApp push name WE filled in earlier
 *    — ⇒ yes: the lead told us their real name, the push name was a stopgap
 *    (2026-09-28: leads stayed "El Shadow" in Airtable after saying "soy Luis");
 *  - anything else (a name a human typed, or the same name) ⇒ no.
 */
export function shouldWriteName(
  current: unknown,
  name: string | null | undefined,
  replaceName: string | null | undefined,
): boolean {
  const n = (name ?? "").trim();
  if (!n) return false;
  if (isEmpty(current)) return true;
  if (sameName(current, n)) return false;
  return sameName(current, replaceName);
}

/**
 * Pure. Builds the base Leads field map for an upsert. Name/Ad/Source are
 * fill-if-empty against the CURRENT record so manual Airtable edits are never
 * clobbered; Campaña is set whenever known (the campaign a lead arrived through).
 */
export function buildLeadFields(
  current: Record<string, unknown> | null,
  input: LeadFieldsInput,
  map: AirtableLeadsMap = leadsMap(),
): Record<string, unknown> {
  const f: Record<string, unknown> = { [map.phone]: storedPhone(input.phone) };
  if (isEmpty(current?.[map.source]))
    f[map.source] = sourceValueFor(input.phone, map);
  const name = (input.name ?? "").trim();
  if (shouldWriteName(current?.[map.name], name, input.replaceName)) f[map.name] = name;
  const ad = (input.ad ?? "").trim();
  if (ad && isEmpty(current?.[map.ad])) f[map.ad] = ad;
  const camp = (input.campaignName ?? "").trim();
  if (camp) f[map.campaign] = camp;
  const child = (input.childName ?? "").trim();
  if (child && map.childName && isEmpty(current?.[map.childName])) f[map.childName] = child;
  // The click id is immutable for a lead: written once, never overwritten
  // (a human-pasted or earlier value wins), and only when the map names a column.
  const clid = (input.ctwaClid ?? "").trim();
  if (clid && map.ctwaClid && isEmpty(current?.[map.ctwaClid])) f[map.ctwaClid] = clid;
  // Google click: same write-once rule. The time travels with its id — written
  // only together, so a form-submitted gclid never gets the bot's click time.
  const g = input.googleClick;
  if (g && map.gclid && isEmpty(current?.[map.gclid])) {
    f[map.gclid] = gclidColumnValue(g);
    if (map.gclidTime && isEmpty(current?.[map.gclidTime])) f[map.gclidTime] = clickTimeIso(g.ts);
  }
  return f;
}

/** Coerce an Airtable field value to a string[] for multi-select unions. */
function toStringArray(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") return v === "" ? [] : [v];
  return [];
}

/**
 * Pure. Turns a list of RuleActions into an Airtable PATCH field map, resolved
 * against the record's CURRENT fields:
 * - set:   overwrite with value
 * - add:   union into the multi-select (read-modify-write; dedupes; coerces a
 *          scalar current value to a single-element array)
 * - clear: null (empties the field)
 * Later actions on the same field build on earlier ones within the same batch.
 */
export function buildPatchFields(
  current: Record<string, unknown>,
  actions: RuleAction[],
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const a of actions) {
    if (a.op === "clear") {
      patch[a.field] = null;
    } else if (a.op === "set") {
      patch[a.field] = a.value;
    } else {
      // add: union
      const base = a.field in patch ? patch[a.field] : current[a.field];
      const arr = toStringArray(base);
      if (!arr.includes(a.value)) arr.push(a.value);
      patch[a.field] = arr;
    }
  }
  return patch;
}

// ---- base schema (metadata API) ----

export interface SchemaField {
  name: string;
  type: string;
  /** Option names for select-type fields (single/multiple select). */
  choices?: string[];
}

export interface BaseSchema {
  table: string;
  fields: SchemaField[];
}

const SCHEMA_KV_KEY = "airtable_schema";
const SCHEMA_TTL_MS = 3600_000; // 1h

interface RawMetaField {
  name?: string;
  type?: string;
  options?: { choices?: { name?: string }[] };
}
interface RawMetaTable {
  name?: string;
  fields?: RawMetaField[];
}

function compactTable(table: RawMetaTable, tableName: string): BaseSchema {
  const fields: SchemaField[] = [];
  for (const f of table.fields ?? []) {
    const name = f.name ?? "";
    if (!name) continue;
    const field: SchemaField = { name, type: f.type ?? "unknown" };
    const choices = f.options?.choices;
    if (Array.isArray(choices)) {
      const names = choices
        .map((c) => c.name ?? "")
        .filter((n) => n !== "");
      if (names.length > 0) field.choices = names;
    }
    fields.push(field);
  }
  return { table: tableName, fields };
}

/**
 * The Leads table schema via the metadata API, cached in kv ('airtable_schema')
 * for 1h. On any fetch failure (or the table not being found) we return the last
 * cached schema if present — stale-on-failure so the Editor chat keeps working.
 */
export async function getBaseSchema(env: Env): Promise<BaseSchema | null> {
  const cachedRaw = await kvGet(env.DB, SCHEMA_KV_KEY);
  let cached: { at: number; schema: BaseSchema } | null = null;
  if (cachedRaw) {
    try {
      cached = JSON.parse(cachedRaw) as { at: number; schema: BaseSchema };
    } catch {
      cached = null;
    }
  }
  if (cached && Date.now() - cached.at < SCHEMA_TTL_MS) return cached.schema;

  try {
    const url = `${API}/meta/bases/${env.AIRTABLE_BASE_ID}/tables`;
    const res = await airtableFetch(env, url, { method: "GET" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { tables?: RawMetaTable[] };
    const raw = (data.tables ?? []).find((t) => t.name === env.AIRTABLE_TRIALS_TABLE);
    if (!raw) return cached?.schema ?? null;
    const schema = compactTable(raw, env.AIRTABLE_TRIALS_TABLE);
    await kvSet(env.DB, SCHEMA_KV_KEY, JSON.stringify({ at: Date.now(), schema }));
    return schema;
  } catch (err) {
    console.warn(`[airtable] getBaseSchema failed (${String(err)}); serving cache`);
    return cached?.schema ?? null; // stale-on-failure
  }
}

const MAX_SUMMARY_CHOICES = 12;

/** Rough token estimate (~4 chars/token) for the pure schema summary cap. */
function estTokens(s: string): number {
  return Math.ceil(s.length / 4);
}

/**
 * Pure. Compact human/LLM-readable summary of the Leads schema for the Editor
 * chat, hard-capped at ~maxTokens. Each select field lists its first 12 options
 * then "(+N más)"; fields are dropped once the running estimate exceeds the cap.
 */
export function schemaSummary(schema: BaseSchema, maxTokens = 600): string {
  const lines: string[] = [];
  let tokens = 0;
  for (const field of schema.fields) {
    let line = `- ${field.name} (${field.type})`;
    if (field.choices && field.choices.length > 0) {
      const shown = field.choices.slice(0, MAX_SUMMARY_CHOICES);
      const extra = field.choices.length - shown.length;
      line += `: ${shown.join(", ")}`;
      if (extra > 0) line += ` (+${extra} más)`;
    }
    const lineTokens = estTokens(line);
    if (tokens + lineTokens > maxTokens && lines.length > 0) break;
    lines.push(line);
    tokens += lineTokens;
  }
  return lines.join("\n");
}

/**
 * List records modified after `sinceIso`, paginating via offset. Used by the
 * hourly booking sync to pick up web-form trials.
 */
export async function listRecentBookings(
  env: Env,
  sinceIso: string,
): Promise<BookingRecord[]> {
  const formula = `IS_AFTER(LAST_MODIFIED_TIME(), '${sinceIso}')`;
  const out: BookingRecord[] = [];
  let offset: string | undefined;
  do {
    const url = new URL(baseUrl(env, env.AIRTABLE_TRIALS_TABLE));
    url.searchParams.set("filterByFormula", formula);
    url.searchParams.set("pageSize", "100");
    if (offset) url.searchParams.set("offset", offset);
    const res = await airtableFetch(env, url.toString(), { method: "GET" });
    if (!res.ok) {
      throw new Error(`airtable listRecentBookings failed: HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      records?: AirtableRecord[];
      offset?: string;
    };
    const resultField = resultFieldName(env);
    for (const r of data.records ?? []) out.push(toBookingRecord(r, resultField));
    offset = data.offset;
  } while (offset);
  return out;
}

/**
 * Leads rows matching an arbitrary formula, restricted to `fields` (Airtable
 * returns only those columns — the Agenda tab needs ~10 of 80+). Paginates.
 * Throws on a non-ok response (the caller decides whether to serve stale data).
 */
export async function listLeadsByFormula(
  env: Env,
  formula: string,
  fields: readonly string[],
  opts: { maxRecords?: number } = {},
): Promise<AirtableRecord[]> {
  const out: AirtableRecord[] = [];
  const max = opts.maxRecords ?? 500;
  let offset: string | undefined;
  do {
    const qs = [`filterByFormula=${encodeURIComponent(formula)}`, "pageSize=100"];
    for (const f of fields) qs.push(`fields%5B%5D=${encodeURIComponent(f)}`);
    if (offset) qs.push(`offset=${encodeURIComponent(offset)}`);
    const url = `${baseUrl(env, env.AIRTABLE_TRIALS_TABLE)}?${qs.join("&")}`;
    const res = await airtableFetch(env, url, { method: "GET" });
    if (!res.ok) throw new Error(`airtable listLeadsByFormula failed: HTTP ${res.status}`);
    const data = (await res.json()) as { records?: AirtableRecord[]; offset?: string };
    for (const r of data.records ?? []) out.push(r);
    offset = data.offset;
  } while (offset && out.length < max);
  return out;
}

/**
 * One booking record by id, re-read right before a trial reminder / no-show
 * touch goes out (src/cron/followups.ts shouldSendReminder). null when the
 * record no longer exists (404); throws on any other failure so the caller's
 * retry machinery decides.
 */
export async function getBookingRecord(
  env: Env,
  recordId: string,
): Promise<BookingRecord | null> {
  const url = `${baseUrl(env, env.AIRTABLE_TRIALS_TABLE)}/${encodeURIComponent(recordId)}`;
  const res = await airtableFetch(env, url, { method: "GET" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`airtable getBookingRecord failed: HTTP ${res.status}`);
  return toBookingRecord((await res.json()) as AirtableRecord, resultFieldName(env));
}

/** The raw Leads record by id (all fields); null on 404, throws otherwise. */
export async function getBookingRecordRaw(env: Env, recordId: string): Promise<AirtableRecord | null> {
  const url = `${baseUrl(env, env.AIRTABLE_TRIALS_TABLE)}/${encodeURIComponent(recordId)}`;
  const res = await airtableFetch(env, url, { method: "GET" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`airtable getBookingRecordRaw failed: HTTP ${res.status}`);
  return (await res.json()) as AirtableRecord;
}

function toBookingRecord(r: AirtableRecord, resultField: string): BookingRecord {
  const f = r.fields;
  const m = leadsMap();
  return {
    id: r.id,
    phone: asString(f[m.phone] ?? f["Phone E164"] ?? f["Phone"]),
    name: asString(f[m.name] ?? f["Name"]),
    trialDateTimeIso: asString(f[m.trialDateTime] ?? f["Trial DateTime"]),
    // multipleSelects result columns come back as arrays — join for classify.
    result: asResultString(f[resultField]),
    initialPayment: m.initialPayment ? asAmount(f[m.initialPayment]) : null,
    leadIncome: m.leadIncome ? asAmount(f[m.leadIncome]) : null,
    motivoPrincipal: f[F_MOTIVO] ?? null,
    meta6Meses: f[F_META] ?? null,
    cuestionarioEnviado: f[F_SENT] ?? null,
    cuestionarioVersion: f[F_VERSION] ?? null,
    childName: f[m.childName] ?? null,
    audience: f[m.audience] ?? null,
  };
}

/**
 * Coerce a currency cell to a positive number. Airtable returns currency/number
 * fields as numbers, but a formula/lookup can hand back "1,500.00" or ["1500"].
 * Anything unparseable (or ≤ 0) → null, i.e. "no amount" rather than a guess.
 */
export function asAmount(v: unknown): number | null {
  const raw = Array.isArray(v) ? v[0] : v;
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw !== "string") return null;
  const n = Number(raw.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Coerce a result cell (string or multipleSelects array) to a match string. */
function asResultString(v: unknown): string | null {
  if (Array.isArray(v)) {
    const parts = v.filter((x): x is string => typeof x === "string");
    return parts.length ? parts.join(", ") : null;
  }
  return asString(v);
}

/**
 * Read the CURRENT students from the client's Alumnos table (names from
 * client.mjs `airtableMetrics`). Airtable filters server-side to rows whose
 * active flag is 1 and that have a phone, so the ~1,200 mostly-lapsed rows are
 * never paged through; activeStudentRecords re-checks every row (and drops the
 * excluded Status values). A missing table (404) or column / formula (422) is
 * returned as `ok: false` for the caller to report — never an empty success.
 */
export async function listStudents(
  env: Env,
  cols: StudentSyncColumns | null = studentSyncColumns(),
): Promise<ListStudentsResult> {
  if (!cols) {
    return {
      ok: false,
      reason: "config_missing",
      detail: "client.mjs airtableMetrics has no Alumnos table / students.phone / students.activeFlag",
    };
  }
  const out: StudentRecord[] = [];
  let scanned = 0;
  let offset: string | undefined;
  const fields = [cols.name, cols.phone, cols.activeFlag, ...(cols.status ? [cols.status] : [])];
  do {
    const qs = new URLSearchParams();
    qs.set("pageSize", "100");
    qs.set("filterByFormula", `AND({${cols.activeFlag}} = 1, {${cols.phone}} != '')`);
    for (const f of fields) qs.append("fields[]", f);
    if (offset) qs.set("offset", offset);
    const res = await airtableFetch(env, `${baseUrl(env, cols.table)}?${qs.toString()}`, { method: "GET" });
    const data = (await res.json().catch(() => ({}))) as AirtableErrorBody & {
      records?: AirtableRecord[];
      offset?: string;
    };
    if (res.status === 404) {
      return { ok: false, reason: "table_missing", detail: `${cols.table}: HTTP 404` };
    }
    if (!res.ok) {
      const err = parseAirtableError(res.status, data);
      if (err.unknownField || err.invalidFormula) {
        return { ok: false, reason: "field_missing", detail: `${cols.table}: ${err.detail}` };
      }
      throw new Error(`airtable listStudents failed: HTTP ${res.status} ${err.detail}`);
    }
    const records = data.records ?? [];
    scanned += records.length;
    out.push(...activeStudentRecords(records, cols));
    offset = data.offset;
  } while (offset);
  return { ok: true, students: out, scanned };
}

function asString(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  return String(v);
}

/** AirtablePort implementation bound to an Env (for index.ts wiring by E). */
export function makeAirtablePort(env: Env): {
  bookTrial(input: BookTrialInput): Promise<string>;
} {
  return {
    bookTrial: async (input) => {
      const recordId = await bookTrial(env, input);
      // The "real chat booking" marker, written the moment the record EXISTS
      // (finalizeBooking rewrites it after the turn). Until 2026-10-21 it only
      // landed after the brain's whole turn, so a syncBookings pass reading
      // the brand-new record in between saw "unknown record, no marker" ⇒ a
      // web-form booker ⇒ armed trial_confirm ⇒ a second confirmation + video
      // 5 min later (…9313, 2026-10-17). Best-effort: never fails the booking.
      try {
        await kvSet(
          env.DB,
          bookingRecordedKey(input.phone),
          bookingRecordedValue(Math.floor(Date.now() / 1000), input.trialDate, input.trialTime),
        );
      } catch (err) {
        console.error("[airtable] booking marker failed", input.phone, err);
      }
      return recordId;
    },
  };
}
