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
> Hola, te escribimos de MD Condesa porque nos pediste información del Curso de Invierno para niños y adolescentes. Son 9 días de lunes a miércoles: 21 al 23 y 28 al 30 de diciembre, y 4 al 6 de enero, de 9 am a 2 pm o de 9 am a 12 pm. Puedes inscribir el curso completo, una semana o un solo día. El curso completo queda desde $3,470 con pronto pago hasta el 15 de diciembre, y si inscribes hermanos cada uno tiene 10% de descuento. En la página están las fotos, lo que incluye y todos los precios. Si quieres apartar lugar o tienes dudas, contéstanos por aquí.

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

## 4. Open facts parents asked for (not in config.js or the campaign text)

The bot dodged these because it has no answer. Evan to supply; until then they stay out of every copy.

- Do parents stay during the day, or drop off and pick up?
- Breaks and food in the 5-hour day (what a day looks like; `sampleDay` is empty in `config.js`).
- Teens group: `config.js` says 13 a 17 años, the campaign text says "13 años en adelante".
