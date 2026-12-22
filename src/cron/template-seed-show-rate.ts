// One-shot, kv-guarded: SUBMIT the 2026-12-21 templates to Meta from the worker
// (docs/templates.md §22; same mechanics as the other seeders, seedSet):
//  - trial_reconfirm es/en — the second ask of an unanswered class reminder
//    (cron/second-ask.ts), Utility, with the buttons reminder-reply.ts reads;
//  - nudge_d2v2_* / nudge_d7v2_* — the rewritten day-2 / day-7 (Marketing);
//  - post_trial_d3v2* — three days after the class, with the sign-up page.
// Bodies come from the free-form copy so the two never drift. Until Meta
// approves one, its sender uses the template it had (nudges.ts, post-trial.ts)
// or stays quiet (second ask). Bump SEED_KEY to force a fresh pass.

import type { Env, Language } from "../types.js";
import { CLIENT } from "../client.gen.js";
import type { CreateTemplateInput } from "../services/blast-templates.js";
import { OPT_OUT_FOOTER, optOutQuickReply } from "../pipeline/promo-button.js";
import { NUDGE_BOOK_BUTTON, NUDGE_FAR_BUTTON, extendedV2TemplateBody } from "./nudge-copy.js";
import { SECOND_ASK_TEMPLATE } from "./second-ask.js";
import { chainTemplateBody } from "./template-seed-chains.js";
import { seedSet } from "./template-seed-cuestionario.js";

export const SEED_KEY = "tpl_seed:show_rate:2026-12-21";

const LANGS: readonly Language[] = ["es", "en"];
const PROGRAMS = ["adults", "kids", "baby"] as const;

/** Pure. Every template of this pass. */
export function showRateTemplateInputs(): CreateTemplateInput[] {
  const out: CreateTemplateInput[] = [];
  const quick = (text: string) => ({ type: "QUICK_REPLY" as const, text });
  out.push(
    {
      name: `${SECOND_ASK_TEMPLATE}_es`,
      language: "es",
      category: "UTILITY",
      body: "Hola {{1}} 👋 ¿Sigues en pie para tu clase de prueba de {{2}} en MD Condesa? Tu lugar está apartado; si prefieres otro día, te lo cambio.",
      bodyExamples: ["Ana", "hoy a las 7:00 pm"],
      buttons: [quick("Ahí estaré"), quick("Necesito reagendar")],
    },
    {
      name: `${SECOND_ASK_TEMPLATE}_en`,
      language: "en",
      category: "UTILITY",
      body: "Hi {{1}} 👋 Are we still on for your trial class {{2}} at MD Condesa? Your spot is held for you; if another day works better, I can move it.",
      bodyExamples: ["Ana", "today at 7:00 pm"],
      buttons: [quick("I'll be there"), quick("I need to reschedule")],
    },
  );
  for (const program of PROGRAMS) {
    for (const lang of LANGS) {
      const base = { language: lang, category: "MARKETING" as const, footer: OPT_OUT_FOOTER[lang] };
      out.push({
        ...base,
        name: `nudge_d2v2_${program}_${lang}`,
        body: extendedV2TemplateBody("nudge_d2", program, lang),
        bodyExamples: ["Ana"],
        buttons: [quick(NUDGE_BOOK_BUTTON[lang]), quick(NUDGE_FAR_BUTTON[lang]), optOutQuickReply(lang)],
      });
      out.push({
        ...base,
        name: `nudge_d7v2_${program}_${lang}`,
        body: extendedV2TemplateBody("nudge_d7", program, lang),
        buttons: [quick(NUDGE_BOOK_BUTTON[lang]), optOutQuickReply(lang)],
      });
      const copy = (CLIENT.copy as unknown as Record<string, string | undefined>)[
        `postTrialD3${program === "adults" ? "" : program === "kids" ? "Kids" : "Baby"}${lang === "en" ? "En" : "Es"}`
      ];
      if (copy && CLIENT.links.enrol) {
        out.push({
          ...base,
          name: `post_trial_d3v2${program === "adults" ? "" : `_${program}`}_${lang}`,
          body: chainTemplateBody(copy, "post_trial_d3", program, lang),
          bodyExamples: ["Ana"],
          buttons: [optOutQuickReply(lang)],
        });
      }
    }
  }
  return out;
}

export async function seedShowRateTemplates(
  env: Env,
  deps: { postNote: (t: string) => Promise<void> },
  doFetch: typeof fetch = fetch,
): Promise<void> {
  await seedSet(env, deps, doFetch, {
    key: SEED_KEY,
    inputs: showRateTemplateInputs,
    label: "Plantillas de la segunda pregunta, los seguimientos día 2 y 7, y la liga de inscripción",
  });
}
