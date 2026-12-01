// The schedule guards judge a reply against the profile as THIS turn leaves it
// (2026-12-01). Before: on the turn a lead said who the class is for, the
// guards still read the stored profile (or guessed from the ad campaign) and
// demoted a correct reply to a ⚠️ draft, which then waited for a person.

import { test } from "node:test";
import assert from "node:assert/strict";
import { guardFactClaims, guardUnverifiedSlotClaim, turnProfileCtx } from "../src/brain/claude.js";
import { contactForThisTurn } from "../src/services/chat-truth.js";
import type { BrainResult, Contact, ConvoContext, QualUpdate, StoredMessage } from "../src/types.js";

const PHONE = "5215500000001";

function contact(qual: Record<string, unknown> | null): Contact {
  return {
    phone: PHONE,
    name: "Lead A",
    lang: "es",
    status: "lead",
    qualification: qual ? JSON.stringify(qual) : null,
    human_override_until: null,
    last_inbound_at: 0,
    created_at: 0,
    updated_at: 0,
  } as Contact;
}

function msgs(...rows: ["in" | "out", string][]): StoredMessage[] {
  return rows.map(([direction, body], i) => ({ wamid: `w${i}`, phone: PHONE, direction, body, ts: 1000 + i, meta: null }) as StoredMessage);
}

function ctx(over: Partial<ConvoContext>): ConvoContext {
  return {
    phone: PHONE,
    contact: contact(null),
    history: [],
    // Monday 30 Nov 2026, 12:38 in Mexico City.
    nowCdmx: "2026-11-30T12:38",
    weekday: "lunes",
    windowOpen: true,
    trainingWheels: false,
    ...over,
  } as ConvoContext;
}

function send(message: string, qualUpdate?: QualUpdate): BrainResult {
  return { action: "send", message, language: "es", confidence: "high", sureness: 90, awaitingReply: true, ...(qualUpdate ? { qualUpdate } : {}) };
}

const ADULT_OFFER = "Ah perfecto 😄 Tenemos Jiu-Jitsu, Muay Thai y MMA. ¿Te late hoy lunes a las 6 pm?";

test("adult on a Baby Fight Club ad: the adult offer is judged as an adult's, with class_for or with the lead's words alone", () => {
  const c = ctx({
    contact: contact({ audience: "kid", discipline: "baby" }),
    campaign: { name: "baby fight club", info: "" },
    history: msgs(["out", "¿Qué edad tiene tu bebé?"], ["in", "Perdóname, mi interés es para el de adultos"]),
  });
  // The stored profile says baby: judged against it, adult evening hours "do not exist".
  const stale = guardUnverifiedSlotClaim(send(ADULT_OFFER), c);
  assert.equal(stale.action, "draft");

  // The model reported class_for = adult.
  const withField = send(ADULT_OFFER, { audience: "adult" });
  const t1 = turnProfileCtx(c, withField);
  assert.equal(guardUnverifiedSlotClaim(withField, t1).action, "send");
  assert.equal(guardFactClaims(withField, t1).action, "send");

  // The model reported nothing: the lead's own words are enough.
  const plain = send(ADULT_OFFER);
  const t2 = turnProfileCtx(c, plain);
  assert.notEqual(t2, c);
  assert.equal(guardUnverifiedSlotClaim(plain, t2).action, "send");

  // Switch off (kv profile_follows_chat = "0") ⇒ the stored profile again.
  const off = ctx({ ...c, chatTruth: { profile: false, priceReask: true, movedBooking: true } });
  assert.equal(turnProfileCtx(off, plain), off);
});

test("adult profile, then «es para mi hijo, tiene 8»: the Kids hours are judged as a kid's", () => {
  const c = ctx({
    contact: contact({ audience: "adult", program: "adults", discipline: "muay" }),
    history: msgs(["out", "¿Te late hoy a las 6 pm?"], ["in", "En realidad es para mi hijo, tiene 8 años"]),
  });
  const reply = send("¡Claro! 🙌 Con 8 años le toca Kids: mañana martes a las 4 pm Muay Thai y a las 5 pm Jiu-Jitsu. ¿Les queda bien llegar a las 4?", {
    audience: "kid",
    child_age_months: 96,
  });
  const t = turnProfileCtx(c, reply);
  assert.equal(guardUnverifiedSlotClaim(reply, t).action, "send");
});

test("contactForThisTurn: nothing said about who trains ⇒ the same contact object; a parent who also trains is not flipped", () => {
  const kid = contact({ audience: "kid", child_age_months: 96 });
  assert.equal(contactForThisTurn(kid, undefined, msgs(["in", "¿Qué horarios tienen?"])), kid);
  assert.equal(contactForThisTurn(kid, undefined, msgs(["in", "Es para mi hijo y yo también quiero entrenar"])), kid);
  const flipped = contactForThisTurn(kid, undefined, msgs(["in", "No, es para mí, tengo 20 años"]));
  assert.notEqual(flipped, kid);
  const q = JSON.parse(flipped.qualification ?? "{}") as Record<string, unknown>;
  assert.equal(q.audience, "adult");
  assert.equal(q.child_age_months, undefined);
});
