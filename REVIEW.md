# Review instructions

This Worker talks to real leads on WhatsApp, and a push to main is a deploy.
Failure here means one of these, and each is always Important:

- A lead is told something untrue about prices, schedule, promos or who a
  promo is for. Facts come from the site repo and the compiled KB, never from
  new prose in the prompt.
- A message is sent that should not be: outside the 24h window without an
  approved template, inside quiet hours (21:30 to 08:00 Mexico City), to
  someone who opted out, as a bulk send, or without Slack approval while
  TRAINING_WHEELS is on.
- A secret ends up in a file, a log line or git.
- The inbound gate order in `src/pipeline/inbound.ts` changes without the
  change being the stated point of the PR.

How to review:

- A claim about behavior needs a file and a line as evidence.
- If a bug is part of a pattern, say so, so every case gets fixed.
- Time math must use Mexico City time and be unit-tested with a fake clock.
- Phones from Airtable must go through `normalizeMxPhone()`.
- New code that reads a D1 column or table must fail soft if the migration
  has not run yet.
- A change to `persona.md`, `intake.md` or `src/brain/` should come with an
  eval run or a new case in `evals/cases/`.
- Skip generated files (`kb/compiled/*`, `src/*.gen.ts`,
  `src/brain/slots.gen.ts`), the lockfile, and anything `scripts/check.sh`
  already checks.
- Style and naming are a Nit. Report five of those at most.
