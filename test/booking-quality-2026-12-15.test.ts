// Booking-quality release 2026-12-15. Neutral fixtures only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  arrivalLine,
  bookingVersions,
  confirmExtrasLines,
  dedupeLinks,
  namesStreet,
  personalizeConfirmation,
} from "../src/services/cuestionario-core.js";
import { bookingQualityFromRows, BOOKING_QUALITY_ALL_ON } from "../src/services/booking-quality.js";

const CLOSING = "Si quieres invitar a un amigo o pariente, estaría súper 👊 Cualquier duda, aquí estoy 🙏";
const AD = "https://mdcondesa.com/tu-primera-clase/?t=AAA";
const KIDS = "https://mdcondesa.com/tu-primera-clase-ninos/?t=KKK";
const BFC = "https://mdcondesa.com/tu-primera-clase-bebes/?t=BBB";

const COPY = {
  arrivalWhereEs: "Calle Ejemplo 1, 1º piso",
  arrivalWhereEn: "Calle Ejemplo 1, 1st floor",
  arrivalHowEs: "Subes por las escaleras",
  arrivalHowEn: "Take the stairs",
  arrivalDoorEs: "",
  arrivalDoorEn: "",
  arrivalMapUrl: "https://maps.example/x",
  confirmCuestionarioEs: "📝 Último paso: contesta las preguntas.",
  confirmCuestionarioEn: "📝 Last step: answer the questions.",
  confirmClosingEs: CLOSING,
};

test("switches: missing = on, \"0\" = off, anything else on", () => {
  assert.deepEqual(bookingQualityFromRows([]), BOOKING_QUALITY_ALL_ON);
  const s = bookingQualityFromRows([
    { key: "location_check", value: "0" },
    { key: "arrival_help", value: " 0 " },
    { key: "confirm_extras", value: "1" },
    { key: "course_ask_any", value: null },
  ]);
  assert.deepEqual(s, { locationCheck: false, blastTapConfirm: true, confirmExtras: true, arrivalHelp: false, courseAsk: true });
});

test("bookingVersions: one page per program booked, in order; a lone unknown booking leaves it to the record", () => {
  assert.deepEqual(bookingVersions([{ program: null, audience: "adult" }]), []);
  assert.deepEqual(bookingVersions([{ program: null, audience: "kid" }]), ["kids"]);
  assert.deepEqual(bookingVersions([{ program: "mini", audience: "kid" }, { program: "baby", audience: "kid" }]), ["kids", "bfc"]);
  assert.deepEqual(bookingVersions([{ program: null, audience: "adult" }, { program: "kids", audience: "kid" }]), ["adultos", "kids"]);
  assert.deepEqual(bookingVersions([{ program: "baby" }, { program: "baby" }]), ["bfc"]);
});

test("defect 2026-12-14: a 3-year-old and a baby booked in one turn each keep their own page", () => {
  const brain =
    "Listo, ya tienen su lugar! El sábado a las 10:00 AM la peque de 3 años y a las 11:00 AM el bebé. " +
    "Aquí está todo: mdcondesa.com/tu-primera-clase-ninos/ y mdcondesa.com/tu-primera-clase-bebes/";
  const out = personalizeConfirmation(brain, BFC, "es", COPY, { links: { kids: KIDS, bfc: BFC } });
  assert.ok(out.includes(`${KIDS} y ${BFC}`), out);
  // Without per-version links (one booking, or signing gave one link) the
  // record's link stands in for every page, and it is never written twice.
  const single = personalizeConfirmation(brain, BFC, "es", COPY);
  assert.equal(single.split(BFC).length - 1, 1);
  assert.ok(!single.includes("tu-primera-clase-ninos"));
});

test("multi-version: a booked page the text left out is added once; a doubled link is collapsed", () => {
  const onlyBabies = "Listo! Todo aquí: mdcondesa.com/tu-primera-clase-bebes/";
  const out = personalizeConfirmation(onlyBabies, BFC, "es", COPY, { links: { kids: KIDS, bfc: BFC } });
  assert.equal(out.split(KIDS).length - 1, 1);
  assert.equal(out.split(BFC).length - 1, 1);
  assert.match(out, / y https:\/\/mdcondesa\.com\/tu-primera-clase-ninos\/\?t=KKK/);

  const twiceSame = "Listo! mdcondesa.com/tu-primera-clase-bebes/ y mdcondesa.com/tu-primera-clase-bebes/";
  const two = personalizeConfirmation(twiceSame, BFC, "es", COPY, { links: { kids: KIDS, bfc: BFC } });
  assert.equal(two.split(BFC).length - 1, 1);
  assert.equal(dedupeLinks(`a ${AD} y ${AD} b`, [AD]), `a ${AD} b`);
});

test("extras: questionnaire step + how to get in sit before the closing; no link ⇒ no questionnaire line", () => {
  const brain = `Listo Ana, ya tienes tu lugar! Te esperamos el viernes a las 7:00 PM 💪 mdcondesa.com/tu-primera-clase/\n\n${CLOSING}`;
  const out = personalizeConfirmation(brain, AD, "es", COPY, { extras: true });
  assert.equal(
    out,
    `Listo Ana, ya tienes tu lugar! Te esperamos el viernes a las 7:00 PM 💪 ${AD}\n\n` +
      "📝 Último paso: contesta las preguntas.\n" +
      "📍 Cómo llegar: Calle Ejemplo 1, 1º piso. Subes por las escaleras. https://maps.example/x\n\n" +
      CLOSING,
  );
  const noLink = personalizeConfirmation("Listo Ana!", null, "es", COPY, { extras: true });
  assert.ok(!noLink.includes("📝"));
  assert.ok(noLink.includes("📍 Cómo llegar"));
  // Off (the default): exactly the earlier behaviour.
  assert.equal(personalizeConfirmation("Listo Ana!", AD, "es", COPY), `Listo Ana! ${AD}\n\n${CLOSING}`);
});

test("extras: the street is not repeated when the text already names it; the door hint shows only once written", () => {
  assert.ok(namesStreet("Estamos en Av. México 49, Condesa"));
  assert.ok(namesStreet("avenida mexico #49"));
  assert.ok(!namesStreet("Ciudad de México, 49 lugares"));
  const lines = confirmExtrasLines("Te esperamos en Av. México 49", "es", true, COPY);
  assert.equal(lines[1], "📍 Cómo llegar: Subes por las escaleras. https://maps.example/x");
  assert.equal(
    arrivalLine("es", { copy: { ...COPY, arrivalDoorEs: "Puerta de ejemplo" } }),
    "📍 Cómo llegar: Calle Ejemplo 1, 1º piso. Subes por las escaleras. Puerta de ejemplo. https://maps.example/x",
  );
  assert.equal(arrivalLine("en", { copy: COPY, map: false }), "📍 Getting here: Calle Ejemplo 1, 1st floor. Take the stairs.");
  assert.equal(arrivalLine("es", { copy: {} }), "");
});
