import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRedLoginRequest,
  RED_LOGIN_FALLBACK,
  RED_LOGIN_MARKER,
  redLoginConfigured,
} from "../src/pipeline/red-login.js";
import { isRetoLoginRequest } from "../src/pipeline/reto-login.js";
import { parseSiteLoginResponse } from "../src/pipeline/site-login.js";
import { requestRedLogin } from "../src/services/site-login.js";
import { parseGoogleClickCode } from "../src/services/google-click.js";

// The exact prefill of the "Entrar con WhatsApp" button on mdcondesa.com/red/.
const SITE_TEXT = "Hola, quiero entrar a la Red MD Condesa [RED]";

test("isRedLoginRequest: the site's prefill and hand-typed variants", () => {
  for (const s of [
    SITE_TEXT,
    "hola quiero entrar a la red md condesa [red]",
    "[RED]",
    "Hola, quiero entrar a la Red MD Condesa [ RED ]",
    "Quiero entrar a la Red MD Condesa",
    "quiero entrar a la red md condesa!!",
  ]) {
    assert.equal(isRedLoginRequest(s), true, s);
  }
  assert.ok(SITE_TEXT.includes(RED_LOGIN_MARKER));
});

test("isRedLoginRequest: leads who merely write «red» stay with the brain", () => {
  for (const s of [
    "red",
    "RED",
    "(red)",
    "quiero info de la red",
    "¿Qué es la Red MD Condesa?",
    "Los vi en una red social",
    "Quiero entrar a la clase de MMA",
    "[REDES]",
    "Hola, vi su página en Google (kw: defensa personal) [K7M2QX]",
    "",
    `${"x".repeat(400)} [RED]`,
    `${"x".repeat(400)} quiero entrar a la Red MD Condesa`,
  ]) {
    assert.equal(isRedLoginRequest(s), false, s);
  }
});

test("the Reto and Red logins do not claim each other's prefill", () => {
  assert.equal(isRetoLoginRequest(SITE_TEXT), false);
  assert.equal(isRedLoginRequest("Hola, quiero entrar a mis cursos del Reto [CURSOS]"), false);
});

test("the Google click-code parser leaves the [RED] marker alone", () => {
  assert.deepEqual(parseGoogleClickCode(SITE_TEXT), { code: null, body: SITE_TEXT });
});

test("redLoginConfigured: needs an https URL and the shared secret", () => {
  const url = "https://mdcondesa.com/api/red/wa-login";
  assert.equal(redLoginConfigured({}), false);
  assert.equal(redLoginConfigured({ RED_LOGIN_URL: url }), false);
  assert.equal(redLoginConfigured({ RETO_BOT_SECRET: "s" }), false);
  assert.equal(redLoginConfigured({ RED_LOGIN_URL: "http://mdcondesa.com/x", RETO_BOT_SECRET: "s" }), false);
  assert.equal(redLoginConfigured({ RED_LOGIN_URL: url, RETO_BOT_SECRET: "s" }), true);
});

test("parseSiteLoginResponse: relays the site's reply; junk → the given fallback", () => {
  const parse = (v: unknown) => parseSiteLoginResponse(v, RED_LOGIN_FALLBACK);
  assert.deepEqual(parse({ ok: true, member: true, reply: " Listo, Ana. https://x/t " }), {
    reply: "Listo, Ana. https://x/t",
    member: true,
    ok: true,
  });
  assert.equal(parse({ ok: true, member: false, reply: "No encontramos…" }).member, false);
  assert.equal(parse({ ok: false, member: null, reply: "Problema" }).member, null);
  for (const junk of [null, "x", {}, { reply: "" }, { reply: 5 }, { reply: "y".repeat(2000) }]) {
    assert.deepEqual(parse(junk), { reply: RED_LOGIN_FALLBACK, member: null, ok: false });
  }
});

// Both URLs set, as in production: the Red login must use its own.
const ENV = {
  RETO_LOGIN_URL: "https://mdcondesa.com/api/reto/wa-login",
  RED_LOGIN_URL: "https://mdcondesa.com/api/red/wa-login",
  RETO_BOT_SECRET: "sekret",
};

function fakeFetch(status: number, body: unknown, seen?: { url?: string; init?: RequestInit }): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    if (seen) {
      seen.url = url;
      seen.init = init;
    }
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

test("requestRedLogin: posts the wa_id to RED_LOGIN_URL with the shared secret and relays the reply", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const res = await requestRedLogin(ENV, "5215500000000", fakeFetch(200, { ok: true, member: true, reply: "Listo" }, seen), 50);
  assert.deepEqual(res, { reply: "Listo", member: true, ok: true });
  assert.equal(seen.url, ENV.RED_LOGIN_URL);
  assert.equal(seen.init?.method, "POST");
  assert.equal((seen.init?.headers as Record<string, string>).Authorization, "Bearer sekret");
  assert.equal(seen.init?.body, JSON.stringify({ phone: "5215500000000" }));
});

test("requestRedLogin: site error with a reply → relayed, error reported", async () => {
  const res = await requestRedLogin(ENV, "1", fakeFetch(502, { ok: false, member: null, reply: "Tuvimos un problema" }), 50);
  assert.equal(res.reply, "Tuvimos un problema");
  assert.equal(res.error, "HTTP 502");
});

test("requestRedLogin: 404 page / network failure → fallback, never throws", async () => {
  const notJson = await requestRedLogin(ENV, "1", fakeFetch(404, "<html>Not found</html>"), 50);
  assert.equal(notJson.reply, RED_LOGIN_FALLBACK);
  assert.equal(notJson.ok, false);
  const boom = await requestRedLogin(ENV, "1", (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch, 50);
  assert.equal(boom.reply, RED_LOGIN_FALLBACK);
  assert.match(boom.error ?? "", /network down/);
});

test("requestRedLogin: a hung site → fallback after the timeout", async () => {
  const hung = (() => new Promise(() => {})) as unknown as typeof fetch;
  const res = await requestRedLogin(ENV, "1", hung, 30);
  assert.equal(res.reply, RED_LOGIN_FALLBACK);
  assert.match(res.error ?? "", /timeout/);
});
