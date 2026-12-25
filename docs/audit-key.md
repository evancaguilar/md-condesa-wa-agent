# Read-only audit key

Why: reviews of the bot's chats had to go through the owner's signed-in browser. A cloud session can reach the worker's host but holds no credential, and the admin routes need the owner's cookie.

`src/routes/audit-api.ts` adds `/audit/api/*`, opened by one secret, `AUDIT_READ_KEY`. It reads; it cannot approve, send, edit the KB, flip a switch or change a lead.

## Routes

| Route | What it returns |
| --- | --- |
| `GET /audit/api/ping` | `{ ok, rev }`. 503 `not_configured` until the secret is set. |
| `GET /audit/api/export?since=&until=` | The same export the dashboard uses (7 days at most per call). |
| `GET /audit/api/ops-log?kind=` | Operations log, nightly audit included. |
| `GET /audit/api/switches` | State of every release switch. |
| `GET /audit/api/experiments/price-first-ask` | Price test report. |
| `POST /audit/api/sandbox` | One trial reply from the brain (the Probar tab). Off by default. |

Send the key as `Authorization: Bearer <key>` (or `X-Audit-Key`). The comparison is constant-time. A key shorter than 32 characters counts as not set.

## Limits

- The sandbox costs a real brain turn, so it needs the switch `audit_key_sandbox` turned on in the dashboard and stops at 80 calls per CDMX day (429 `sandbox_cap`).
- One line per hour goes to the ops log while the key is in use (`audit_key_seen`).
- Chats come back with names and phone numbers, as in the dashboard. Whoever holds the key reads them.

## Setup (owner)

1. Cloudflare → Workers → md-condesa-wa-agent → Settings → Variables and secrets: add the secret `AUDIT_READ_KEY`, 32 characters or more. Never in `wrangler.jsonc`, git or any file.
2. To let cloud sessions use it: in the project's cloud environment, add a network secret for host `md-condesa-wa-agent.evancaguilar.workers.dev` with header `Authorization` and value `Bearer <the same key>`. Sessions then call the routes without ever seeing the key.
3. To revoke: delete or change the secret. The routes answer 503 or 401 at once.
