// Trial-class QR check-in (features.trialQr) — pure decisions in
// src/services/trial-qr-core.ts + src/pipeline/reminder-reply.ts, the IO
// fallbacks of src/services/trial-qr.ts against injected fakes, the approval
// sender, the cuestionario wiring and the student-kit branch. No network, no D1.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TRIAL_QR_CAPTION_MAX,
  bareLeadRecordId,
  planTrialQrSend,
  reminderRecordId,
  studentQrSameCaption,
  trialQrCaption,
  trialQrLine,
  trialQrReconfirmCaption,
  trialQrBookKey,
  trialQrReconfirmKey,
  trialQrSentKey,
} from "../src/services/trial-qr-core.js";
import {
  reconfirmWithTrialQr,
  sendTextWithTrialQr,
  sendTrialQrWithCaption,
  tokenRecordIdIn,
  trialQrEnabled,
  type TrialQrDeps,
} from "../src/services/trial-qr.js";
import {
  REMINDER_SEND_SLACK_SEC,
  classifyReminderReply,
  isTypedAffirmative,
  typedAffirmativeConfirms,
} from "../src/pipeline/reminder-reply.js";
import { trialCheckinUrl, checkinUrl } from "../src/services/qr-png.js";
import { approvalSender } from "../src/services/approvals.js";
import { sendCuestionario, sendFirstClassConfirmation } from "../src/services/cuestionario.js";
import { signToken } from "../src/services/cuestionario-token.js";
import { linkedIds, runStudentKit, useTrialQr, type AlumnoInfo, type KitIo } from "../src/cron/student-kit.js";
import { cdmxToEpoch } from "../src/cron/time.js";
import { CLIENT } from "../src/client.gen.js";
import type { Contact, Env } from "../src/types.js";

const REC = "recAbCdEfGhIjKlMn";
const PHONE = "5215512345678";
const NOW = cdmxToEpoch(2026, 11, 24, 12, 0, 0);
const SECRET = "test-secret-123";

function contact(over: Partial<Contact> = {}): Contact {
  return {
    phone: PHONE,
    name: "Ana López",
    lang: "es",
    status: "lead",
    qualification: null,
    human_override_until: null,
    last_inbound_at: NOW - 600,
    campaign_id: null,
    ad_ref: null,
    airtable_lead_id: null,
    created_at: NOW - 86400,
    updated_at: NOW,
    ...over,
  };
}

/** A D1 stand-in that fails the test if anything touches it. */
const untouchableDb = new Proxy(
  {},
  {
    get() {
      throw new Error("D1 must not be touched");
    },
  },
) as unknown as D1Database;

// ---- flag + copy ----

test("flag is on (Evan's go, 2026-12-21) and every copy key reached client.gen.ts", () => {
  assert.equal(CLIENT.features.trialQr, true);
  assert.equal(trialQrEnabled(), true);
  for (const k of [
    "trialQrLineEs",
    "trialQrLineEn",
    "trialQrReconfirmEs",
    "trialQrReconfirmEn",
    "studentQrSameEs",
    "studentQrSameEn",
  ] as const) {
    assert.ok(CLIENT.copy[k], `copy.${k} missing from client.gen.ts`);
  }
});

test("trialCheckinUrl is the kiosk contract (?Lead=), checkinUrl unchanged", () => {
  assert.equal(trialCheckinUrl(REC), `https://mdcondesa.com/checkin?Lead=${REC}`);
  assert.equal(checkinUrl("recX"), "https://mdcondesa.com/checkin?Alumno=recX");
});

test("copy pickers: language, {name} filled or dropped cleanly", () => {
  assert.equal(trialQrLine("en", CLIENT.copy), CLIENT.copy.trialQrLineEn);
  assert.equal(trialQrLine("es", CLIENT.copy), CLIENT.copy.trialQrLineEs);
  assert.equal(
    trialQrReconfirmCaption("es", "Ana", CLIENT.copy),
    "¡Perfecto Ana! Te esperamos 🥋 Aquí va tu QR otra vez: enséñalo en recepción al llegar.",
  );
  assert.equal(
    trialQrReconfirmCaption("es", null, CLIENT.copy),
    "¡Perfecto! Te esperamos 🥋 Aquí va tu QR otra vez: enséñalo en recepción al llegar.",
  );
  assert.equal(
    trialQrReconfirmCaption("en", "", CLIENT.copy),
    "Perfect! See you there 🥋 Here's your QR again: show it at the front desk when you arrive.",
  );
  assert.equal(trialQrReconfirmCaption("es", "Ana", {}), null);
  assert.equal(studentQrSameCaption("en", CLIENT.copy), CLIENT.copy.studentQrSameEn);
});

// ---- caption / plan ----

test("trialQrCaption: line appended when it fits, text alone when only it fits, null when too long", () => {
  const line = "📲 QR";
  assert.equal(trialQrCaption("Hola", line), "Hola\n\n📲 QR");
  assert.equal(trialQrCaption("Hola", null), "Hola");
  const exact = "x".repeat(TRIAL_QR_CAPTION_MAX);
  assert.equal(trialQrCaption(exact, line), exact, "text fits, line does not");
  const almost = "x".repeat(TRIAL_QR_CAPTION_MAX - line.length - 2);
  assert.equal(trialQrCaption(almost, line)!.length, TRIAL_QR_CAPTION_MAX);
  assert.equal(trialQrCaption(almost + "y", line), almost + "y");
  assert.equal(trialQrCaption("x".repeat(TRIAL_QR_CAPTION_MAX + 1), line), null);
});

test("planTrialQrSend: fixed fallback order flag → channel → length → record", () => {
  const base = { enabled: true, channel: "wa", text: "Hola", recordId: REC, line: "L" };
  assert.deepEqual(planTrialQrSend({ ...base, enabled: false, channel: "ig" }), { send: "plain", why: "flag_off" });
  assert.deepEqual(planTrialQrSend({ ...base, channel: "ig", text: "x".repeat(2000) }), { send: "plain", why: "channel" });
  assert.deepEqual(planTrialQrSend({ ...base, text: "x".repeat(1025), recordId: null }), { send: "plain", why: "too_long" });
  assert.deepEqual(planTrialQrSend({ ...base, recordId: "junk" }), { send: "plain", why: "no_record" });
  assert.deepEqual(planTrialQrSend(base), { send: "qr", recordId: REC, caption: "Hola\n\nL" });
  // `#n` sequence suffix stripped; explicit id beats the token's.
  assert.deepEqual(planTrialQrSend({ ...base, recordId: `${REC}#1`, tokenRecordId: "recOTHER0000000" }), {
    send: "qr",
    recordId: REC,
    caption: "Hola\n\nL",
  });
  // No explicit id → the signed link's.
  assert.deepEqual(planTrialQrSend({ ...base, recordId: null, tokenRecordId: REC }), {
    send: "qr",
    recordId: REC,
    caption: "Hola\n\nL",
  });
  assert.equal(bareLeadRecordId("rec#2"), null);
  assert.equal(bareLeadRecordId(undefined), null);
});

test("kv keys: one booking QR and one confirm QR per Leads record, whatever the day", () => {
  assert.equal(trialQrSentKey(REC), `trial_qr_sent:${REC}`);
  assert.equal(trialQrBookKey(REC), `trial_qr_book:${REC}`);
  assert.equal(trialQrReconfirmKey(REC), `trial_qr_reconfirm:${REC}`);
});

test("reminderRecordId: newest DUE reminder's bare record id; none due / no id → null", () => {
  const rows = [
    { kind: "day_before", due_at: NOW - 20 * 3600, airtable_record_id: "recOLD0000000000" },
    { kind: "same_day", due_at: NOW - 3600, airtable_record_id: `${REC}#1` },
    { kind: "same_day", due_at: NOW + 3600, airtable_record_id: "recFUTURE0000000" },
    { kind: "no_show", due_at: NOW - 60, airtable_record_id: "recNOSHOW0000000" },
  ];
  assert.equal(reminderRecordId(rows, NOW), REC);
  assert.equal(reminderRecordId([rows[2]!], NOW), null);
  assert.equal(reminderRecordId([{ kind: "same_day", due_at: NOW - 60, airtable_record_id: null }], NOW), null);
  assert.equal(reminderRecordId([{ kind: "same_day", due_at: NOW - 60 }], NOW), null);
});

// ---- typed affirmatives ----

test("typed affirmatives: whole normalised message only", () => {
  for (const t of ["sí", "Sí!!", "SIII", "ok 👍", "Claro que sí", "nos vemos mañana", "See you there!", "confirmado."]) {
    assert.equal(isTypedAffirmative(t), true, t);
  }
  for (const t of ["sí pero llego tarde", "si puedo cambiar la hora?", "no", "okay?", "ahí estaré"]) {
    assert.equal(isTypedAffirmative(t), false, t);
  }
});

test("typedAffirmativeConfirms: only right after the reminder, which must be the last outbound", () => {
  const sentAt = NOW - 2 * 3600;
  const reminders = [{ kind: "day_before", due_at: sentAt, status: "sent" }];
  const base = { enabled: true, body: "sí", reminders, lastOutboundTs: sentAt + 60, now: NOW };
  assert.equal(typedAffirmativeConfirms(base), true, "sí right after the reminder");
  assert.equal(typedAffirmativeConfirms({ ...base, enabled: false }), false, "flag off");
  assert.equal(typedAffirmativeConfirms({ ...base, lastOutboundTs: sentAt + REMINDER_SEND_SLACK_SEC + 60 }), false, "a later bot/staff message");
  assert.equal(typedAffirmativeConfirms({ ...base, body: "sí pero llego tarde" }), false);
  assert.equal(typedAffirmativeConfirms({ ...base, now: sentAt + 13 * 3600 }), false, "13 h later");
  assert.equal(typedAffirmativeConfirms({ ...base, kind: "button" }), false);
  assert.equal(typedAffirmativeConfirms({ ...base, lastOutboundTs: null }), false);
  assert.equal(
    typedAffirmativeConfirms({ ...base, reminders: [{ kind: "day_before", due_at: sentAt, status: "scheduled" }] }),
    false,
    "row not sent yet",
  );
  assert.equal(
    typedAffirmativeConfirms({ ...base, reminders: [{ kind: "no_show", due_at: sentAt, status: "sent" }] }),
    false,
  );
  assert.equal(typedAffirmativeConfirms({ ...base, lastOutboundTs: sentAt - 60 }), false, "last outbound predates the reminder");
  // The legacy classifier is untouched: "sí" is not a CONFIRM phrase.
  assert.equal(classifyReminderReply({ body: "sí", reminders, now: NOW }), null);
});

// ---- sendTextWithTrialQr ----

interface Recorder {
  calls: string[];
  plain: { body: string; opts: unknown; argc: number }[];
  images: { mediaId: string; caption: string; opts: unknown }[];
  kv: Map<string, string>;
  urls: string[];
}

function qrDeps(over: Partial<TrialQrDeps> & { contact?: Contact | null } = {}): { deps: TrialQrDeps; rec: Recorder } {
  const rec: Recorder = { calls: [], plain: [], images: [], kv: new Map(), urls: [] };
  const deps: TrialQrDeps = {
    enabled: true,
    now: () => NOW,
    async sendText(...args: unknown[]) {
      rec.calls.push("sendText");
      rec.plain.push({ body: String(args[2]), opts: args[3], argc: args.length });
      return "wamid.text";
    },
    async getContact() {
      rec.calls.push("getContact");
      return over.contact === undefined ? contact() : over.contact;
    },
    async qrMediaId(_e, url) {
      rec.calls.push("upload");
      rec.urls.push(url);
      return "MEDIA1";
    },
    async postImage(_e, _p, mediaId, caption, opts) {
      rec.calls.push("postImage");
      rec.images.push({ mediaId, caption, opts });
      return { wamid: "wamid.img", recorded: true };
    },
    async kvSet(_db, k, v) {
      rec.calls.push("kvSet");
      rec.kv.set(k, v);
    },
    async tokenRecordId() {
      rec.calls.push("token");
      return null;
    },
    async claim(_db, k, v) {
      if (rec.kv.has(k)) return false;
      rec.kv.set(k, v);
      return true;
    },
    async release(_db, k) {
      rec.kv.delete(k);
    },
    ...over,
  };
  return { deps, rec };
}

const env = { DB: untouchableDb } as unknown as Env;

test("flag off: literally the caller's sendText — same args, nothing read or written first", async () => {
  const { deps, rec } = qrDeps({ enabled: false });
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps }), "wamid.text");
  assert.deepEqual(rec.calls, ["sendText"]);
  assert.equal(rec.plain[0]!.argc, 3, "no 4th argument when the caller passed none");
  const opts = { metaExtra: { cuestionario: "adultos" } };
  await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, sendOpts: opts, deps });
  assert.equal(rec.plain[1]!.opts, opts, "the caller's opts object, untouched");
  assert.deepEqual(rec.calls, ["sendText", "sendText"]);
});

test("flag on: ONE image with the text + QR line as caption; caller's meta/direction kept; marker set", async () => {
  const { deps, rec } = qrDeps();
  const wamid = await sendTextWithTrialQr(env, PHONE, "Tu clase quedó.", {
    recordId: `${REC}#1`,
    sendOpts: { direction: "out_human", metaExtra: { cuestionario: "kids" } },
    deps,
  });
  assert.equal(wamid, "wamid.img");
  assert.deepEqual(rec.calls, ["getContact", "upload", "postImage", "kvSet"]);
  assert.deepEqual(rec.urls, [`https://mdcondesa.com/checkin?Lead=${REC}`]);
  assert.equal(rec.images[0]!.caption, `Tu clase quedó.\n\n${CLIENT.copy.trialQrLineEs}`);
  assert.deepEqual(rec.images[0]!.opts, { direction: "out_human", metaExtra: { cuestionario: "kids", trialQr: REC } });
  assert.equal(rec.kv.get(trialQrSentKey(REC)), String(NOW));
  assert.equal(rec.plain.length, 0);
});

test("flag on, English contact → English line", async () => {
  const { deps, rec } = qrDeps({ contact: contact({ lang: "en" }) });
  await sendTextWithTrialQr(env, PHONE, "Booked.", { recordId: REC, deps });
  assert.equal(rec.images[0]!.caption, `Booked.\n\n${CLIENT.copy.trialQrLineEn}`);
});

test("flag on: record id from the text's signed link when none is given", async () => {
  const { deps, rec } = qrDeps({
    async tokenRecordId() {
      return REC;
    },
  });
  await sendTextWithTrialQr(env, PHONE, "Hola https://mdcondesa.com/tu-primera-clase/?t=v1.a.b", { deps });
  assert.deepEqual(rec.urls, [trialCheckinUrl(REC)]);
  // tokenRecordIdIn really verifies the signature.
  const token = await signToken(SECRET, { recordId: REC, version: "adultos" }, NOW);
  const e = { CUESTIONARIO_SECRET: SECRET } as unknown as Env;
  assert.equal(await tokenRecordIdIn(e, `x https://mdcondesa.com/tu-primera-clase/?t=${token} y`, NOW), REC);
  assert.equal(await tokenRecordIdIn(e, `x https://mdcondesa.com/tu-primera-clase/?t=${token}X`, NOW), null);
  assert.equal(await tokenRecordIdIn({} as Env, `https://mdcondesa.com/tu-primera-clase/?t=${token}`, NOW), null);
});

test("flag on: plain text when no record, too long, or not WhatsApp", async () => {
  const a = qrDeps();
  await sendTextWithTrialQr(env, PHONE, "Hola", { deps: a.deps });
  assert.deepEqual(a.rec.calls, ["token", "getContact", "sendText"]);
  const b = qrDeps();
  await sendTextWithTrialQr(env, PHONE, "x".repeat(1025), { recordId: REC, deps: b.deps });
  assert.equal(b.rec.images.length, 0);
  assert.equal(b.rec.plain.length, 1);
  const c = qrDeps();
  await sendTextWithTrialQr(env, "ig:1234", "Hola", { recordId: REC, deps: c.deps });
  assert.equal(c.rec.images.length, 0);
  assert.equal(c.rec.plain.length, 1);
});

test("never blocks: PNG/upload or Graph image failure → the plain text, exactly once", async () => {
  const up = qrDeps({
    async qrMediaId() {
      throw new Error("WA media upload failed (500)");
    },
  });
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: up.deps }), "wamid.text");
  assert.equal(up.rec.plain.length, 1);
  assert.equal(up.rec.kv.size, 0);

  const post = qrDeps({
    async postImage() {
      throw new Error("WA send failed (500)");
    },
  });
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: post.deps }), "wamid.text");
  assert.equal(post.rec.plain.length, 1);
  assert.equal(post.rec.plain[0]!.body, "Hola", "the original text, without the QR line");
  assert.equal(post.rec.kv.size, 0);

  const contactDown = qrDeps({
    async getContact() {
      throw new Error("D1 down");
    },
  });
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: contactDown.deps }), "wamid.text");
});

test("never double-sends: image delivered, bookkeeping throws → wamid returned, no text", async () => {
  const { deps, rec } = qrDeps({
    async kvSet() {
      throw new Error("D1 down");
    },
    async postImage(_e, _p, mediaId, caption) {
      rec.images.push({ mediaId, caption, opts: null });
      return { wamid: "wamid.img", recorded: false };
    },
  });
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps }), "wamid.img");
  assert.equal(rec.images.length, 1);
  assert.equal(rec.plain.length, 0);
});

test("sendText semantics: closed window / baja throw BEFORE any PNG is drawn; force lets a baja through", async () => {
  const closed = qrDeps({ contact: contact({ last_inbound_at: NOW - 24 * 3600 }) });
  await assert.rejects(() => sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: closed.deps }), /24h window closed/);
  assert.deepEqual(closed.rec.calls, ["getContact"]);
  const unknown = qrDeps({ contact: null });
  await assert.rejects(() => sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: unknown.deps }), /24h window closed/);
  const baja = qrDeps({ contact: contact({ status: "opted_out" }) });
  await assert.rejects(() => sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: baja.deps }), /opted out/);
  assert.deepEqual(baja.rec.calls, ["getContact"]);
  const forced = qrDeps({ contact: contact({ status: "opted_out" }) });
  assert.equal(
    await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, sendOpts: { force: true }, deps: forced.deps }),
    "wamid.img",
  );
});

test("sendTrialQrWithCaption: the given caption as-is; a pre-delivery failure is thrown to the caller", async () => {
  const ok = qrDeps();
  assert.equal(await sendTrialQrWithCaption(env, PHONE, REC, "CAP", { deps: ok.deps }), "wamid.img");
  assert.equal(ok.rec.images[0]!.caption, "CAP");
  const bad = qrDeps({
    async postImage() {
      throw new Error("WA send failed (500)");
    },
  });
  await assert.rejects(() => sendTrialQrWithCaption(env, PHONE, REC, "CAP", { deps: bad.deps }), /WA send failed/);
  assert.equal(bad.rec.plain.length, 0, "this export never falls back by itself");
});

// ---- reconfirm (gate 5b') ----

function claimDeps(over: Partial<TrialQrDeps> & { contact?: Contact | null } = {}) {
  const base = qrDeps(over);
  const claims = new Set<string>();
  const released: string[] = [];
  return {
    ...base,
    claims,
    released,
    deps: {
      ...base.deps,
      async claim(_db: D1Database, k: string) {
        if (claims.has(k)) return false;
        claims.add(k);
        return true;
      },
      async release(_db: D1Database, k: string) {
        claims.delete(k);
        released.push(k);
      },
    },
  };
}

test("reconfirmWithTrialQr: once per Leads record, ever; no record / no copy → nothing claimed", async () => {
  const h = claimDeps();
  const a = { recordId: `${REC}#1`, caption: "CAP", nowSec: NOW };
  assert.equal(await reconfirmWithTrialQr(env, PHONE, a, h.deps), true);
  assert.equal(await reconfirmWithTrialQr(env, PHONE, a, h.deps), false, "second confirm the same day");
  assert.equal(
    await reconfirmWithTrialQr(env, PHONE, { ...a, nowSec: cdmxToEpoch(2026, 11, 25, 9, 0, 0) }, h.deps),
    false,
    "the day-of confirm after a day-before confirm: no third QR",
  );
  assert.equal(h.rec.images.length, 1);
  assert.deepEqual(h.rec.urls, [`https://mdcondesa.com/checkin?Lead=${REC}`], "the #n suffix is stripped");
  const none = claimDeps();
  assert.equal(await reconfirmWithTrialQr(env, PHONE, { ...a, recordId: null }, none.deps), false);
  assert.equal(await reconfirmWithTrialQr(env, PHONE, { ...a, caption: null }, none.deps), false);
  assert.equal(await reconfirmWithTrialQr(env, "fb:99", a, none.deps), false);
  assert.equal(none.claims.size, 0);
});

test("reconfirmWithTrialQr: any failure gives the claim back (nothing was delivered)", async () => {
  const fail = claimDeps({
    async postImage() {
      throw new Error("WA send failed (500)");
    },
  });
  assert.equal(await reconfirmWithTrialQr(env, PHONE, { recordId: REC, caption: "C", nowSec: NOW }, fail.deps), false);
  assert.equal(fail.claims.size, 0);
  assert.deepEqual(fail.released, [trialQrReconfirmKey(REC)]);
  assert.equal(fail.rec.plain.length, 0, "no text from here — the gate keeps today's behaviour");

  const closed = claimDeps({ contact: contact({ last_inbound_at: 0 }) });
  assert.equal(await reconfirmWithTrialQr(env, PHONE, { recordId: REC, caption: "C", nowSec: NOW }, closed.deps), false);
  assert.equal(closed.claims.size, 0);
});

test("sendTextWithTrialQr: the QR rides on ONE booking confirmation per record; a rebook goes as plain text", async () => {
  const { deps, rec } = qrDeps();
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Tu clase quedó.", { recordId: REC, deps }), "wamid.img");
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Tu nueva clase quedó.", { recordId: `${REC}#2`, deps }), "wamid.text");
  assert.equal(rec.images.length, 1);
  assert.deepEqual(rec.plain.map((p) => p.body), ["Tu nueva clase quedó."]);
  // Another record (a sibling's booking) still gets its own QR.
  await sendTextWithTrialQr(env, PHONE, "Clase de tu hijo.", { recordId: "recSIBLING000000", deps });
  assert.equal(rec.images.length, 2);
});

test("sendTextWithTrialQr: nothing delivered gives the booking claim back (upload failure; closed window rethrows)", async () => {
  const failing = qrDeps({
    async postImage() {
      throw new Error("WA send failed (500)");
    },
  });
  assert.equal(await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: failing.deps }), "wamid.text");
  assert.equal(failing.rec.kv.has(trialQrBookKey(REC)), false, "a later confirmation may still carry it");

  const closed = qrDeps({ contact: contact({ last_inbound_at: 0 }) });
  let thrown: unknown = null;
  try {
    await sendTextWithTrialQr(env, PHONE, "Hola", { recordId: REC, deps: closed.deps });
  } catch (err) {
    thrown = err;
  }
  assert.equal((thrown as Error | null)?.name, "WindowClosedError", "sendText's own error, as before");
  assert.equal(closed.rec.kv.has(trialQrBookKey(REC)), false);
});

test("at most two trial QRs per lead: booking + one confirm reply, never a third", async () => {
  const { deps, rec } = qrDeps();
  await sendTextWithTrialQr(env, PHONE, "Tu clase quedó.", { recordId: REC, deps });
  const a = { recordId: REC, caption: "Aquí va tu QR otra vez", nowSec: NOW };
  assert.equal(await reconfirmWithTrialQr(env, PHONE, a, deps), true, "day-before «Ahí estaré»");
  assert.equal(await reconfirmWithTrialQr(env, PHONE, { ...a, nowSec: NOW + 20 * 3600 }, deps), false, "day-of «Ahí estaré»");
  await sendTextWithTrialQr(env, PHONE, "Reagendada.", { recordId: REC, deps });
  assert.equal(rec.images.length, 2);
  assert.deepEqual(rec.images.map((i) => i.caption), [`Tu clase quedó.\n\n${CLIENT.copy.trialQrLineEs}`, "Aquí va tu QR otra vez"]);
});

// ---- approvals ----

test("approvalSender: flag off returns the plain sender itself without reading kv", async () => {
  const plain = async () => "wamid.text";
  let reads = 0;
  const isBooking = async () => {
    reads++;
    return true;
  };
  assert.equal(await approvalSender(env, 7, plain, { enabled: false, isBooking }), plain);
  assert.equal(reads, 0);
  assert.equal(await approvalSender(env, 7, plain, { enabled: true, isBooking: async () => false }), plain);
  const wrapped = await approvalSender(env, 7, plain, { enabled: true, isBooking });
  assert.notEqual(wrapped, plain);
  // A failing marker read is "not a booking", never a blocked send.
  assert.equal(
    await approvalSender(env, 7, plain, {
      enabled: true,
      isBooking: async () => {
        throw new Error("D1");
      },
    }),
    plain,
  );
});

// ---- cuestionario wiring ----

function kvDb() {
  const kv = new Map<string, string>();
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      return {
        bind(...a: unknown[]) {
          args = a;
          return this;
        },
        async first() {
          if (/SELECT value FROM kv/.test(sql)) {
            const v = kv.get(String(args[0]));
            return v === undefined ? null : { value: v };
          }
          return null;
        },
        async run() {
          const k = String(args[0]);
          if (/INSERT OR IGNORE INTO kv/.test(sql)) {
            if (kv.has(k)) return { meta: { changes: 0 } };
            kv.set(k, String(args[1]));
            return { meta: { changes: 1 } };
          }
          if (/DELETE FROM kv/.test(sql)) {
            kv.delete(k);
            return { meta: { changes: 1 } };
          }
          if (/INSERT INTO kv/.test(sql)) {
            kv.set(k, String(args[1]));
            return { meta: { changes: 1 } };
          }
          throw new Error(`fake db: ${sql}`);
        },
      };
    },
  } as unknown as D1Database;
  return { db, kv };
}

const LEAD_FIELDS = {
  "# de Teléfono": "+5215511112222",
  "Nombre de Lead": "Ana",
  "Fecha Clase Prueba": "2026-11-27T01:00:00.000Z",
  Programa: "Adultos",
};

test("sendFirstClassConfirmation / sendCuestionario: QR only with the flag, and only on the confirmation sends", async () => {
  const run = async (enabled: boolean, withTrialQr?: boolean, which: "first" | "invite" = "first") => {
    const { db } = kvDb();
    const e = { DB: db, CUESTIONARIO_ENABLED: "1", CUESTIONARIO_SECRET: SECRET } as unknown as Env;
    const q = qrDeps({ enabled });
    const deps = {
      postNote: async () => {},
      now: () => NOW,
      getRecord: async (_e: Env, id: string) => ({ id, fields: { ...LEAD_FIELDS } }),
      getContact: async () => null,
      sendText: q.deps.sendText,
      sendTemplate: async () => "wamid.t",
      patch: async () => {},
      trialQr: { ...q.deps, sendText: undefined },
    };
    const r =
      which === "first"
        ? await sendFirstClassConfirmation(e, deps, { recordId: REC, phone: PHONE })
        : await sendCuestionario(e, deps, { recordId: REC, phone: PHONE, ...(withTrialQr ? { withTrialQr } : {}) });
    return { r, rec: q.rec };
  };
  const off = await run(false);
  assert.equal(off.r.ok, true);
  assert.equal(off.rec.plain.length, 1);
  assert.deepEqual(off.rec.plain[0]!.opts, { metaExtra: { cuestionario: "adultos" } });
  assert.equal(off.rec.images.length, 0);

  const on = await run(true);
  assert.equal(on.r.ok, true);
  assert.equal(on.rec.plain.length, 0);
  assert.equal(on.rec.images.length, 1);
  const onText = (on.r as { text?: string }).text ?? "";
  assert.ok(on.r.ok && onText.length > 0 && !onText.includes(CLIENT.copy.trialQrLineEs!), "returned text is the original");
  assert.deepEqual(on.rec.urls, [trialCheckinUrl(REC)]);

  // The invite carries the QR only when the caller says it IS the confirmation.
  assert.equal((await run(true, undefined, "invite")).rec.images.length, 0);
  assert.equal((await run(true, true, "invite")).rec.images.length, 1);
  assert.equal((await run(false, true, "invite")).rec.images.length, 0);
});

// ---- student kit ----

const ALUMNO = "recJGBLgxBbsGqrf0";
const LEAD = "recLEAD0000000001";

function kitHarness(sc: { alumnoIds?: string[]; marker?: boolean; withTrialIo?: boolean; windowOpen?: boolean }) {
  const r = { uploads: [] as string[], images: [] as { mediaId: string; caption: string }[], templates: [] as unknown[][], notes: [] as string[] };
  class Closed extends Error {}
  const kv = new Map<string, string>();
  if (sc.marker) kv.set(trialQrSentKey(LEAD), "1");
  const io: KitIo = {
    now: () => NOW,
    leadAlumnoIds: async () => sc.alumnoIds ?? [ALUMNO],
    alumno: async (id): Promise<AlumnoInfo> => ({
      id,
      name: "Ana",
      qrShared: false,
      responsivaSigned: true,
      responsivaLink: "https://x",
    }),
    kvGet: async (k) => kv.get(k) ?? null,
    kvSet: async (k, v) => {
      kv.set(k, v);
    },
    qrMediaId: async (id) => {
      r.uploads.push(checkinUrl(id));
      return "M_ALUMNO";
    },
    ...(sc.withTrialIo === false
      ? {}
      : {
          trialQrSent: async (lead: string) => kv.has(trialQrSentKey(lead)),
          trialQrMediaId: async (lead: string) => {
            r.uploads.push(trialCheckinUrl(lead));
            return "M_LEAD";
          },
        }),
    sendImage: async (mediaId, caption) => {
      if (sc.windowOpen === false) throw new Closed();
      r.images.push({ mediaId, caption });
    },
    sendText: async () => {},
    sendTemplate: async (_n, _l, c) => {
      r.templates.push(c);
    },
    isWindowClosed: (e) => e instanceof Closed,
    isOptedOut: () => false,
    contactOptedOut: async () => false,
    markQrShared: async () => {},
    saveProgress: async () => {},
    reschedule: async () => {},
    mark: async () => {},
    postNote: async (t) => {
      r.notes.push(t);
    },
  };
  return { io, r };
}

const KIT_CTX = { leadRecordId: LEAD, lang: "es", who: PHONE, copy: { qr: "QR CAPTION", responsiva: "R {link}" } };

test("useTrialQr / linkedIds: caption + exactly one Alumno + the marker", () => {
  assert.equal(useTrialQr({ caption: "c", alumnoIds: [ALUMNO], trialQrSent: true }), true);
  assert.equal(useTrialQr({ caption: "c", alumnoIds: [ALUMNO, "recZZZZZZZZZZZZZZ"], trialQrSent: true }), false);
  assert.equal(useTrialQr({ caption: "c", alumnoIds: [ALUMNO], trialQrSent: false }), false);
  assert.equal(useTrialQr({ caption: null, alumnoIds: [ALUMNO], trialQrSent: true }), false);
  assert.deepEqual(linkedIds([ALUMNO, "junk", "recZZZZZZZZZZZZZZ"]), [ALUMNO, "recZZZZZZZZZZZZZZ"]);
  assert.deepEqual(linkedIds(null), []);
});

test("student kit: flag on + marker + one Alumno → the Lead QR with the 'same QR' caption", async () => {
  const { io, r } = kitHarness({ marker: true });
  await runStudentKit(io, { ...KIT_CTX, trialQr: { caption: "SAME" } }, null);
  assert.deepEqual(r.uploads, [trialCheckinUrl(LEAD)]);
  assert.deepEqual(r.images, [{ mediaId: "M_LEAD", caption: "SAME" }]);
  assert.match(r.notes[0]!, /el mismo QR de su clase de prueba/);
});

test("student kit: closed window → student_qr template with the Lead QR in the header", async () => {
  const { io, r } = kitHarness({ marker: true, windowOpen: false });
  await runStudentKit(io, { ...KIT_CTX, trialQr: { caption: "SAME" } }, null);
  assert.deepEqual(r.templates[0], [{ type: "header", parameters: [{ type: "image", image: { id: "M_LEAD" } }] }]);
});

test("student kit: no flag / no marker / two Alumnos → today's Alumno QR and note, byte-identical", async () => {
  const cases = [
    { sc: { marker: true }, ctx: KIT_CTX },
    { sc: { marker: true, withTrialIo: false }, ctx: { ...KIT_CTX, trialQr: { caption: "SAME" } } },
    { sc: { marker: false }, ctx: { ...KIT_CTX, trialQr: { caption: "SAME" } } },
    { sc: { marker: true, alumnoIds: [ALUMNO, "recZZZZZZZZZZZZZZ"] }, ctx: { ...KIT_CTX, trialQr: { caption: "SAME" } } },
  ];
  for (const c of cases) {
    const { io, r } = kitHarness(c.sc);
    await runStudentKit(io, c.ctx, null);
    assert.deepEqual(r.uploads, [checkinUrl(ALUMNO)]);
    assert.deepEqual(r.images, [{ mediaId: "M_ALUMNO", caption: "QR CAPTION" }]);
    assert.deepEqual(r.notes, ["🎟️ QR enviado a Ana (5215512345678); responsiva ya firmada"]);
  }
});
