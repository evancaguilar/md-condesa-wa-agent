// Client (business) configuration contract. Everything business-specific that
// the engine needs at runtime lives behind this type; the concrete object is
// GENERATED into src/client.gen.ts by tools/compile-kb.mjs from
// clients/<id>/client.mjs + persona.md. Engine code imports { CLIENT } from
// "./client.gen.js" and must never hardcode business facts.
//
// Pure types only — no runtime logic here.

/** A bookable service/discipline (MD Condesa: jiu, muay, mma, box, baby). */
export interface ServiceDef {
  /** Compact key the model emits and the schedule slots use (e.g. "jiu"). */
  key: string;
  /** Human label (e.g. "Jiu-Jitsu"). */
  label: string;
  /**
   * Regex source (case-insensitive) mapping free-form labels the model might
   * emit to `key` (e.g. "jiu|bjj|jitsu|grappl"). Optional — without it only an
   * exact key match normalizes.
   */
  match?: string;
}

/**
 * Crisis-safety gate config (features.safety). A deterministic pre-brain layer:
 * when an inbound matches any pattern, the bot answers ONLY with the configured
 * containment message (with real crisis resources), pauses itself for the
 * conversation, and escalates to a human. Never rely on the persona prompt
 * alone for this.
 */
export interface SafetyConfig {
  /** Regex sources, matched case/diacritic-insensitively against the inbound. */
  patterns: string[];
  /** Containment reply (es / en). Must include real, local crisis resources. */
  responseEs: string;
  responseEn: string;
  /** Hours the bot stays paused for the conversation after a match. */
  pauseHours: number;
}

/**
 * Follow-up / nudge copy. Placeholders: {who} → " Nombre" or "", {address},
 * {link}, and {cta} → the closing call-to-action the engine builds from the
 * real schedule ("Te puedo apartar lugar en Muay Thai mañana viernes 7:00 am —
 * ¿te late? Si prefieres otro horario: <link>"), which degrades to a plain link
 * line when the grid has no slot to offer.
 */
export interface ClientCopy {
  /** Booking confirmation (kind: trial_confirm). Uses {who} and {address}. */
  confirmEs: string;
  confirmEn: string;
  /** Generic check-in when a custom followup has no note. */
  checkinEs: string;
  checkinEn: string;
  /** Result-watcher: no-show reschedule, sent on marking. Uses {who} and {cta}. */
  noShowEs: string;
  noShowEn: string;
  /** Second no-show touch (kind: no_show_d3), ~3 days later. Uses {who} and {cta}. */
  noShowD3Es: string;
  noShowD3En: string;
  /** Result-watcher: enrolled welcome. Uses {who} and {link}. */
  welcomeEs: string;
  welcomeEn: string;
  /**
   * Post-trial sequence for a lead who attended and did not sign up
   * (kinds: post_trial_d0 / d2 / d5). d0+d2 use {who}; d5 also uses {link}
   * (the public schedule).
   */
  postTrialD0Es: string;
  postTrialD0En: string;
  /** d0 variant when it lands the day AFTER the class ("verte ayer"). */
  postTrialD0AyerEs: string;
  postTrialD0AyerEn: string;
  postTrialD2Es: string;
  postTrialD2En: string;
  postTrialD5Es: string;
  postTrialD5En: string;
  /**
   * v2 chains (src/cron/post-trial.ts, 2026-10-11). Optional: a client without
   * them falls back to the v1 lines. `Kids` = plural copy to a parent (mini /
   * kids / teens); `Baby` = plural to a parent who takes the class WITH the
   * baby (Baby Fight Club — never "tu cuerpo" or "what did the baby think"). Extra placeholders, filled by post-trial.ts:
   * {day} → "hoy" / "ayer" / "el sábado" (computed at send time) and
   * {kid} → the child's name or "su peque" / "su bebé".
   */
  /**
   * ONE fixed acknowledgement for a known STUDENT who writes on the lead line
   * (pipeline/inbound.ts gate 4): no brain turn, a #wa-leads task, and this
   * text at most once per 12 h inside the 24 h window. Absent ⇒ silent (legacy).
   * Never promise a time.
   */
  studentAckEs?: string;
  studentAckEn?: string;
  noShowHoyEs?: string;
  noShowHoyEn?: string;
  noShowHoyKidsEs?: string;
  noShowHoyBabyEs?: string;
  noShowHoyKidsEn?: string;
  noShowHoyBabyEn?: string;
  noShowD2Es?: string;
  noShowD2En?: string;
  noShowD2KidsEs?: string;
  noShowD2BabyEs?: string;
  noShowD2KidsEn?: string;
  noShowD2BabyEn?: string;
  noShowD7Es?: string;
  noShowD7En?: string;
  noShowD7KidsEs?: string;
  noShowD7BabyEs?: string;
  noShowD7KidsEn?: string;
  noShowD7BabyEn?: string;
  postTrialD0KidsEs?: string;
  postTrialD0BabyEs?: string;
  postTrialD0KidsEn?: string;
  postTrialD0BabyEn?: string;
  postTrialD3Es?: string;
  postTrialD3En?: string;
  postTrialD3KidsEs?: string;
  postTrialD3BabyEs?: string;
  postTrialD3KidsEn?: string;
  postTrialD3BabyEn?: string;
  postTrialD6Es?: string;
  postTrialD6En?: string;
  postTrialD6KidsEs?: string;
  postTrialD6BabyEs?: string;
  postTrialD6KidsEn?: string;
  postTrialD6BabyEn?: string;
  /**
   * Student kit after "Se inscribió" (src/cron/student-kit.ts): the check-in QR
   * caption, and the responsiva nudge ({link} = the Alumno's signing link).
   * Optional: a client without them never schedules the kit.
   */
  studentQrEs?: string;
  studentQrEn?: string;
  studentResponsivaEs?: string;
  studentResponsivaEn?: string;
  /**
   * Trial-class QR (features.trialQr, services/trial-qr.ts). Line appended to
   * the booking-confirmation caption; the attendance-confirm caption ({name} =
   * first name or dropped); the student-kit caption when the kit re-sends the
   * trial QR. Optional: a missing line ⇒ the caption is the text alone; a
   * missing reconfirm ⇒ no QR on the confirm reply; a missing studentQrSame ⇒
   * the kit keeps its own QR.
   */
  trialQrLineEs?: string;
  trialQrLineEn?: string;
  trialQrReconfirmEs?: string;
  trialQrReconfirmEn?: string;
  studentQrSameEs?: string;
  studentQrSameEn?: string;
  /**
   * "¿Cómo nos encontraste?" (src/services/origin-question.ts): asked once, a
   * few minutes after the booking confirmation, to leads with no ad / Google
   * click / campaign. Numbered options in ORIGIN_OPTIONS order (Anuncio, Post
   * orgánico, Google Maps, Google, Referido, Local). Optional: a client
   * without it never asks.
   */
  /** Comeback on the date the lead gave (src/cron/comeback.ts). {who}, {enrol}. */
  comebackTrialEs?: string;
  comebackTrialEn?: string;
  comebackEnrolEs?: string;
  comebackEnrolEn?: string;
  originQuestionEs?: string;
  originQuestionEn?: string;
  /**
   * Pre-trial questionnaire invite (src/services/cuestionario.ts), sent right
   * after a booking confirmation. Placeholders: {who} → " Nombre" or "",
   * {cuando} → " el jueves 16 de octubre a las 7:00 PM" or "" (no date on the
   * record), {kid} → the child's name or "tu peque", {link} → the tokenized
   * mdcondesa.com/cuestionario/ link. Kids = kids/teens/mini; Bfc = baby.
   * Optional: a client without them never sends the questionnaire.
   */
  cuestionarioEs?: string;
  cuestionarioEn?: string;
  cuestionarioKidsEs?: string;
  cuestionarioKidsEn?: string;
  cuestionarioBfcEs?: string;
  cuestionarioBfcEn?: string;
  /**
   * THE trial-booking confirmation (docs/cuestionario.md, owner copy
   * 2026-10-16): one text with the personalized /tu-primera-clase/ link, then
   * the booking video. Same placeholders as cuestionario* ({cuando} → " el
   * jueves 16 de octubre a las 7:00 PM" / " on Friday, October 16 at 7:00 PM";
   * {link} → the signed first-class page). The closing paragraph
   * (confirmClosing*) is appended after a blank line by the code — and to the
   * brain's own confirmation when it lacks it. Closed window → the
   * primera_clase* Utility templates generated from these (docs/templates.md §20).
   */
  primeraClaseEs?: string;
  primeraClaseEn?: string;
  primeraClaseKidsEs?: string;
  primeraClaseKidsEn?: string;
  primeraClaseBfcEs?: string;
  primeraClaseBfcEn?: string;
  /**
   * Booking-quality release (2026-12-15). Facts copied from the site repo
   * (address block, the first-class pages, site.js mapsUrl); nothing here is
   * invented. `arrivalDoor*` is the owner's entrance hint (which door, what the
   * lead sees from the street): EMPTY until he writes it.
   *  - arrivalWhere/How/Door + arrivalMapUrl build the "📍 Cómo llegar" line of
   *    the booking confirmation (cuestionario-core.ts arrivalLine) and fill
   *    {donde} / {como} / {mapa} in arrivalHelp* (pipeline/arrival-help.ts);
   *  - arrivalHelp*: THE fixed answer to an arrival / access question on the
   *    day of the trial (sent without approval; kv `arrival_help`);
   *  - confirmCuestionario*: the questionnaire as the step that holds the spot,
   *    added to every confirmation that carries the signed link;
   *  - locationLine* / locationAsk*: the one-line address + zone and the "can
   *    you get here?" question a cold ad lead reads before a booking
   *    (services/location-check.ts).
   */
  arrivalWhereEs?: string;
  arrivalWhereEn?: string;
  arrivalHowEs?: string;
  arrivalHowEn?: string;
  arrivalDoorEs?: string;
  arrivalDoorEn?: string;
  arrivalMapUrl?: string;
  arrivalHelpEs?: string;
  arrivalHelpEn?: string;
  confirmCuestionarioEs?: string;
  confirmCuestionarioEn?: string;
  locationLineEs?: string;
  locationLineEn?: string;
  locationAskEs?: string;
  locationAskEn?: string;
  confirmClosingEs?: string;
  confirmClosingEn?: string;
  /**
   * Day-before reminder (free-form path only) when the lead's questionnaire
   * gave a `Motivo principal` / `Meta 6 meses`. Placeholders: {who},
   * {hora} ("7:00 PM"), {motivo} (lowercased, no final period). Optional:
   * absent ⇒ the generic reminder.
   */
  reminderMotivoEs?: string;
  reminderMotivoEn?: string;
  /** Kids/bfc twin of reminderMotivo (to the parent): also {kid}. */
  reminderMotivoKidsEs?: string;
  reminderMotivoKidsEn?: string;
  /**
   * Fixed acknowledgement when a lead confirms a class reminder in WORDS
   * ("sí", "confirmo" — pipeline/reminder-reply.ts; the «Ahí estaré» button
   * keeps reminderAckEs/En). Placeholders: {name} (first name or dropped) and
   * {cuando} ("hoy a las 8:00 pm" / "mañana lunes a las 8:00 pm", written by
   * code from the booking at send time). Absent ⇒ silence.
   */
  reminderConfirmAckEs?: string;
  reminderConfirmAckEn?: string;
  /**
   * The second ask (cron/second-ask.ts): ONE free-form message when a class
   * reminder got no answer, window open. Placeholders: {name}, {cuando}.
   * Absent ⇒ the second ask never sends free-form. Closed window ⇒ the
   * `trial_reconfirm` template (docs/templates.md §21), only once Meta approved it.
   */
  secondAskEs?: string;
  secondAskEn?: string;
}

export interface ClientFeatures {
  /** book_trial tool + slot validation + Airtable record creation. */
  booking: boolean;
  /** Lead-nudge drip (nudge_1h/6h/8h + the extended d2–d5 chain). */
  nudges: boolean;
  /** Extended drip gets a 7th touch, nudge_d7 (+48h after d5), which takes over
   *  the goodbye from d5. Needs the nudge_d7_* templates APPROVED. Absent = off. */
  nudgeDay7?: boolean;
  /** Cron Airtable syncs (bookings + result watcher + daily students). */
  airtableSync: boolean;
  /** Crisis-safety gate (see SafetyConfig). */
  safety: boolean;
  /** Instagram DM channel (Meta Messenger Platform). Optional: absent = off. */
  instagram?: boolean;
  /** Facebook Messenger channel. Optional: absent = off. */
  messenger?: boolean;
  /** Marketing-funnel metrics feeder (Meta spend import, lead/student link
   *  sweeps, daily Slack brief). Requires `airtableMetrics`. Optional: absent = off. */
  marketingMetrics?: boolean;
  /** Conversions API for Business Messaging: downstream funnel events (booked /
   *  attended / purchase) sent back to Meta for ctwa_clid leads
   *  (docs/meta-capi.md). Also requires env.META_CAPI_DATASET_ID. Absent = off. */
  metaCapi?: boolean;
  /** Customer-list custom audiences (paid / active students from Airtable)
   *  synced daily to the ad account (docs/meta-audiences.md). Absent = off. */
  metaAudiences?: boolean;
  /** Training wheels ON: a SUCCESSFUL book_trial's confirmation sends at once
   *  instead of waiting in Aprobar (services/auto-confirm.ts). Off ⇒ Aprobar. */
  autoConfirmBookings?: boolean;
  /** Day-1 nudges (nudge_1h / nudge_8h) to ENGAGED leads are written by the
   *  brain as a continuation of the open thread (src/cron/ai-followup.ts);
   *  any guard trip / brain failure sends the fixed copy. Absent = off. */
  aiFollowups?: boolean;
  /** Trial-class QR check-in (docs/trial-checkin-qr-plan.md §4/§6): the
   *  booking confirmation goes out as the lead's `?Lead=` QR image with the
   *  text as caption, the QR rides again on the attendance-confirm reply, and
   *  the student kit re-sends that same QR (services/trial-qr.ts). Absent = off. */
  trialQr?: boolean;
}

/**
 * Column names + value maps for the client's REAL Airtable Leads table, so the
 * engine adapts to an existing CRM instead of imposing English field names.
 * Every property is optional in client.mjs; unset ones fall back to the legacy
 * English defaults in services/airtable.ts (DEFAULT_LEADS_MAP).
 */
export interface AirtableLeadsMap {
  /** Phone column. Rows may hold any format; lookup matches the last 10 digits. */
  phone: string;
  name: string;
  source: string;
  /** Value written to `source` for bot-originated leads (fill-if-empty). */
  sourceValue: string;
  /** `source` value for Instagram-DM leads (defaults to "IG" in code). */
  sourceValueIg?: string;
  /** `source` value for Facebook-Messenger leads (defaults to "FB" in code). */
  sourceValueFb?: string;
  ad: string;
  campaign: string;
  trialDateTime: string;
  discipline: string;
  /** True when `discipline` is a multipleSelects column (values sent as arrays). */
  disciplineIsMulti: boolean;
  audience: string;
  /** Trial-outcome column watched by the result cron (env-overridable). */
  result: string;
  /** service key (or "<key>:kid") → select option name, e.g. jiu→"BJJ". */
  disciplineValues: Record<string, string>;
  /** "adult" | "kid" | "baby" → select option name, e.g. adult→"Adultos". */
  audienceValues: Record<string, string>;
  /** Multi-select column used to tag leads (e.g. opt-out), e.g. "Tags". */
  tags: string;
  /** Value added to `tags` when a lead opts out, e.g. "Baja". */
  optOutTag: string;
  /** Value added to `tags` when a booking is a visitor's paid drop-in
   *  (services/residency.ts). Absent ⇒ the row is not tagged. */
  visitorTag?: string;
  /** Child-name column for kid/baby bookings, e.g. "Nombre Del Niñ@". */
  childName: string;
  /** Formula column resolving who actually trains (child if set, else the
   *  lead), e.g. "Quién entrena". Read by the Agenda tab; absent ⇒ the worker
   *  derives it from childName/name. */
  whoTrains?: string;
  /** Formula column with the pre-trial questionnaire state as staff see it in
   *  Airtable (⏳ pending / ✅ completed), e.g. "Respuestas cuestionario".
   *  Read-only, Agenda tab. */
  cuestionarioStatus?: string;
  /** "Se inscribió" checkbox (enrolment). Read-only, Agenda tab. */
  enrolled?: string;
  /** Amount the lead paid when they enrolled, e.g. "Pago Inicial". Read-only:
   *  the worker never writes it. Used as the Purchase value sent to Meta
   *  (docs/meta-capi.md). Absent/blank column ⇒ Purchase without value. */
  initialPayment?: string;
  /** Click-to-WhatsApp click id column, e.g. "CTWA Click ID". Written
   *  fill-if-empty from contacts.ad_ref (docs/meta-capi.md). Absent = not synced. */
  ctwaClid?: string;
  /** Google Ads click id column, e.g. "gclid" (gbraid/wbraid as "gbraid:<id>").
   *  The site's booking forms prefill it; the bot writes it fill-if-empty from
   *  the WhatsApp prefill ref (src/services/google-click.ts). Absent = not synced. */
  gclid?: string;
  /** Free-text "how did you find us" column, e.g. "Cómo nos encontró". The
   *  origin question writes the lead's raw answer here fill-if-empty (the
   *  classified value goes to `source`). Absent = raw answer not stored. */
  howFound?: string;
  /** Click time of `gclid`, ISO with the CDMX offset, e.g. "gclid_time".
   *  Written only together with `gclid`. */
  gclidTime?: string;
  /** Where the lead first reached the website, e.g. "Fuente web" (text). The
   *  site's forms write it; the bot fills it if empty from the WhatsApp prefill
   *  code (src/services/google-click.ts). Absent = not synced. */
  webSource?: string;
  /** Lifetime revenue of the lead (rollup of the linked student's payments),
   *  e.g. "Ingresos Lead". Read-only: the Purchase value sent to Meta. */
  leadIncome?: string;
  /** Multi-select the CAPI drain marks after Meta accepts an event, e.g.
   *  "Eventos Meta Enviados" with options Agendó / Asistió / Compró. */
  metaEventsSent?: string;
  /** Option names inside `metaEventsSent` per funnel step. Defaults to
   *  Agendó / Asistió / Compró. */
  metaEventsSentValues?: { booked: string; attended: string; purchase: string };
  /** 0/1 formula columns the CAPI sweep reads: booked ("Agendó"), attended
   *  ("Asistió"), closed ("Cerró"). All three required for the sweep to run. */
  booked?: string;
  attended?: string;
  closed?: string;
  /** Checkbox ticked when the lead confirms the booked class (button or words,
   *  services/trial-confirm.ts). Absent ⇒ never written. */
  confirmed?: string;
  /** Checkbox ticked as well when that confirmation came on a day before the
   *  class. Absent ⇒ never written. */
  confirmedNightBefore?: string;
  /** Sales-conversation recordings (src/cron/sales-audio.ts). Absent = feature off. */
  salesAudio?: {
    /** Attachment column staff upload the recording to. */
    audio: string;
    transcript: string;
    summary: string;
    /** Technical column: processed attachment ids, "procesando…", or the last error. */
    processed: string;
  };
}

/**
 * Table + column names of the marketing-metrics contract in the client's
 * Airtable base (see docs/marketing-metrics.md). Airtable does the math
 * (rollups/formulas); the worker only writes spend rows + link fields and reads
 * the period rollups for the Slack brief. Every name lives here so a rename in
 * the base is a config change, never a code change.
 */
export interface AirtableMetricsMap {
  tables: {
    spend: string;
    ads: string;
    campaigns: string;
    days: string;
    months: string;
    students: string;
    movements: string;
  };
  /** Ad Spend Diario columns (one row per ad per day; upsert key = `key`). */
  spend: {
    key: string;
    date: string;
    account: string;
    adId: string;
    adName: string;
    adSetName: string;
    adSetId: string;
    campaignId: string;
    campaignName: string;
    spend: string;
    impressions: string;
    clicks: string;
    reach: string;
    conversations: string;
    updated: string;
    adLink: string;
    campaignLink: string;
    dayLink: string;
    monthLink: string;
  };
  ads: { adId: string; name: string; adSet: string; campaignLink: string };
  campaigns: { campaignId: string; name: string };
  /** Leads columns the sweeps read (formulas) and write (links). */
  leads: {
    created: string;
    dayText: string;
    monthText: string;
    adId: string;
    dayLink: string;
    monthLink: string;
    adLink: string;
    pendingAttendance: string;
    /** 0/1 strict-close formula and the Origen formula ("Desconocido" = no evidence). */
    closed: string;
    origin: string;
    originUnknown: string;
  };
  /** Alumnos columns for the student↔lead linker + exceptions. */
  students: {
    name: string;
    phone: string;
    leadLink: string;
    created: string;
    totalPaid: string;
    eligibleIncome: string;
    /** Audience sync (docs/meta-audiences.md): email column, Status single
     *  select, the 0/1 "currently active" formula and the statuses that are
     *  not customers (staff, seminar-only, paid visitors). Optional: absent ⇒
     *  the audience sync refuses to run. */
    email?: string;
    status?: string;
    activeFlag?: string;
    excludedStatuses?: string[];
  };
  /** Movimientos columns for the exceptions counts. */
  movements: {
    date: string;
    concept: string;
    type: string;
    typeIncome: string;
    conceptSurplus: string;
    studentLink: string;
    /** Income concepts that are not expected to link a student (seminar
     *  and course buyers are often outsiders or parents). Optional. */
    conceptsWithoutStudent?: string[];
  };
  /** Rollup/formula names shared by Días and Meses (read for the brief). */
  periods: {
    /** Primary field of Días / Meses (the key the worker links by). */
    dayKey: string;
    monthKey: string;
    spend: string;
    conversations: string;
    leads: string;
    paidLeads: string;
    unknownLeads: string;
    booked: string;
    pastTrials: string;
    showed: string;
    pending: string;
    closed: string;
    closedAfterTrial: string;
    directCloses: string;
    marked: string;
    revenue: string;
    revenue90: string;
    cpl: string;
    costPerBooking: string;
    costPerShow: string;
    costPerClose: string;
    showRate: string;
    closeRate: string;
    roas: string;
    roas90: string;
    /** Meses only. */
    provisional: string;
  };
}

/**
 * An hour range the business PREFERS to receive trials in — typically when the
 * owner is on the floor to close. Never a restriction: it only breaks ties
 * between two classes that fall inside the same 24h (see next-slot.ts).
 */
export interface PreferredBlock {
  /** 0=Mon … 6=Sun — the SLOTS convention, not JS getDay(). */
  dow: number;
  /** Inclusive earliest class START time, "HH:mm" 24h CDMX. */
  from: string;
  /** Inclusive latest class START time, "HH:mm" 24h CDMX. */
  to: string;
}

/** Trial-offer tuning. Absent / empty ⇒ pure soonest-first (the default). */
export interface BookingConfig {
  /** Tie-breaker blocks; EMPTY by default. Order is irrelevant. */
  preferredBlocks: PreferredBlock[];
}

/**
 * What Meta charges the client per delivered template message (per-message
 * pricing since 2025-07-01), for the ONE market the client sends to. Used only
 * to estimate the cost of bulk sends in the dashboard (src/services/blast-cost.ts)
 * — never to decide whether to send. Copy the numbers from Meta's published
 * rate card for the WABA's currency; never invent them.
 */
export interface WhatsAppPricing {
  /** ISO currency of the rates below, e.g. "USD". */
  currency: string;
  /** Marketing template rate per message. */
  marketing: number;
  /** Utility template rate per message. */
  utility: number;
  /** Rate card the numbers came from, "YYYY-MM" (Meta updates quarterly). */
  asOf: string;
  /** URL of that rate card, so the next person can re-check it. */
  source: string;
  /** True when the numbers could NOT be verified against Meta's own rate card
   *  (the UI then says "estimado" louder). Absent = verified. */
  unverified?: boolean;
}

export interface ClosedDate {
  /** CDMX calendar date, "YYYY-MM-DD". */
  date: string;
  /** Shown to the brain ("Día de la Independencia"). */
  reason?: string;
  /**
   * "closed" (default): no classes at all that day. "tbd": a special schedule
   * is coming but not decided yet — same blocking (no slot proposed, no
   * booking accepted), but the brain says the holiday schedule is being
   * confirmed and offers another day (or escalates if the lead insists).
   * "special": open with a holiday schedule — ONLY `slots` run that day (they
   * replace the weekday's regular grid everywhere: context, nudges,
   * book_trial, reply guards). No slots ⇒ behaves like "closed".
   */
  mode?: "closed" | "tbd" | "special";
  /** mode "special": the trial classes that run that day (CDMX clock). */
  slots?: SpecialSlot[];
  /** mode "special": one extra line for the brain (e.g. what is NOT a class). */
  note?: string;
}

export interface SpecialSlot {
  /** "HH:mm" 24h CDMX. */
  time: string;
  /** Service key (jiu, muay, …). */
  discipline: string;
  /** Client-facing class name for the context line ("Jiu-Jitsu No-Gi"). */
  label?: string;
  /** Age group (default "adult"). */
  group?: "adult" | "kids" | "teens" | "mini" | "baby";
}

export interface ClientConfig {
  /** Folder name under clients/ (e.g. "md-condesa", "iasmin"). */
  clientId: string;
  /** Full business name (e.g. "MD Self Defense Academy Condesa"). */
  businessName: string;
  /** Short name for Slack labels and check-in copy (e.g. "MD Condesa"). */
  shortName: string;
  /** Owner's first name — used by the KB-editor assistant prompt. */
  ownerName: string;
  /** Street address used in confirmation copy ("" if not applicable). */
  address: string;
  links: {
    /** Self-serve booking link (adults / default). "" if not applicable. */
    booking: string;
    /** Kids booking link; falls back to `booking`. */
    bookingKids?: string;
    /** Public schedule link; falls back to `booking`. */
    schedule?: string;
    /** New-member guide page (enrolment welcome). Falls back to `schedule`. */
    welcome?: string;
    /** Online sign-up page for someone who already came (post-trial {enrol} + the attended line). */
    enrol?: string;
    /** Members' WhatsApp group invite (enrolment welcome, {group}). */
    group?: string;
  };
  /** Bookable services. Empty when features.booking is false. */
  services: ServiceDef[];
  /** Days the business is closed (CDMX "YYYY-MM-DD"): no slots proposed, no
   *  bookings accepted, and the brain is told in the per-turn context. */
  closedDates?: ClosedDate[];
  /** Trial-offer tuning (preferred blocks). Absent ⇒ pure soonest-first. */
  booking?: BookingConfig;
  /** Full persona + hard-policies system-prompt text (from persona.md). */
  persona: string;
  features: ClientFeatures;
  /** Required when features.safety is true. */
  safety?: SafetyConfig;
  /** Real Leads-table column names; unset keys use the English defaults. */
  airtableLeads?: Partial<AirtableLeadsMap>;
  /** Marketing-metrics table/column names (required when features.marketingMetrics). */
  airtableMetrics?: AirtableMetricsMap;
  /** Gift memberships and seminar seats sold on the client's site (src/pipeline/gift.ts). Absent ⇒ the gate is off. */
  gifts?: {
    /** Airtable table with one row per gift. */
    table: string;
    /** Page that opens a gift ("?c=<code>" is appended). */
    openUrl: string;
    /** Same, for a seat at the seminar ("SEM-…" rows of the same table). */
    seminarOpenUrl: string;
  };
  /** Meta's per-message rate card for this client's market (blast cost estimates).
   *  Absent ⇒ the dashboard shows message counts but no money. */
  whatsappPricing?: WhatsAppPricing;
  /** Visitor (non-resident) drop-in prices in MXN, as published on the client's
   *  site. The free trial is for residents; a visitor is quoted and booked at
   *  this rate (services/residency.ts). Absent ⇒ no price is ever quoted. */
  dropIn?: { perClass: number; withReview?: number };
  /** Paid seasonal courses sold through their own ad campaign (Curso de
   *  Invierno…). A lead from such a campaign gets the course's own follow-ups
   *  instead of the free-trial drip (src/services/course.ts). Absent ⇒ none. */
  courses?: CourseConfig[];
  /** One-off ticketed events (seminars) sold on their own page. A person who
   *  names a live event gets the <evento> block instead of the free-trial
   *  flow (src/services/event.ts). Absent ⇒ none. */
  events?: EventConfig[];
  /** Names of the customer-list audiences the daily sync maintains
   *  (docs/meta-audiences.md). Required when features.metaAudiences. */
  metaAudiences?: MetaAudiencesConfig;
  /** Prerecorded hosted clips staff send by link (dashboard 📹 Videos). */
  savedVideos?: SavedVideo[];
  /** The "cómo llegar" clip sent automatically around a trial booking
   *  (src/services/directions-video.ts). Absent ⇒ nothing is sent. */
  directionsVideo?: DirectionsVideoConfig;
  /** Which extended drip steps each engagement class gets (src/cron/nudge-policy.ts).
   *  Absent ⇒ every lead gets the full chain (legacy). */
  nudgePolicy?: NudgePolicyConfig;
  /** Running A/B tests (src/services/price-experiment.ts). Absent ⇒ none. */
  experiments?: ClientExperiments;
  /** Approval-timeout policy (services/slack-timeouts.ts). Absent ⇒ DEFAULT_APPROVALS. */
  approvals?: ApprovalsConfig;
  copy: ClientCopy;
}

/** When an unreviewed draft sends itself or escalates (training wheels ON). */
export interface ApprovalsConfig {
  /** Minutes before a safe, unreviewed draft sends itself (inside sendWindow). */
  autoSendAfterMin: number;
  /** Same, for a draft that already opened a human task (Nivel 0, private class…). */
  taskAutoSendAfterMin: number;
  /** Sureness floor (0–100) for a timeout send. */
  minSureness: number;
  /**
   * Sureness floor for a timeout send OUTSIDE sendWindow (the lead wrote at
   * night; a confident answer may go at once). Absent ⇒ nothing sends outside
   * the window.
   */
  overnightMinSureness?: number;
  /** CDMX "HH:MM" window for timeout sends + escalations; outside it they wait for `start`
   *  (except a clean draft at ≥ overnightMinSureness, which sends at once). */
  sendWindow: { start: string; end: string };
  /** A draft sent at least this many minutes after it was written gets the stale-date check. */
  staleCheckAfterMin: number;
  /** Hours until a still-pending card expires. */
  expireAfterHours: number;
}

/** A dated, salted 50/50 test. Dates are CDMX "YYYY-MM-DD"; end is exclusive. */
export interface PriceExperimentConfig {
  enabled: boolean;
  start: string;
  end: string;
  salt: string;
}

export interface ClientExperiments {
  /** Variant B gets the approved price figure at the FIRST price ask. */
  priceFirstAsk?: PriceExperimentConfig;
}

/**
 * Extended lead-nudge drip by engagement (2026-11-09, after two Meta spam flags).
 * Steps are "d2" | "d3" | "d4" | "d5" | "d7"; the last one a lead gets should be
 * d7 (the goodbye copy; with features.nudgeDay7 off a trailing d7 becomes d5).
 */
export interface NudgePolicyConfig {
  /** Lead wrote at least once AFTER our first outbound (reactions / opt-out taps excluded). */
  engaged: string[];
  /** Lead never wrote after our first outbound (only the ad prefill). */
  silent: string[];
  /** true ⇒ silent leads whose first message is < silentFreshDays old get the full chain. Default false. */
  silentFreshFull?: boolean;
  /** Default 7. */
  silentFreshDays?: number;
  /** Hard per-lead ceiling on unsolicited automated messages (src/cron/send-ceiling.ts). */
  ceiling?: NudgeCeilingConfig;
}

/** Counted after the lead's last inbound; defaults 1 per CDMX day, 4 per rolling 7 days. */
export interface NudgeCeilingConfig {
  perDay: number;
  per7Days: number;
  /** Cap inside the first 24 h after the lead's last inbound (replaces perDay there). */
  firstDay?: number;
}

/** Which saved clip shows the way in, and the caption it travels with. */
export interface DirectionsVideoConfig {
  /** `id` of a `savedVideos` row. */
  videoId: string;
  /** Caption when the clip goes by link (24h window open). */
  captionEs: string;
  captionEn?: string;
  /** Body of the `como_llegar_es` / `_en` template (closed window): the clip
   *  is its VIDEO header, {{1}} = first name. A copy change needs a new
   *  template name + Meta review (cron/template-seed-directions.ts). */
  templateEs?: string;
  templateEn?: string;
}

/** A prerecorded clip hosted on the client's site, sent by link (WA `video.link`). */
export interface SavedVideo {
  /** Stable slug (route body `id`, message meta `savedVideo`). */
  id: string;
  /** What staff see on the button/menu. */
  label: string;
  /** Public https mp4 (H.264/AAC, ≤16 MB — WhatsApp's video limit). */
  url: string;
  /** Default caption; a per-send caption overrides it. */
  caption?: string;
}

/** Custom-audience names on the client's ad account (created when missing). */
export interface MetaAudiencesConfig {
  /** Everyone who ever paid (Total Pagado > 0, minus excluded statuses). */
  paid: string;
  /** Currently active members (activeFlag = 1), for exclusion targeting. */
  active: string;
}

/** Interpolate {who}/{address}/{link}/{cta} placeholders in copy strings. */
export function renderCopy(
  template: string,
  vars: { who?: string; address?: string; link?: string; cta?: string; group?: string },
): string {
  return template
    .replaceAll("{who}", vars.who ?? "")
    .replaceAll("{address}", vars.address ?? "")
    .replaceAll("{link}", vars.link ?? "")
    .replaceAll("{cta}", vars.cta ?? "")
    .replaceAll("{group}", vars.group ?? "");
}

/** One age group of a course, in months (inclusive min, exclusive max; no max = open). */
export interface CourseGroup {
  label: string;
  minMonths: number;
  maxMonths?: number;
}

/**
 * A paid seasonal course (src/services/course.ts). Every fact the follow-ups
 * say comes from here: the copy strings are written by the owner and may only
 * quote the prices listed in `prices` (checked by a unit test).
 */
export interface CourseConfig {
  /** Stable key (kv / logs). */
  key: string;
  /** How the bot names it ("Curso de Invierno"). */
  name: string;
  /** Regex source, case-insensitive, matched against the D1 campaign NAME. */
  campaignMatch: string;
  /** Last day of the course (CDMX, "YYYY-MM-DD"): after it the campaign is a plain kids campaign again. */
  endsOn: string;
  /** Last day of the early price (CDMX, "YYYY-MM-DD"), if any. */
  earlyPriceUntil?: string;
  /** Youngest age the course takes, in months. A younger child leaves the course track. */
  minAgeMonths: number;
  groups: CourseGroup[];
  /** First day of the course (CDMX, "YYYY-MM-DD"); the last-call follow-up goes 3 days before. */
  startsOn?: string;
  /** The course's landing page (no query string); follow-ups and the brain add utm tags. */
  landingUrl?: string;
  /** Sibling discount: 2+ children of one family get this % off each. */
  siblingPct?: number;
  /** Interest-free months with a credit card (limited, first families only). */
  msiMonths?: number;
  /** The landing page can take the payment itself. false ⇒ a person sends the payment link. */
  payOnline?: boolean;
  /** The landing page's first-day guarantee: after the course's FIRST day, a child who does not
   *  want to continue gets 100% of what was paid back. Nothing broader (no other refunds or
   *  make-up days). The brain's <curso> block carries it (services/course.ts courseGuaranteeLine). */
  firstDayGuarantee?: boolean;
  /** Every price (MXN) the copy may quote. */
  prices: number[];
  /** Follow-up copy. Placeholders: {nombre} (" Ana" or ""), {grupo}, {cuando} ("mañana" | "hoy"),
   *  {link} (landingUrl + utm tags). */
  copy: {
    /** 2 h after the lead's last message (free-form only), age not known. */
    sameDayNoAge?: string;
    /** 2 h after the lead's last message (free-form only), group known. */
    sameDayWithGroup?: string;
    /** Day after the lead's last message, when the child's age is not known. */
    nextDayNoAge: string;
    /** Day after the lead's last message, when the child's group is known (early price valid). */
    nextDayWithGroup: string;
    /** Same, after `earlyPriceUntil` (regular prices). */
    nextDayWithGroupRegular?: string;
    /** The day before (or the day of) the early-price deadline. */
    earlyPriceReminder?: string;
    /** 3 days before `startsOn`. */
    lastCall?: string;
    /** Day after the lead's last message, free-day variant (services/course.ts
     *  courseNextDayText): only to a lead who already got prices / the page,
     *  only through `freeDay.lastDay`, only with the `course_free_day` switch on. */
    nextDayFreeDay?: string;
    /** Post-class message after the free day (cron/post-trial.ts post_trial_d0,
     *  free-form only): point to the course instead of the membership pitch. */
    afterFreeDay?: string;
    /** Same, +3 days (post_trial_d3, free-form only). */
    afterFreeDayFollowup?: string;
    /** Trial first (kv `course_trial_first`, services/course.ts courseSendDecision):
     *  the same-day follow-up = the free-class invitation (no prices). Also the
     *  day-after one when the page is already in the chat. */
    sameDayTrialFirst?: string;
    /** Trial first: the day-after follow-up = the course page + a free-class clause (no prices). */
    nextDayTrialFirst?: string;
    /** Presale (`presale` below, live phase): the chat-timed follow-up, sent once per lead. */
    presale?: string;
  };
  /**
   * Presale before the course starts (services/course.ts coursePresalePhase; kv
   * switch `course_presale`). From `from` on a course lead gets no free class
   * of any kind. Through `until`: `pct` off the regular price, "quedan
   * `seatsLeft` lugares", the first-day guarantee. After `until`: the regular
   * price. All dates CDMX "YYYY-MM-DD".
   */
  presale?: {
    from: string;
    until: string;
    pct: number;
    /** Places left when the presale started; the bot subtracts the children paid since (kv `course_presale_sold:<key>`). */
    seatsLeft?: number;
    /** Regular prices (MXN): `long` = the longer daily session, `short` = the shorter one. */
    regular: Record<"full" | "week" | "day", { long: number; short: number }>;
    /** The landing page charges the presale price itself. false ⇒ a person sends the payment link. */
    payOnline?: boolean;
    /**
     * The one exception to "no free class" (services/course.ts coursePresaleFreeTrialDay):
     * until `date` at `from` (CDMX "YYYY-MM-DD" + "HH:mm" 24 h), a parent who ASKS to
     * try first may bring the child that day at `from` for a free trial day of the
     * course, only if a place is left — a person confirms, nothing is booked — and
     * enrolling after it is the regular price. The bot never offers it on its own.
     * Absent ⇒ no exception. Off with the presale (kv `course_presale`).
     */
    freeTrialDay?: { date: string; from: string };
    /**
     * Free one-hour trial the bot OFFERS once the presale ended (Evan, 2026-12-21;
     * services/course.ts coursePresaleTrialSteps), from the CDMX day `from`, in this order:
     * the first `hours` entry still ahead (the course's opening hour; a person
     * confirms, nothing is booked), the child's regular class on a `regular` date
     * (booked with book_trial), then the next `hours` entry. Over after the last
     * `hours` entry. Absent ⇒ no free class. Off with the presale switch.
     */
    trialSteps?: { from: string; hours: { date: string; from: string; until: string }[]; regular: string[] };
  };
  /**
   * The free day in REGULAR classes offered to a hesitant course lead
   * (services/course.ts courseFreeDayPhase; kv switch `course_free_day`).
   * Absent ⇒ no free day: a trial ask takes the lead off the course track.
   */
  freeDay?: {
    /** Last CDMX day ("YYYY-MM-DD") a course lead may take the free class. */
    lastDay: string;
    /** After `lastDay` until this window ends: the first hour of the course is
     *  free (no booking tool; a person confirms). CDMX date + "HH:mm" 24 h. */
    firstHourFree?: { date: string; from: string; until: string };
  };
  /**
   * The course's own sessions (CDMX): every date it runs and its time options.
   * Pure code recognises them in a reply so the class-grid checks never judge
   * them (services/course.ts dropCourseSessionClaims / courseNeutralText).
   */
  sessions?: {
    dates: string[];
    times: { from: string; until: string }[];
  };
  /** Meta templates for a closed 24 h window (src/cron/template-seed-course.ts submits them). */
  templates?: Partial<Record<CourseTemplateKey, CourseTemplate>>;
  /** Button labels every course template carries (plus the opt-out quick reply). */
  templateButtons?: { reserve: string; page: string };
  /**
   * The WhatsApp confirmation to the parent after the site's paid signal
   * (cron/course-followups.ts, followups kind `course_paid_confirm`; kv switch
   * `course_paid_confirm`). Absent ⇒ no confirmation.
   */
  paidConfirm?: {
    /** UTILITY template (Spanish), ONE body variable {{1}} = the option text. Used when the 24 h window is closed or there is no chat. */
    template: string;
    /** Free-form text (open window). Placeholder {opcion}; must contain ": {opcion}" and
     *  "tu peque la va a pasar" (2+ children ⇒ "tus peques la van a pasar"; unit test). */
    text: string;
  };
}

/**
 * A one-off ticketed event (services/event.ts). Every fact the bot may say
 * comes from here; `facts` may only quote the amounts in `prices` and the
 * stages' prices (checked by a unit test).
 */
export interface EventConfig {
  /** Stable key (utm tag / logs). */
  key: string;
  /** How the bot names it ("seminario con Yazmin Jauregui"). */
  name: string;
  /** Regex source, matched against the person's own messages, lowercased and
   *  with accents stripped. */
  match: string;
  /** Day of the event (CDMX, "YYYY-MM-DD"): after it the block is gone. */
  endsOn: string;
  /** The event page (no query string); the brain adds utm tags. */
  landingUrl: string;
  /** What the full ticket / the half ticket are called in the price line. */
  fullLabel: string;
  halfLabel: string;
  /** Price stages in date order; `until` = last CDMX day the stage applies. */
  stages: { label: string; dates: string; until: string; full: number; half: number }[];
  /** Every other amount (MXN) `facts` may quote. */
  prices: number[];
  /** The owner's facts, one per line, in the bot's language. */
  facts: string[];
}

/** Which course template (services/course.ts courseTemplateChoice). */
export type CourseTemplateKey = "info" | "earlyPrice" | "dates";

/** One Spanish MARKETING template of a course: no body variables. */
export interface CourseTemplate {
  name: string;
  body: string;
}
