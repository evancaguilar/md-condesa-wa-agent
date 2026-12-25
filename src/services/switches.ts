// The kv kill switches of the 2026-12-01 release, in one place.
//
// Every behaviour that changes what a lead receives shipped with a switch
// (kv, missing = ON, "0" = off) so it can be turned off without a deploy. Until
// now the only way to flip one was a statement pasted in the D1 console. This
// module is the whitelist behind the owner-only route `/admin/api/switches`
// (GET = state of each, POST {key, on} = flip one). Pure except the two
// small kv calls.

export interface ReleaseSwitch {
  key: string;
  /** Short Spanish name for the panel / Slack. */
  label: string;
  /** What turning it OFF does, in one sentence. */
  off: string;
  /** true ⇒ the switch is OFF until someone turns it on (kv "1"): new messages
   *  to leads and CRM writes that wait for the owner's go. Default: missing = ON. */
  startsOff?: boolean;
}

export const RELEASE_SWITCHES: readonly ReleaseSwitch[] = [
  {
    key: "claims_check_enabled",
    label: "Revisión de horarios antes de enviar",
    off: "El bot deja de verificar contra la parrilla lo que dice de las clases (quedan solo las guardias anteriores).",
  },
  {
    key: "claims_check_constraints",
    label: "Revisión de horarios: lo que dijo el lead",
    off: "Ya no se detiene una oferta que ignora lo que el lead dijo de sus horarios (\"salgo a las 8\", \"solo lunes\").",
  },
  {
    key: "guard_retry_enabled",
    label: "Autocorrección antes de pedir aprobación",
    off: "Una respuesta detenida por una guardia va directo a Aprobar, sin que el bot intente corregirla una vez.",
  },
  {
    key: "ack_gate_enabled",
    label: "No contestar cada \"ok / gracias\"",
    off: "El bot vuelve a responder cada agradecimiento con otra despedida.",
  },
  {
    key: "profile_follows_chat",
    label: "El perfil sigue a la conversación",
    off: "Lo que el lead dice (\"es para mí\", \"¿y el jueves?\") deja de corregir su perfil guardado.",
  },
  {
    key: "price_reask_line",
    label: "Segunda pregunta de precio",
    off: "El bot deja de recibir el aviso de que el lead ya preguntó precio y no ha recibido cifras.",
  },
  {
    key: "moved_booking_retry",
    label: "\"Te cambié tu clase\" con reserva real",
    off: "Un mensaje que dice que la clase se movió, sin reserva nueva, ya no dispara el reintento.",
  },
  {
    key: "residency_gate",
    label: "Día gratis solo para residentes de CDMX",
    off: "El bot deja de preguntar si viven en CDMX (número extranjero, chat en inglés, \"estoy de visita\") y agenda a cualquiera como clase gratis.",
  },
  {
    key: "ctx_promo_lines",
    label: "Promos: quién califica",
    off: "El bot deja de recibir, por conversación, si ese lead califica para cada promo vigente.",
  },
  {
    key: "ctx_attended_line",
    label: "Ya vino a su clase de prueba",
    off: "El bot deja de recibir el aviso de que el lead ya vino (puede volver a ofrecer otra prueba gratis).",
  },
  {
    key: "no_show_evidence_gate",
    label: "No-show con evidencia",
    off: "El mensaje \"no pudiste llegar\" vuelve a salir aunque el lead haya confirmado o escrito y nadie marcara asistencia.",
  },
  {
    key: "night_best_bet",
    label: "Regla de 15 minutos también de noche",
    off: "De noche solo salen solas las respuestas con 75 % o más de seguridad; las demás esperan a las 8:00.",
  },
  {
    key: "staff_presend_check",
    label: "Revisa antes de enviar (equipo)",
    off: "Los mensajes editados o escritos por el equipo salen sin revisión de horarios ni de promos.",
  },
  {
    key: "campaign_miss_alert",
    label: "Aviso de anuncio sin campaña",
    off: "Ya no llega el aviso cuando entra un lead de un anuncio que el bot no conoce.",
  },
  {
    key: "audit_pins_enabled",
    label: "El auditor fija chats sin responder",
    off: "El auditor nocturno deja de mandar a «Esperando respuesta» los chats que el equipo no contestó.",
  },
  {
    key: "named_day_booking",
    label: "Agendar el día que pidió el lead",
    off: "Si el lead nombró un día y luego solo dijo \"sí\", el bot puede volver a agendar otro día de los que ofreció.",
  },
  {
    key: "plan_quote_guard",
    label: "Plan sin preguntar clases al día",
    off: "El bot puede asignar un solo plan (p. ej. Gold) con precio sin preguntar si serían 1 o 2 clases al día.",
  },
  {
    key: "ctx_slots_fit_lead",
    label: "Horarios que caben en lo que dijo el lead",
    off: "Las horas que recibe el bot vuelven a ser las próximas del grupo, sin filtrar por lo que el lead dijo (\"salgo a las 8\", \"hoy no puedo\") ni quitar las que ya rechazó.",
  },
  {
    key: "course_followups",
    label: "Seguimientos propios del Curso de Invierno",
    off: "Los papás que llegan por la campaña del curso vuelven a recibir los recordatorios de clase de prueba (con riesgo de ofrecerles clases de adultos) en lugar de los del curso.",
  },
  {
    key: "course_templates",
    label: "Plantillas del Curso de Invierno (ventana cerrada)",
    off: "Los seguimientos del curso vuelven a ser solo texto libre: si la ventana de 24 h está cerrada, el seguimiento se cancela en lugar de mandar la plantilla aprobada.",
  },
  {
    key: "course_paid_signal",
    label: "Curso de Invierno: aviso de pago de la página",
    off: "El bot guarda el aviso de pago de la página pero no lo usa: puede seguir mandando seguimientos del curso a familias que ya pagaron, no le avisa al equipo y no sabe en el chat que ya pagaron.",
  },
  {
    key: "course_paid_confirm",
    label: "Curso de Invierno: confirmación por WhatsApp al pagar",
    off: "Cuando una familia paga el curso en la página, el bot ya no le manda la confirmación por WhatsApp (texto con la ventana abierta, plantilla si no); el equipo tendría que escribirle a mano.",
  },
  {
    key: "course_free_day",
    label: "Curso de Invierno: día gratis en clases regulares",
    off: "El bot vuelve a no ofrecer día gratis a los papás del curso: si piden clase de prueba salen del seguimiento del curso y entran a los recordatorios de clase de prueba, como antes (y aplica otra vez la regla de residentes de CDMX).",
  },
  {
    key: "course_trial_first",
    label: "Curso de Invierno: primero la clase gratis, precio solo si lo piden",
    off: "Mientras el día gratis sigue abierto, el bot vuelve a dar el precio y la página del curso en cuanto sabe la edad y ofrece la clase gratis solo si la familia duda; los seguimientos vuelven a mandar la página y los precios.",
  },
  {
    key: "course_presale",
    label: "Curso de Invierno: preventa del último fin de semana, sin clase gratis",
    off: "El bot vuelve a ofrecer a los papás del curso la clase gratis (o la primera hora gratis del lunes) y deja de ofrecer el precio de preventa y de decir cuántos lugares quedan.",
  },
  {
    key: "lead_interest",
    label: "Nivel de interés por oferta",
    off: "El bot deja de calificar el interés de cada lead en cursos, seminarios y campañas (bajo / medio / alto / pagó) y de poner la etiqueta «Interés alto» en Airtable. Lo ya guardado se queda.",
  },
  {
    key: "directions_video",
    label: "Video de cómo llegar (automático)",
    off: "El bot deja de mandar solo el video de la entrada el día de la clase (cuando el lead toca «Ahí estaré», o unas 2 h antes si no confirmó); el equipo lo sigue pudiendo mandar a mano con 📹.",
  },
  {
    key: "reminder_coverage",
    label: "Recordatorios para todas las pruebas",
    off: "Vuelven los huecos: sin recordatorio para quien reagendó después de faltar, doble «mañana es tu clase» en reservas de dos personas, sin respaldo cuando falla la plantilla en inglés, sin red para reservas que la sincronización no vio.",
  },
  {
    key: "reminder_second_ask",
    label: "Segunda pregunta si no contestan el recordatorio",
    off: "El bot no manda «¿sigues en pie?» a quien no contestó el recordatorio de su clase de prueba.",
  },
  {
    key: "reminder_confirm_words",
    label: "Respuesta fija al «sí» escrito tras el recordatorio",
    off: "Un «sí» escrito después del recordatorio pasa por la IA y Aprobar como antes (la confirmación se registra de todos modos).",
  },
  {
    key: "unconfirmed_list",
    label: "Lista de pruebas sin confirmar en #wa-leads",
    off: "No se publica la lista de clases de prueba sin confirmar para que recepción llame o mande nota de voz.",
  },
  {
    key: "voice_note_list",
    label: "Aviso para mandar nota de voz a quien confirmó",
    off: "No se publica en #wa-leads la lista de adultos que ya confirmaron su prueba para que alguien les mande una nota de voz.",
  },
  {
    key: "confirmation_crm",
    label: "Confirmaciones en Airtable",
    off: "El bot no marca «Reservación confirmada» / «Confirmado la noche anterior» cuando el lead confirma su clase.",
  },
  {
    key: "reschedule_crm",
    label: "Cancelaciones anticipadas en Airtable",
    off: "El bot no borra en Airtable la fecha de una prueba que el lead canceló con anticipación y no reagendó.",
  },
  {
    key: "schedule_image_enabled",
    label: "Imagen del horario",
    off: "El bot deja de mandar la imagen del horario aunque el lead la pida; solo sale el texto.",
  },
  {
    key: "online_enrol_welcome",
    label: "Bienvenida a quien se inscribe en la página",
    off: "Quien paga su inscripción en la página sin clase de prueba reciente (o sin fecha de prueba) ya no recibe la bienvenida ni el QR y la responsiva; el equipo tendría que mandarlos a mano.",
  },
  // Booking-quality release 2026-12-15 (services/booking-quality.ts).
  {
    key: "location_check",
    label: "Dirección y zona antes de agendar (leads de anuncio)",
    off: "El bot vuelve a agendar a un lead de anuncio sin haberle dicho antes dónde estamos ni preguntarle si le queda llegar.",
  },
  {
    key: "blast_tap_confirm",
    label: "Un botón de envío masivo no agenda solo",
    off: "Un toque en el botón de una plantilla vuelve a agendar sin pregunta de confirmación, y un \"no puedo\" después de eso ya no libera el lugar.",
  },
  {
    key: "confirm_extras",
    label: "Confirmación: cómo llegar + cuestionario",
    off: "La confirmación de la clase deja de llevar cómo llegar y el cuestionario como paso para apartar el lugar.",
  },
  {
    key: "arrival_help",
    label: "Ayuda para llegar el día de la clase",
    off: "Una pregunta de llegada (\"¿por dónde entro?\", \"está cerrado\") el día de la prueba vuelve a esperar a una persona o a la aprobación.",
  },
  {
    key: "course_ask_any",
    label: "Curso de vacaciones para cualquier lead",
    off: "Un lead que no llegó por la campaña del curso y pregunta por un curso de vacaciones deja de recibir los datos del curso vigente.",
  },
  // Comeback on the date the lead gave + the template a promised follow-up
  // falls back to outside the 24 h window (cron/comeback.ts, 2026-12-24).
  {
    key: "comeback_followups",
    label: "Retomar en la fecha que dijo el lead",
    off: "Un lead que dice \"hasta enero\" o \"la próxima semana\" ya no recibe un mensaje en esa fecha, y un seguimiento prometido con la ventana de 24 h cerrada vuelve a quedarse sin enviar (se avisa en Slack).",
  },
  // Read-only audit key (routes/audit-api.ts, 2026-12-24). Starts OFF: each
  // sandbox call through the key is a real (paid) brain turn.
  {
    key: "audit_key_sandbox",
    label: "Llave de auditoría: probar respuestas del bot",
    off: "La llave de solo lectura ya no puede pedirle respuestas de prueba al bot (Probar); leer chats y registros sigue igual.",
    startsOff: true,
  },
];

const KEYS: ReadonlySet<string> = new Set(RELEASE_SWITCHES.map((s) => s.key));

export function isReleaseSwitch(key: unknown): key is string {
  return typeof key === "string" && KEYS.has(key);
}

export interface SwitchState extends ReleaseSwitch {
  on: boolean;
}

/** Pure. One switch's state from its kv value: missing = ON and "0" = off —
 *  except a `startsOff` switch, which is on only at "1". */
export function switchValueOn(s: Pick<ReleaseSwitch, "startsOff">, value: string | null | undefined): boolean {
  return s.startsOff ? value === "1" : value !== "0";
}

/** Pure. kv rows → the state of every switch (missing = ON, "0" = off; startsOff: on only at "1"). */
export function switchStates(rows: readonly { key: string; value: string | null }[]): SwitchState[] {
  const by = new Map(rows.map((r) => [r.key, r.value]));
  return RELEASE_SWITCHES.map((s) => ({ ...s, on: switchValueOn(s, by.get(s.key)) }));
}

/**
 * One kv primary-key read: is this listed switch on? A failed read answers the
 * switch's resting state (ON, or OFF for a `startsOff` switch) — never throws.
 */
export async function switchOn(db: D1Database, key: string): Promise<boolean> {
  const s = RELEASE_SWITCHES.find((x) => x.key === key) ?? { startsOff: false };
  try {
    const row = await db.prepare(`SELECT value FROM kv WHERE key = ?1`).bind(key).first<{ value: string | null }>();
    return switchValueOn(s, row?.value);
  } catch (err) {
    console.warn(`[switches] read of «${key}» failed: ${String(err)}`);
    return !s.startsOff;
  }
}

/** One primary-key IN read (≤ 14 rows). */
export async function loadSwitchStates(db: D1Database): Promise<SwitchState[]> {
  const keys = RELEASE_SWITCHES.map((s) => s.key);
  const marks = keys.map((_, i) => `?${i + 1}`).join(",");
  const { results } = await db
    .prepare(`SELECT key, value FROM kv WHERE key IN (${marks})`)
    .bind(...keys)
    .all<{ key: string; value: string | null }>();
  return switchStates(results ?? []);
}

/** The ops-log line for a flip. */
export function switchNote(s: ReleaseSwitch, on: boolean, by: string): string {
  return on
    ? `🔛 Interruptor «${s.label}» ENCENDIDO por ${by}.`
    : `⛔ Interruptor «${s.label}» APAGADO por ${by}. ${s.off}`;
}
