// One-shot, kv-guarded: SUBMIT the comeback templates to Meta from the worker
// (same mechanics as the other seeders, seedSet). Four Marketing templates,
// {{1}} = first name, bodies straight from the free-form copy in client.mjs so
// the two never drift:
//  - comeback_trial_es / _en — the date a lead gave us arrived ("hasta enero"),
//    or a follow-up we promised is due and the 24 h window is closed;
//  - comeback_enrol_es / _en — the same for a lead who already came to the
//    trial and put off the sign-up (carries the online sign-up page).
// Until Meta approves one its send fails as "missing": a comeback tries again
// the next day, and one throttled Slack note says which template is waiting
// (cron/followups.ts).
// Bump SEED_KEY to force a fresh pass.

import type { Env, Language } from "../types.js";
import type { CreateTemplateInput } from "../services/blast-templates.js";
import { OPT_OUT_FOOTER, optOutQuickReply } from "../pipeline/promo-button.js";
import { comebackTemplateBase, comebackTemplateBody, type ComebackVariant } from "./comeback.js";
import { NUDGE_BOOK_BUTTON } from "./nudge-copy.js";
import { seedSet } from "./template-seed-cuestionario.js";

export const SEED_KEY = "tpl_seed:comeback:2026-12-24";

const LANGS: readonly Language[] = ["es", "en"];
const VARIANTS: readonly ComebackVariant[] = ["trial", "enrol"];

/** Pure. Every template of this pass (none when the client has no comeback copy). */
export function comebackTemplateInputs(): CreateTemplateInput[] {
  const out: CreateTemplateInput[] = [];
  for (const variant of VARIANTS) {
    for (const lang of LANGS) {
      const body = comebackTemplateBody(variant, lang);
      if (!body) continue;
      out.push({
        name: `${comebackTemplateBase(variant)}_${lang}`,
        language: lang,
        category: "MARKETING",
        footer: OPT_OUT_FOOTER[lang],
        body,
        bodyExamples: ["Ana"],
        buttons:
          variant === "trial"
            ? [{ type: "QUICK_REPLY", text: NUDGE_BOOK_BUTTON[lang] }, optOutQuickReply(lang)]
            : [optOutQuickReply(lang)],
      });
    }
  }
  return out;
}

export async function seedComebackTemplates(
  env: Env,
  deps: { postNote: (t: string) => Promise<void> },
  doFetch: typeof fetch = fetch,
): Promise<void> {
  await seedSet(env, deps, doFetch, {
    key: SEED_KEY,
    inputs: comebackTemplateInputs,
    label: "Plantillas para retomar en la fecha que dijo el lead",
  });
}
