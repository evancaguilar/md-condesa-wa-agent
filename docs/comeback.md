# Comeback follow-up

Why (review of 2026-12-17 to 24): 13 leads without a class told the bot when to come back ("hasta enero", "la siguiente semana", "el próximo mes") and 11 of them had nothing scheduled. Separately, every follow-up the bot promised more than 24 hours ahead (`custom`, brain tool `set_followup`) was marked `sent` with nothing sent: the WhatsApp window was closed and that kind had no template.

`src/cron/comeback.ts` covers both.

## What happens

- **Arming** (inbound gate 3-dec', after the declined stop): a statement of the lead's that defers to a date arms ONE `comeback` row for 10:00 CDMX of that date. Month-level dates ("en enero", "el próximo año") land on the first Monday on or after the 2nd; never a Sunday or a closed day; nothing nearer than 20 hours or further than 90 days. Questions ("¿tienen curso en enero?"), statements about our dates and a child's birthday arm nothing. A later date replaces the earlier row. Leads only, WhatsApp only, not while a class is booked.
- **Sending** (cron, kind `comeback`): free text inside the 24 h window, template `comeback_trial_<lang>` outside it. A lead who had already come to the trial when the row was armed gets `comeback_enrol_<lang>`, which carries the online sign-up page.
- **Stops at send time**: not a lead any more, opted out, declined, paused by staff, paid the course, visitor, a class booked, a live hand-off, a running paid course, the lead wrote in the last 3 days, another one-to-one follow-up went out in the last 3 days (or a promised one in the last 10), more than 10 days past its date. It waits (never stacks) for a draft in Aprobar, for another follow-up that is about to go, and 3 days after a bulk send. The send ceiling in `followups.ts` applies too.
- **Promised follow-ups** (`custom`): in the window nothing changes. Outside it the comeback template goes out instead of silence. When that cannot go either, the row is closed as `cancelled` and #wa-leads gets one line with the note, unless the lead simply is no longer someone to chase.

## Templates

Four Marketing templates, submitted once by `src/cron/template-seed-comeback.ts` (kv `tpl_seed:comeback:2026-12-24`): `comeback_trial_es`, `comeback_trial_en`, `comeback_enrol_es`, `comeback_enrol_en`. Bodies are the `comeback*` copy in `clients/md-condesa/client.mjs`, `{{1}}` = first name. Until Meta approves one, its send fails as missing: a comeback tries again the next day (up to 10 days past its date), a promised follow-up closes with a line in #wa-leads, and one Slack note a day names the template.

## Switch

kv `comeback_followups` = "0" turns it off (dashboard switch «Retomar en la fecha que dijo el lead»): nothing new is armed, due rows close without sending, and a promised follow-up outside the window goes back to not being sent (now with a Slack line).

## Backfill (owner)

`POST /admin/api/comeback/backfill` with `{ "days": 30 }` lists the comebacks that the dated deferrals of the last days should have left: last four digits, what the lead said, the date, the variant. It writes nothing. `{ "days": 30, "write": true }` arms them. Nothing is sent from the route; every row still passes the send-time stops on its date.
