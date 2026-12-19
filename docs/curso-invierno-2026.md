# Curso de Invierno 2026: follow-ups, templates and campaign text

Status 2026-12-08: proposal on branch `feat/curso-invierno-ventas` (local, not pushed). Nothing here is live until Evan approves the copy and the merge. Offer facts come from `md-condesa-site/curso-de-invierno/config.js` and `clients/md-condesa/client.mjs → courses`.

## 1. Follow-up sequence (per lead on the course track)

At most 4 messages per lead, each kind once, 18 h apart at least, at most 2 of them as Meta templates. Every existing stop applies (opt-out, declined, hand-off to a person, buy intent, human override, draft waiting in Aprobar, visitor, not a lead). A reply from the parent restarts the timing from that reply.

| # | Kind | When | Window open (free-form) | Window closed (template) |
|---|---|---|---|---|
| 1 | `course_same_day` | 2 h after the parent's last message, only between 08:00 and 21:00 | page link + question | never (not sent) |
| 2 | `course_next_day` | 22 h after the last message | prices from $650 + link | `curso_invierno_info_es` (until Dec 15), then `curso_invierno_fechas_es` |
| 3 | `course_early_price` | Dec 14, 11:00–16:00 spread per lead ("mañana"); Dec 15 if armed that day ("hoy") | pronto pago reminder + link | `curso_invierno_pronto_pago_es` |
| 4 | `course_last_call` | Dec 18, 11:00–16:00 spread per lead | "empieza este lunes" + link | `curso_invierno_fechas_es` |

Template sends: 09:00–20:30 only, 6 per 5-minute tick, 150 per day, never the same template twice to one lead. Until Meta approves a template, a closed window cancels the row (as today).

### Free-form copy

1a. Same day, age unknown
> Hola{nombre}, te dejo la página del Curso de Invierno con fotos, fechas, horarios y precios: {link} Hay grupos de 3 a 5 años, de 6 a 12 y de 13 en adelante. Qué edad tiene tu hijo o hija?

1b. Same day, age known
> Hola{nombre}, te dejo la página del Curso de Invierno para que la veas con calma o la compartas en casa: {link} Ahí están las fotos y videos, lo que incluye y todas las opciones: curso completo, por semana o por día, de 9 am a 2 pm o de 9 am a 12 pm. Si inscribes a dos o más hermanos, cada uno tiene 10% de descuento. Qué duda te resuelvo?

2a. Next day, age unknown
> Hola{nombre}, te escribo para seguir con el Curso de Invierno. Son 9 días de lunes a miércoles (21 al 23 y 28 al 30 de diciembre, 4 al 6 de enero), de 9 am a 2 pm o de 9 am a 12 pm, aquí en la Condesa. Hay grupos de 3 a 5 años, de 6 a 12 y de 13 en adelante. Qué edad tiene tu hijo o hija?

2b. Next day, age known (through Dec 15)
> Hola{nombre}, te escribo para seguir con el Curso de Invierno. Tu peque entraría al grupo de {grupo}. El curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm con pronto pago hasta el 15 de diciembre. Si prefieres empezar con menos, una semana queda desde $1,550 y un día desde $650. Aquí está todo: {link} Te aparto su lugar?

2c. Next day, age known (from Dec 16)
> Hola{nombre}, te escribo para seguir con el Curso de Invierno. Tu peque entraría al grupo de {grupo}. El curso completo cuesta $7,970 de 9 am a 2 pm o $5,470 de 9 am a 12 pm, y también puede venir una semana desde $1,970 o un día desde $800. Aquí está todo: {link} Te aparto su lugar?

3. Pronto pago reminder ({cuando} = "mañana" on Dec 14, "hoy" on Dec 15)
> Hola{nombre}, te escribo porque {cuando} es el último día del precio de pronto pago del Curso de Invierno. El curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm hasta el 15 de diciembre, y después regresa a $7,970 y $5,470. Aquí puedes ver todo: {link} Te aparto el lugar de tu peque?

4. Last call (Dec 18)
> Hola{nombre}, el Curso de Invierno empieza este lunes 21 de diciembre. Tu peque puede venir al curso completo, una semana o un solo día, de 9 am a 2 pm o de 9 am a 12 pm. Fechas y precios: {link} Te aparto su lugar?

`{link}` = `https://mdcondesa.com/curso-de-invierno/?utm_source=whatsapp&utm_medium=bot&utm_campaign=curso-invierno-2026`

## 2. Meta templates (Spanish, MARKETING, no variables)

Footer on all three: `Toca «No recibir mensajes» para darte de baja.`
Buttons on all three: quick reply `Quiero apartar lugar` · quick reply `No recibir mensajes` (one-tap baja) · URL `Ver el curso` → the landing page with `utm_medium=template`.

`curso_invierno_info_es`
> Hola, te escribimos de MD Condesa porque nos pediste información del Curso de Invierno para niños y adolescentes. Son 9 días de lunes a miércoles: 21 al 23 y 28 al 30 de diciembre, y 4 al 6 de enero, de 9 am a 2 pm o de 9 am a 12 pm. Puedes inscribir el curso completo, una semana o un solo día. Con pronto pago hasta el 15 de diciembre, el curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm, y si inscribes hermanos cada uno tiene 10% de descuento. En la página están las fotos, lo que incluye y todos los precios. Si quieres apartar lugar o tienes dudas, contéstanos por aquí.

`curso_invierno_pronto_pago_es`
> Hola, te escribimos de MD Condesa. El precio de pronto pago del Curso de Invierno termina el martes 15 de diciembre: el curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm, y después regresa a $7,970 y $5,470. Si inscribes hermanos, cada uno tiene 10% de descuento adicional. Si quieres apartar el lugar de tu hijo o hija, contéstanos por aquí.

`curso_invierno_fechas_es`
> Hola, te escribimos de MD Condesa. El Curso de Invierno para niños y adolescentes empieza el lunes 21 de diciembre. Puedes inscribir el curso completo (21 al 23 y 28 al 30 de diciembre, 4 al 6 de enero), una sola semana o un solo día, de 9 am a 2 pm o de 9 am a 12 pm. En la página están las fechas, lo que incluye y los precios. Si quieres apartar lugar, contéstanos por aquí.

## 3. Campaign #17 text (panel → Campañas → «Curso de Invierno 2026» → info)

Only these parts change; everything else in the current text stays. Edit at the same time as the merge, because the current text tells the bot not to send links.

Replace the block «REGLAS PARA DAR PRECIOS» with:

```
REGLAS PARA DAR PRECIOS
- En cuanto sepas la edad, da en la MISMA respuesta el grupo, el horario y el precio. No preguntes "¿te paso los precios?".
- Empieza por el curso completo de 9 am a 2 pm con su precio normal y el de pronto pago. En esa misma respuesta agrega una línea con las opciones más económicas: de 9 am a 12 pm el curso completo queda en $3,470 con pronto pago, y también se puede por semana o por día.
- La primera vez que des precios, manda la página del curso.
- No hay precio especial por 2 semanas: cuestan lo mismo que 2 semanas sueltas (por ejemplo $4,500 en pronto pago de 9 am a 2 pm). Si piden 2 semanas de 9 a 2 en pronto pago, puedes comentar que por $470 más tienen el curso completo con todos los bonos.
- Anticipos, apartados sin pago, pagos parciales o cualquier negociación de precio: escala a humano.

PÁGINA DEL CURSO: https://mdcondesa.com/curso-de-invierno/
Tiene fotos y videos, lo que incluye, fechas, todos los precios y una calculadora. Mándala cuando des precios por primera vez, cuando pidan fotos, más información o algo para compartir en casa, y cuando quieran apartar.

HERMANOS: al inscribir 2 o más niños de la misma familia, cada uno tiene 10% de descuento, y se suma al pronto pago. Ejemplo: dos hermanos en curso completo de 9 am a 2 pm con pronto pago pagan $8,946 en lugar de $9,940. Si mencionan 2 o más niños, dilo sin que lo pidan.

MESES SIN INTERESES: hay 3 meses sin intereses con tarjeta de crédito para las primeras familias que se inscriban; son limitados. No digas cuántos quedan.
```

In «QUÉ TRAER» add: `Chanclas para ir al baño. Hay bebedero para rellenar la botella.`

In «ESCALA A HUMANO» replace the first bullet and delete the sibling-discount bullet and the words "meses sin intereses":

```
- Quiere inscribirse, apartar o pagar: mándale la página del curso, dile que alguien del equipo le escribe en unos minutos con la liga de pago, y llama escalate_to_human.
```

And replace the example «Quiere inscribirse»:

```
- Quiere inscribirse: "Excelente 🙌 Aquí puedes ver todo y elegir tu opción: https://mdcondesa.com/curso-de-invierno/ En unos minutos alguien de nuestro equipo te escribe con la liga de pago para apartar el lugar de tu hijo."
```

When the page charges online (`mpPublicKey` set in the site's `config.js` and `payOnline: true` in `client.mjs`), the close becomes "puedes apartar y pagar aquí" and the person only helps on request.

## 4. Facts from Evan (2026-12-08), to add to the campaign text

- Parents can stay or drop off and pick up, either is fine.
- The day has one 30-minute food break and a second, shorter free-time break.
- Teens: 13 años en adelante. They train with the adults; a 13 or 14 year old who prefers the kids group can join it.

## 5. Paid signal from the site

Added 2026-12-08 (branch `feat/course-paid-webhook`, NOT merged, NOT deployed). The page charges online; this tells the bot a family paid so it stops chasing them.

**Secret (set on BOTH sides, same value):** `COURSE_PAID_SECRET` — Worker secret on `md-condesa-wa-agent` (Cloudflare → Workers → Settings → Variables and Secrets → type Secret) and Pages secret on `md-condesa-site`. A long random string (for example `openssl rand -hex 32`). Until it is set on the Worker, the route answers 503 to every call.

**Request** (server to server, from the site's Pages Function, never from the browser):

```
POST https://md-condesa-wa-agent.evancaguilar.workers.dev/api/course/paid
Authorization: Bearer <COURSE_PAID_SECRET>
Content-Type: application/json

{
  "phone": "5512345678",                       // required: the parent's WhatsApp as typed (10 digits, +52…, 521…); 10–15 digits
  "courseKey": "invierno-2026",                // required: client.mjs → courses[].key
  "paymentId": "123456789",                    // required: Mercado Pago payment id (string or integer; [A-Za-z0-9_-], ≤ 64)
  "amount": 4970,                              // optional: number > 0 (MXN, what was charged)
  "option": "Curso completo 9 am – 2 pm",      // optional: string ≤ 120 (plan + schedule label)
  "children": 1,                               // optional: integer 1–20 (an array is accepted; only its length is used)
  "payerName": "…"                             // optional: string ≤ 80 (validated, not stored or shown)
}
```

Unknown fields are ignored; a known field with the wrong type is a 400. Body ≤ 8 KB. Send only APPROVED payments.

**Responses** (JSON):

| Status | Body | Site should |
|---|---|---|
| 200 | `{"ok":true,"duplicate":false,"applied":true,"contact":true\|false,"cancelled":N}` | done |
| 200 | `{"ok":true,"duplicate":false,"applied":false,...}` | done (switch `course_paid_signal` is off: marker stored, nothing else) |
| 200 | `{"ok":true,"duplicate":true}` | done (this `paymentId` was already applied) |
| 400 | `{"ok":false,"error":"bad_json"\|"bad_body"\|"phone"\|"courseKey"\|"paymentId"\|"amount"\|"option"\|"children"\|"payerName"}` | do not retry; log it (a bug on our side) |
| 401 | `{"ok":false,"error":"unauthorized"}` | do not retry; the secrets differ |
| 405 / 413 | `method_not_allowed` / `too_large` | do not retry |
| 503 | `{"ok":false,"error":"not_configured"}` | retry later (secret not set on the Worker yet) |
| 500 | `{"ok":false,"error":"server"}` | retry (nothing was stored) |

**Retry guidance.** The call is idempotent on `paymentId`, so retrying (or calling from both `/api/invierno/pagar` and `/api/invierno/webhook` for the same payment) is safe: the second call answers `duplicate:true` and does nothing. Never block or fail the family's checkout on this call: run it in `waitUntil` after the payment is approved, with a 5 s timeout, and retry on network errors / 5xx / 503 up to 3 times (1 s, 5 s, 30 s). The Mercado Pago webhook is the natural safety net: calling it there too (after the existing `saveSignup`) covers a failed call from `/pagar`.

**What the bot does.** Matches the phone to an existing chat (exact 521 / 52 shapes, then last 10 digits); stores kv `course_paid:<courseKey>:<phone>`; cancels the phone's scheduled course steps and free-trial drip nudges; posts ONE line to #wa-leads (last 4 digits, option, amount; never the name). From then on, while the course runs: no course step or drip nudge is armed or sent (stop `course_paid`), and the brain's `<curso>` block says the family already paid (logistics only; payment, invoices, changes, another child → a person). An unknown phone still gets the marker and the note; no contact is created. Since 2026-12-15 the parent gets a WhatsApp confirmation, queued here and sent by the cron (§8). `contacts.status` is not changed.

**Today (site `origin/main`)** nothing calls the bot: `functions/api/invierno/pagar.js` `onRequestPost` charges (`createPayment`), saves the Airtable rows (`saveSignup`) and posts to `INVIERNO_SLACK_WEBHOOK` (`notifySlack`); `functions/api/invierno/webhook.js` re-reads the payment and re-saves on a missed write. Both have the parent's phone at that point (`order.parent.phone`, from the form, normalized by `normPhone` in `functions/_lib/agendar.js` to 10 digits or `+<digits>`; the webhook unpacks it from the payment's `metadata.invierno`). The site change is one helper, called in both places with `{ phone: order.parent.phone, courseKey: "invierno-2026", paymentId: String(p.id), amount: p.transaction_amount, option: describe(order), children: order.kids.length }`.

## 6. Free day in regular classes (Evan, 2026-12-08; trial first 2026-12-11)

Branch `feat/course-free-day`. Kill switch kv `course_free_day` (missing = ON, "0" = off: today's behavior, a trial ask leaves the course track). Dates live in `client.mjs → courses[0].freeDay` (`lastDay` 2026-12-19; `firstHourFree` 2026-12-21 09:00–10:00) and `sessions` (course days and hours, used only so the class-grid checks skip the course's own hours).

### Campaign #17 text — replace this sentence (edit at the same time as the merge)

Old:

```
- Este lead pregunta por el curso de invierno. No le ofrezcas clase de prueba gratis ni horarios de clases regulares y no llames book_trial, salvo que la persona misma pregunte por las clases regulares de la academia (entonces responde con la base de conocimiento, como siempre).
```

New:

```
- Este lead pregunta por el curso de invierno. Primero el curso: en tu primera respuesta y cuando des precios habla solo del curso, sus precios y su página; no menciones clase de prueba ni día gratis antes de haberle dado los precios. Si después de los precios la persona duda o pide probar, sigue las reglas del bloque <curso> sobre el día gratis en clases regulares. Si la persona pregunta por las clases regulares de la academia, responde con la base de conocimiento, como siempre.
```

If the switch is turned off, put the old sentence back.

### Staff rule (front desk, WhatsApp) — trial first, 2026-12-11

```
1. La meta es que el peque venga GRATIS a una clase regular de su edad: ofrécela con 2 o 3 horarios reales.
2. El precio y la página del curso, solo si la familia los pide (o quiere inscribirse ya).
3. Último día gratis: sábado 19 de diciembre.
4. Desde el 20 de diciembre: la primera hora del lunes 21 (9 a 10 am) es gratis, sin agendar.
5. Después de su clase, ofrece inscribirse al curso ahí mismo.
```

(With the switch `course_trial_first` off, the 2026-12-08 rule applies again: course and price first, the free day only if the family hesitates.)

### What the bot does

- `<curso>` block (services/course.ts `courseFreeDayLines`): course and prices first; the free day only on hesitation after prices, booked with `book_trial` in the child's regular class; until Dec 19. From Dec 20 to Mon Dec 21 10:00: the first hour of the course instead, no booking, «una persona del equipo te escribe para confirmar» + `escalation_reason "primera hora gratis Curso de Invierno"` (a #wa-leads task). Open to every family (no residents question). No adult classes unless the parent asks.
- `book_trial` refuses a course lead's date after Dec 19 (and every booking from Dec 20) with a tool error that tells the model what to offer instead.
- Follow-ups: a trial ask no longer drops the lead into the free-trial drip. `course_next_day` carries the free-day line only if prices or the page were already given and before Dec 19. With a free day booked, the chat-timed steps (`course_same_day`, `course_next_day`) stop (`course_free_day_booked`); the dated ones (Dec 14 price, Dec 18 last call) still go.
- After the class: post-trial d0 and d3 send the course texts below instead of the membership pitch (d6 and the no-show messages are unchanged).
- Slack booking FYI: «📅 Clase de prueba agendada — Curso de Invierno» + «🎒 Lead del Curso de Invierno (día gratis): después de la clase, recepción le ofrece inscribirse al curso.»

### Copy (client.mjs → courses[0].copy)

- `nextDayFreeDay`: «Hola{nombre}, te escribo para seguir con el Curso de Invierno. Si antes de decidir quieren conocer la academia, tu peque puede venir un día gratis a una de nuestras clases regulares para su edad, hasta el sábado 19 de diciembre. Si le gusta, ese mismo día pueden apartar su lugar en el curso. Qué día les queda mejor? Aquí está todo del curso: {link}»
- `afterFreeDay` (post-trial d0): «Hola{nombre}, qué gusto que vinieron a conocer la academia. Si a tu peque le gustó, puedes apartar su lugar en el Curso de Invierno en recepción o aquí: {link} Te ayudo con algo?»
- `afterFreeDayFollowup` (post-trial d3, free-form only; skipped when the window is closed): «Hola{nombre}, te escribo para seguir con el Curso de Invierno. Ya que conocieron la academia, te aparto el lugar de tu peque? Fechas, opciones y precios: {link}»

### Trial first (Evan, 2026-12-11) — NOT live

Evan: "only include price if they explicitly ask. otherwise the goal is free trial class". Branch `feat/course-trial-first`. Kill switch kv `course_trial_first` (missing = ON, "0" = off: the free-day behavior above). It only acts while the free day itself is on (`course_free_day`), in the `free_day` phase (through Sat Dec 19), for a lead with no free day booked or taken. Dec 20–21 (first hour), after that, and for booked leads nothing changes.

What the bot does:

- `<curso>` (services/course.ts `courseTrialFirstLines`): the goal is a FREE regular class for the child's age. Age unknown → ask it. Age known → one short line with the course group + 2–3 real class times for that age, soonest first, all on or before Sat Dec 19, "¿qué día les queda?", booked with `book_trial`. No prices and no course page in that reply. Prices only when the parent asks (precio, costo, cuánto, inversión, formas de pago): prices as `<campaign_info>` gives them + the page + still the free-class invitation; the early-price deadline is named only then. Wants to enrol / pay now → the page and the close, never a trial first. Page also for photos, videos, more info, something to share. Siblings and interest-free months only when prices are given. Open to every family; no adult classes unless asked; under 3 → Baby Fight Club.
- Backstop (brain/claude.ts, after the copy-guard retry): if the reply carries a course price (`pricesInText` ∩ `prices`) and no lead message in the chat asked about price or to enrol / pay (`leadAskedCoursePrice`, `leadWantsToEnrol`), ONE rewrite with the `<revision_precio>` instruction. A clean rewrite goes out; one that still states a price (or would become a draft) is dropped and the ORIGINAL goes out as it is. ops_log `claims_check`, header «💲 Curso: precio sin que lo pidieran», endings `price_fixed` / `price_booked` / `price_kept`.
- Follow-ups: `course_same_day` (2 h after the last message) = the free-class invitation below, whether or not prices / the page were sent; it stops with `course_free_day_offered` when one of our messages (bot or staff) already offered the free day / a free class. `course_next_day` = the page text below when the page is not in the chat yet; otherwise the free-class invitation if we have not offered it; otherwise stop `course_free_day_offered`. With the window closed the day-after step does NOT fall back to `curso_invierno_info_es` (it states prices); `course_early_price` and `course_last_call` are unchanged (the early-price reminder states prices on purpose: it is the deadline). Every existing stop still applies.

Copy (client.mjs → courses[0].copy, no prices; the date must match `freeDay.lastDay`):

- `sameDayTrialFirst` (Evan's approved wording): «Hola{nombre}, por si les ayuda a decidir: antes de inscribirse al Curso de Invierno, tu peque puede venir un día gratis a una de nuestras clases regulares para conocer la academia, hasta el sábado 19 de diciembre. Si le gusta, ese mismo día pueden apartar su lugar. Te paso los horarios?»
- `nextDayTrialFirst` (draft, pending Evan's OK): «Hola{nombre}, te dejo la página del Curso de Invierno con fotos, videos, fechas y todo lo que incluye: {link} Y si antes quieren conocer la academia, tu peque puede venir un día gratis a una de nuestras clases regulares hasta el sábado 19 de diciembre. Te paso los horarios?»

### Campaign #17 text — trial first (Evan applies AFTER the deploy)

The live `info` still says "price first". Replace these parts with SQL `replace()` in the D1 console. The NEW texts defer to `<curso>` (which changes with the switch and the date), so they stay right with the switch off and after Dec 19. Check each OLD is found first (`instr` > 0; if it is 0, the live text has different quotes or spacing — copy it from the panel instead):

```sql
SELECT id, instr(info, '- Este lead pregunta por el curso de invierno. Primero el curso:') AS b1,
       instr(info, '- En cuanto sepas la edad, da en la MISMA respuesta') AS r1,
       instr(info, '- Empieza por el curso completo de 9 am a 2 pm') AS r2
FROM campaigns WHERE id = 17;
```

1. CÓMO LLEVAR ESTE CHAT, first bullet.

OLD:
```
- Este lead pregunta por el curso de invierno. Primero el curso: en tu primera respuesta y cuando des precios habla solo del curso, sus precios y su página; no menciones clase de prueba ni día gratis antes de haberle dado los precios. Si después de los precios la persona duda o pide probar, sigue las reglas del bloque <curso> sobre el día gratis en clases regulares. Si la persona pregunta por las clases regulares de la academia, responde con la base de conocimiento, como siempre.
```
NEW:
```
- Este lead pregunta por el curso de invierno. Cuándo invitar a la clase gratis en clases regulares y cuándo dar precios lo dice el bloque <curso>: síguelo. Si la persona pregunta por las clases regulares de la academia, responde con la base de conocimiento, como siempre.
```

2. REGLAS PARA DAR PRECIOS, first bullet.

OLD:
```
- En cuanto sepas la edad, da en la MISMA respuesta el grupo, el horario y el precio. No preguntes "¿te paso los precios?".
```
NEW:
```
- Cuándo dar precios lo dice el bloque <curso>. Cuando los des, da en la MISMA respuesta el grupo, el horario y el precio; no preguntes "¿te paso los precios?".
```

3. REGLAS PARA DAR PRECIOS, second bullet.

OLD:
```
- Empieza por el curso completo de 9 am a 2 pm con su precio normal y el de pronto pago. En esa misma respuesta agrega una línea con las opciones más económicas: de 9 am a 12 pm el curso completo queda en $3,470 con pronto pago, y también se puede por semana o por día.
```
NEW:
```
- Cuando des precios, empieza por el curso completo de 9 am a 2 pm con su precio normal y el de pronto pago. En esa misma respuesta agrega una línea con las opciones más económicas: de 9 am a 12 pm el curso completo queda en $3,470 con pronto pago, y también se puede por semana o por día.
```

4. REGLAS PARA DAR PRECIOS, third bullet «- La primera vez que des precios, manda la página del curso.» — stays as is: it only says what goes WITH prices, and `<curso>` decides when prices are given.

5. PÁGINA DEL CURSO, second sentence «Mándala cuando des precios por primera vez, cuando pidan fotos, más información o algo para compartir en casa, y cuando quieran apartar, inscribirse o pagar.» — stays as is: it lists when to send the page and never asks for it in the free-class invitation; prices themselves are gated by `<curso>`.

```sql
UPDATE campaigns SET info = replace(info,
  '- Este lead pregunta por el curso de invierno. Primero el curso: en tu primera respuesta y cuando des precios habla solo del curso, sus precios y su página; no menciones clase de prueba ni día gratis antes de haberle dado los precios. Si después de los precios la persona duda o pide probar, sigue las reglas del bloque <curso> sobre el día gratis en clases regulares. Si la persona pregunta por las clases regulares de la academia, responde con la base de conocimiento, como siempre.',
  '- Este lead pregunta por el curso de invierno. Cuándo invitar a la clase gratis en clases regulares y cuándo dar precios lo dice el bloque <curso>: síguelo. Si la persona pregunta por las clases regulares de la academia, responde con la base de conocimiento, como siempre.')
WHERE id = 17;
UPDATE campaigns SET info = replace(info,
  '- En cuanto sepas la edad, da en la MISMA respuesta el grupo, el horario y el precio. No preguntes "¿te paso los precios?".',
  '- Cuándo dar precios lo dice el bloque <curso>. Cuando los des, da en la MISMA respuesta el grupo, el horario y el precio; no preguntes "¿te paso los precios?".')
WHERE id = 17;
UPDATE campaigns SET info = replace(info,
  '- Empieza por el curso completo de 9 am a 2 pm con su precio normal y el de pronto pago.',
  '- Cuando des precios, empieza por el curso completo de 9 am a 2 pm con su precio normal y el de pronto pago.')
WHERE id = 17;
```

(The third UPDATE replaces only the unique opening of bullet 3 above; the rest of that bullet is unchanged.) The replay fixtures of the course cases carry the resulting text, reconstructed from this doc and the quoted live lines (not a D1 copy).

## 7. Review fixes 2026-12-15 (branch `fix/course-review-1215`, NOT pushed)

1. **First-day guarantee.** `courses[0].firstDayGuarantee: true` (client.mjs). Every `<curso>` block (normal and trial first) carries one line (`courseGuaranteeLine`): after the course's FIRST day, a child who does not want to continue ⇒ 100% back; use it when the parent hesitates ("quiero ver si le gusta", "lo consulto con mi pareja", price doubts, or wants the free class first but the early price ends before it) ⇒ they can reserve now without risk. Nothing broader: no other refunds, no make-up days.
2. **Booking never waits for a name** (all bookings, not only the course). `book_trial` books with the name the lead gave, else the WhatsApp profile name; the child's name is optional and asked AFTER the confirmation («¿Cómo se llama tu peque, para avisarle al coach?»); when it arrives (`send_reply.child_name`) it is written to the Leads row («Nombre Del Niñ@», fill-if-empty). A reply that holds a concrete slot while asking for a name («Les aparto mañana a las 4 pm. ¿Me confirmas tu nombre…?») now gets the one corrective booking call (`holdsSlotForName`, brain/booking-retry.ts). persona.md / intake.md lines that asked names first were rewritten (no new rules).
3. **Soft deferral delays, it does not stop** (course steps only; the adult drip is unchanged). "Lo voy a consultar con mi esposo", "sí me encantaría, mañana los contacto", "te confirmo", "mañana te aviso": no same-day step (stop `course_soft_deferred`); the day-after step goes no sooner than 20 h after the parent's message (08:00 if that lands at night); `course_early_price` / `course_last_call` keep their day (held to the 20 h mark only while it still falls that same day before 20:30). A brain `lead_declined` on such a message is read as a soft deferral for the course steps (`courseSoftDecline`); "no me interesa", "está caro", a complaint or an opt-out still stop everything. A dated deferral ("en enero", "la próxima semana") keeps the old behaviour.
4. **No «aparta tu lugar» before the free class.** While the booked free class is still ahead (booking reminder rows scheduled, or the chat booking marker's slot not started) every course step, the dated ones included, closes with `course_free_day_booked` («tiene su clase gratis agendada y aún no llega»). After the class the post-class course copy and the dated steps go as before.

No new kill switch: `course_followups` / `course_free_day` still turn the course steps off. Tests: `test/course-review-1215.test.ts` (+ two tests in `test/course-free-day.test.ts` updated). Eval case: `kid-picks-day-booked-without-name` (validated only, not run).

### Campaign #17 text — POLÍTICAS (Evan applies after the deploy)

Replace «POLÍTICAS: no hay reembolsos ni reposición de días que el niño falte…» with:

```
POLÍTICAS: Garantía del primer día: si después del primer día del curso tu hijo o hija no quiere continuar, te devolvemos el 100% de lo que pagaste. Fuera de eso no hay reembolsos ni reposición de días que el niño falte.
```

## 8. WhatsApp confirmation when a payment arrives (2026-12-15, branch `fix/course-review-1215`, NOT pushed)

The thank-you page promises «Te escribimos por WhatsApp para confirmar». Now the bot does:

1. The paid signal (§5), when it is new and the option does not start with «PRUEBA», queues ONE row `course_paid_confirm` per payment id (due now; 08:00 CDMX if it arrives during quiet hours). The route itself sends nothing and its answer is unchanged.
2. The 5-minute cron sends it. Open 24 h window (the parent wrote less than 23 h 45 min ago) ⇒ the free-form text below; window closed or the phone never wrote to the bot ⇒ the template `curso_invierno_inscripcion_es` with `{{1}}` = the option. A template Meta has not APPROVED ⇒ nothing sent, one ops_log note («Escríbele a mano»).
3. Once per payment id (kv `course_paid_confirm_sent:<paymentId>`). A second child paid apart = a second payment = a second confirmation.
4. Opt-out stops it. A decline, a hand-off, the `course_paid` stop and the paid cancel do not.
5. **Switch** `course_paid_confirm` (missing = on, "0" = off).

Text (Evan's wording; config `courses[0].paidConfirm.text`). `{opcion}` = the site's option, plus ", N niños" when 2+; with 2+ children "tus peques la van a pasar increíble"; with no option the ": {opcion}" clause is dropped:

```
¡Hola! Te escribimos de MD Condesa 🙌 Recibimos tu pago y tu inscripción al Curso de Invierno está confirmada: {opcion}.

¡Qué gusto que se sumen! 🥋 Nos emociona muchísimo recibirlos y estamos seguros de que tu peque la va a pasar increíble.

Dónde: Av. México 49, 1er piso, Col. Hipódromo, frente al Parque México.
Qué llevar: ropa deportiva, un snack, botella de agua y chanclas para ir al baño. Se entrena descalzo.

Muy pronto te mandamos más información por aquí. Si tienes cualquier duda, escríbenos.
```

Template body: docs/templates.md §21 (NOT submitted yet; one fixed wording, "tu peque").


## 9. Presale weekend, no free class (Evan, 2026-12-19; live)

Evan: the bot must not offer course leads a trial class for Monday. This weekend: 5 places left, presale price = 20% off the regular price. If on Monday they do not love it, a refund (the first-day guarantee). Paying on Monday = the regular price.

Config `client.mjs → courses[0].presale`; kill switch kv `course_presale` (missing = ON, "0" = off: §6 applies again).

| When (CDMX) | Free class | Price the bot gives |
|---|---|---|
| Sat Dec 19 – Sun Dec 20 | none (no regular class, no free first hour, `book_trial` refused) | presale: full $6,376 / $4,376 · week $2,376 / $1,576 · day $920 / $640 (regular named next to it) |
| From Mon Dec 21 | none | regular: full $7,970 / $5,470 · week $2,970 / $1,970 · day $1,150 / $800 |

- "Quedan N lugares" is said once, with the price. N = `presale.seatsLeft` (5) minus the children paid on the page since the presale started (kv `course_presale_sold:invierno-2026`, fed by the paid signal of §5; PRUEBA payments never count). At zero the bot names no number and does not say the course is full; the page hides its line and keeps selling. `GET /api/course/sold?course=invierno-2026` → `{ok:true, sold:N}` is public (a count only) and feeds the page.
- A parent who wants to try first gets the first-day guarantee, never a class.
- Close: the page (`presale.payOnline: true`); it charges the presale price until Sun Dec 20 23:59:59 CDMX and shows 5 places (`md-condesa-site/curso-de-invierno/config.js`: `prices` second column, `prontoPagoEnds`, `seatsLeft`). With `payOnline: false` a person sends the payment link instead.
- Follow-up `copy.presale` (Evan's OK 2026-12-19; «y quedan 5 lugares» is the `{lugares}` placeholder), sent once by `course_same_day` or `course_next_day`:

> Hola{nombre}, te escribo porque el Curso de Invierno empieza este lunes 21 de diciembre y quedan 5 lugares. Este fin de semana todavía puedes apartar con precio de preventa, 20% menos que el precio normal: el curso completo queda en $6,376 de 9 am a 2 pm o en $4,376 de 9 am a 12 pm. Si después del primer día tu peque no quiere seguir, te devolvemos el 100% de lo que pagaste. Desde el lunes el precio es el normal. Te aparto su lugar?

Staff rule 4 of §6 («la primera hora del lunes 21 es gratis») no longer applies while the switch is on.

### Free trial day on Monday, only on the parent's ask (Evan, 2026-12-19 afternoon; branch `feat/course-free-monday`, NOT live until pushed)

Why: the afternoon blast to course leads gives two ways in — reserve this weekend with the presale price, or come on Monday Dec 21 for a free trial day of the course if a place is left (enrolling after it = the regular price) — and carries the quick reply «Día gratis el lunes». The presale rule above would have answered that button with "no free classes".

Config `courses[0].presale.freeTrialDay: { date: "2026-12-21", from: "09:00" }`. It applies while the presale applies (phase live or over), the family has not paid, and it is before that date and hour (CDMX). Remove the key (+ `npm run build`) to retire it. **No switch of its own**: `course_presale` = "0" turns the presale off and this exception with it (§6 applies again, with its own free first hour). **Corrected 2026-12-19 17:00 (Evan): only the FIRST HOUR of the course on Monday (from 9:00) is free, not the whole day; staying the full day means enrolling (first-day guarantee applies).**

| When (CDMX) | The parent asks to try first / for a free class / «Día gratis el lunes» |
|---|---|
| Sat Dec 19 – Sun Dec 20 | Monday Dec 21 at 9:00 am, a free trial day of the course, only if a place is left; a person confirms; enrolling after it = regular price, so reserving now at the presale price with the guarantee is the safer option |
| Mon Dec 21 before 9:00 | the same day; enrolling = regular price (the presale ended), the guarantee still applies |
| From Mon Dec 21 9:00 | as before: no free class, the first-day guarantee |

- The bot never offers it on its own: the presale price stays the goal and the first offer (`coursePresaleLines` is unchanged apart from the two lines below).
- Nothing is booked and nothing is promised: no `book_trial` (`freeDayBookingError` refuses it and tells the model the same answer), no "te esperamos", no statement that there is or is not a place. The reply says «una persona del equipo te escribe para confirmar» — that phrase hands the chat to the team (#wa-leads task) — with `escalation_reason "día gratis lunes Curso de Invierno"`. **Staff confirm each family by hand.**
- `<curso>` block (`courseNoFreeClassLine` + `coursePresaleFreeTrialLine` in `src/services/course.ts`): the "no free class" rule names the one exception, and the next line carries it.
- Outgoing guards (`src/brain/claude.ts`), for a lead the free trial day applies to and nobody else:
  - capacity guard (`factGuardIssues`): a reply that names that Monday may carry the place **condition** («solo si todavía queda lugar», «siempre que haya cupo» — `coursePlaceConditionNeutral`). A **claim** («todavía hay lugar», «ya no hay lugar») is still held.
  - slot guard (`guardUnverifiedSlotClaim`): «el lunes a las 9 am» without the day of the month is that trial day, not a regular Kids class (`courseFreeTrialSlotNeutral`). Another hour or another weekday is still judged.
  - The booking-claim guard is untouched: «te esperamos el lunes» is still held.
- Not changed: the follow-ups (`copy.presale` once per lead), the residency line of the regular free trial (a course lead with a "does not live in CDMX" signal can still be asked where they live before the answer).
- Tests: `test/course-presale.test.ts`. Eval cases `course-presale-free-monday-on-ask` (new) and `course-presale-no-trial-class` (its last message no longer asks for a trial): shape validated only, `npm run evals` was NOT run.
