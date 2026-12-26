// MD Self Defense Academy Condesa — client configuration.
// Consumed by tools/compile-kb.mjs, which generates src/client.gen.ts (typed
// against src/client-config.ts). Copy strings support {who}, {address}, {link}.

const BOOKING_ADULTS = "https://mdcondesa.com/clase-prueba-adultos/";
const BOOKING_KIDS = "https://mdcondesa.com/clase-prueba-ninos/";

export default {
  clientId: "md-condesa",
  businessName: "MD Self Defense Academy Condesa",
  shortName: "MD Condesa",
  ownerName: "Evan",
  address: "Av. México 49, 1º piso, Condesa",
  links: {
    booking: BOOKING_ADULTS,
    bookingKids: BOOKING_KIDS,
    schedule: "https://mdcondesa.com/#horarios",
    // New-member guide (unlisted page, generated from content/welcome.js in
    // the site repo): schedule, address, plan benefits, Venum gear discount.
    welcome: "https://mdcondesa.com/bienvenida/",
    // Online sign-up page (site repo /inscripcion/). It works out the inscription
    // fee from the phone (free before the first class, reduced for 24 h after
    // it, full later), so it is right both for someone who already came and
    // for someone who has not. Since 2026-12-24 the KB's «Inscripción en línea»
    // section sends this page for every program (deep links ?programa=&plan=,
    // personas=2), not the old buy.stripe.com plan links.
    enrol: "https://mdcondesa.com/inscripcion/",
    // Members' WhatsApp group (one group for everyone, owner 2026-10-03).
    group: "https://chat.whatsapp.com/J72ov37T8BuBp6u1eJwSg9?mode=gi_t",
  },
  services: [
    { key: "jiu", label: "Jiu-Jitsu", match: "jiu|bjj|jitsu|grappl" },
    { key: "muay", label: "Muay Thai", match: "muay|thai" },
    { key: "mma", label: "MMA", match: "mma|mixed" },
    { key: "box", label: "Boxing", match: "box|boxe" },
    { key: "baby", label: "Baby Fight Club", match: "baby" },
  ],
  // Days the academy is CLOSED (CDMX dates). The brain is told in the per-turn
  // context, nudges never propose a class on them, and book_trial rejects them.
  // Add a row per holiday/closure; past dates are harmless (kept as history).
  // mode "tbd" = special schedule not decided yet: blocked exactly like a
  // closure, but the brain says the holiday schedule is being confirmed (and
  // escalates if the lead insists on that date). Swap it for the real hours
  // (or delete the row) once Evan decides.
  // mode "special" = open with a holiday schedule: ONLY `slots` run that day
  // (they replace that weekday's regular grid for context, nudges, book_trial
  // and the reply guards). slots: { time "HH:mm", discipline key, label?,
  // group? (default adult) }.
  closedDates: [
    { date: "2026-09-16", reason: "Día de la Independencia" },
    {
      // Evan, 2026-11-14. Open mat runs alongside each class — not a trial class.
      date: "2026-11-16",
      reason: "lunes feriado",
      mode: "special",
      slots: [
        { time: "10:00", discipline: "muay", label: "Muay Thai" },
        { time: "11:00", discipline: "jiu", label: "Jiu-Jitsu No-Gi" },
        { time: "18:00", discipline: "muay", label: "Muay Thai" },
        { time: "19:00", discipline: "jiu", label: "Jiu-Jitsu No-Gi" },
      ],
      note: "Junto a cada clase hay open mat / entrenamiento libre: NO es clase de prueba, nunca lo ofrezcas como clase.",
    },
    // Evan, 2026-12-21.
    { date: "2026-12-24", reason: "Nochebuena" },
    { date: "2026-12-25", reason: "Navidad" },
    {
      // Evan, 2026-12-25: NO Baby Fight Club this Saturday (14:15). Every other
      // Saturday class runs as usual. "special" lists the day's own classes, so
      // the row repeats the regular Saturday grid without the 14:15 class (and
      // without the 11:00 Muay Thai sparring, which never takes a trial).
      date: "2026-12-26",
      reason: "sin Baby Fight Club",
      mode: "special",
      slots: [
        { time: "09:00", discipline: "jiu", label: "Jiu-Jitsu Fundamentos" },
        { time: "10:00", discipline: "jiu", label: "Jiu-Jitsu" },
        { time: "10:00", discipline: "muay", label: "Muay Thai" },
        { time: "11:00", discipline: "jiu", label: "Jiu-Jitsu Kids", group: "kids" },
        { time: "12:00", discipline: "jiu", label: "Blindaje 8" },
        { time: "12:00", discipline: "muay", label: "Muay Thai Kids", group: "kids" },
        { time: "13:15", discipline: "muay", label: "Mini Muay Thai", group: "mini" },
        { time: "14:00", discipline: "box", label: "Box" },
      ],
      note: "Ese sábado NO hay Baby Fight Club: nunca lo ofrezcas ni lo agendes ese día. Las próximas clases de Baby Fight Club son el miércoles 30 de diciembre y el sábado 2 de enero: ofrece esas. El sparring de Muay Thai de las 11 am no es clase de prueba.",
    },
    { date: "2026-12-31", reason: "fin de año" },
    { date: "2027-01-01", reason: "Año Nuevo" },
  ],
  // Trial offers are SOONEST-FIRST (same-day trials show 54% vs ~29% for ones
  // a day or more out — Jul 1–Sep 21 2026, 645 trials). preferredBlocks is the
  // ONLY thing that may outrank a sooner class, and only when both fall inside
  // the same 24h: fill it with the hours Evan is on the floor closing.
  //   dow: 0=Mon … 6=Sun (the SLOTS convention, NOT JS getDay()).
  //   from/to: inclusive class START times, "HH:mm" 24h CDMX.
  //   e.g. { dow: 5, from: "09:00", to: "13:00" } = sábado por la mañana.
  // EMPTY (the default) = pure soonest-first. Never a restriction — a block
  // never hides a class, it only wins a tie.
  booking: {
    preferredBlocks: [],
  },
  // What Meta charges per delivered template message to a MEXICO number, taken
  // VERBATIM from Meta's own USD rate card (the "USD rates" CSV linked from
  // https://developers.facebook.com/docs/whatsapp/pricing/, row
  // "Mexico,USD,0.0305,0.0085,0.0085,n/a,n/a" = marketing, utility,
  // authentication). Only used to ESTIMATE the cost of bulk sends in /admin —
  // never to decide whether to send. Meta updates rates quarterly (a Mexico
  // marketing INCREASE is already announced for 2026-10-01): when it changes,
  // edit the numbers + asOf here and run `npm run build`. Never guess them.
  whatsappPricing: {
    currency: "USD",
    marketing: 0.0305,
    utility: 0.0085,
    asOf: "2026-07",
    source: "https://developers.facebook.com/docs/whatsapp/pricing/",
  },
  // Visitor drop-in, MXN — the prices published on mdcondesa.com/drop-in/
  // (md-condesa-site content/pages/drop-in.js). The free trial day is only for
  // people who live in Mexico City; a visitor is quoted and booked at this rate
  // (src/services/residency.ts). Change both places together; never guess.
  dropIn: { perClass: 600, withReview: 400 },
  // Paid seasonal courses with their own ad campaign (src/services/course.ts).
  // A lead from a matching campaign gets the course's follow-ups, never the
  // free-trial drip, unless the parent asks for a trial / adult class or the
  // child is under minAgeMonths. Source of every fact: Evan's guide «Curso de
  // Invierno 2026 — Guía para recepción y ventas» (2026-12-06). Change prices
  // and dates only from Evan; the copy may only quote numbers in `prices`.
  courses: [
    {
      key: "invierno-2026",
      name: "Curso de Invierno",
      // D1 campaign «Guerreros de Invierno» (and any later "Curso de Invierno …" name).
      campaignMatch: "invierno|guerrer",
      startsOn: "2026-12-21",
      endsOn: "2027-01-06",
      earlyPriceUntil: "2026-12-15",
      landingUrl: "https://mdcondesa.com/curso-de-invierno/",
      siblingPct: 10,
      msiMonths: 3,
      // The landing page charges online since 2026-12-08 (Evan): the close is
      // "aparta y paga en la página"; a person helps on request.
      payOnline: true,
      // First-day guarantee, as the landing page states it (2026-12-15): if
      // after the course's first day the child does not want to continue, the
      // family gets back 100% of what it paid. Nothing broader: every other
      // case keeps "no refunds, no make-up days".
      firstDayGuarantee: true,
      minAgeMonths: 36,
      groups: [
        { label: "3 a 5 años", minMonths: 36, maxMonths: 72 },
        { label: "6 a 12 años", minMonths: 72, maxMonths: 156 },
        { label: "13 años en adelante", minMonths: 156 },
      ],
      // The last six are the presale prices (`presale` below: regular − 20%).
      prices: [7970, 4970, 5470, 3470, 2970, 2250, 1970, 1550, 1150, 950, 800, 650, 6376, 4376, 2376, 1576, 920, 640],
      // Placeholders: {nombre} (" Ana" or ""), {grupo}, {cuando} ("mañana" /
      // "hoy"), {link} (landingUrl + utm_medium=bot). Copy proposed 2026-12-08
      // (docs/curso-invierno-2026.md), pending Evan's OK.
      copy: {
        sameDayNoAge:
          "Hola{nombre}, te dejo la página del Curso de Invierno con fotos, fechas, horarios y precios: {link} Hay grupos de 3 a 5 años, de 6 a 12 y de 13 en adelante. Qué edad tiene tu hijo o hija?",
        sameDayWithGroup:
          "Hola{nombre}, te dejo la página del Curso de Invierno para que la veas con calma o la compartas en casa: {link} Ahí están las fotos y videos, lo que incluye y todas las opciones: curso completo, por semana o por día, de 9 am a 2 pm o de 9 am a 12 pm. Si inscribes a dos o más hermanos, cada uno tiene 10% de descuento. Qué duda te resuelvo?",
        nextDayNoAge:
          "Hola{nombre}, te escribo para seguir con el Curso de Invierno. Es de lunes a miércoles hasta el 6 de enero, de 9 am a 2 pm o de 9 am a 12 pm, aquí en la Condesa, y se puede tomar por semana o por día. Hay grupos de 3 a 5 años, de 6 a 12 y de 13 en adelante. Qué edad tiene tu hijo o hija?",
        nextDayWithGroup:
          "Hola{nombre}, te escribo para seguir con el Curso de Invierno. Tu peque entraría al grupo de {grupo}. El curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm con pronto pago hasta el 15 de diciembre. Si prefieres empezar con menos, una semana queda desde $1,550 y un día desde $650. Aquí está todo: {link} Te aparto su lugar?",
        nextDayWithGroupRegular:
          "Hola{nombre}, te escribo para seguir con el Curso de Invierno. Tu peque entraría al grupo de {grupo}. El curso completo cuesta $7,970 de 9 am a 2 pm o $5,470 de 9 am a 12 pm, y también puede venir una semana desde $1,970 o un día desde $800. Aquí está todo: {link} Te aparto su lugar?",
        earlyPriceReminder:
          "Hola{nombre}, te escribo porque {cuando} es el último día del precio de pronto pago del Curso de Invierno. El curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm hasta el 15 de diciembre, y después regresa a $7,970 y $5,470. Aquí puedes ver todo: {link} Te aparto el lugar de tu peque?",
        lastCall:
          "Hola{nombre}, el Curso de Invierno empieza este lunes 21 de diciembre. Tu peque puede venir al curso completo, una semana o un solo día, de 9 am a 2 pm o de 9 am a 12 pm. Fechas y precios: {link} Te aparto su lugar?",
        // Free day (2026-12-08, Evan): drafts pending his wording review
        // (docs/curso-invierno-2026.md §6). The date must match freeDay.lastDay
        // (unit test).
        nextDayFreeDay:
          "Hola{nombre}, por si les ayuda a decidir: antes de inscribirse al Curso de Invierno, tu peque puede venir un día gratis a una de nuestras clases regulares para conocer la academia, hasta el sábado 19 de diciembre. Si le gusta, ese mismo día pueden apartar su lugar. Te paso los horarios?",
        afterFreeDay:
          "Hola{nombre}, qué gusto que vinieron a conocer la academia. Si a tu peque le gustó, puedes apartar su lugar en el Curso de Invierno en recepción o aquí: {link} Te ayudo con algo?",
        afterFreeDayFollowup:
          "Hola{nombre}, te escribo para seguir con el Curso de Invierno. Ya que conocieron la academia, te aparto el lugar de tu peque? Fechas, opciones y precios: {link}",
        // Trial first (Evan, 2026-12-11: "only include price if they explicitly
        // ask. otherwise the goal is free trial class"; kv `course_trial_first`).
        // No prices in these two. The date must match freeDay.lastDay (unit test).
        // Same day: Evan's approved wording (the free-day text of 2026-12-10).
        sameDayTrialFirst:
          "Hola{nombre}, por si les ayuda a decidir: antes de inscribirse al Curso de Invierno, tu peque puede venir un día gratis a una de nuestras clases regulares para conocer la academia, hasta el sábado 19 de diciembre. Si le gusta, ese mismo día pueden apartar su lugar. Te paso los horarios?",
        // Day after, page not sent yet: draft pending Evan's OK.
        nextDayTrialFirst:
          "Hola{nombre}, te dejo la página del Curso de Invierno con fotos, videos, fechas y todo lo que incluye: {link} Y si antes quieren conocer la academia, tu peque puede venir un día gratis a una de nuestras clases regulares hasta el sábado 19 de diciembre. Te paso los horarios?",
        // Presale weekend (`presale` below; Evan's OK 2026-12-19). {lugares} =
        // " y quedan N lugares" (presale.seatsLeft minus the children paid
        // since), or nothing at zero. The prices must match `presale` (unit test).
        presale:
          "Hola{nombre}, te escribo porque el Curso de Invierno empieza este lunes 21 de diciembre{lugares}. Este fin de semana todavía puedes apartar con precio de preventa, 20% menos que el precio normal: el curso completo queda en $6,376 de 9 am a 2 pm o en $4,376 de 9 am a 12 pm. Si después del primer día tu peque no quiere seguir, te devolvemos el 100% de lo que pagaste. Desde el lunes el precio es el normal. Te aparto su lugar?",
      },
      // Last-weekend presale (Evan, 2026-12-19): from `from` on, a course lead
      // gets NO free class of any kind (regular class, first hour). Through
      // `until` the offer is the presale price (`pct` off the regular price),
      // "quedan N lugares" (`seatsLeft` minus the children paid on the page
      // since, kv `course_presale_sold:<key>`) and the first-day guarantee; from the next
      // day the regular price. `regular` mirrors the page's config.js `prices`
      // (first column). `payOnline: true` = the page charges the presale price
      // itself (md-condesa-site 7e7cd36, live 2026-12-19); false = a person
      // sends the payment link. kv switch `course_presale` (missing = on).
      // `freeTrialDay` (Evan, 2026-12-19 afternoon, with the blast's button
      // «Día gratis el lunes»): the one exception to "no free class". Until
      // that date and hour, a parent who ASKS to try first may bring the child
      // that Monday at 9:00 for a free trial day of the course, only if a
      // place is left (a person confirms; nothing is booked); enrolling after
      // it is the regular price. The bot never offers it on its own.
      // Only the first hour of that Monday is free, not the whole day (Evan, same day 17:00).
      presale: {
        from: "2026-12-19",
        until: "2026-12-20",
        pct: 20,
        seatsLeft: 5,
        regular: {
          full: { long: 7970, short: 5470 },
          week: { long: 2970, short: 1970 },
          day: { long: 1150, short: 800 },
        },
        payOnline: true,
        freeTrialDay: { date: "2026-12-21", from: "09:00" },
        // Evan, 2026-12-21 (relaunching the ad for Dec 28–30 and Jan 4–6): the bot
        // offers a free hour. First the course on Wednesday, then the regular
        // afternoon kids classes, then Saturday's, then the course on Monday.
        trialSteps: {
          from: "2026-12-22",
          hours: [
            { date: "2026-12-23", from: "09:00", until: "10:00" },
            { date: "2026-12-28", from: "09:00", until: "10:00" },
          ],
          regular: ["2026-12-22", "2026-12-23", "2026-12-26"],
        },
      },
      // Free day in REGULAR classes for a hesitant course lead (Evan,
      // 2026-12-08): last day Saturday Dec 19; from Dec 20 until the course
      // starts, the first hour of Monday Dec 21 (9:00–10:00) is free instead.
      // kv switch `course_free_day` (missing = on, "0" = off).
      freeDay: {
        lastDay: "2026-12-19",
        firstHourFree: { date: "2026-12-21", from: "09:00", until: "10:00" },
      },
      // The course's own sessions (same facts as the copy above): 3 weeks
      // Mon–Wed, 9:00–14:00 or 9:00–12:00. The class-grid checks skip them.
      sessions: {
        dates: ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-28", "2026-12-29", "2026-12-30", "2027-01-04", "2027-01-05", "2027-01-06"],
        times: [
          { from: "09:00", until: "14:00" },
          { from: "09:00", until: "12:00" },
        ],
      },
      // Closed-window twins (Meta MARKETING templates, Spanish, no variables),
      // submitted by src/cron/template-seed-course.ts. Buttons on every one:
      // «Quiero apartar lugar» (quick reply → a normal brain turn), the opt-out
      // quick reply, and «Ver el curso» (landing page, utm_medium=template).
      templateButtons: { reserve: "Quiero apartar lugar", page: "Ver el curso" },
      templates: {
        info: {
          name: "curso_invierno_info_es",
          body: "Hola, te escribimos de MD Condesa porque nos pediste información del Curso de Invierno para niños y adolescentes. Son 9 días de lunes a miércoles: 21 al 23 y 28 al 30 de diciembre, y 4 al 6 de enero, de 9 am a 2 pm o de 9 am a 12 pm. Puedes inscribir el curso completo, una semana o un solo día. Con pronto pago hasta el 15 de diciembre, el curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm, y si inscribes hermanos cada uno tiene 10% de descuento. En la página están las fotos, lo que incluye y todos los precios. Si quieres apartar lugar o tienes dudas, contéstanos por aquí.",
        },
        earlyPrice: {
          name: "curso_invierno_pronto_pago_es",
          body: "Hola, te escribimos de MD Condesa. El precio de pronto pago del Curso de Invierno termina el martes 15 de diciembre: el curso completo queda en $4,970 de 9 am a 2 pm o en $3,470 de 9 am a 12 pm, y después regresa a $7,970 y $5,470. Si inscribes hermanos, cada uno tiene 10% de descuento adicional. Si quieres apartar el lugar de tu hijo o hija, contéstanos por aquí.",
        },
        dates: {
          name: "curso_invierno_fechas_es",
          body: "Hola, te escribimos de MD Condesa. El Curso de Invierno para niños y adolescentes empieza el lunes 21 de diciembre. Puedes inscribir el curso completo (21 al 23 y 28 al 30 de diciembre, 4 al 6 de enero), una sola semana o un solo día, de 9 am a 2 pm o de 9 am a 12 pm. En la página están las fechas, lo que incluye y los precios. Si quieres apartar lugar, contéstanos por aquí.",
        },
      },
      // Confirmation to the parent once the page's payment is in (Evan's wording,
      // 2026-12-15; kv switch `course_paid_confirm`). Free-form in an open window;
      // otherwise the UTILITY template below, {{1}} = the option (docs/templates.md,
      // NOT submitted yet). {opcion} = the site's option (+ ", N niños").
      paidConfirm: {
        template: "curso_invierno_inscripcion_es",
        text:
          "¡Hola! Te escribimos de MD Condesa 🙌 Recibimos tu pago y tu inscripción al Curso de Invierno está confirmada: {opcion}.\n\n" +
          "¡Qué gusto que se sumen! 🥋 Nos emociona muchísimo recibirlos y estamos seguros de que tu peque la va a pasar increíble.\n\n" +
          "Dónde: Av. México 49, 1er piso, Col. Hipódromo, frente al Parque México.\n" +
          "Qué llevar: ropa deportiva, un snack, botella de agua y chanclas para ir al baño. Se entrena descalzo.\n\n" +
          "Muy pronto te mandamos más información por aquí. Si tienes cualquier duda, escríbenos.",
      },
    },
  ],
  // One-off ticketed events sold on their own page (src/services/event.ts).
  // Someone who names a live event in their own message gets these facts and
  // is sent to the page to pay; no trial pitch, no class-grid image, no
  // free-trial drip. Source of every fact: md-condesa-site
  // data/seminario-jauregui.json (live at mdcondesa.com/jauregui/) and Evan
  // (2026-12-08: members' discount, pay at reception, gift = buy then transfer).
  // Change prices and hours there and here together; never guess. The members'
  // code is NOT here on purpose: reception gives it to members.
  events: [
    {
      key: "jauregui-2027",
      name: "seminario con Yazmin Jauregui",
      // The page's WhatsApp buttons prefill «… (JAUREGUI)».
      match: "jauregui|yazmin|seminario",
      endsOn: "2027-01-07",
      landingUrl: "https://mdcondesa.com/jauregui/",
      fullLabel: "seminario completo",
      halfLabel: "media sesión (solo grappling o solo striking)",
      stages: [
        { label: "Preventa", dates: "hasta el 20 de diciembre", until: "2026-12-20", full: 799, half: 479 },
        { label: "Precio normal", dates: "del 21 de diciembre al 6 de enero", until: "2027-01-06", full: 999, half: 599 },
        { label: "Día del evento", dates: "7 de enero", until: "2027-01-07", full: 1200, half: 720 },
      ],
      prices: [2000, 100, 50],
      facts: [
        "Es el jueves 7 de enero de 2027 en MD Condesa. Lo imparte Yazmin Jauregui, peleadora de peso paja de UFC y cinta negra de jiu-jitsu.",
        "Niños de 6 a 13 años: 5:15 a 6:45 pm. Adultos: 7:00 a 8:30 pm. El precio es el mismo para niños y adultos. Si es para un niño o niña, en la página elige el grupo de Niños.",
        "Cada sesión tiene una parte de grappling y una de striking. Se puede comprar solo media sesión. Grappling: niños 5:15 a 6:00 pm, adultos 7:00 a 7:45 pm. Striking: niños 6:00 a 6:45 pm, adultos 7:45 a 8:30 pm. En la página se elige completo, solo grappling o solo striking.",
        "Si la persona ya dijo que quiere solo grappling o solo striking, dale el precio y el horario de esa media sesión, no el del seminario completo.",
        "Miembros de MD: $100 de descuento en el seminario completo y $50 en media sesión, con el código de miembros que se escribe en la página al pagar. El código lo da recepción en la academia. Tú no lo tienes: nunca lo inventes ni lo adivines.",
        "También se puede pagar en recepción de la academia.",
        "Regalo: se compra con tarjeta en https://mdcondesa.com/jauregui/regalo/ . Escribe su mensaje y recibe un enlace para mandárselo a quien quiera; esa persona lo abre y ahí mismo confirma su lugar. El boleto se puede pasar a otra persona hasta el 5 de enero.",
        "Yazmin trae su merch (playeras y gorras) a la venta ese día y la firma en persona.",
        "Cena con Yazmin al terminar el seminario (8:30 pm aprox.): se vende aparte en la misma página, $2,000 por lugar (miembros $100 menos por lugar), máximo 3 lugares por compra y son muy pocos lugares. No hace falta boleto del seminario y los niños son bienvenidos. No incluye la comida ni el seminario: cada quien paga lo que pide. El lugar de la cena se manda por WhatsApp el día del evento; tú no lo sabes.",
        "Si solo quiere enterarse de próximos seminarios y eventos: dile que le avisamos por aquí cuando haya fechas, y nada más.",
      ],
    },
  ],
  features: {
    booking: true,
    nudges: true,
    // 7th drip touch (nudge_d7, +48h after d5; the goodbye moves from d5 to d7).
    // ON since 2026-11-05 (Evan's OK; nudge_d7_* + nudge_d5v2_* APPROVED in Meta,
    // docs/templates.md "nudge_d7"). Turning it off cancels pending d7 rows at send.
    nudgeDay7: true,
    airtableSync: true,
    safety: false,
    // IG/FB DM channels ship dark until Meta App Review round 2 approves the
    // Messenger/Instagram permissions — flip only with Evan's OK.
    instagram: false,
    messenger: false,
    // Marketing-funnel metrics feeder (docs/marketing-metrics.md).
    marketingMetrics: true,
    // Conversions API for Business Messaging (docs/meta-capi.md): send Booked /
    // Attended / Purchase back to Meta for ctwa_clid leads. OFF until Evan
    // creates the dataset and sets META_CAPI_DATASET_ID — flip only with his OK.
    metaCapi: false,
    // Customer-list audiences (paid / active students) synced daily to the ad
    // account (docs/meta-audiences.md). ON since 2026-10-07: first upload done
    // by Evan (860 + 211 rows), both audiences ACTIVE on Meta.
    metaAudiences: true,
    // Owner, 2026-11-10 ("if the age makes sense, let it book on its own"):
    // with training wheels ON, a booking that book_trial validated and wrote
    // to Airtable confirms to the lead at once (no Aprobar). Reschedules,
    // escalations, low sureness, slot warnings and prices in the text still
    // queue — src/services/auto-confirm.ts. false ⇒ every confirmation queues.
    autoConfirmBookings: true,
    // Owner request 2026-11-11: the day-1 follow-ups (nudge_1h / nudge_8h) to a
    // lead who wrote something real are written by the brain and continue the
    // open thread (src/cron/ai-followup.ts). Silent leads keep the fixed copy;
    // any guard trip or brain failure sends the fixed copy. false ⇒ fixed copy only.
    // Ships DARK (2026-11-11): the instruction has never met the real model.
    // Check POST /admin/api/nudges/ai-followup-preview first; flip only with Evan's OK.
    aiFollowups: false,
    // Trial-class QR check-in (docs/trial-checkin-qr-plan.md §4/§6): the booking
    // confirmation goes out as the lead's QR image (confirmation = caption), the
    // QR rides again on the reply to "Ahí estaré"/"sí" after a reminder, and the
    // student kit re-sends that same Lead QR. Ships DARK: flip only with Evan's
    // OK and only AFTER the md-checkin kiosk that understands `?Lead=` QRs is
    // deployed (a QR the kiosk can't read is worse than none).
    trialQr: true,
  },
  // Extended drip (d2…d7, paid MARKETING templates once the 24h window closes)
  // by engagement — 2026-11-09, after Meta flagged the number for spam twice in
  // a week. engaged = the lead wrote at least once after our first message
  // (reactions / the opt-out button don't count); silent = only the ad prefill.
  // Re-checked at send time: already-scheduled rows for dropped steps close
  // quietly. d7 is the goodbye and must stay last. silentFreshFull: true gives
  // silent leads younger than silentFreshDays the full chain again (Evan's call).
  nudgePolicy: {
    // d4 off (Evan, 2026-12-21): 257 sent Dec 1-21, 2 bookings, 2 opt-outs.
    engaged: ["d2", "d7"],
    silent: ["d2", "d7"],
    silentFreshFull: false,
    silentFreshDays: 7,
    // Hard ceiling across EVERY unsolicited kind (day-1 nudges, d2–d7, post-
    // trial / no-show chains, reengage, origin_ask; blasts + custom count but
    // are not blocked), counted after the lead's last message: up to 3 in the
    // first 24 h (Evan 2026-11-11: the 1 h + 8 h follow-ups both go), then 1
    // per CDMX day, 4 per rolling 7 days (src/cron/send-ceiling.ts).
    ceiling: { perDay: 1, firstDay: 3, per7Days: 4 },
  },
  // Approval timeouts with training wheels ON (src/services/slack-timeouts.ts
  // decideTimeout, runApprovalTimeouts). A draft nobody reviewed that passes
  // the safety checks (sureness >= minSureness, no ⚠️ slot/booking warning, no
  // complaint/price/medical/billing reason, 24h window open, no baja, no human
  // control, lead has not written again) SENDS after autoSendAfterMin (minutes)
  // inside sendWindow (CDMX); outside it waits for sendWindow.start, then is
  // re-checked for stale "hoy/mañana"/clock times (regenerated by the brain if
  // stale). A draft that is NOT safe escalates at the same moment: one <!here>
  // task in #wa-leads + one #evan-alerts line (never expires silently). Drafts
  // that already have a human task (Nivel 0, private class, …) wait
  // taskAutoSendAfterMin. staleCheckAfterMin: any draft sent this late (incl.
  // a human tapping Aprobar) gets the stale-date check. Owner-tunable by push.
  approvals: {
    autoSendAfterMin: 15,
    taskAutoSendAfterMin: 60,
    minSureness: 25,
    // Evan 2026-11-11: a lead who writes at night may be answered at night
    // when the draft is confident. Below this it waits for sendWindow.start.
    overnightMinSureness: 75,
    sendWindow: { start: "08:00", end: "21:30" },
    staleCheckAfterMin: 20,
    expireAfterHours: 12,
  },
  // A/B tests (src/services/price-experiment.ts). priceFirstAsk: 50% of leads
  // (variant B, hash of normalized phone + salt) get the approved price figure
  // at the FIRST price ask, with a concrete trial day/time; variant A keeps the
  // persona's reframe. CDMX dates, end EXCLUSIVE; outside the window or with
  // enabled:false everyone is A. Never change the salt mid-test (re-splits).
  // PLACEHOLDER DATES: reset start = push day, end = push day + 14 at push time.
  experiments: {
    priceFirstAsk: {
      enabled: true,
      start: "2026-11-10",
      end: "2026-11-24",
      salt: "price-first-ask-2026-11",
    },
  },
  // Real Leads-table columns (base appcX38TBVltyxHR6). The CRM predates the
  // bot and its automations depend on these Spanish names — never rename them.
  airtableLeads: {
    phone: "# de Teléfono",
    name: "Nombre de Lead",
    source: "Canal",
    sourceValue: "WA",
    // Evan must add these options to the Canal select before flipping the
    // IG/FB feature flags (a missing option fails the sync loudly, not as WA).
    sourceValueIg: "IG",
    sourceValueFb: "FB",
    ad: "Ad",
    campaign: "Campaña",
    trialDateTime: "Fecha Clase Prueba",
    discipline: "Actividad",
    disciplineIsMulti: true,
    audience: "Programa",
    result: "Resultado Clase Prueba",
    disciplineValues: {
      jiu: "BJJ",
      muay: "Muay Thai",
      mma: "MMA",
      box: "Box",
      "jiu:kid": "BJJ Kids",
      "muay:kid": "Muay Thai Kids",
      baby: "Baby Fight Club",
    },
    audienceValues: {
      adult: "Adultos",
      kid: "Kids",
      baby: "Baby Fight Club (BFC)",
      mini: "Mini Muay Thai", // 3–5 años (option renamed from "Peques", 2026-10-11)
      teens: "Teens", // 13–17
    },
    tags: "Tags",
    optOutTag: "Baja",
    // Added to Tags when the booking is a visitor's PAID drop-in (not a free
    // trial): front desk filters / sees it on the row. typecast creates it.
    visitorTag: "Visitante (drop-in)",
    childName: "Nombre Del Niñ@",
    // Agenda tab (docs/dashboard-plan.md §11). Read-only columns the trial
    // agenda shows: the formula that resolves WHO trains (child if set, else
    // the lead — fldnvFCj8xt4IJ97S) and the questionnaire state formula. There
    // is NO "Se inscribió" column on Leads (it is a choice inside "Resultado
    // Clase Prueba"; naming a missing field makes Airtable reject the whole
    // read), so enrolment comes from classifyResult(). Never written by the worker.
    // Checkboxes the bot ticks when the lead confirms the booked class
    // (services/trial-confirm.ts): any confirmation, and the ones that came on a
    // day before the class. Unticked again when the class is cancelled or moved.
    confirmed: "Reservación confirmada",
    confirmedNightBefore: "Confirmado la noche anterior",
    whoTrains: "Quién entrena",
    cuestionarioStatus: "Respuestas cuestionario",
    // Read-only: enrolment amount (MXN), used as the Purchase value sent to
    // Meta's Conversions API (docs/meta-capi.md). The worker never writes it.
    initialPayment: "Pago Inicial",
    // Conversions API columns (docs/meta-capi.md). The click id is written
    // fill-if-empty; the three 0/1 formulas are read by the 15-min sweep; the
    // multi-select is marked by the drain ONLY after Meta answers 2xx; the
    // rollup is the Purchase value (never written).
    ctwaClid: "CTWA Click ID",
    // Google Ads click (site attribution.js → WhatsApp prefill ref or form
    // prefill). Text columns; written fill-if-empty, id and time together.
    gclid: "gclid",
    gclidTime: "gclid_time",
    // First visit to the website ("Google Maps · llegó a /mma/ · 2026-12-21"),
    // from the code in the site's WhatsApp prefill. Text; fill-if-empty.
    webSource: "Fuente web",
    // Raw answer to the bot's "¿cómo nos encontraste?" (fill-if-empty; the
    // pre-trial questionnaire writes the same column). The classified value
    // goes to Canal, which the Origen formula reads.
    howFound: "Cómo nos encontró",
    booked: "Agendó",
    attended: "Asistió",
    closed: "Cerró",
    metaEventsSent: "Eventos Meta Enviados",
    leadIncome: "Ingresos Lead",
    // Sales-conversation recordings → transcript + AI summary (2026-09-18).
    salesAudio: {
      audio: "Audio venta",
      transcript: "Transcripción venta",
      summary: "Resumen venta (IA)",
      processed: "Audio venta procesado",
    },
  },
  // Gift memberships (md-condesa-site /regalo/): the gate that sends the buyer
  // the link and confirms the recipient's gift (src/pipeline/gift.ts).
  // seminarOpenUrl: the same for a seat at the Yazmin Jauregui seminar (/jauregui/regalo/).
  gifts: {
    table: "Regalos",
    openUrl: "https://mdcondesa.com/regalo/abrir/",
    seminarOpenUrl: "https://mdcondesa.com/jauregui/regalo/abrir/",
  },
  // Marketing-metrics contract (docs/marketing-metrics.md). Airtable does the
  // math; these are the table/column names the worker writes and reads.
  airtableMetrics: {
    tables: {
      spend: "Ad Spend Diario",
      ads: "Anuncios Meta",
      campaigns: "Campañas Meta",
      days: "Días",
      months: "Meses",
      students: "Alumnos",
      movements: "Movimientos",
    },
    spend: {
      key: "Clave",
      date: "Fecha",
      account: "Cuenta",
      adId: "Ad ID",
      adName: "Nombre Anuncio",
      adSetName: "Ad Set",
      adSetId: "Ad Set ID",
      campaignId: "Campaña Meta ID",
      campaignName: "Campaña Meta Nombre",
      spend: "Gasto",
      impressions: "Impresiones",
      clicks: "Clics",
      reach: "Alcance",
      conversations: "Conversaciones (Meta)",
      updated: "Actualizado",
      adLink: "Anuncio",
      campaignLink: "Campaña Meta",
      dayLink: "Día",
      monthLink: "Mes",
    },
    ads: { adId: "Ad ID", name: "Nombre", adSet: "Ad Set", campaignLink: "Campaña Meta" },
    campaigns: { campaignId: "Campaña ID", name: "Nombre" },
    leads: {
      created: "Fecha de Creación",
      dayText: "Día Lead",
      monthText: "Mes Lead",
      adId: "Ad ID",
      dayLink: "Día",
      monthLink: "Mes",
      adLink: "Anuncio",
      pendingAttendance: "Asistencia Pendiente",
      closed: "Cerró",
      origin: "Origen",
      originUnknown: "Desconocido",
    },
    students: {
      name: "Alumno",
      phone: "Teléfono",
      leadLink: "Lead Original",
      created: "Fecha de creación",
      totalPaid: "Total Pagado",
      eligibleIncome: "Ingresos Elegibles",
      // Audience sync (docs/meta-audiences.md).
      email: "Email",
      status: "Status",
      activeFlag: "Vigencia por Fecha Activa",
      excludedStatuses: ["Profesor", "Seminario", "Visitantes de Pago"],
    },
    movements: {
      date: "Fecha de Pago",
      concept: "Concepto",
      type: "Ingreso/Egreso",
      typeIncome: "Ingreso",
      conceptSurplus: "Sobrante",
      studentLink: "Alumnos",
      // The site logs seminar and Curso de Invierno payments automatically;
      // buyers are often outsiders or parents, so no Alumno link is expected.
      conceptsWithoutStudent: ["Seminario/Master class", "Curso"],
    },
    periods: {
      dayKey: "Día",
      monthKey: "Mes",
      spend: "Gasto",
      conversations: "Conversaciones Meta",
      leads: "Total Leads",
      paidLeads: "Leads Pagados",
      unknownLeads: "Desconocidos",
      booked: "Agendaron",
      pastTrials: "Pruebas Vencidas",
      showed: "Asistieron",
      pending: "Pendientes",
      closed: "Cerraron",
      closedAfterTrial: "Cerraron Tras Prueba",
      directCloses: "Cierres Directos",
      marked: "Inscritos (marcados)",
      revenue: "Ingresos",
      revenue90: "Ingresos 90d",
      cpl: "CPL",
      costPerBooking: "Costo por Agendada",
      costPerShow: "Costo por Asistencia",
      costPerClose: "Costo por Cierre",
      showRate: "Show Rate",
      closeRate: "Close Rate",
      roas: "ROAS",
      roas90: "ROAS 90d",
      provisional: "Provisional",
    },
  },
  // Prerecorded clips staff send by link from the dashboard (Chats 📹 / Agenda).
  // Hosted on the site repo (md-condesa-site/media/, Cloudflare Pages) because
  // iPhone gallery uploads (.mov/HEVC, >16 MB) fail. Data-driven: add a row per
  // clip (id = stable slug, label = what staff see, caption optional).
  savedVideos: [
    {
      id: "tour",
      label: "Tour de la academia",
      url: "https://mdcondesa.com/media/tour-academia.mp4",
      caption: "",
    },
  ],
  // The entrance clip, sent by the bot ONCE per lead on the day of the class:
  // when the lead confirms on the day-of reminder («Ahí estaré»), else about
  // 2 h before class — by link with the caption while the 24h window is open,
  // through the `como_llegar_*` template (clip = its video header) when it is
  // closed (src/services/directions-video.ts). Delete this block to stop it.
  directionsVideo: {
    videoId: "tour",
    captionEs:
      "Para que llegues sin perderte 📍 Estamos en Av. México 49, 1er piso, frente al Parque México, arriba de Santas Conchas. En el video ves la entrada y cómo subir.",
    captionEn:
      "So you find us easily 📍 We're at Av. México 49, 1st floor, across from Parque México, above Santas Conchas. The video shows the entrance and the way up.",
    templateEs:
      "Hola {{1}}, hoy es tu clase de prueba en MD Condesa 🥋 Te dejo este video para que llegues sin perderte. Estamos en Av. México 49, 1er piso, frente al Parque México, arriba de Santas Conchas.",
    templateEn:
      "Hi {{1}}, your trial class at MD Condesa is today 🥋 Here's a video so you find us easily. We're at Av. México 49, 1st floor, across from Parque México, above Santas Conchas.",
  },
  // Customer-list audiences on act_1334257084455191 (docs/meta-audiences.md).
  metaAudiences: {
    paid: "MD Condesa - Alumnos que han pagado (Airtable)",
    active: "MD Condesa - Alumnos activos",
  },
  copy: {
    confirmEs:
      "¡Hola{who}! 🥋 Tu clase de prueba quedó agendada. Estamos en {address}. Trae ropa cómoda, agua, y si tienes guantes y vendas tráelos; si no, sin bronca, nosotros te prestamos. ¡Nos vemos!",
    confirmEn:
      "Hi{who}! 🥋 Your trial class is booked. We're at {address}. Bring comfortable clothes, water, and your gloves and wraps if you have them; if not, no worries, we lend them. See you soon!",
    // A known STUDENT writing on the lead line (inbound gate 4): no brain turn,
    // a #wa-leads task, and THIS text at most once per 12 h (2026-11-11,
    // PROPOSED wording — Evan to confirm). Never promise a time. Delete both
    // keys to go back to silence.
    studentAckEs:
      "¡Hola! 🙌 Recibimos tu mensaje y alguien del equipo te contesta por aquí. Si es algo de recepción o administración, también puedes escribir al +52 55 3426 0813.",
    studentAckEn:
      "Hi! 🙌 We got your message and someone from the team will answer you here. For front desk or admin matters you can also message +52 55 3426 0813.",
    checkinEs: "¡Hola! Te escribimos de MD Condesa 🥋",
    checkinEn: "Hi! Just checking in from MD Condesa 🥋",
    // {cta} = the engine's closing line: ONE real upcoming slot from the
    // schedule ("Te puedo apartar lugar en Muay Thai mañana viernes 7:00 am —
    // ¿te late? Si prefieres otro horario: <link>"), or a plain link line when
    // the grid has nothing to offer.
    noShowEs:
      "¡Hola{who}! Te esperábamos en tu clase de prueba 🥋 No pasa nada, ¿la reagendamos? {cta}",
    noShowEn:
      "Hi{who}! We missed you at your trial class 🥋 No worries — want to reschedule? {cta}",
    noShowD3Es:
      "¡Hola{who}! Seguimos con tu lugar apartado para tu clase de prueba gratis en MD Condesa 🥋 {cta}",
    noShowD3En:
      "Hi{who}! We're still holding a spot for your free trial class at MD Condesa 🥋 {cta}",
    // Enrolment welcome (result watcher, "Se inscribió"). Short on purpose:
    // group link inline, everything else lives on the new-member page
    // ({link} = links.welcome). Same text is the student_welcome template
    // (docs/templates.md) for the closed-window fallback — keep them in sync.
    // No name on purpose (owner 2026-10-03): push names are too often junk.
    welcomeEs:
      "¡Bienvenid@ a la familia MD Condesa! 🥋🎉 Nos da mucho gusto tenerte.\n\nLo primero: únete al grupo de WhatsApp de la academia. Ahí avisamos cambios de horario, eventos y dudas rápidas: {group}\n\nY guarda tu guía de nuevo miembro: horarios, lo básico de cada disciplina, qué incluye tu plan y cómo pedir tu equipo Venum con 25% de descuento: {link}\n\nUn dato: este WhatsApp es el de ventas. Puedes seguir escribiendo aquí para dudas generales, pero para hablar con el equipo administrativo o recepción escribe al +52 55 3426 0813.\n\n¡Nos vemos en el tatami!",
    welcomeEn:
      "Welcome to the MD Condesa family! 🥋🎉 So glad to have you.\n\nFirst thing: join the academy WhatsApp group. That's where we post schedule changes, events and quick answers: {group}\n\nAnd save your new-member guide: schedule, the basics of each discipline, what your plan includes and how to order Venum gear at 25% off: {link}\n\nOne note: this WhatsApp is our sales line. You can keep writing here for general questions, but to reach the admin team or front desk, message +52 55 3426 0813.\n\nSee you on the mats!",
    // Student kit (owner, 2026-10-13): ~90 s after the welcome, the new student
    // gets their check-in QR as an image (studentQr* = the caption) and, when
    // Airtable says the responsiva is unsigned, the signing link
    // ({link} = the Alumno's `Link Responsiva`, prefilled with name/phone/email).
    // Same text is the student_qr / student_responsiva Utility templates for the
    // closed window (docs/templates.md §17–18) — there the "👉 {link}" line is
    // dropped because the link rides on the URL button. Keep them in sync.
    studentQrEs:
      "Este es tu código QR de acceso 🥋 Guárdalo en tus fotos y escanéalo en recepción al llegar a cada clase.\n\nCon eso registramos tu asistencia, y es lo que usamos para seguir tu avance: grados, graduaciones y quién está listo para competir.",
    studentQrEn:
      "This is your check-in QR code 🥋 Save it to your photos and scan it at the front desk when you arrive for each class.\n\nThat's how we log your attendance, and it's what we use to track your progress: stripes, promotions and who's ready to compete.",
    // Trial-class QR check-in (docs/trial-checkin-qr-plan.md §4/§6, features.trialQr).
    // DRAFTS pending Evan's approval — nothing sends them while the flag is off.
    //  - trialQrLine*: appended to the booking confirmation, which goes out as
    //    the caption of the lead's QR image (only when it still fits in 1,024).
    //  - trialQrReconfirm*: caption of the QR image sent when the lead confirms
    //    attendance after a reminder ({name} = first name or dropped).
    //  - studentQrSame*: the student kit's caption when the new student already
    //    got the trial QR (the kit re-sends that same Lead QR).
    trialQrLineEs: "📲 Guarda este QR: es tu pase de entrada. Enséñalo en recepción al llegar.",
    trialQrLineEn: "📲 Save this QR: it's your entry pass. Show it at the front desk when you arrive.",
    trialQrReconfirmEs: "¡Perfecto {name}! Te esperamos 🥋 Aquí va tu QR otra vez: enséñalo en recepción al llegar.",
    trialQrReconfirmEn: "Perfect {name}! See you there 🥋 Here's your QR again: show it at the front desk when you arrive.",
    studentQrSameEs:
      "Tu QR de la clase de prueba ya es tu código de acceso de alumno 🥋 Es este mismo: guárdalo en tus fotos y escanéalo en recepción al llegar a cada clase.\n\nCon eso registramos tu asistencia, y es lo que usamos para seguir tu avance: grados, graduaciones y quién está listo para competir.",
    studentQrSameEn:
      "Your trial-class QR is now your member check-in code 🥋 It's this same one: save it to your photos and scan it at the front desk when you arrive for each class.\n\nThat's how we log your attendance, and it's what we use to track your progress: stripes, promotions and who's ready to compete.",
    studentResponsivaEs:
      "Último paso: tu responsiva. Toma 2 minutos desde tu cel y la necesitamos firmada antes de tu siguiente clase 📝\n\n👉 {link}",
    studentResponsivaEn:
      "Last step: your waiver. It takes 2 minutes from your phone and we need it signed before your next class 📝\n\n👉 {link}",
    // Comeback (src/cron/comeback.ts, 2026-12-24): ONE message on the date the
    // lead gave ("hasta enero", "la próxima semana"), and what a follow-up we
    // promised falls back to when the 24 h window is closed. {who} = " Nombre"
    // or "". The Enrol pair goes to a lead who already came to the trial;
    // {enrol} = links.enrol. These bodies are also the templates comeback_*.
    comebackTrialEs:
      "¡Hola{who}! 👋 Te escribo de MD Condesa. Quedamos en retomar por estas fechas tu clase de prueba gratis 🥊 ¿Qué día te gustaría venir?",
    comebackTrialEn:
      "Hi{who}! 👋 This is MD Condesa. We said we'd pick your free trial class back up around now 🥊 Which day would you like to come?",
    comebackEnrolEs:
      "¡Hola{who}! 👋 Te escribo de MD Condesa. Quedamos en retomar por estas fechas tu inscripción 🥊 ¿Te ayudo a dejarla lista? También puedes hacerla en línea cuando quieras: {enrol}",
    comebackEnrolEn:
      "Hi{who}! 👋 This is MD Condesa. We said we'd pick your sign-up back up around now 🥊 Want a hand getting it done? You can also do it online any time: {enrol}",
    // "¿Cómo nos encontraste?" — asked once, a few minutes AFTER the booking
    // confirmation, only to leads with no ad / Google click / campaign
    // (owner, 2026-10-21). Option order = ORIGIN_OPTIONS in
    // src/services/origin-question-core.ts — keep both in sync.
    originQuestionEs:
      "Por cierto, una pregunta rápida que nos ayuda mucho 🙏 ¿Cómo nos encontraste?\n\n1️⃣ Un anuncio en Instagram/Facebook\n2️⃣ Una publicación en redes (no anuncio)\n3️⃣ Google Maps\n4️⃣ Google\n5️⃣ Me recomendaron\n6️⃣ Pasé por la academia\n\nCon el número basta 😊",
    originQuestionEn:
      "By the way, a quick question that helps us a lot 🙏 How did you find us?\n\n1️⃣ An Instagram/Facebook ad\n2️⃣ A social media post (not an ad)\n3️⃣ Google Maps\n4️⃣ Google\n5️⃣ Someone recommended us\n6️⃣ I walked by the academy\n\nJust the number is fine 😊",
    // Pre-trial questionnaire (docs/cuestionario.md, owner copy 2026-10-13).
    // Sent ONCE right after the booking confirmation (src/services/cuestionario.ts).
    // {who} = " Nombre" or "" (→ "Listo, quedó…"), {cuando} = " el jueves 16 de
    // octubre a las 7:00 PM" (or "" when the record has no date), {kid} = the
    // child's name or "tu peque", {link} = the tokenized questionnaire link.
    cuestionarioEs:
      "Listo{who}, quedó tu clase{cuando}. Una cosa más - contéstanos esto en 3 minutos para que tu coach te reciba sabiendo qué buscas. Es lo que hace que tu primera clase sea para ti y no una clase genérica: {link}",
    cuestionarioEn:
      "All set{who}, your class is booked{cuando}. One more thing - answer this in 3 minutes so your coach meets you already knowing what you're looking for. It's what makes your first class about you instead of a generic class: {link}",
    cuestionarioKidsEs:
      "Listo{who}, quedó tu clase{cuando}. Una cosa más - contéstanos esto en 3 minutos para que tu coach reciba a {kid} sabiendo qué buscan ustedes. Es lo que hace que su primera clase sea para {kid} y no una clase genérica: {link}",
    cuestionarioKidsEn:
      "All set{who}, the class is booked{cuando}. One more thing - answer this in 3 minutes so the coach meets {kid} already knowing what you're looking for as a family. It's what makes the first class about {kid} instead of a generic class: {link}",
    cuestionarioBfcEs:
      "Listo{who}, quedó tu clase{cuando}. Una cosa más - contéstanos esto en 2 minutos para que tu coach reciba a {kid} sabiendo qué buscan ustedes. Es lo que hace que su primera clase sea para {kid} y no una clase genérica: {link}",
    cuestionarioBfcEn:
      "All set{who}, the class is booked{cuando}. One more thing - answer this in 2 minutes so the coach meets {kid} already knowing what you're looking for as a family. It's what makes the first class about {kid} instead of a generic class: {link}",
    // THE trial-booking confirmation (owner copy 2026-10-16, docs/cuestionario.md):
    // ONE text + the booking video. {who}/{cuando}/{kid} as above, {link} = the
    // signed /tu-primera-clase(-ninos|-bebes)/?t= page. The code appends
    // "\n\n" + confirmClosing*. Closed window → primera_clase* templates built
    // from these (src/cron/template-seed-cuestionario.ts) — a copy change needs
    // a new seed key + Meta re-review.
    primeraClaseEs:
      "Listo{who}, ya tienes tu lugar! 🙌🔥 Te esperamos{cuando} en MD Condesa para tu primera clase. Aquí está todo lo que necesitas saber, y 3 minutos de preguntas para que tu coach te reciba sabiendo qué buscas y prepare tu clase pensando en ti 💪 {link}",
    primeraClaseEn:
      "All set{who}, your spot is saved! 🙌🔥 We'll see you{cuando} at MD Condesa for your first class. Here's everything you need to know, plus 3 minutes of questions so your coach meets you knowing what you're after and plans your class around you 💪 {link}",
    primeraClaseKidsEs:
      "Listo{who}, {kid} ya tiene su lugar! 🙌🔥 Los esperamos{cuando} en MD Condesa para su primera clase. Aquí está todo lo que necesitan saber, y 3 minutos de preguntas para que su coach reciba a {kid} sabiendo qué buscan ustedes 💪 {link}",
    primeraClaseKidsEn:
      "All set{who}, {kid} has a spot! 🙌🔥 We'll see you{cuando} at MD Condesa for the first class. Here's everything you need to know, plus 3 minutes of questions so the coach meets {kid} already knowing what you're looking for 💪 {link}",
    primeraClaseBfcEs:
      "Listo{who}, {kid} ya tiene su lugar en Baby Fight Club! 🙌 Los esperamos a los dos{cuando} en MD Condesa. Aquí está todo lo que necesitan saber para su primera clase, y 2 minutos de preguntas para que el coach los conozca antes de llegar 🥋 {link}",
    primeraClaseBfcEn:
      "All set{who}, {kid} has a spot in Baby Fight Club! 🙌 We'll see you both{cuando} at MD Condesa. Here's everything you need to know for the first class, plus 2 minutes of questions so the coach gets to know you before you arrive 🥋 {link}",
    // Booking-quality release (2026-12-15). DRAFT wording, pending Evan's OK.
    // Every fact is copied from md-condesa-site: the address block ("Av. México
    // 49, 1º piso, Condesa · Arriba de Santas Conchas, junto a Parque México"),
    // /tu-primera-clase-bebes/ ("Es en el primer piso — subiendo las escaleras.
    // Si te pierdes, escríbenos por WhatsApp y te guiamos"), content/site.js
    // mapsUrl, and intake.md (the building has an elevator).
    arrivalWhereEs: "Av. México 49, 1º piso, Condesa (arriba de Santas Conchas, junto a Parque México)",
    arrivalWhereEn: "Av. México 49, 1st floor, Condesa (above Santas Conchas, next to Parque México)",
    arrivalHowEs: "Es en el primer piso: subes por las escaleras o el elevador",
    arrivalHowEn: "We're on the first floor: take the stairs or the elevator",
    // TBD (Evan): which door from the street, and whether you walk in through
    // the business downstairs. Not written anywhere in the site repo; leads
    // asked "¿el acceso es por el restaurante?" and "¿es la puerta blanca o
    // negra?" (2026-12-06, 12-10). Empty = the sentence is left out.
    arrivalDoorEs: "",
    arrivalDoorEn: "",
    arrivalMapUrl: "https://maps.app.goo.gl/CFsQeXTGNjYbd2fE7",
    // THE fixed answer to an arrival / access question on the day of the trial
    // (src/pipeline/arrival-help.ts; sent at once, no approval). {donde} =
    // arrivalWhere, {como} = arrivalHow + arrivalDoor, {mapa} = arrivalMapUrl.
    // "Ya le avisé al equipo" is true: the same step posts the #wa-leads task.
    arrivalHelpEs:
      "¡Te ayudo a llegar! 📍 Estamos en {donde}. {como} Mapa: {mapa}\n\nYa le avisé al equipo que estás por llegar; si no nos encuentras, escríbeme aquí y te guiamos 🙌",
    arrivalHelpEn:
      "Let me help you find us! 📍 We're at {donde}. {como} Map: {mapa}\n\nI've let the team know you're on your way; if you can't find us, message me here and we'll guide you 🙌",
    // Added by the code to every booking confirmation that carries the signed
    // first-class link (cuestionario-core.ts confirmExtrasLines).
    confirmCuestionarioEs:
      "🙌 Tu lugar queda apartado a tu nombre. Para que el coach te reciba listo, contesta las preguntas de esa página antes de tu clase (2 a 3 minutos).",
    confirmCuestionarioEn:
      "🙌 Your spot is held for you. So the coach is ready for you, answer the questions on that page before your class (2 to 3 minutes).",
    // The one-line address + zone and the question a cold ad lead reads before
    // a booking (src/services/location-check.ts).
    // Zone facts: "Col. Condesa, Ciudad de México" (site, aviso de privacidad),
    // "junto a Parque México" (site), nearest metro (intake.md).
    locationLineEs: "Estamos en Av. México 49, colonia Condesa, Ciudad de México (junto a Parque México; el metro más cercano es Chilpancingo) 📍",
    locationLineEn: "We're at Av. México 49, Condesa, Mexico City (next to Parque México; the nearest metro is Chilpancingo) 📍",
    locationAskEs: "¿Te queda bien llegar hasta acá?",
    locationAskEn: "Is that easy for you to get to?",
    // REQUIRED closing of every confirmation (owner, 2026-10-16) — 👊, not 💪.
    confirmClosingEs: "Si quieres invitar a un amigo o pariente, estaría súper 👊 Cualquier duda, aquí estoy 🙏",
    confirmClosingEn: "If you'd like to invite a friend or family member, that'd be awesome 👊 Any questions, I'm here 🙏",
    // Day-before reminder when the questionnaire told us what they want
    // (free-form path only; the WA template fallback is unchanged).
    // {motivo} = Motivo principal (or Meta 6 meses), lowercased, no final period.
    reminderMotivoEs:
      "Hola{who}! Mañana a las {hora} es tu clase. Ya le pasé al coach que buscas {motivo}, te va a estar esperando. Av. México 49, 1º piso. Llega 10 min antes.",
    reminderMotivoEn:
      "Hi{who}! Your class is tomorrow at {hora}. I already told the coach you're looking for {motivo}, they'll be expecting you. Av. México 49, 1st floor. Please arrive 10 min early.",
    // Same for kids/bfc (to the parent); {kid} = the child's name. Unknown
    // child name → the generic reminder.
    reminderMotivoKidsEs:
      "Hola{who}! Mañana a las {hora} es la clase de {kid}. Ya le pasé al coach que buscan {motivo}, lo va a estar esperando. Av. México 49, 1º piso. Lleguen 10 min antes.",
    reminderMotivoKidsEn:
      "Hi{who}! {kid}'s class is tomorrow at {hora}. I already told the coach you're looking for {motivo}, they'll be expecting {kid}. Av. México 49, 1st floor. Please arrive 10 min early.",
    // A lead confirms the class reminder in words ("sí", "confirmo"): this fixed
    // line goes out at once, with no brain turn and no Aprobar wait. {cuando} is
    // written by code from the booking ("mañana lunes a las 8:00 pm").
    // PROPOSED wording 2026-12-15 — Evan to confirm. Delete both keys for silence.
    reminderConfirmAckEs: "¡Listo {name}! 🙌 Confirmado, nos vemos {cuando}.",
    reminderConfirmAckEn: "Great {name}! 🙌 Confirmed, see you {cuando}.",
    // The second ask (cron/second-ask.ts): one message when a class reminder got
    // no answer, window open. Closed window ⇒ template trial_reconfirm
    // (docs/templates.md §21). PROPOSED wording 2026-12-15 — Evan to confirm.
    secondAskEs:
      "Hola {name} 👋 ¿Sigues en pie para tu clase de {cuando}? Respóndeme «sí» y te esperamos, o dime si prefieres otro día.",
    secondAskEn:
      "Hi {name} 👋 Are we still on for your class {cuando}? Reply «yes» and we'll be waiting, or tell me if another day works better.",
    // Post-trial chain (attended, did not sign up).
    // NO PRICE, NO DISCOUNT, NO DEADLINE in any of these (owner, 2026-09-21):
    // the inscription discount is SAME-DAY-ONLY at the academy, so holding it
    // open for 48h in a follow-up would be a promise we cannot keep. These
    // messages open a conversation; the humans quote the numbers.
    // 2026-12-21 (Evan): the same-day touch only asks how it went; the sign-up
    // link comes next, in the answer to their reply (promo-eligibility.ts,
    // attended line) or in the +3 day touch.
    postTrialD0Es:
      "¡Hola{who}! Qué gusto verte hoy en la academia 🥋 ¿Cómo te fue en la clase?",
    postTrialD0En:
      "Hi{who}! So good to have you at the academy today 🥋 How did the class go for you?",
    // Same touch when d0 lands on a later CDMX day than the class (evening
    // classes: d0 is pushed to 09:30 next morning) — "ayer", not "hoy".
    postTrialD0AyerEs:
      "¡Hola{who}! Qué gusto verte ayer en la academia 🥋 ¿Cómo te fue en la clase?",
    postTrialD0AyerEn:
      "Hi{who}! So good to have you at the academy yesterday 🥋 How did the class go for you?",
    postTrialD2Es:
      "¡Hola{who}! ¿Cómo amaneció el cuerpo después de tu clase? 😄 Lo más difícil ya lo hiciste: venir la primera vez. ¿Qué te falta saber para decidirte? Te ayudamos a elegir horario y paquete.",
    postTrialD2En:
      "Hi{who}! How's the body feeling after your class? 😄 The hardest part is already done: showing up the first time. What else do you need to know to decide? We'll help you pick a schedule and a plan.",
    postTrialD5Es:
      "¡Hola{who}! No queremos insistir más 🙂 Este es nuestro último mensaje. Nos dio mucho gusto tenerte en clase y aquí seguimos cuando quieras volver — estos son los horarios: {link}",
    postTrialD5En:
      "Hi{who}! We won't keep writing 🙂 This is our last message. We loved having you in class and we're here whenever you want to come back — here's the schedule: {link}",
    // ---- v2 chains (2026-10-11, src/cron/post-trial.ts) ----
    // {day} = "hoy" / "ayer" / "el sábado", computed when the message is SENT
    // (never "ayer" two hours after a 7 am class). {kid} = the child's name, or
    // "su peque" / "su bebé" / "su hijo o hija". *Kids* = plural, to the parent
    // (mini / kids / teens). *Baby* = Baby Fight Club (6–36 months): plural, the
    // parent moves WITH the baby the whole class — never "tu cuerpo", never ask
    // what the baby "thought"; movement / coordination / confidence framing.
    // Same no-price rule as above. Template twins: docs/templates.md §11–§16.
    // Attended, did not sign up — same evening (parents; adults keep D0 above).
    postTrialD0KidsEs:
      "¡Hola{who}! Qué gusto tenerlos {day} en la academia 🥋 ¿Cómo les fue? ¿Qué le pareció la clase a {kid}?",
    postTrialD0KidsEn:
      "Hi{who}! So good to have you at the academy {day} 🥋 How did it go? What did {kid} think of the class?",
    postTrialD0BabyEs:
      "¡Hola{who}! Qué gusto tenerlos {day} en Baby Fight Club 🥋 ¿Cómo les fue a {kid} y a ustedes moviéndose juntos?",
    postTrialD0BabyEn:
      "Hi{who}! So good to have you at Baby Fight Club {day} 🥋 How did it go for {kid} and you, moving together?",
    // +3 days, 11:00 — ready to join? With the sign-up page ({enrol} =
    // links.enrol; Evan, 2026-12-21). Still no slot offer (owner 2026-10-15).
    postTrialD3Es:
      "¡Hola{who}! Ya tuviste unos días para pensarlo 🙂 ¿Te animas a unirte a la academia? Aquí eliges tu plan y te inscribes en línea: {enrol}\n\nSi tienes alguna duda, aquí estoy para ayudarte.",
    postTrialD3En:
      "Hi{who}! You've had a few days to think it over 🙂 Ready to join the academy? You can pick your plan and sign up online here: {enrol}\n\nIf you have any questions, I'm here to help.",
    postTrialD3KidsEs:
      "¡Hola{who}! Ya tuvieron unos días para pensarlo 🙂 ¿Se animan a inscribir a {kid} en la academia? Aquí eligen su plan y se inscriben en línea: {enrol}\n\nSi tienen alguna duda, aquí estoy para ayudarles.",
    postTrialD3KidsEn:
      "Hi{who}! You've had a few days to think it over 🙂 Ready to enroll {kid} at the academy? You can pick a plan and sign up online here: {enrol}\n\nIf you have any questions, I'm here to help.",
    postTrialD3BabyEs:
      "¡Hola{who}! Ya tuvieron unos días para pensarlo 🙂 ¿Se animan a inscribir a {kid} en Baby Fight Club? Aquí eligen su plan y se inscriben en línea: {enrol}\n\nSi tienen alguna duda, aquí estoy para ayudarles.",
    postTrialD3BabyEn:
      "Hi{who}! You've had a few days to think it over 🙂 Ready to enroll {kid} in Baby Fight Club? You can pick a plan and sign up online here: {enrol}\n\nIf you have any questions, I'm here to help.",
    // +6 days, 11:00 — the goodbye: what could we improve? (no link).
    postTrialD6Es:
      "¡Hola{who}! Vi que todavía no te has inscrito. ¿Hay algo en particular que podríamos mejorar para que te hubieras animado a inscribirte? Tu opinión nos ayuda mucho 🙏",
    postTrialD6En:
      "Hi{who}! I noticed you haven't signed up yet. Is there anything in particular we could improve that would have made you want to sign up? Your feedback helps us a lot 🙏",
    postTrialD6KidsEs:
      "¡Hola{who}! Vi que todavía no han inscrito a {kid}. ¿Hay algo en particular que podríamos mejorar para que se hubieran animado a inscribirse? Su opinión nos ayuda mucho 🙏",
    postTrialD6KidsEn:
      "Hi{who}! I noticed you haven't enrolled {kid} yet. Is there anything in particular we could improve that would have made you want to sign up? Your feedback helps us a lot 🙏",
    postTrialD6BabyEs:
      "¡Hola{who}! Vi que todavía no han inscrito a {kid} en Baby Fight Club. ¿Hay algo en particular que podríamos mejorar para que se hubieran animado a inscribirse? Su opinión nos ayuda mucho 🙏",
    postTrialD6BabyEn:
      "Hi{who}! I noticed you haven't enrolled {kid} in Baby Fight Club yet. Is there anything in particular we could improve that would have made you want to sign up? Your feedback helps us a lot 🙏",
    // No-show — class start + 2 h ({day} = hoy, or ayer/el sábado when it
    // lands later), then +2 days and +7 days at 11:00. hoy carries the
    // program booking link ({link}); d2 one real slot ({cta}).
    noShowHoyEs:
      "¡Hola{who}! Parece que {day} no pudiste llegar a tu clase de prueba 🙏 Sin bronca, pasa seguido. ¿La reagendamos? Aquí puedes elegir otro día: {link}",
    noShowHoyEn:
      "Hi{who}! Looks like you couldn't make it to your trial class {day} 🙏 No worries, it happens. Want to reschedule? You can pick another day here: {link}",
    noShowHoyKidsEs:
      "¡Hola{who}! Parece que {day} no pudieron llegar a la clase de prueba de {kid} 🙏 Sin bronca, pasa seguido. ¿Se la reagendamos? Aquí pueden elegir otro día: {link}",
    noShowHoyKidsEn:
      "Hi{who}! Looks like you couldn't make it to {kid}'s trial class {day} 🙏 No worries, it happens. Want to reschedule? You can pick another day here: {link}",
    noShowHoyBabyEs:
      "¡Hola{who}! Parece que {day} no pudieron llegar a la clase de prueba de {kid} en Baby Fight Club 🙏 Sin bronca, pasa seguido. ¿Se la reagendamos? Aquí pueden elegir otro día: {link}",
    noShowHoyBabyEn:
      "Hi{who}! Looks like you couldn't make it to {kid}'s Baby Fight Club trial class {day} 🙏 No worries, it happens. Want to reschedule? You can pick another day here: {link}",
    noShowD2Es:
      "¡Hola{who}! Te seguimos guardando tu día de prueba gratis en MD Condesa 🥋 Elige el día que te quede mejor aquí: {link}",
    noShowD2En:
      "Hi{who}! We're still holding your free trial day at MD Condesa 🥋 Pick the day that works best for you here: {link}",
    noShowD2KidsEs:
      "¡Hola{who}! Les seguimos guardando el día de prueba gratis de {kid} en MD Condesa 🥋 Elijan el día que les quede mejor aquí: {link}",
    noShowD2KidsEn:
      "Hi{who}! We're still holding {kid}'s free trial day at MD Condesa 🥋 Pick the day that works best for you here: {link}",
    noShowD2BabyEs:
      "¡Hola{who}! Les seguimos guardando el día de prueba gratis de {kid} en Baby Fight Club 🥋 Elijan el día que les quede mejor aquí: {link}",
    noShowD2BabyEn:
      "Hi{who}! We're still holding {kid}'s free Baby Fight Club trial day 🥋 Pick the day that works best for you here: {link}",
    noShowD7Es:
      "¡Hola{who}! Es la última vez que te escribimos por aquí 🙂 Si todavía quieres agendar tu clase de prueba gratis en MD Condesa, mándanos un mensaje y te agendamos. ¡Que estés muy bien!",
    noShowD7En:
      "Hi{who}! This is the last time we'll write here 🙂 If you still want to book your free trial class at MD Condesa, just message us and we'll book you in. Take care!",
    noShowD7KidsEs:
      "¡Hola{who}! Es la última vez que les escribimos por aquí 🙂 Si todavía quieren agendar la clase de prueba gratis de {kid} en MD Condesa, mándennos un mensaje y les agendamos. ¡Que estén muy bien!",
    noShowD7KidsEn:
      "Hi{who}! This is the last time we'll write here 🙂 If you still want to book {kid}'s free trial class at MD Condesa, just message us and we'll book you in. Take care!",
    noShowD7BabyEs:
      "¡Hola{who}! Es la última vez que les escribimos por aquí 🙂 Si todavía quieren agendar la clase de prueba gratis de {kid} en Baby Fight Club, mándennos un mensaje y les agendamos. ¡Que estén muy bien!",
    noShowD7BabyEn:
      "Hi{who}! This is the last time we'll write here 🙂 If you still want to book {kid}'s free Baby Fight Club trial class, just message us and we'll book you in. Take care!",
  },
};
