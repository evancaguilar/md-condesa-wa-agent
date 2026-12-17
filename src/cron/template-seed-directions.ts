// One-shot, kv-guarded: SUBMIT the "cómo llegar" template to Meta from the
// worker (owner, 2026-12-17; docs/templates.md §19). como_llegar_es / _en carry
// the entrance clip as their VIDEO header, so a lead whose 24h window is
// closed on the day of the class still gets the clip itself (it plays in the
// chat — not a link). Meta reviews the template WITH the sample video, which
// goes up through the Resumable Upload API (uploadHeaderSample), like the
// student QR image. Same mechanics as the other seeders (seedSet): existing
// name+language skipped, catalog failure retries silently, failures retry
// MAX_TRIES ticks then post one summary. Bump SEED_KEY to force a fresh pass.

import type { Env } from "../types.js";
import { CLIENT } from "../client.gen.js";
import { kvGet, kvSet } from "../db/queries.js";
import {
  fetchTemplateCatalog,
  findTemplate,
  uploadHeaderSample,
  type CreateTemplateInput,
} from "../services/blast-templates.js";
import { DIRECTIONS_TEMPLATE, resolveDirectionsVideo } from "../services/directions-video.js";
import { seedSet } from "./template-seed-cuestionario.js";

export const SEED_KEY = "tpl_seed:como_llegar:2026-12-17";
export const UPLOAD_TRIES_KEY = `${SEED_KEY}:upload_tries`;
export const MAX_UPLOAD_TRIES = 3;
/** WhatsApp's limit for a video header. */
export const VIDEO_MAX_BYTES = 16 * 1024 * 1024;

/** Pure. The two templates; `handle` = the uploaded sample video. */
export function directionsTemplateInputs(handle: string): CreateTemplateInput[] {
  const cfg = CLIENT.directionsVideo;
  const out: CreateTemplateInput[] = [];
  const add = (lang: "es" | "en", body: string | undefined) => {
    if (!body) return;
    out.push({
      name: `${DIRECTIONS_TEMPLATE}_${lang}`,
      language: lang,
      category: "UTILITY",
      header: { type: "VIDEO", handle },
      body,
      bodyExamples: ["Ana"],
    });
  };
  add("es", cfg?.templateEs);
  add("en", cfg?.templateEn);
  return out;
}

export async function seedDirectionsTemplates(
  env: Env,
  deps: { postNote: (t: string) => Promise<void> },
  doFetch: typeof fetch = fetch,
): Promise<void> {
  if (await kvGet(env.DB, SEED_KEY)) return;
  if (!env.WA_WABA_ID?.trim()) return; // nothing to submit to yet; retry next tick
  const clip = resolveDirectionsVideo(CLIENT.directionsVideo, CLIENT.savedVideos, "es");
  const wanted = directionsTemplateInputs("");
  if (!clip || !wanted.length) return; // this client has no such template

  const catalog = await fetchTemplateCatalog(env, doFetch);
  if (!catalog.ok) {
    console.warn(`[tpl-seed] ${SEED_KEY}: catalog unavailable, retrying next tick: ${catalog.error}`);
    return;
  }
  // The sample video only when a template is still missing.
  let handle = "";
  if (wanted.some((t) => !findTemplate(catalog.templates, t.name, t.language))) {
    let error: string | null = null;
    try {
      const res = await doFetch(clip.url);
      const body = res as unknown as { arrayBuffer(): Promise<ArrayBuffer> };
      const bytes = res.ok ? new Uint8Array(await body.arrayBuffer()) : null;
      if (!bytes) error = `no pude descargar el video (${res.status})`;
      else if (bytes.length === 0 || bytes.length > VIDEO_MAX_BYTES) error = `el video pesa ${bytes.length} bytes (máx. 16 MB)`;
      else {
        const up = await uploadHeaderSample(env, bytes, "video/mp4", doFetch);
        if (up.ok && up.handle) handle = up.handle;
        else error = `muestra de video: ${up.error ?? "error"}`;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (!handle) {
      const tries = (Number(await kvGet(env.DB, UPLOAD_TRIES_KEY)) || 0) + 1;
      await kvSet(env.DB, UPLOAD_TRIES_KEY, String(tries));
      if (tries < MAX_UPLOAD_TRIES) return; // retry next tick
      await kvSet(env.DB, SEED_KEY, "error");
      await deps.postNote(
        `⚠️ Plantilla del video de cómo llegar (${DIRECTIONS_TEMPLATE}) — no se pudo enviar a revisión: ${error}. ` +
          "Para reintentar hay que cambiar SEED_KEY en src/cron/template-seed-directions.ts.",
      );
      return;
    }
  }
  await seedSet(env, deps, doFetch, {
    key: SEED_KEY,
    inputs: () => directionsTemplateInputs(handle),
    label: `Plantilla del video de cómo llegar (${DIRECTIONS_TEMPLATE})`,
  });
}
