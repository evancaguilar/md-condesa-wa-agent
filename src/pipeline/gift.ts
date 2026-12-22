// Pure. Gifts sold on md-condesa-site over WhatsApp: memberships (/regalo/, "REG-…")
// and seats at the Yazmin Jauregui seminar (/jauregui/regalo/, "SEM-…").
//
// The site sells the gift and writes one row per gift in the Airtable table
// «Regalos». This gate answers the two messages its buttons open, by checking
// that row — the reference AND the sender's number — instead of asking the brain:
//
//   buyer      "Hola, compré un regalo (REG-…) y quiero guardar el enlace en este chat"
//              → the gift link, only when the sender's number is the buyer's.
//   recipient  "Hola, me regalaron una membresía (<plan>, REG-…) y quiero agendar…"
//              → confirms the activated gift, asks for day and time; #wa-leads task.
//
// The seminar uses the same buyer text with its own reference; its recipient writes
//   "Hola, me regalaron un lugar en el seminario… (<grupo>, SEM-…) y ya confirmé mi lugar"
//              → the seat's day, hours and place. No first class to book, no task.
// "SEM-…" is also the folio of an ordinary seminar ticket, so without the gift
// sentence it is not a gift request.
//
// A buyer who lost the link can also ask without the reference ("perdí el enlace
// de mi regalo"): the row is then found by the number alone; no row ⇒ not ours,
// the message goes on to the brain.
//
// The link is a bearer token (whoever has it can activate the gift), so it is
// never sent to a number that is not the buyer's.

import { normalizeText } from "./campaigns.js";

/** kv kill switch: missing = on, "0" = off (messages go to the brain as before). */
export const GIFT_WA_SWITCH = "gift_whatsapp";

export type GiftRole = "buyer" | "recipient";

export interface GiftRequest {
  /** "REG-XXXXXXXXXX" / "SEM-XXXXXXXXXX", or null when the sender asked without it. */
  ref: string | null;
  /** What the text says the sender is; null = only the reference. */
  role: GiftRole | null;
  lang: "es" | "en";
}

/** One «Regalos» row, as the gate needs it. */
export interface GiftRow {
  ref: string;
  code: string;
  status: string;
  test: boolean;
  to: string;
  from: string;
  plan: string;
  lang: "es" | "en";
  buyerPhone: string;
  recipientPhone: string;
  recipientName: string;
  /** Who trains (kids / baby gifts), else "". */
  student: string;
  /** YYYY-MM-DD or "". */
  expires: string;
  start: string;
  until: string;
}

const REF_RE = /\b(REG-[A-F0-9]{10}|SEM-[A-Z0-9]{10})\b/i;

/** Pure. A seat at the seminar, not a membership. */
export const isSeminarGift = (ref: string): boolean => ref.startsWith("SEM-");
const CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const RECIPIENT_RE = /\b(?:me|nos|le) regalaron\b|\bi was gifted\b|\bi (?:got|received) a gift\b/;
const BUYER_RE = /\bcompre (?:un|el|una) (?:regalo|membresia|tarjeta)\b|\bi bought a gift\b/;
const GIFT_WORD = /\b(?:regalo|regale|tarjeta de regalo|gift)\b/;
const LINK_WORD = /\b(?:enlace|link|liga|codigo|code)\b/;
const LOST_RE =
  /\b(?:perdi|se me perdio|no encuentro|no tengo|no me llego|no llego|recuperar|recupero|reenvi\w*|otra vez|de nuevo|borre|cerre|lost|resend|recover|can t find|didn t (?:get|receive)|never (?:got|received))\b/;
/** Wants to buy (another) one: sales talk, the brain's. */
const WANTS_TO_BUY = /\b(?:comprar|otro regalo|regalar|quiero dar|buy)\b/;
const EN_RE = /\bi was gifted\b|\bi (?:got|received|bought) a gift\b|\bmy gift\b/;

/** Pure. A gift request, or null (anything else keeps going to the next gates). */
export function giftRequest(body: string): GiftRequest | null {
  if (!body || body.length > 400) return null;
  const n = normalizeText(body);
  const m = REF_RE.exec(body);
  const role: GiftRole | null = RECIPIENT_RE.test(n) ? "recipient" : BUYER_RE.test(n) ? "buyer" : null;
  // By the gift sentence itself: a Google-ad visitor's text opens in Spanish whatever the page's language.
  const lang = EN_RE.test(n) ? "en" : "es";
  if (m) {
    const ref = m[1]!.toUpperCase();
    return isSeminarGift(ref) && !role ? null : { ref, role, lang };
  }
  if (GIFT_WORD.test(n) && LINK_WORD.test(n) && LOST_RE.test(n) && !WANTS_TO_BUY.test(n)) {
    return { ref: null, role: "buyer", lang };
  }
  return null;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

/** Pure. Airtable fields (column names of md-condesa-site functions/_lib/regalo.js `F`) → GiftRow. */
export function parseGiftRow(f: Record<string, unknown>): GiftRow | null {
  const ref = str(f["Referencia"]);
  const code = str(f["Código"]).toUpperCase();
  if (!REF_RE.test(ref) || !CODE_RE.test(code)) return null;
  return {
    ref,
    code,
    status: str(f["Estatus"]),
    test: f["Prueba"] === true,
    to: str(f["Para"]),
    from: str(f["De"]),
    plan: str(f["Plan"]),
    lang: f["Idioma"] === "en" ? "en" : "es",
    buyerPhone: str(f["WhatsApp comprador"]),
    recipientPhone: str(f["WhatsApp de quien lo recibe"]),
    recipientName: str(f["Quien lo recibe"]),
    student: str(f["Quien entrena"]),
    expires: str(f["Vence"]).slice(0, 10),
    start: str(f["Inicio"]).slice(0, 10),
    until: str(f["Vigente hasta"]).slice(0, 10),
  };
}

/**
 * Pure. Same number? The site stores 10 digits for Mexico and "+<country>…"
 * for the rest; WhatsApp gives 521 + 10. Mexican numbers compare by their 10
 * digits, foreign ones in full (two countries can share the last 10).
 *
 * `anyCountry`: compare only the last 10 digits. A buyer with a US number often
 * types it without the 1, or the browser fills in +52 (first live test,
 * 2026-12-22). Used only when the sender also gave the gift's reference, which
 * nobody can guess.
 */
export function samePhone(waId: string, stored: string, anyCountry = false): boolean {
  const key = (raw: string): string => {
    let d = raw.replace(/\D/g, "");
    if (d.startsWith("00")) d = d.slice(2);
    if (/^521\d{10}$/.test(d)) return d.slice(3);
    if (/^52\d{10}$/.test(d)) return d.slice(2);
    return d;
  };
  const a = key(waId);
  const b = key(stored);
  if (a.length < 10 || b.length < 10) return false;
  return anyCountry ? a.slice(-10) === b.slice(-10) : a === b;
}

export type GiftState = "ready" | "active" | "expired" | "void";

/** Pure. Mirrors stateOf() of the site ("Pagado" and "Abierto" can still be activated). */
export function giftState(g: Pick<GiftRow, "status" | "expires">, today: string): GiftState {
  if (g.status === "Activado") return "active";
  if (g.status !== "Pagado" && g.status !== "Abierto") return "void";
  return g.expires !== "" && today > g.expires ? "expired" : "ready";
}

const MONTHS_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Pure. "2027-03-22" → "22 de marzo de 2027" / "March 22, 2027"; "" when it is not a date. */
export function giftDate(ymd: string, lang: "es" | "en"): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  const i = m ? Number(m[2]) - 1 : -1;
  if (!m || i < 0 || i > 11) return "";
  return lang === "en" ? `${MONTHS_EN[i]} ${Number(m[3])}, ${m[1]}` : `${Number(m[3])} de ${MONTHS_ES[i]} de ${m[1]}`;
}

export interface GiftAnswer {
  /** Sent to the person, in order. */
  replies: string[];
  /** #wa-leads task, or null when nobody has to do anything. */
  task: string | null;
  /** The recipient's gift is confirmed: stop the "you haven't booked" follow-ups. */
  hold: boolean;
}

/** The website that opens gifts; the link shape is linkFor() of the site. */
export function giftLink(openUrl: string, g: Pick<GiftRow, "code" | "lang">): string {
  return `${openUrl}?c=${g.code}${g.lang === "en" ? "&lang=en" : ""}`;
}

/**
 * Pure. What to answer. `row` null = the reference is not in the table (a wrong
 * reference, or a payment the site has not written yet) or Airtable failed
 * (`failed`).
 */
export function giftAnswer(input: {
  req: GiftRequest;
  row: GiftRow | null;
  phone: string;
  /** How the task names the sender. */
  who: string;
  today: string;
  openUrl: string;
  /** Page that opens a seminar gift. */
  seminarOpenUrl: string;
  /** Where the seminar is, for the recipient's confirmation. */
  place: string;
  failed?: boolean;
}): GiftAnswer {
  const { req, row, phone, who, today } = input;
  const en = req.lang === "en";
  const team = en ? "Someone from the team will write to you here." : "Alguien del equipo te escribe por aquí.";
  const tag = row?.test ? "🧪 *PRUEBA* · " : "";

  if (!row) {
    return {
      replies: [(en ? "I couldn't find your gift in the system yet. " : "Todavía no encuentro tu regalo en el sistema. ") + team],
      task: `🎁 ${who} escribió por el regalo ${req.ref ?? "(sin referencia)"} y ${input.failed ? "no pude leer Airtable" : "no está en la tabla «Regalos»"}. Revísalo y respóndele.`,
      hold: false,
    };
  }

  const seminar = isSeminarGift(row.ref);
  const openUrl = seminar ? input.seminarOpenUrl : input.openUrl;
  const isBuyer = samePhone(phone, row.buyerPhone, req.ref !== null);
  const isRecipient = samePhone(phone, row.recipientPhone, req.ref !== null);
  const state = giftState(row, today);
  const role: GiftRole = req.role ?? (isBuyer || !isRecipient ? "buyer" : "recipient");

  if (role === "recipient") {
    if (seminar && state === "active" && isRecipient) {
      return {
        replies: [
          `Felicidades por tu regalo 🎁 Tu lugar está confirmado: ${row.plan}.\n\n` +
            `Es el ${giftDate(row.start, "es")} en ${input.place}. ${row.student ? `Entrena: ${row.student}. ` : ""}Ropa deportiva cómoda; se entrena descalzo en el tatami.\n\n` +
            "Antes del seminario te mandamos la responsiva por aquí.",
        ],
        task: null,
        hold: true,
      };
    }
    if (state === "active" && isRecipient) {
      const start = giftDate(row.start, req.lang);
      return {
        replies: [
          en
            ? `Congratulations on your gift 🎁 I can see it here: ${row.plan}, paid and active${start ? `, starting ${start}` : ""}.\n\nWhat day and time would you like to come to your first class? The team will write to you here to confirm it.`
            : `Felicidades por tu regalo 🎁 Ya lo veo: ${row.plan}, pagado y activo${start ? `, con inicio el ${start}` : ""}.\n\n¿Qué día y a qué hora te gustaría venir a tu primera clase? Alguien del equipo te escribe por aquí para confirmarla.`,
        ],
        task:
          `${tag}🎁 *Regalo activado, quiere agendar su primera clase*: ${who}\n` +
          [row.plan, row.student && `Entrena: ${row.student}`, start && `Inicio: ${giftDate(row.start, "es")}`, row.ref].filter(Boolean).join(" · ") +
          "\nNúmero verificado en «Regalos». Confírmale día y hora, y su alta.",
        hold: true,
      };
    }
    return {
      replies: [(en ? "Congratulations on your gift 🎁 " : "Felicidades por tu regalo 🎁 ") + team],
      task:
        `${tag}🎁 ${who} dice que recibió el regalo ${row.ref} (${row.plan}), pero ` +
        (state === "active" ? "se activó con otro número" : `su estatus es «${row.status || "vacío"}»`) +
        ". Revísalo en «Regalos» y respóndele.",
      hold: true,
    };
  }

  if (!isBuyer) {
    return {
      replies: [
        (en
          ? "For safety, I can only send the link to the WhatsApp number used for the purchase, and it isn't this one. "
          : "Por seguridad, solo puedo mandar el enlace al WhatsApp con el que se hizo la compra, y no es este número. ") + team,
      ],
      task: `${tag}🎁 ${who} pide el enlace del regalo ${row.ref}, pero su número no es el de quien compró. Verifica quién es antes de mandárselo.`,
      hold: false,
    };
  }
  if (state === "active") {
    return {
      replies: [en ? `${row.to} already activated your gift 🎁 There is nothing left to do.` : `${row.to} ya ${seminar ? "confirmó su lugar" : "activó tu regalo"} 🎁 No falta nada de tu parte.`],
      task: null,
      hold: false,
    };
  }
  if (state !== "ready") {
    return {
      replies: [(en ? "This gift can't be opened right now. " : "Este regalo ya no se puede abrir. ") + team],
      task: `${tag}🎁 ${who} compró el regalo ${row.ref} y ${state === "expired" ? "ya venció" : `su estatus es «${row.status || "vacío"}»`}. Respóndele.`,
      hold: false,
    };
  }
  const link = giftLink(openUrl, row);
  if (seminar) {
    return {
      replies: [
        `Aquí queda guardado tu regalo para ${row.to} 🎁 ${row.plan}, el ${giftDate(row.start, "es")}.\n\nReenvíale el siguiente mensaje a ${row.to} cuando quieras dar la sorpresa. Cualquier persona con el enlace puede confirmar el lugar.`,
        `${row.to}, tengo un regalo para ti 🎁 Ábrelo aquí: ${link}`,
      ],
      task: null,
      hold: false,
    };
  }
  const until = giftDate(row.expires, req.lang);
  const share =
    row.lang === "en" ? `${row.to}, I have a gift for you 🎁 Open it here: ${link}` : `${row.to}, tengo un regalo para ti 🎁 Ábrelo aquí: ${link}`;
  return {
    replies: [
      en
        ? `Your gift for ${row.to} is saved here 🎁 ${row.plan}${until ? `, to be activated by ${until}` : ""}.\n\nForward the next message to ${row.to} whenever you want. Anyone with the link can activate the gift.`
        : `Aquí queda guardado tu regalo para ${row.to} 🎁 ${row.plan}${until ? `, se puede activar hasta el ${until}` : ""}.\n\nReenvíale el siguiente mensaje a ${row.to} cuando quieras dar la sorpresa. Cualquier persona con el enlace puede activarlo.`,
      share,
    ],
    task: null,
    hold: false,
  };
}
