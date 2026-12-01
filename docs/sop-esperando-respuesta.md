# SOP — Chats que esperan a una persona («💬 Esperando respuesta»)

Para: Fer y recepción. Dueño del proceso: Evan.
Desde: 1 de diciembre de 2026.

## Por qué existe

El bot contesta casi todo solo, pero hay chats que **solo una persona puede cerrar**: reembolsos y cobros, quejas, promos, clases privadas, alumnos. La semana del 24 al 30 de noviembre, 42 chats se quedaron esperando a alguien del equipo. Entre ellos: un alumno que pidió un reembolso y no recibió respuesta en más de 24 horas, y 22 personas que tocaron «Quiero ver las promos» y nadie les escribió.

Un chat que espera a una persona no se arregla con el bot. Se arregla con esta rutina.

## Dónde se ve

Panel → **Aprobar** → sección **«💬 Esperando respuesta»**.

Cada renglón trae una etiqueta de prioridad. Se atienden en este orden:

| Etiqueta | Qué es | Meta de respuesta |
|---|---|---|
| 💸 DINERO | Reembolso, cobro, cargo doble, cancelar plan, factura | El mismo día, antes que cualquier otra cosa |
| 😠 QUEJA | Alguien molesto o que se queja | El mismo día |
| 🤝 PROMESA | Le dijimos «te escribe alguien del equipo / el gerente» (promos, clases privadas, inscripción) | Menos de 2 horas |
| 🎓 ALUMNO | Un alumno escribió y solo recibió el mensaje automático | El mismo día |
| (sin etiqueta) | Lead normal que nadie contestó | El mismo día |

## Rutina diaria

Revisar y **dejar la lista en cero** en estos momentos (Evan o Fer pueden ajustar las horas):

- [ ] Al abrir (antes de las 9:00)
- [ ] 13:00
- [ ] 17:00
- [ ] Antes de cerrar (20:30)

Responsable de cada turno: __________ (Evan define).

## Cómo contestar un chat de la lista

1. Toca **«✨ Responder con IA»** en el renglón (o abre el chat y toca **✨ IA**; en el celular está en el botón **＋**).
2. Escribe en una línea qué quieres decirle. Ejemplos:
   - «dile que hoy antes de las 6 le marca Fer para revisar su reembolso»
   - «pregúntale qué días y horas le acomodan para las clases privadas»
   - «sí tenemos playeras talla chica, se la apartamos»
   Si lo dejas vacío, la IA escribe la mejor respuesta que puede con lo que hay en el chat.
3. Toca **Escribir**. El borrador aparece en la caja de texto. **No se envía solo.**
4. Léelo, corrígelo si hace falta y toca **Enviar**.

También puedes escribir el mensaje a mano, como siempre.

Si el asunto se resolvió por otro lado (llamada, en recepción), toca **«☑️ Ya lo atendí»** para sacarlo de la lista.

## Reglas

- **Nunca prometas** un monto, una fecha de devolución o un descuento que no esté confirmado. Si no puedes resolverlo tú, contesta de recibido y di qué sigue («lo estoy revisando, te escribo hoy por aquí»), y pásalo a quien decide.
- Quién decide reembolsos y cobros: __________ (Evan define).
- Quién contesta promos y clases privadas: __________ (Evan define).
- Tú eres la persona que se prometió. No contestes «en un momento te escribe alguien»: esa persona ya eres tú.

## Avisos antes de enviar

- **«Revisar antes de enviar»**: si el mensaje trae un horario que no existe o una promo que no le aplica a esa persona, el panel te avisa antes de mandarlo. **Corregir** te regresa al texto; **Enviar de todos modos** lo manda tal cual. Úsalo solo si estás seguro.
- **Fecha vencida**: si un borrador dice «mañana sábado» y ya es sábado, o «hoy a las 11» y ya pasaron las 11, el panel no lo deja aprobar. Corrige el día o la hora y vuelve a enviar.

## Asistencia a clases de prueba

Marca **Asistió / No asistió** en Airtable **el mismo día**, de preferencia al terminar la clase.

- Si nadie marca la asistencia, el bot puede decirle a una familia que sí vino que «no pudo llegar». Ya pasó.
- Si aparece en #wa-leads la tarea «confirmó que venía y nadie marcó la asistencia — márcala en Airtable», márcala en ese momento: el mensaje correcto sale solo después de que la marcas.

## Avisos en Slack

- **#evan-alerts**: chats 💸 DINERO, 😠 QUEJA y 🤝 PROMESA que llevan más de 30 minutos esperando; se repite cada 2 horas (8:00–21:30) hasta que alguien conteste o toque «Ya lo atendí».
- **#wa-leads**: el mismo recordatorio cada 2 horas para esos chats.
- **Resumen** a las 8:10 y a las 15:10 en los dos canales: todos los chats que llevan más de 4 horas hábiles esperando.

Si un aviso se repite, es porque el chat sigue sin respuesta de una persona.
