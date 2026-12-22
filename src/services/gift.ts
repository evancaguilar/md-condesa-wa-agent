// Reads a gift from the Airtable table «Regalos» (written by md-condesa-site).
// Read-only. See src/pipeline/gift.ts for the rules.

import type { Env } from "../types.js";
import { parseGiftRow, samePhone, giftState, type GiftRow } from "../pipeline/gift.js";
import { airtableFetch, baseUrl, phoneMatchFormula, type AirtableRecord } from "./airtable.js";

async function query(env: Env, table: string, formula: string, max: number): Promise<GiftRow[]> {
  const url = new URL(baseUrl(env, table));
  url.searchParams.set("filterByFormula", formula);
  url.searchParams.set("maxRecords", String(max));
  const res = await airtableFetch(env, url.toString(), { method: "GET" });
  if (!res.ok) throw new Error(`airtable ${table}: HTTP ${res.status}`);
  const data = (await res.json()) as { records?: AirtableRecord[] };
  return (data.records ?? []).map((r) => parseGiftRow(r.fields)).filter((g): g is GiftRow => g !== null);
}

/** The gift with this reference (already validated: "REG-" + 10 hex or "SEM-" + 10 letters / digits), or null. Throws when Airtable fails. */
export async function findGiftByRef(env: Env, table: string, ref: string): Promise<GiftRow | null> {
  if (!/^(?:REG-[A-F0-9]{10}|SEM-[A-Z0-9]{10})$/.test(ref)) return null;
  return (await query(env, table, `{Referencia}="${ref}"`, 1))[0] ?? null;
}

/**
 * The gifts this number bought, the ones that can still be activated first,
 * then newest expiry first. Throws when Airtable fails.
 */
export async function findGiftsByBuyer(env: Env, table: string, phone: string, today: string): Promise<GiftRow[]> {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 10) return [];
  const rows = await query(env, table, phoneMatchFormula("WhatsApp comprador", digits.slice(-10)), 20);
  const rank = (g: GiftRow): number => (giftState(g, today) === "ready" ? 0 : 1);
  return rows
    .filter((g) => samePhone(phone, g.buyerPhone))
    .sort((a, b) => rank(a) - rank(b) || b.expires.localeCompare(a.expires));
}
