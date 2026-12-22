// Gate 3a' of src/pipeline/inbound.ts: the side effects around the pure rules
// in src/pipeline/gift.ts (read the row, reply, hold follow-ups, open the task).

import { CLIENT } from "../client.gen.js";
import { taskNote, type CronSlackDeps } from "../cron/deps.js";
import { greetingName } from "../cron/display-name.js";
import { cdmxDateStr } from "../cron/time.js";
import { getContact, kvClaimIfAbsentOrOlder, kvGet } from "../db/queries.js";
import { GIFT_WA_SWITCH, giftAnswer, isSeminarGift, type GiftRequest, type GiftRow } from "../pipeline/gift.js";
import type { Env } from "../types.js";
import { displayContact } from "./channel.js";
import { findGiftByRef, findGiftsByBuyer } from "./gift.js";
import { applyHandoff } from "./handoff-hold.js";
import { sendText } from "./send.js";

const TASK_COOLDOWN_SECONDS = 12 * 3600;

/**
 * Gate 3a': answers a gift message from its «Regalos» row. False = not handled
 * (switch off, or a "lost link" text from a number that bought nothing): the
 * turn goes on. Airtable down ⇒ the person is told someone will write, plus a task.
 */
export async function handleGift(
  env: Env,
  slack: Pick<CronSlackDeps, "postNote" | "postTaskNote">,
  phone: string,
  body: string,
  req: GiftRequest,
): Promise<boolean> {
  const cfg = CLIENT.gifts;
  if (!cfg || (await kvGet(env.DB, GIFT_WA_SWITCH).catch(() => null)) === "0") return false;
  const nowSec = Math.floor(Date.now() / 1000);
  const today = cdmxDateStr(nowSec);
  let row: GiftRow | null = null;
  let failed = false;
  try {
    row = req.ref ? await findGiftByRef(env, cfg.table, req.ref) : ((await findGiftsByBuyer(env, cfg.table, phone, today))[0] ?? null);
  } catch (err) {
    console.error("[inbound] gift lookup failed", phone, err);
    failed = true;
  }
  if (!row && !req.ref) return false;

  const name = greetingName((await getContact(env.DB, phone))?.name ?? null);
  const who = name ? `${name} (${displayContact(phone)})` : displayContact(phone);
  const answer = giftAnswer({ req, row, phone, who, today, openUrl: cfg.openUrl, seminarOpenUrl: cfg.seminarOpenUrl, place: `${CLIENT.shortName}, ${CLIENT.address}`, failed });
  let task = answer.task;
  try {
    for (const text of answer.replies) await sendText(env, phone, text);
  } catch (err) {
    console.error("[inbound] gift reply failed", phone, err);
    task = `${task ?? `🎁 ${who} escribió por el regalo ${row?.ref ?? req.ref ?? ""}.`}\n⚠️ No pude responderle por WhatsApp: contéstale tú.`;
  }
  if (answer.hold) {
    await applyHandoff(env.DB, phone, "escalation", {
      text: row && isSeminarGift(row.ref) ? "regalo del seminario" : "regalo activado",
      postNote: (t, meta) => slack.postNote(t, { kind: "followup", meta }),
    });
  }
  // One task per person and gift every 12 h: tapping the button again is not a new task.
  if (task && (await kvClaimIfAbsentOrOlder(env.DB, `gift_task:${phone}:${row?.ref ?? req.ref ?? ""}`, nowSec, TASK_COOLDOWN_SECONDS))) {
    await taskNote(slack, `<!here> ${task}\nEscribió: «${body.slice(0, 300)}»`);
  }
  return true;
}
