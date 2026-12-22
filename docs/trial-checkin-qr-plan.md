# Trial-class QR check-in — plan (DRAFT v2, 2026-11-11)

Status: **agent side (§4, §6.3) built on branch `feat/trial-qr` behind `features.trialQr` (off), 2026-11-24 — see "Built (agent side)" at the end. Kiosk (§3) built separately.** Earlier: on hold until the new reception Chromebook arrives (Evan, 2026-11-11). v2 folds in Evan's answers from 2026-11-11 (§9).
Repos touched: `~/md-checkin` (kiosk, phase 1), `~/md-condesa-wa-agent` (QR send, phase 2), Airtable (phase 3).

## 1. Why

The bigger win is that **trial attendance gets marked without anyone having to remember**, and the welcome is a bonus. Today:

- **11–12.5% of past trials are never marked** in `Resultado Clase Prueba` (system review 2026-11-09).
- At class start + 2 h the bot sends `no_show_hoy` to anyone not marked `Asistió`. **So a visitor who came and was never marked gets "we missed you."** A scan prevents that.
- Attended → enrolled is 37.6%, and 89% of enrolments happen within 3 days. The post-trial chain only starts once `Asistió` is set.
- Attendance also drives per-ad "$/show" and the Meta CAPI events.

The QR is the fast path, not the only one. The kiosk also gets a **"Pruebas de hoy" list** (tap the name) and name search, so phase 1 works before any QR is sent.

## 2. The experience

1. **Booking confirmation, now with their QR.** It goes out as **one message: the QR image with the confirmation text as its caption** (§4). No new messages.
2. **When they confirm attendance** (they answer the day-before reminder or tap "Ahí estaré" on the same-day one), **the bot's reply carries the QR again** (Evan, 2026-11-11). It's the last thing in the chat when they walk in, which matters because 91% of trials are booked for a later day and by then the confirmation is several messages up. The reply already exists today, so there's still no new message. And since they just wrote to us, the window is open: a regular image works, with no template or Meta review needed.
3. **Arrival.** They show the QR to the gun or camera. The kiosk plays a distinct beep and shows a **blue/gold "CLASE DE PRUEBA" screen** (not the green/red of members):
   - **Who trains** (`Quién entrena`: the child's name for kids, with "lo trae: …"), age, program + activity.
   - **Their class**, e.g. "Muay Thai 7:00 PM". If it's booked for another day: an amber warning (§5).
   - **Coach brief** from the questionnaire: `Motivo principal`, `Meta 6 meses`, `Lesiones / cuidados`, "¿Hay algo que deberíamos saber…?". If it wasn't answered: "Sin cuestionario".
   - **No waiver for trials** (Evan, 2026-11-11). The responsiva stays in the student kit after enrolment, as it is now.
4. **Automatically:** `Asistió` is written to `Resultado Clase Prueba`. Within ~5 min the bot's result watcher reacts the same way it does to a manual mark: it cancels the no-show chain, starts post-trial, and fires CAPI.
5. **If they enrol, the same QR becomes their permanent member QR** (§6). They don't need a new code.

## 3. Phase 1 — kiosk (`~/md-checkin`)

**QR format.** `https://mdcondesa.com/checkin?Lead=<Leads recId>`. The parameter is `Lead`, not `Prueba`, because the same code will be the member's permanent QR. **Gotcha:** today `encolarScan` grabs any `rec…` id (`RE_REC`, `public/app.js:19`; keyboard path `:929`), so a Lead id would be looked up as an Alumno and fail. Parsing must check `Lead=` first. `?Alumno=` keeps the current behaviour, and printed badges are untouched.

**Worker (`src/index.js`).** Today the proxy can't see Leads, by design. Instead of widening the generic proxy, add **three narrow routes** behind the same `MD_CLAVE`:

| Route | Does |
|---|---|
| `GET /api/lead/<recId>` | Resolve a scan. **If the Lead has an `Alumnos` link → returns `{tipo:"alumno", alumnoId}`** and the kiosk continues with the normal member flow (vigencia + Sesiones). Otherwise → `{tipo:"prueba", …}` with only the fields in §2. **No phone, no email, no payments** sent to the browser. |
| `POST /api/lead/<recId>/llego` | Read `Resultado Clase Prueba`, add `Asistió`, drop `No asistió`, keep everything else (same rule as the agent's `agenda-core.nextResultValue`). Writes **that one field only**. Idempotent. |
| `GET /api/pruebas/hoy` | Leads whose `Fecha Clase Prueba` falls on today's **CDMX** date: name, time, arrived yes/no. |

Field names live in one map in the Worker (mirroring `airtableLeads` in the agent's `client.mjs`).

**Kiosk UI.**
- The trial screen (§2) goes through the same `encolarScan` queue and the same 10 s dedupe.
- "Pruebas de hoy" panel: a tap = the same as a scan. At class start + 15 min, anyone who hasn't arrived turns amber so reception can message them from the dashboard. A human decides; nothing sends automatically.
- Name search also covers today's trials.
- Tests (`node --test`, fake clock): scan parsing (Lead / Alumno / junk), "is it today in CDMX", the result merge, the field whitelist, and the Lead→Alumno resolution.

**Chromebook (the new reception device).**
- The kiosk is already Chrome-only, so the move is natural. The pieces the kiosk uses (USB scanner via Web Serial, camera, `BarcodeDetector`) are Chrome features available on ChromeOS. **Verify on the device on day 1:** connect the scanner in "USB CDC" mode, give camera permission, and do one scan of each type.
- What doesn't carry over: `start.command` (the macOS local fallback) and the macOS steps in `HOJA RECEPCION.txt` (Login items). On ChromeOS: Settings → "On startup" → open the check-in page, and pin the tab. **I'll redo the reception sheet for ChromeOS** when the Chromebook arrives.
- No local fallback without internet. It stays as now: scans that fail go to "Por confirmar".

**Size:** ~1 day.

## 4. Phase 2 — send the QR (`~/md-condesa-wa-agent`)

The student kit already does the hard part: `src/services/qr-png.ts` draws the PNG in the worker, with media upload and `sendImage`.

**Confirmation = image + caption.** Every confirmation path goes through `personalizeBookingConfirmation` / `sendFirstClassConfirmation` (`src/services/cuestionario.ts`): brain, approved draft, human registration, web form. Only the final send changes:
- The text (brain/staff + signed link + closing) becomes the **caption** of the QR image. The limit is 1,024 characters; if the text runs longer, send text then image (it can't be cut).
- Nothing is lost: `preview_url` is already `false` (`src/services/wa.ts:108`), so there was never a link card. The link stays tappable in the caption.
- Under training wheels, staff approve **the text** in Slack exactly as now, and the image is attached at send time. The Slack card says "📷 + QR" so nobody is surprised.
- The booking video keeps going out right after (`afterBookingConfirmed`). Nothing changes there.
- **Closed window** (mostly web-form bookings): the `primera_clase*` templates need **image-header versions** → new seed key + Meta review (Utility). Until they're approved, the current templates go out without the QR. Soft fallback.
- No date or no record → plain text as now. The QR never blocks a confirmation.

**QR again on the attendance confirmation** (Evan, 2026-11-11). The reminders themselves stay as they are (text, same templates). What changes is the **reply when the lead confirms**: they tap "Ahí estaré" on the same-day one, or answer "sí / ahí estaré" to the day-before one. The bot's answer goes out as the QR image with its text as the caption. Details to resolve when building:
- **Detecting "confirmed":** the quick-reply button arrives as a known inbound payload (deterministic). A free-text "sí" after the day-before reminder goes through the brain, which must mark the intent (e.g. a `confirmed_attendance` flag in the route result) for the QR to be attached. The QR isn't attached to just any reply.
- **Once per Leads record, ever** (kv `trial_qr_reconfirm:<record>`; Evan 2026-12-21: two QRs in all, booking + first confirm). The booking QR is likewise once per record (`trial_qr_book:<record>`).
- Under training wheels, staff approve the text, and the image is added at send time (the Slack card says "📷 + QR").
- The window is always open (they just wrote), so there are no new templates for this part.

**Flag** `features.trialQr` (off by default; **add it to the compile-kb whitelist**, a known gotcha). Kill switch = the flag. On the first QR sent, stamp the Leads checkbox `QR prueba enviado` (new, §6).

**Size:** ~1–1.5 days + Meta review of the image versions of `primera_clase*` (es/en × adultos/kids/bfc, Utility). The QR on the attendance confirmation needs no templates.

## 5. Edge cases

- **Wrong day** (booked Thursday, comes Tuesday): amber screen, no auto-mark, button "Sí, tomó clase hoy".
- **No date / cancelled**: shows the lead + "sin clase agendada" + the button.
- **Rebooking** after a no-show: same Leads row → same QR. Nothing new to send; the new confirmation carries the same image.
- **Siblings on one phone**: if each booking is its own Leads row, each gets its own QR. **To verify** how a shared row is handled (the "#1 row" case in `followups.ts`). If two kids share one row, the kiosk asks "¿Quién entrena hoy?".
- **No internet**: same as now, it goes to "Por confirmar".
- **Visitor scans their own QR with the phone camera**: it opens `mdcondesa.com/checkin?…`, **which doesn't exist on the site** (members' QRs have the same problem today). Optional small page: "Muestra este código en recepción 🥋".

## 6. Phase 3 — one QR for life (trial → member)

Evan wants the trial QR to keep working after enrolment. **Scanning already works with phase 1 alone:** the Worker sees the Lead's `Alumnos` link (↔ `Lead Original`) and checks them in as a member. What's missing is that **everything else stops making a second code**:

1. **Airtable (Evan or me via MCP, with your OK):**
   - Leads: checkbox `QR prueba enviado` (the agent stamps it) + formula `Record ID` = `RECORD_ID()`.
   - Alumnos: lookups of both through `Lead Original`. The **`QR Code` formula** becomes: if the Lead got a trial QR → `…/checkin?Lead=<lead id>`, otherwise → `…/checkin?Alumno=<own id>` (as now).
   - **Current members don't change** (their lead never got a trial QR), so no printed badge stops matching.
2. **Read the `QR Code` field instead of rebuilding the string** in the 4 places that build it today with the Alumno id: `airtable-automation-qr.js` (`PREFIX`, l.2309), `sync-qr.html`, `badges.html` (md-checkin) and `checkinUrl()` in the agent's `qr-png.ts` (student kit).
3. **Student kit on enrolment:** if the Lead has `QR prueba enviado`, it re-sends **the same image** with a member caption ("Este mismo QR de tu clase de prueba ya es tu acceso de alumno 🥋 …"). It doesn't make a new one, and it covers people who lost the original.
4. **Duplicate Leads rows** (site form twin, front desk): if enrolment was marked on the *other* row, the QR's Lead has no Alumno link. Worker fallback: look up the Alumno by the Lead's phone (`normalizeMxPhone`, server-side, never sent to the browser). If there are 2+ matches → "¿Quién entrena hoy?".

**Size:** ~0.5–1 day + the Airtable fields.

## 7. Reception SOP (draft for Fer / front desk)

> **Clase de prueba — cómo registrar la llegada**
> 1. La persona enseña su QR (viene en su confirmación de reserva y otra vez cuando confirma que viene). Escanéalo como una credencial.
> 2. Sale la pantalla **azul "CLASE DE PRUEBA"**: salúdala por su nombre, dile a qué clase entra y avísale al coach.
> 3. ¿No trae el QR? Búscala en **"Pruebas de hoy"** y tócala. Es lo mismo.
> 4. Pantalla **ámbar "su clase es otro día"**: pregunta y, si sí toma clase hoy, toca "Sí, tomó clase hoy".
> 5. Ya no hace falta marcar "Asistió" en Airtable ni en el panel: el escaneo lo hace solo.
> 6. Si se inscribe, **su mismo QR sirve para siempre**. No hay que darle otro.

## 8. How we'll know it worked

| Metric | Before (2026-11-09) | Target |
|---|---|---|
| Past trials with no result | 11–12.5% | < 2% |
| `no_show_hoy` sent to someone who did come | unknown | 0 |
| Trial arrivals by QR vs. list | – | QR > 50% by week 3 |
| Class start → `Asistió` | hours/days | < 10 min |
| Attended → enrolled | 37.6% | watch only |

No show-rate A/B: at ~10 bookings/day it would take ~4 weeks just to see a large effect.

## 9. Decisions

Settled (Evan, 2026-11-11):
- The QR goes **in existing messages**: the **booking confirmation** (image + caption) and **again in the reply when they confirm attendance** the night before / day of. No new message.
- **Build waits for the new Chromebook** so the kiosk is built and tested on it (reminder on Saturday 2026-11-14).
- **Waiver is not mandatory** for trials; it isn't shown on the trial screen.
- **One QR for life:** the trial QR = the permanent member QR (§6).
- Reception moves to a **Chromebook** within days; build and test for Chrome on ChromeOS.

Still open:
1. **OK to give the kiosk the 3 narrow Leads routes** (§3)? md-checkin's CLAUDE.md asks for explicit permission to widen access.
2. **OK to show the coach brief (goals, injuries) on the reception screen?** Alternative: only on tap.
3. **OK for the Airtable fields/formula in §6** (I can create them via MCP, or you do it).
4. Deploys: md-checkin = `wrangler deploy` to the md-condesa account (local wrangler is on the wrong one) → **you deploy**. The agent = push to main, with your OK.

## Built (agent side) — 2026-11-24, branch `feat/trial-qr`, NOT LIVE

Flag `features.trialQr` (off). Go-live: kiosk with `?Lead=` deployed → Evan OKs the draft copy → flip the flag. Details in docs/STATUS.md (2026-11-24).

What matches §4 / §6: the confirmation goes as ONE image (QR) with the text as caption on every free-form confirmation path; the QR rides again on the reply to the attendance confirm, once per phone per CDMX day (`trial_qr_reconfirm:<phone>:<date>`); the student kit re-sends the same Lead QR with a member caption.

Deviations:
- **Closed-window templates get no QR in v1** (`primera_clase*`, `cuestionario_invite*`, `trial_confirm`): no image-header versions were made or submitted.
- **Text over 1,024 chars** goes as plain text alone, not "text then image" (§4 said text then image): that would be an extra message.
- **"sí" after the day-before reminder** is detected deterministically, not by a brain flag: a fixed list of short affirmatives, matched as the whole message, only while that reminder (≤ 12 h old) is the newest outbound message. Anything else still goes to the brain as today.
- **The confirm reply** is the QR with a fixed caption (`trialQrReconfirm*`), no brain turn and no approval — it replaces the silence (or `reminderAckEs/En`), it is not a brain reply with an image attached.
- **§6.1–6.2 deferred** (Airtable `QR prueba enviado` checkbox, `Record ID`, the `QR Code` formula change, reading `QR Code` instead of rebuilding it): the agent writes nothing to Airtable. The kit decides from the kv marker `trial_qr_sent:<lead>` plus "the Lead links to exactly one Alumno" instead. Until §6.1 exists, the Alumnos `QR Code` formula (badges, `sync-qr.html`) still encodes `?Alumno=`.
- Human registration (staff write their own confirmation in the chat) gets no QR; only the bot's sends do.

## 2026-12-15 — committed, merged with main, attendance drives the follow-ups

Branch `feat/trial-qr` is committed and current with `origin/main`; the kiosk's QR work is committed in `~/md-checkin` (branch `feat/trial-qr`, coach page left out). Still not pushed, not deployed, flag off.

- §2 step 4 says the watcher reacts "within ~5 min": it is up to 15 min (`minute % 15 < 5`).
- New: attendance on any Leads row of the phone beats the no-show chain (kv `trial_attended:<phone>:<date>`, see docs/STATUS.md 2026-12-15). This covers the duplicate-row case of §6.4 for follow-ups.
- §5 "Wrong day" and "No date" are still open on the follow-up side: the kiosk marks "Asistió" but the post-trial chain is timed from the booked date (nothing is armed when that date is more than a day ahead or missing). Proposed: the "Sí, toma clase hoy" button also writes `Fecha Clase Prueba` = now. Needs Evan's OK (second field the kiosk would write).

