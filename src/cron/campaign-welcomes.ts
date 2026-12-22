// One-shot, kv-guarded rewrite of the ad campaigns' welcome texts (Evan,
// 2026-12-21). The welcome is the first thing an ad lead reads and it used to
// ask only "¿qué día te gustaría venir?": 36 % of leads then asked where we
// are and 41 % what it costs. The new texts carry the address, the free class
// and one question ("¿te queda bien la zona?"); adult classes also carry the
// approved price range (the KB's own sentence, clients/<id>/intake.md).
//
// Welcomes live in D1 (campaigns.first_reply) and are Evan's to edit in
// /admin → Campañas, so a text is replaced ONLY while it is still, character
// for character, the one in `was`; an edited one is left alone and named in
// the note. The previous text stays in this file and in kv
// (`campaign_welcome_was:<id>`), to paste back if the new one does worse.
//
// Left out on purpose: the paid course (its own flow), Blindaje 8 (already
// says where and which Saturday; its rules forbid prices), the website and
// Google campaigns (those leads come from the page that shows the address),
// and the Reto's price (nobody wrote one down for it).

import type { Env } from "../types.js";
import { kvGet, kvSet } from "../db/queries.js";
import { listCampaigns } from "../db/queries-admin.js";

export const WELCOMES_KEY = "seed_welcomes:zona-precio:2026-12-21";

export function welcomeBackupKey(id: number): string {
  return `campaign_welcome_was:${id}`;
}

export interface WelcomeUpdate {
  name: string;
  was: string;
  now: string;
}

export const WELCOME_UPDATES: readonly WelcomeUpdate[] = [
  {
    name: "baby fight club",
    was: "¡Hola! 🙌 Qué gusto que te interese Baby Fight Club (6 a 36 meses).\n\nEs una clase de movimiento, juego y desarrollo físico inspirada en artes marciales: coordinación, equilibrio, confianza y socialización — siempre acompañado por mamá o papá 😄\n\nLa primera clase es gratis para que la prueben sin compromiso.\n\nPara decirte qué grupo y horario le toca: ¿qué edad tiene tu bebé?",
    now: "¡Hola! 🙌 Qué gusto que te interese Baby Fight Club: movimiento y juego inspirados en artes marciales para bebés de 6 a 36 meses, siempre con mamá o papá.\n\nEstamos en Av. México 49, junto al Parque México (Condesa), y la primera clase es gratis para que la prueben sin compromiso.\n\n¿Qué edad tiene tu bebé, y les queda bien la zona?",
  },
  {
    name: "Kids",
    was: "¡Hola! 🙌 Gracias por tu interés en nuestras clases para niños: Jiu-Jitsu Kids y Muay Thai Kids (6–12 años) y grupos Teens (13+) — clases seguras y estructuradas donde desarrollan confianza, disciplina, coordinación y defensa personal.\n\nEl primer día es GRATIS: entre semana llegan a las 4 pm (Muay Thai + Jiu-Jitsu seguidas) o el sábado a las 11 am. ¿Cuál les queda mejor? ¿Y qué edad tiene tu peque? 😄",
    now: "¡Hola! 🙌 Gracias por tu interés en nuestras clases para niños: Jiu-Jitsu Kids y Muay Thai Kids (6 a 12 años) y grupos Teens (13+), seguras y estructuradas, para ganar confianza, disciplina y defensa personal.\n\nEstamos en Av. México 49, junto al Parque México (Condesa), y el primer día es GRATIS.\n\n¿Qué edad tiene tu peque, y les queda bien la zona?",
  },
  {
    name: "Reto Gladiador",
    was: "¡Hola! 💪 Qué gusto que te interese el Reto Gladiador. Estamos en Av. México 49, 1er piso, Condesa.\n\nEmpieza con un día de prueba GRATIS, sin experiencia ni equipo.\n\nDime qué día te gustaría venir y te lo agendo aquí mismo, o si prefieres hazlo tú: https://mdcondesa.com/clase-prueba-adultos/",
    now: "¡Hola! 💪 Qué gusto que te interese el Reto Gladiador. Estamos en Av. México 49, junto al Parque México (1er piso, Condesa).\n\nEmpieza con un día de prueba GRATIS, sin experiencia ni equipo.\n\n¿Te queda bien la zona?",
  },
  {
    name: "fw muay thai (anuncios generales)",
    was: "Hola 🙌 Gracias por escribir a MD Condesa. Tenemos clases de Muay Thai para principiantes, no necesitas experiencia ni equipo. Tu primera clase es gratis. ¿Qué día te gustaría venir a probar?",
    now: "Hola 🙌 Gracias por escribir a MD Condesa. Tenemos clases de Muay Thai para principiantes, no necesitas experiencia ni equipo.\n\nEstamos en Av. México 49, junto al Parque México (Condesa). Tu primera clase es gratis, y los planes van de $1,996 a $2,996 cada 4 semanas.\n\n¿Te queda bien la zona?",
  },
  {
    name: "fw box (anuncios generales)",
    was: "Hola 🙌 Gracias por escribir a MD Condesa. Tenemos clases de Box para principiantes, no necesitas experiencia ni equipo. Tu primera clase es gratis. ¿Qué día te gustaría venir a probar?",
    now: "Hola 🙌 Gracias por escribir a MD Condesa. Tenemos clases de Box para principiantes, no necesitas experiencia ni equipo.\n\nEstamos en Av. México 49, junto al Parque México (Condesa). Tu primera clase es gratis, y los planes van de $1,996 a $2,996 cada 4 semanas.\n\n¿Te queda bien la zona?",
  },
  {
    name: "fw jiu-jitsu kids (anuncios generales)",
    was: "Hola 🙌 Gracias por tu interés en nuestras clases de Jiu-Jitsu para niños. Son clases seguras y estructuradas donde desarrollan confianza, disciplina, coordinación y defensa personal.\n\nEl primer día es GRATIS. Para decirte qué grupo y horario le toca: ¿qué edad tiene tu peque? 😄",
    now: "Hola 🙌 Gracias por tu interés en nuestras clases de Jiu-Jitsu para niños: seguras y estructuradas, para ganar confianza, disciplina, coordinación y defensa personal.\n\nEstamos en Av. México 49, junto al Parque México (Condesa), y el primer día es GRATIS.\n\n¿Qué edad tiene tu peque, y les queda bien la zona?",
  },
  {
    name: "fw teens (anuncios generales)",
    was: "Hola 🙌 Gracias por tu interés en nuestras clases para adolescentes (13 a 17 años): entrenan Jiu-Jitsu y MMA en un grupo de su edad, con disciplina, confianza y defensa personal.\n\nSu primer día es GRATIS: de lunes a jueves llegan a las 4 pm y toman las dos clases seguidas. ¿Qué día les queda mejor? ¿Y qué edad tiene?",
    now: "Hola 🙌 Gracias por tu interés en nuestras clases para adolescentes (13 a 17 años): entrenan Jiu-Jitsu y MMA en un grupo de su edad, con disciplina, confianza y defensa personal.\n\nEstamos en Av. México 49, junto al Parque México (Condesa), y su primer día es GRATIS.\n\n¿Qué edad tiene, y les queda bien la zona?",
  },
  {
    name: "fw mma (anuncios generales)",
    was: "Hola 🙌 Gracias por escribir a MD Condesa. MMA es lo que ves en la UFC: combina golpes, patadas, derribos y Jiu-Jitsu en el piso. Lo aprendes desde cero, sin experiencia, y el sparring es opcional. Tu primera clase es gratis. ¿Qué día te gustaría venir a probar?",
    now: "Hola 🙌 Gracias por escribir a MD Condesa. MMA es lo que ves en la UFC: combina golpes, patadas, derribos y Jiu-Jitsu en el piso. Lo aprendes desde cero, y el sparring es opcional.\n\nEstamos en Av. México 49, junto al Parque México (Condesa). Tu primera clase es gratis, y los planes van de $1,996 a $2,996 cada 4 semanas.\n\n¿Te queda bien la zona?",
  },
  {
    name: "fw mañanas (anuncios generales, sin promo)",
    was: "Hola 🙌 Gracias por escribir a MD Condesa. En la mañana tenemos Jiu-Jitsu, Muay Thai y MMA en grupos chicos, de 7 a 11 am, y tu primera clase es gratis. ¿Qué día y a qué hora te gustaría venir?",
    now: "Hola 🙌 Gracias por escribir a MD Condesa. En la mañana tenemos Jiu-Jitsu, Muay Thai y MMA en grupos chicos, de 7 a 11 am.\n\nEstamos en Av. México 49, junto al Parque México (Condesa). Tu primera clase es gratis, y los planes van de $1,996 a $2,996 cada 4 semanas.\n\n¿Te queda bien la zona?",
  },
];

/** Pure. Same text, ignoring line-ending style and outer blanks. */
function sameText(a: string | null | undefined, b: string): boolean {
  const n = (s: string): string => s.replace(/\r\n/g, "\n").trim();
  return n(a ?? "") === n(b);
}

/** Applies the rewrite once. Returns the names it changed; null when it already ran. */
export async function applyCampaignWelcomes(
  env: Env,
  deps: { postNote: (t: string) => Promise<void> },
  updates: readonly WelcomeUpdate[] = WELCOME_UPDATES,
): Promise<string[] | null> {
  if (await kvGet(env.DB, WELCOMES_KEY)) return null;
  const all = await listCampaigns(env.DB);
  const changed: string[] = [];
  const kept: string[] = [];
  for (const u of updates) {
    const c = all.find((x) => x.name === u.name);
    if (c && sameText(c.first_reply, u.now)) continue; // a retry after a half-done run
    if (!c || !sameText(c.first_reply, u.was)) {
      kept.push(u.name);
      continue;
    }
    await kvSet(env.DB, welcomeBackupKey(c.id), c.first_reply ?? "");
    // Guarded by the old text: a save from the dashboard in between wins.
    await env.DB.prepare(
      `UPDATE campaigns SET first_reply = ?2, updated_at = ?3 WHERE id = ?1 AND first_reply = ?4`,
    )
      .bind(c.id, u.now, Math.floor(Date.now() / 1000), c.first_reply)
      .run();
    changed.push(u.name);
  }
  await kvSet(env.DB, WELCOMES_KEY, `changed:${changed.length};kept:${kept.length}`);
  await deps.postNote(
    `📣 Bienvenidas de campaña con dirección, clase gratis y zona (adultos: también el rango de precio): ${changed.join(", ") || "ninguna"}.` +
      (kept.length ? ` Sin tocar porque su texto ya era otro: ${kept.join(", ")}.` : "") +
      " Se editan en /admin → Campañas.",
  );
  return changed;
}
