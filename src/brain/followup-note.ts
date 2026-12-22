// set_followup's `note` is SENT VERBATIM to the lead on WhatsApp when the row
// comes due (src/cron/followups.ts customText). 2026-11 grading, A90: the model
// wrote a staff reminder there ("Gilda espera confirmación de si el lunes 16
// hay clase… Confirmar y agendar… Niño: 3 años 11 meses") and the lead got it.
// Pure: flags text that reads as an internal note, not a message to the lead.

const INTERNAL_NOTE_RE: readonly RegExp[] = [
  /\b(?:el|la|al|del)\s+lead\b/i,
  /\blead\s+(?:pidi[oó]|quiere|dijo|espera|pregunt[oó])\b/i,
  /^\s*(?:nota|recordatorio|pendiente|tarea|to\s?do|seguimiento|follow[-\s]?up)\s*:/i,
  // Staff-style "Field: value". NOT a note when the label is preceded by a
  // possessive/article ("…le quede mejor a tu hijo: https://…" is a customer
  // sentence) or when the value is a URL.
  /(?<!\b(?:tu|tus|su|sus|mi|mis|del|al|el|la|un|una)\s)\b(?:ni[ñn][oa]|hij[oa]|beb[eé]|edad|tel[eé]fono|nombre|programa|disciplina)\s*:\s*(?!(?:https?:\/\/|www\.))\S/i,
  /\bconfirmar\s+y\s+agendar\b/i,
  /\bespera(?:n)?\s+(?:confirmaci[oó]n|respuesta|que\s+le)\b/i,
  /\b(?:llamarle|escribirle|preguntarle|recordarle|confirmarle|contactarle|avisarle|darle\s+seguimiento)\b/i,
  /\b(?:checar|verificar|revisar)\s+(?:con|si)\b/i,
];

/** Pure. Does this follow-up note read like a note for staff? */
export function looksInternalNote(note: string): boolean {
  const t = note.trim();
  if (!t) return false;
  return INTERNAL_NOTE_RE.some((re) => re.test(t));
}

export const INTERNAL_NOTE_ERROR =
  "error: set_followup.note is sent VERBATIM to the lead on WhatsApp when it comes due — this reads like a note for staff. Rewrite it as the exact message to the lead (second person, their language), or leave the reminder out. Staff tasks go in send_reply.escalation_reason. Then end with send_reply.";

// ---- booking confirmation: a pointer is not a message (2026-12-15) ----------
//
// book_trial.followup_message is SENT to the lead as the booking confirmation.
// In a turn that books two people the model writes the real text in one call
// and, in the other, a pointer to it — «(ver confirmación conjunta)» — and the
// LAST call's text was the one sent (2026-12-14: a parent received exactly
// that). The confirmation is now the newest call's text that is a real message.

const POINTER_RE =
  /\b(?:confirmaci[oó]n\s+(?:conjunta|anterior|de\s+arriba|en\s+el\s+(?:otro|mismo)\s+mensaje)|ver\s+(?:la\s+)?(?:confirmaci[oó]n|mensaje)\b|mismo\s+mensaje|mensaje\s+(?:conjunto|anterior)|ver\s+arriba|igual\s+que\s+(?:el|la)\s+anterior|see\s+(?:above|the\s+(?:joint|combined|other|previous)\s+(?:confirmation|message))|same\s+(?:message|confirmation)\s+as|joint\s+confirmation)\b/i;

/** Pure. Text that points at another message, or is a note, instead of being the confirmation itself. */
export function isPlaceholderConfirmation(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return true;
  if (/^[(\[][^()\[\]]*[)\]]\.?$/.test(t)) return true; // the whole text is one parenthesis
  if (t.length <= 120 && POINTER_RE.test(t)) return true;
  return looksInternalNote(t);
}

/**
 * Pure. The confirmation to send for a turn's bookings: the NEWEST
 * followup_message that is a real message; when none is, the closing
 * send_reply text if that is one. `placeholder: true` ⇒ nothing usable was
 * written (the caller keeps the turn on the human path); `text` is then the
 * last one, as before.
 */
export function pickConfirmationText(
  followups: readonly string[],
  replyMessage?: string | null,
): { text: string; placeholder: boolean } {
  for (let i = followups.length - 1; i >= 0; i--) {
    if (!isPlaceholderConfirmation(followups[i])) return { text: followups[i]!, placeholder: false };
  }
  if (replyMessage && !isPlaceholderConfirmation(replyMessage)) return { text: replyMessage, placeholder: false };
  return { text: followups[followups.length - 1] ?? "", placeholder: true };
}
