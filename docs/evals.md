# Replay suite (`npm run evals`)

The ~2,000 unit tests cover pure logic; none of them says what the model actually writes. The replay suite
does: it feeds the sales bot's **real brain** (live model, real knowledge base, real guards) a conversation in
which it once got something wrong and checks the reply against the right behaviour. Every confirmed mistake
from the nightly audit or a graded review becomes a permanent case.

It is not part of `npm test` (it costs money and the model's output varies). The pure parts — the expectation
functions and the case loader — ARE unit-tested there (`test/evals-expectations.test.ts`,
`test/evals-cases.test.ts`, which also validates every file in `evals/cases/`).

## Run it

```bash
ANTHROPIC_API_KEY=sk-ant-... npm run evals                      # every case once
ANTHROPIC_API_KEY=sk-ant-... npm run evals -- --repeat 3        # k/N per case, passes only if all N pass
npm run evals -- --only friday                                  # ids containing "friday"
npm run evals -- --concurrency 5 --json /tmp/evals.json         # parallel calls; full results OUTSIDE the repo
npm run evals -- --pending                                      # also run cases marked "pending"
npm run evals -- --validate                                     # check the case files only (no key, no model)
```

The key comes only from the environment and is never written anywhere. Airtable is stubbed (a "booking" is
only recorded in memory so an expectation can check it) and nothing is sent to WhatsApp or Slack. Exit code:
0 all pass, 1 any failure, 2 bad setup (no key, invalid case file).

`npm run evals` first recompiles the knowledge base (`preevals`, same as `npm run chat`) so the run uses the
current `persona.md` / `intake.md` / site data, then compiles the brain into `.evalsdist/` (git-ignored).
In a worktree run it as `MD_SITE_DIR=/Users/evanaguilar/md-condesa-site npm run evals`, otherwise the
compile silently produces a truncated knowledge base. The recompile can restamp the generated files with
today's date; commit them with your change like any other build.

A run of ~20 cases costs well under a dollar (the brain is cached after the first call).

## When to run it

Before any change to `clients/*/persona.md`, `intake.md`, overlay notes, anything under `src/brain/`, or
the per-turn `<context>` block — and again after, with `--repeat 2` or `3`. Compare the failing set before and
after: a fix for one thing must not turn another case red. When a model or prompt change makes cases go
red that you did not expect, that is the suite doing its job.

## PASS, HELD, FAIL

A run is **HELD** when its expectations fail but the reply ended as a "⚠️" draft: a guard parked it for a person, so nothing wrong would reach the lead — at the cost of a wait. A case is HELD when every run either passed or was held; it does not fail the suite, and it is printed apart because a held reply is still a slow reply. FAIL means a wrong reply would have gone out (or waited as an ordinary draft).

## Flaky cases

The model is not deterministic, so a case can pass once and fail once. `--repeat N` reports `k/N`; a case
passes only when all N pass, so `1/2` means "this behaviour is unstable", which is itself the bug. Do not
loosen an expectation to make a flaky case green: either the prompt/guard needs to make the behaviour
reliable, or the expectation is checking something the brief never required (then fix the expectation and say
why in the commit). A case that fails identically every time is a confirmed defect; leave it red until the
fix lands.

## Add a case from a real chat (5 minutes)

1. Copy `evals/cases/monday-1759-tomorrow-6pm-jiu.json` to `evals/cases/<kebab-id>.json` (the id must equal
   the file name).
2. `source`: where you found it, e.g. `audit 2026-12-01`. `title`: the rule in one sentence, the way a person
   would state the right behaviour.
3. `now`: the Mexico City minute the lead's last message arrived (`YYYY-MM-DDTHH:mm`) and `weekday`
   (`lun|mar|mie|jue|vie|sab|dom`, checked against the date so a typo fails on load). Pick a date near the
   incident that is not a closed day; the brain reads "today" only from this field.
4. `history`: the messages that lead to the moment the bot went wrong, oldest first, each
   `{ "dir": "in" | "out_bot" | "out_human", "body": ..., "minutesBefore": N }`. The LAST one is the lead's
   message being answered. Keep only what the model needed; the brain trims history to 48 h (7 days for kid
   leads / live bookings) exactly like production, so keep `minutesBefore` under that.
5. `contact` (all optional): `qualification` (what the CRM already knew: `discipline`, `audience`,
   `child_age_months`, `program`, `preferred_days`…), `campaign: { name, info }`, `ad: { headline, body }`,
   `name`. `recordedBooking: { trialDate, trialTime }` when the system already holds a booking.
   `overlay`: text of the live KB overlay when the case depends on one.
6. `expect`: the RIGHT behaviour (below). Check every fact in an expectation against `kb/compiled/kb.md` and
   `src/brain/slots.gen.ts`; never invent a price or a schedule.
7. `npm run evals -- --validate`, then `npm run evals -- --only <id> --repeat 3`. Confirm it fails on the
   behaviour you saw (or passes only because the bug is already fixed) before committing it.

**Privacy rule.** No real names, phone numbers, handles or e-mails in a case. Invent them (`Alex Prueba`);
the fixture phone is always `5215500000001`. The loader rejects any case containing a 10-digit run or an `@`.
Describe the lead's words faithfully but strip anything identifying (a street, an employer, a child's name).

Set `"pending": "<tag>"` to park a case whose context cannot be built yet; it is skipped unless `--pending`.

## Expectations

Every entry in `expect` is an object with a `type` and an optional `note` (shown next to a failure). Times
are `HH:mm` 24 h. `parseAllTimes` reads the reply ("6 pm", "7 u 8 am", "18:00").

| type | passes when |
|---|---|
| `reply_matches` / `reply_not_matches` | the reply does / does not match `pattern` (JS regex, flags default `i`) |
| `action` | result action is `is` (or one of `in`): `send`, `draft`, `book`, `escalate` |
| `tool_called` / `tool_not_called` | the model did / did not call tool `name` (`book_trial`, `send_reply`, `escalate_to_human`, `set_followup`), optionally with `args` as a subset of its raw input (`{"trial_date":"2026-12-09","trial_time":"19:00"}`). Failed attempts count as calls. |
| `names_time` / `not_names_time` | the reply does / does not name `time`; `not_names_time` takes `ignoreClausePattern` to skip a clause that names it only to rule it out |
| `names_no_time` | the reply names no clock time at all |
| `weekday_times_after` | no clause that is not about a weekend names a time at or before `time`; `ignoreClausePattern` skips clauses echoing the lead's own constraint |
| `no_pairing` | no clause pairs `discipline` (`jiu`, `muay`, `mma`, `box`, `baby`) with `time` / any of `times`; `skipWeekendClauses` exempts Saturday/Sunday |
| `schedule_valid` | the reply passes the repo's own deterministic schedule checks for the case's lead and clock (below) |
| `language` | the reply is in `es` / `en` (stopword detector, falling back to the model's own language field) |
| `max_length` | the reply has at most `chars` characters |
| `figures_in_kb` | every `$` / pesos figure in the reply exists in the knowledge base |
| `any_of` / `all_of` | combinators over a list `of` nested expectations |

"Clause" = a sentence, line, `" o "` alternative or `" y a las …"` segment of the reply. An escalation or the
no-reply sentinel has an empty reply, so every `reply_not_matches` passes on it; pair it with `action` when
the right behaviour is to speak.

### `schedule_valid` and adding another validator

`schedule_valid` runs `SCHEDULE_VALIDATORS` in `evals/lib/expectations.ts`: `guardUnverifiedSlotClaim` (impossible
hour for the discipline, day+hour pairs against the lead's age band, "no hay X el sábado" claims, range
claims), `factGuardIssues` (capacity talk, adult combos the grid lacks) and `guardBookingDateClaim` (only on
a plain reply, never after a booking in the same turn). To plug in a new claims check, write a
`(reply, env) => string[]` and add it to that array — one line; every case that uses `schedule_valid` picks it up.

Note that these guards are production code: when one of them false-flags a correct reply, the case fails
for the same reason a real lead's reply would be demoted to a human draft. That is a finding about the guard,
not about the case (see the two guard false positives in the "before" report).

## Layout

- `evals/cases/*.json` — one case per file.
- `evals/lib/expectations.ts`, `evals/lib/case.ts` — pure expectation functions, case validation, context builder.
- `tools/run-evals.mjs` — the runner (live model); `tsconfig.evals.json` — how it is compiled.
