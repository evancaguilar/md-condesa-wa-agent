// D1 side of the overlay section meta (end date + promo audience). The pure
// rules live in ./kb-meta-core.ts. Storage: ONE kv row (`kb_section_meta`) —
// no schema change; every read is a primary-key lookup. Fails soft: a missing
// or unreadable map means "no meta" (every section behaves as before).

import type { Env, KbSection, NoteOpts } from "../types.js";
import { kvGet, kvSet } from "../db/queries.js";
import { getKbSection, insertKbRevision, listKbSections, updateKbSection } from "../db/queries-admin.js";
import { assembleOverlay } from "../brain/overlay.js";
import {
  encodeMetaMap,
  expiryNote,
  KB_META_KEY,
  liveSections,
  parseMetaMap,
  planExpirySweep,
  sweepDue,
  type MetaMap,
  type SectionMeta,
} from "./kb-meta-core.js";

/** The meta map (empty on a missing key or any D1 error). 1 kv row read. */
export async function readKbMeta(db: D1Database): Promise<MetaMap> {
  try {
    return parseMetaMap(await kvGet(db, KB_META_KEY));
  } catch (err) {
    console.warn("[kb-meta] read failed", err);
    return {};
  }
}

/**
 * The overlay text the brain sees at `nowSec`: enabled sections, minus any
 * whose end date has passed (skipped at once, before the sweep switches it
 * off). One kb_sections read + one kv row. brain/index.ts makeOverlayLoader.
 */
export async function loadLiveOverlay(db: D1Database, nowSec: number): Promise<string> {
  const [sections, meta] = await Promise.all([listKbSections(db), readKbMeta(db)]);
  return assembleOverlay(liveSections(sections, meta, nowSec));
}

export async function writeKbMeta(db: D1Database, map: MetaMap): Promise<void> {
  await kvSet(db, KB_META_KEY, encodeMetaMap(map));
}

/** Set (or clear, with an empty entry) one section's meta. Read-modify-write
 *  of the single map; writers are the owner's panel and the daily-ish sweep. */
export async function setSectionMeta(db: D1Database, id: number, meta: SectionMeta | null): Promise<void> {
  const map = await readKbMeta(db);
  if (!meta || (!meta.endsOn && !meta.promo)) delete map[String(id)];
  else map[String(id)] = meta;
  await writeKbMeta(db, map);
}

export interface ExpirySweepDeps {
  /** Owner note (#evan-alerts via postAlert; ops_log fallback). */
  postAlert?(text: string, opts?: Omit<NoteOpts, "level">): Promise<void>;
  postNote(text: string, opts?: NoteOpts): Promise<void>;
}

/**
 * The expiry sweep (cron, every tick). Reads the kv map (1 row); only when a
 * dated note is due does it touch kb_sections (primary-key reads, one per due
 * section). For each enabled expired section: enabled = 0, a kb_revisions row
 * like any other edit (text unchanged), then ONE owner note. The `swept` mark
 * makes it idempotent — a second run plans nothing. Returns sections switched off.
 */
export async function runKbExpirySweep(env: Env, deps: ExpirySweepDeps, nowSec: number): Promise<number> {
  const map = await readKbMeta(env.DB);
  if (!sweepDue(map, nowSec)) return 0;
  const rows = new Map<number, KbSection>();
  for (const id of Object.keys(map)) {
    const m = map[id]!;
    if (!m.endsOn || m.swept) continue;
    const s = await getKbSection(env.DB, Number(id));
    if (s) rows.set(s.id, s);
  }
  const plan = planExpirySweep(map, rows, nowSec);
  let off = 0;
  for (const id of plan.disable) {
    const s = rows.get(id)!;
    await updateKbSection(env.DB, id, { enabled: 0 });
    await insertKbRevision(env.DB, {
      sectionId: id,
      action: "update",
      title: s.title,
      content: s.content,
      prevContent: s.content,
      reason: `Desactivada automáticamente: vencía el ${map[String(id)]!.endsOn}`,
      source: "manual",
    });
    map[String(id)] = { ...map[String(id)]!, swept: nowSec };
    // Mark before the note: a failed Slack post must not re-run the switch-off.
    await writeKbMeta(env.DB, map);
    off++;
    const text = expiryNote(s.title);
    const opts = { kind: "kb", meta: { sectionId: id, endsOn: map[String(id)]!.endsOn } };
    try {
      if (deps.postAlert) await deps.postAlert(text, opts);
      else await deps.postNote(text, { ...opts, level: "warn" });
    } catch (err) {
      console.warn("[kb-meta] expiry note failed", id, err);
    }
  }
  if (plan.markOnly.length || plan.drop.length) {
    for (const id of plan.markOnly) map[String(id)] = { ...map[String(id)]!, swept: nowSec };
    for (const id of plan.drop) delete map[id];
    await writeKbMeta(env.DB, map);
  }
  return off;
}
