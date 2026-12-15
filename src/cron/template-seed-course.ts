// One-shot, kv-guarded: SUBMIT the paid-course templates to Meta from the
// worker (2026-12-08, Curso de Invierno). The course follow-ups
// (cron/course-followups.ts) fall back to them when the 24 h window is closed,
// and only once the catalog shows them APPROVED — until then a closed window
// cancels the row, as before.
//
// Inputs come from client.mjs `courses[].templates` of every course still
// live: Spanish, MARKETING, no body variables, the opt-out footer, and three
// buttons in this order: «Quiero apartar lugar» (quick reply → an ordinary
// brain turn), the one-tap opt-out quick reply, «Ver el curso» (landing page,
// utm_medium=template).
//
// Same pattern as template-seed-chains.ts: a name+language Meta already holds
// (any status) is skipped, a catalog read failure retries next tick silently, a
// failed creation retries up to MAX_TRIES ticks and THEN posts one summary.
// Bump SEED_KEY to force a fresh pass.

import type { Env } from "../types.js";
import type { CourseConfig } from "../client-config.js";
import { kvGet, kvSet } from "../db/queries.js";
import { CLIENT } from "../client.gen.js";
import {
  countVars,
  createTemplate,
  FOOTER_MAX,
  fetchTemplateCatalog,
  findTemplate,
  type CreateTemplateInput,
} from "../services/blast-templates.js";
import { OPT_OUT_FOOTER, optOutQuickReply } from "../pipeline/promo-button.js";
import { courseLink, courseLive, pricesInText } from "../services/course.js";

export const SEED_KEY = "tpl_seed:course:invierno-2026";
export const SEED_PROGRESS_KEY = `${SEED_KEY}:progress`;
export const MAX_TRIES = 3;

/** Meta's limits for what these templates use. */
export const BODY_MAX = 1024;
export const BUTTON_TEXT_MAX = 25;

/** Pure. Every course template to submit, in order (courses still live at `now`). */
export function courseTemplateInputs(
  now: number = Math.floor(Date.now() / 1000),
  courses: readonly CourseConfig[] = CLIENT.courses ?? [],
): CreateTemplateInput[] {
  const out: CreateTemplateInput[] = [];
  for (const c of courses) {
    if (!courseLive(c, now) || !c.templates || !c.landingUrl) continue;
    const reserve = c.templateButtons?.reserve;
    const page = c.templateButtons?.page ?? "Ver el curso";
    for (const key of ["info", "earlyPrice", "dates"] as const) {
      const t = c.templates[key];
      if (!t) continue;
      out.push({
        name: t.name,
        language: "es",
        category: "MARKETING",
        body: t.body,
        footer: OPT_OUT_FOOTER.es,
        buttons: [
          ...(reserve ? [{ type: "QUICK_REPLY" as const, text: reserve }] : []),
          optOutQuickReply("es"),
          { type: "URL" as const, text: page, url: courseLink(c, "template") },
        ],
      });
    }
  }
  return out;
}

/** Pure. What would make Meta (or our rules) refuse a course template input. [] = ok. */
export function courseTemplateProblems(input: CreateTemplateInput, prices: readonly number[]): string[] {
  const out: string[] = [];
  if (!/^[a-z0-9_]{1,512}$/.test(input.name)) out.push(`${input.name}: nombre inválido`);
  if (input.body.length > BODY_MAX) out.push(`${input.name}: texto de ${input.body.length} > ${BODY_MAX}`);
  if (input.body.includes("{{") || countVars(input.body) > 0) out.push(`${input.name}: el texto lleva variables`);
  if ((input.footer ?? "").length > FOOTER_MAX) out.push(`${input.name}: pie > ${FOOTER_MAX}`);
  for (const b of input.buttons ?? []) {
    if (b.text.length > BUTTON_TEXT_MAX) out.push(`${input.name}: botón «${b.text}» > ${BUTTON_TEXT_MAX}`);
    if (b.type === "URL" && (b.url.includes("{{") || !/^https:\/\//.test(b.url))) out.push(`${input.name}: URL del botón inválida`);
  }
  for (const p of pricesInText(input.body)) if (!prices.includes(p)) out.push(`${input.name}: $${p} no está en prices`);
  const optOut = optOutQuickReply("es").text;
  if (!(input.buttons ?? []).some((b) => b.type === "QUICK_REPLY" && b.text === optOut)) {
    out.push(`${input.name}: falta el botón «${optOut}»`);
  }
  return out;
}

interface Progress {
  tries: number;
  created: string[];
}

function readProgress(raw: string | null): Progress {
  try {
    const p = JSON.parse(raw ?? "") as Partial<Progress>;
    return { tries: Number(p.tries) || 0, created: Array.isArray(p.created) ? p.created.map(String) : [] };
  } catch {
    return { tries: 0, created: [] };
  }
}

export async function seedCourseTemplates(
  env: Env,
  deps: { postNote: (t: string) => Promise<void> },
  doFetch: typeof fetch = fetch,
): Promise<void> {
  if (await kvGet(env.DB, SEED_KEY)) return;
  if (!env.WA_WABA_ID?.trim()) return; // nothing to submit to yet; retry next tick
  const inputs = courseTemplateInputs();
  if (!inputs.length) return; // no live course with templates

  const catalog = await fetchTemplateCatalog(env, doFetch);
  if (!catalog.ok) {
    console.warn(`[tpl-seed] course: catalog unavailable, retrying next tick: ${catalog.error}`);
    return;
  }
  const exists = (name: string, lang: string) => !!findTemplate(catalog.templates, name, lang);
  const progress = readProgress(await kvGet(env.DB, SEED_PROGRESS_KEY));
  const createdNames = new Set(progress.created.map((c) => c.split(" ")[0]!));
  const failed: string[] = [];
  const skipped: string[] = [];
  for (const input of inputs) {
    if (exists(input.name, input.language)) {
      if (!createdNames.has(input.name)) skipped.push(input.name);
      continue;
    }
    const r = await createTemplate(env, input, doFetch);
    if (r.ok) progress.created.push(`${input.name}${r.status ? ` (${r.status})` : ""}`);
    else failed.push(`${input.name}: ${r.error ?? "error"}`);
  }

  progress.tries += 1;
  if (failed.length && progress.tries < MAX_TRIES) {
    await kvSet(env.DB, SEED_PROGRESS_KEY, JSON.stringify(progress));
    return;
  }
  await kvSet(env.DB, SEED_KEY, failed.length ? "error" : "ok");
  await kvSet(env.DB, SEED_PROGRESS_KEY, JSON.stringify(progress));
  const parts = [
    progress.created.length ? `enviadas a revisión: ${progress.created.join(", ")}` : "",
    skipped.length ? `ya existían: ${skipped.join(", ")}` : "",
    failed.length ? `fallaron: ${failed.join(" · ")}` : "",
  ].filter(Boolean);
  await deps.postNote(
    `${failed.length ? "⚠️" : "📝"} Plantillas del Curso de Invierno (ventana cerrada) — ${parts.join(" — ") || "nada que hacer"}.` +
      (failed.length
        ? " Revisa WhatsApp Manager; para reintentar hay que cambiar SEED_KEY en src/cron/template-seed-course.ts."
        : " Meta las revisa (suele tardar minutos); los seguimientos del curso las usan con la ventana cerrada en cuanto queden APPROVED."),
  );
}
