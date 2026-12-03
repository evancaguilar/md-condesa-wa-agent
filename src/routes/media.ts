// Public media served by the worker itself (2026-12-03): the "HORARIO DE
// CLASES" image the bot attaches (services/schedule-image.ts). WhatsApp fetches
// it by link, so it must be a plain public GET — no auth, no cookies. The
// bytes are bundled with the worker (wrangler.jsonc Data rule for *.jpg).
//
// Kept apart from every module the unit tests import: the .jpg import only
// resolves inside the wrangler bundle.

import horarioClases from "../assets/horario-clases.jpg";
import { SCHEDULE_IMAGE_PATH } from "../services/schedule-image-core.js";

/** A response for a /media/* path, or null when the path is not ours. */
export function handleMedia(req: Request, pathname: string): Response | null {
  if (pathname !== SCHEDULE_IMAGE_PATH) return null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  return new Response(req.method === "HEAD" ? null : horarioClases, {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(horarioClases.byteLength),
      // The link carries ?v=<content hash>: a new file is a new URL, so the
      // old one can be cached for good.
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
