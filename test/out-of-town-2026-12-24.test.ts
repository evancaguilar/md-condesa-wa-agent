// Out of the city (review 2026-12-24): parents who wrote from Querétaro,
// Toluca, Puebla or Jalisco kept getting follow-ups for a free class. The
// detector has to tell "soy de Monterrey" from "estoy en Querétaro 120",
// because the streets around the academy carry the names of the states.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDistanceObjection, isObjection, isOutOfTown } from "../src/pipeline/decline.js";

for (const s of [
  "No vivo en CDMX",
  "yo no soy de México",
  "Ah no, soy de Monterrey",
  "Soy de Apizaco Tlaxcala",
  "Gracias, pero me encuentro en Querétaro",
  "Nos encontramos en Toluca 😕",
  "Estamos en el estado de Puebla",
  "Vivo en la ciudad de Querétaro",
  "Vivo acá en Zapopan Jalisco",
  "Soy de otro estado",
  "Vivimos en otra ciudad, gracias",
  "radico en León",
]) {
  test(`isOutOfTown: ${s}`, () => {
    assert.equal(isOutOfTown(s), true);
    assert.equal(isObjection(s), true, "it stops the follow-ups like any objection");
    assert.equal(isDistanceObjection(s), false, "no calmer-day offer: no day fixes another city");
  });
}

for (const s of [
  // streets and corners in Roma / Condesa
  "Estoy en Querétaro 120, ¿me queda cerca?",
  "Vivo en Sonora esquina con Ámsterdam",
  "Estoy en la calle Tamaulipas",
  "Trabajo en Nuevo León, a dos cuadras",
  "vivo en Puebla",
  "estamos en Durango",
  "Soy de la Guerrero",
  "Soy de la Morelos, cerca de Tepito",
  "Me encuentro en Tamaulipas y no veo la entrada",
  "Ya llegué, me encuentro en Sonora frente al parque",
  // from elsewhere, lives here
  "Soy de Puebla pero vivo en la Roma",
  "Soy de Guadalajara, me mudé hace un mes a la Condesa",
  "Ahorita estoy en Monterrey pero ya vivo en CDMX",
  // questions and plain chat
  "¿Tienen sucursal en Querétaro?",
  "¿Eres de Monterrey?",
  "Mi hijo se llama León",
  "Soy de aquí de la Condesa",
  "Me queda lejos",
  "Gracias",
]) {
  test(`isOutOfTown stays false: ${s}`, () => assert.equal(isOutOfTown(s), false));
}

test("'no vivo en CDMX' wins even next to an address word", () => {
  assert.equal(isOutOfTown("No vivo en CDMX, vivo por la avenida principal de Toluca"), true);
});

test("a visit announced in the same message is not a goodbye", () => {
  assert.equal(isOutOfTown("Soy de Monterrey, voy a estar en CDMX la próxima semana"), false);
});
