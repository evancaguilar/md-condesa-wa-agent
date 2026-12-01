// POST /admin/api/conversations/:phone/ai-draft {instruction?} → {draft, warnings}
// («✨ IA», 2026-12-01; brain half in src/brain/staff-draft.ts).
//
// Owner and staff (any signed-in session — admin-api.ts gates auth before
// calling this). It NEVER sends, creates no approval, books nothing, changes
// no contact state and does not un-pause the bot: the only write is the
// per-user rate counter (kv `ai_draft_rate:<user>:<hour>`, 30/h). Usage is
// accrued like every other brain call. Kept out of admin-api.ts (which pulls
// the compiled KB in) so the route is unit-testable with fakes.

import type { ConvoContext, Env } from "../types.js";
import {
  cleanInstruction,
  staffDraftRateKey,
  staffDraftWarnings,
  STAFF_DRAFTS_PER_HOUR,
  STAFF_INSTRUCTION_MAX,
  type StaffDraftParse,
} from "../brain/staff-draft.js";
import { kvIncrementIfBelow } from "../db/queries.js";

export interface AiDraftDeps {
  /** The live-turn context builder (pipeline/inbound.ts buildBrainContext). */
  buildCtx(env: Env, phone: string, now: number): Promise<{ ctx: ConvoContext } | null>;
  /** The one brain call (staff-draft.ts writeStaffDraft bound to KB + overlay). */
  write(ctx: ConvoContext, instruction: string): Promise<StaffDraftParse>;
  now(): number;
  /** Rate claim; default kvIncrementIfBelow on env.DB. */
  claimRate?(key: string, limit: number): Promise<boolean>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Spanish error for the panel toast. */
const REASON_ES: Record<string, string> = {
  timeout: "La IA tardó demasiado. Intenta de nuevo.",
  brain_error: "La IA no respondió. Intenta de nuevo.",
  empty: "La IA no escribió nada. Intenta con una instrucción.",
  no_send_reply: "La IA no escribió un mensaje. Intenta de nuevo.",
  no_reply_sentinel: "La IA cree que no hace falta contestar. Dale una instrucción.",
};

export async function handleAiDraft(
  req: Request,
  env: Env,
  phone: string,
  user: string,
  deps: AiDraftDeps,
): Promise<Response> {
  if (!/^[\w.:+-]{6,64}$/.test(phone)) return json({ ok: false, reason: "bad_phone" }, 400);
  let body: { instruction?: unknown } = {};
  try {
    body = ((await (req as unknown as { json(): Promise<unknown> }).json()) ?? {}) as { instruction?: unknown };
  } catch {
    body = {};
  }
  if (typeof body.instruction === "string" && body.instruction.trim().length > STAFF_INSTRUCTION_MAX) {
    return json({ ok: false, reason: "instruction_too_long", max: STAFF_INSTRUCTION_MAX }, 400);
  }
  const instruction = cleanInstruction(body.instruction);
  const now = deps.now();
  const built = await deps.buildCtx(env, phone, now);
  if (!built) return json({ ok: false, reason: "not_found" }, 404);
  const claim = deps.claimRate ?? ((key: string, limit: number) => kvIncrementIfBelow(env.DB, key, limit));
  if (!(await claim(staffDraftRateKey(user, now), STAFF_DRAFTS_PER_HOUR))) {
    return json({ ok: false, reason: "rate_limited", error: `Límite: ${STAFF_DRAFTS_PER_HOUR} borradores por hora.` }, 429);
  }
  const res = await deps.write(built.ctx, instruction);
  if (!res.ok) {
    return json({ ok: false, reason: res.reason, error: REASON_ES[res.reason] ?? "La IA no pudo escribir el borrador." }, 502);
  }
  return json({ ok: true, draft: res.text, warnings: staffDraftWarnings(res.text, built.ctx, now, instruction) });
}

