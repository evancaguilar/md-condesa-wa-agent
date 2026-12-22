#!/usr/bin/env node
/* ============================================================
   WA AGENT — compilador del cliente activo (cero deps)

   Uso:  node tools/compile-kb.mjs            (cliente por defecto: md-condesa)
         CLIENT=iasmin node tools/compile-kb.mjs

   Cada cliente vive en clients/<id>/ :
     - client.mjs      → configuración del negocio (default export)
     - persona.md      → persona + políticas duras (system prompt)
     - intake.md       → contenido del KB editado a mano (fuente de verdad)
     - kb-build.mjs    → (opcional) constructor de KB a la medida; exporta
                         buildKb({ intake, cfg }) → { body, slots, sources }.
                         Sin este archivo, el KB es intake.md VERBATIM y los
                         slots vienen de cfg.slots (o ninguno).

   Salidas (todas se COMMITEAN; reflejan el ÚLTIMO cliente compilado —
   compila md-condesa antes de commitear si tocaste otro cliente):
     - kb/compiled/kb.md         → texto importado por src/kb.ts
     - kb/compiled/slots.json    → slots válidos (referencia legible)
     - src/brain/slots.gen.ts    → mismos slots como const tipado
     - src/client.gen.ts         → ClientConfig del cliente activo

   Falla (exit 1) si el KB supera ~6000 tokens (chars/3.5).
============================================================ */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..");
// Raised 9000 → 11000 with the 2026-08 conversation-audit KB pack (Friday /
// Sunday / Mini-MT schedule guards + "Datos que preguntan seguido"). Both
// system blocks carry a 1h-TTL cache_control, so the cost delta is marginal.
// Raised 11000 → 11750 (2026-10-03): the new poster schedule is wordier
// (MMA Striking, Open Mat, Teens Gi/No-Gi, BFC niveles) and HEAD already sat
// at ~11 005.
// Raised 11750 → 12100 (2026-10-16): the one-message booking confirmation
// carries the owner-approved copy for adults / kids / Baby Fight Club (HEAD
// sat at ~11 749).
// Raised 12100 → 12300 (2026-11-21, owner OK): the site's reworded MMA / box /
// drop-in FAQs pushed the compile past 12 100 (~12 178) and blocked every push.
// Raised 12300 → 12800 (2026-12-20): the gift-membership section in intake.md
// (~470 tokens; HEAD sat at ~12 262). Owner asked for the bot to sell gifts;
// he shipped it 2026-12-22.
const TOKEN_LIMIT = 12800;

async function main() {
  const clientId = process.env.CLIENT || "md-condesa";
  const clientDir = join(REPO, "clients", clientId);
  if (!existsSync(join(clientDir, "client.mjs"))) {
    throw new Error(
      `clients/${clientId}/client.mjs no existe. Clientes disponibles: revisa clients/.`,
    );
  }

  const cfg = (await import(pathToFileURL(join(clientDir, "client.mjs")).href)).default;
  if (cfg.clientId !== clientId) {
    throw new Error(
      `clients/${clientId}/client.mjs declara clientId '${cfg.clientId}' — deben coincidir.`,
    );
  }
  const persona = readFileSync(join(clientDir, "persona.md"), "utf8").trimEnd();
  const intake = readFileSync(join(clientDir, "intake.md"), "utf8");

  // KB body + slots: custom builder when the client has one, else generic.
  const kbBuildPath = join(clientDir, "kb-build.mjs");
  let built;
  if (existsSync(kbBuildPath)) {
    const mod = await import(pathToFileURL(kbBuildPath).href);
    built = await mod.buildKb({ intake, cfg });
  } else {
    built = genericKb(intake, cfg);
  }
  const { body, slots = [], sources = "intake.md", degraded = false } = built;

  const compiledDir = join(REPO, "kb", "compiled");
  const kbPath = join(compiledDir, "kb.md");

  // A builder that could not read all of its sources (clients/*/kb-build.mjs
  // sets `degraded`) must never REPLACE a bigger KB that is already committed.
  // This is the safety net for CI: Workers Builds re-runs `npm run build` and
  // has no checkout of the site repo, so without this the deploy would quietly
  // ship a KB a fifth shorter than the one in git.
  const kept = degraded ? previousKbIfLarger(kbPath, body) : null;

  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  const date = new Date().toISOString().slice(0, 10);
  // Keeping the previous kb.md means keeping its version too — the version
  // identifies the KB CONTENT, and the other generated files must agree with it.
  const version = kept ? kept.version : `${date}+${hash}`;
  const approxTokens = Math.ceil((kept ? kept.chars : body.length) / 3.5);

  const header =
    `<!-- KB compilado por tools/compile-kb.mjs — NO editar a mano.\n` +
    `     version: ${version}\n` +
    `     approx_tokens: ${approxTokens} (chars ${body.length} / 3.5)\n` +
    `     fuentes: ${sources} -->\n\n`;

  // Emit outputs.
  mkdirSync(compiledDir, { recursive: true });
  if (kept) {
    console.warn(
      `WARN: build degradado (~${Math.ceil(body.length / 3.5)} tok) — se CONSERVA ` +
        `el kb.md ya commiteado (~${approxTokens} tok, ${version}). ` +
        `Compila con el repo del sitio disponible (MD_SITE_DIR) para actualizarlo.`,
    );
  } else {
    writeFileSync(kbPath, header + body);
  }
  writeFileSync(
    join(compiledDir, "slots.json"),
    JSON.stringify({ version, slots }, null, 2) + "\n",
  );

  writeFileSync(join(REPO, "src", "brain", "slots.gen.ts"), renderSlotsTs(slots, version));
  writeFileSync(join(REPO, "src", "client.gen.ts"), renderClientTs(cfg, persona, version));

  console.log(
    `[${clientId}] KB compiled → kb/compiled/kb.md (${approxTokens} tok, ${slots.length} slots) [${version}]`,
  );

  if (approxTokens > TOKEN_LIMIT) {
    console.error(
      `FAIL: KB ~${approxTokens} tokens exceeds limit ${TOKEN_LIMIT}. Trim content.`,
    );
    process.exit(1);
  }

  if (cfg.features?.safety && !cfg.safety) {
    console.error(`FAIL: features.safety está activo pero falta el bloque 'safety' en client.mjs.`);
    process.exit(1);
  }
  if (cfg.features?.booking && slots.length === 0) {
    console.warn(
      `WARN: features.booking está activo pero no hay slots — book_trial rechazará todo.`,
    );
  }
}

/** Generic KB: a one-line header + the client's intake.md verbatim. */
function genericKb(intake, cfg) {
  const body = [
    `# ${cfg.businessName} — Knowledge Base`,
    "",
    intake.trim(),
    "",
  ].join("\n");
  return { body, slots: cfg.slots ?? [], sources: "intake.md" };
}

function renderSlotsTs(slots, version) {
  const rows = slots
    .map(
      (s) =>
        `  { weekday: ${s.weekday}, time: ${JSON.stringify(s.time)}, discipline: ${JSON.stringify(s.discipline)}, audience: ${JSON.stringify(s.audience)}${s.trial === false ? ", trial: false" : ""}${s.pp ? ", pp: true" : ""}${s.group ? `, group: ${JSON.stringify(s.group)}` : ""}${s.months ? `, months: [${s.months[0]}, ${s.months[1]}]` : ""}${s.name ? `, name: ${JSON.stringify(s.name)}` : ""} },`,
    )
    .join("\n");
  return (
    `// GENERATED by tools/compile-kb.mjs — do not edit. version: ${version}\n` +
    `// Valid booking slots flattened from the client schedule. weekday: 0=Mon … 6=Sun.\n` +
    `export interface Slot {\n` +
    `  weekday: number;\n` +
    `  time: string; // "HH:mm" 24h, America/Mexico_City\n` +
    `  discipline: string; // service key (see src/client.gen.ts services)\n` +
    `  audience: "adult" | "kid";\n` +
    `  /** false = never book a trial here (e.g. sparring). Absent = bookable. */\n` +
    `  trial?: boolean;\n` +
    `  /** true = parent-participation class (baby/mini): bookable for either\n` +
    `   *  audience, but never PROPOSED to a generic lead (see next-slot.ts). */\n` +
    `  pp?: boolean;\n` +
    `  /** Age group the class is for: adult | kids (6–12) | teens (13–17) |\n` +
    `   *  mini (Mini Muay Thai, 3–5) | baby (Baby Fight Club, 12–36 m). */\n` +
    `  group?: "adult" | "kids" | "teens" | "mini" | "baby";\n` +
    `  /** Age window [min, max) in MONTHS the row is for, when the group splits\n` +
    `   *  by age (Baby Fight Club: Nivel 0 = [6, 12), regular = [12, 36)). */\n` +
    `  months?: [number, number];\n` +
    `  /** Client-facing class name when it differs from the program's (e.g. a\n` +
    `   *  renamed course booked under \`jiu\`). Never offered as \`discipline\`. */\n` +
    `  name?: string;\n` +
    `}\n\n` +
    `export const SLOTS: readonly Slot[] = [\n${rows}\n];\n`
  );
}

/**
 * Preferred trial blocks (soonest-first tie-breaker). Malformed rows are
 * DROPPED rather than emitted: a bad block would silently skew every offer.
 * dow 0=Mon … 6=Sun; from/to inclusive "HH:mm" starts.
 */
function preferredBlocks(rows) {
  if (!Array.isArray(rows)) return [];
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  return rows
    .filter(
      (b) =>
        b &&
        Number.isInteger(b.dow) &&
        b.dow >= 0 &&
        b.dow <= 6 &&
        hhmm.test(String(b.from)) &&
        hhmm.test(String(b.to)) &&
        String(b.from) <= String(b.to),
    )
    .map((b) => ({ dow: Number(b.dow), from: String(b.from), to: String(b.to) }));
}

/**
 * The already-committed kb.md, when it is MATERIALLY bigger than what this
 * (degraded) build produced — i.e. the build lost sources rather than the
 * content genuinely shrinking. 5% of slack keeps an ordinary intake.md trim
 * from tripping it. Returns { version, chars } of the file to keep, else null.
 */
function previousKbIfLarger(kbPath, body) {
  if (!existsSync(kbPath)) return null;
  const prev = readFileSync(kbPath, "utf8");
  const version = /version:\s*(\S+)/.exec(prev)?.[1] ?? null;
  const chars = Number(/chars\s+(\d+)/.exec(prev)?.[1] ?? 0);
  if (!version || !chars) return null; // unreadable header → let the build win
  return chars > body.length * 1.05 ? { version, chars } : null;
}

/**
 * Dashboard "📹 Videos" clips: keep rows with a slug id, a label and an https
 * url; drop the rest (and duplicate ids) so a typo can't ship a dead button.
 */
function savedVideos(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const v of list) {
    const id = String(v?.id ?? "").trim();
    const label = String(v?.label ?? "").trim();
    const url = String(v?.url ?? "").trim();
    if (!/^[a-z0-9_-]{1,40}$/.test(id) || !label || !/^https:\/\//.test(url) || seen.has(id)) {
      console.warn(`[compile-kb] savedVideos: skipped invalid row ${JSON.stringify(v)}`);
      continue;
    }
    seen.add(id);
    const caption = String(v?.caption ?? "").trim();
    out.push({ id, label, url, ...(caption ? { caption } : {}) });
  }
  return out;
}

/**
 * The automatic "cómo llegar" clip: must name a valid savedVideos row and carry
 * a Spanish caption, else it is dropped (nothing is sent) with a warning.
 */
function directionsVideo(cfg, videos) {
  if (!cfg) return null;
  const videoId = String(cfg.videoId ?? "").trim();
  const captionEs = String(cfg.captionEs ?? "").trim();
  const captionEn = String(cfg.captionEn ?? "").trim();
  if (!savedVideos(videos).some((v) => v.id === videoId) || !captionEs || captionEs.length > 1024 || captionEn.length > 1024) {
    console.warn(`[compile-kb] directionsVideo: dropped invalid config ${JSON.stringify(cfg)}`);
    return null;
  }
  const templateEs = String(cfg.templateEs ?? "").trim();
  const templateEn = String(cfg.templateEn ?? "").trim();
  return {
    videoId,
    captionEs,
    ...(captionEn ? { captionEn } : {}),
    ...(templateEs ? { templateEs } : {}),
    ...(templateEn ? { templateEn } : {}),
  };
}

// Extended drip by engagement (src/cron/nudge-policy.ts). A typo here would
// silently change who gets paid templates, so an unknown step FAILS the build.
const NUDGE_STEPS = ["d2", "d3", "d4", "d5", "d7"];
function nudgePolicy(p) {
  const list = (key) => {
    const raw = p?.[key];
    if (!Array.isArray(raw)) {
      console.error(`FAIL: nudgePolicy.${key} debe ser una lista de pasos (${NUDGE_STEPS.join(", ")}).`);
      process.exit(1);
    }
    const out = [];
    for (const s of raw) {
      const step = String(s).trim().toLowerCase().replace(/^nudge_/, "");
      if (!NUDGE_STEPS.includes(step)) {
        console.error(`FAIL: nudgePolicy.${key}: paso desconocido ${JSON.stringify(s)} (válidos: ${NUDGE_STEPS.join(", ")}).`);
        process.exit(1);
      }
      if (!out.includes(step)) out.push(step);
    }
    out.sort((a, b) => NUDGE_STEPS.indexOf(a) - NUDGE_STEPS.indexOf(b));
    if (out.length > 0 && out[out.length - 1] !== "d7") {
      console.warn(`WARN: nudgePolicy.${key} no termina en d7 — el último mensaje no será la despedida.`);
    }
    return out;
  };
  const days = Number(p?.silentFreshDays ?? 7);
  // Hard per-lead ceiling on unsolicited sends (src/cron/send-ceiling.ts). A
  // typo must not silently lift it, so a non-positive-integer value FAILS.
  let ceiling;
  if (p?.ceiling != null) {
    const perDay = Number(p.ceiling.perDay);
    const per7Days = Number(p.ceiling.per7Days);
    if (!Number.isInteger(perDay) || perDay < 1 || !Number.isInteger(per7Days) || per7Days < perDay) {
      console.error(`FAIL: nudgePolicy.ceiling necesita perDay ≥ 1 y per7Days ≥ perDay (enteros).`);
      process.exit(1);
    }
    ceiling = { perDay, per7Days };
    if (p.ceiling.firstDay != null) {
      const firstDay = Number(p.ceiling.firstDay);
      if (!Number.isInteger(firstDay) || firstDay < perDay || firstDay > per7Days) {
        console.error(`FAIL: nudgePolicy.ceiling.firstDay debe ser un entero entre perDay y per7Days.`);
        process.exit(1);
      }
      ceiling.firstDay = firstDay;
    }
  }
  return {
    engaged: list("engaged"),
    silent: list("silent"),
    silentFreshFull: p?.silentFreshFull === true,
    silentFreshDays: Number.isFinite(days) && days > 0 ? days : 7,
    ...(ceiling ? { ceiling } : {}),
  };
}

// A/B tests (src/services/price-experiment.ts). A malformed test would silently
// put everyone in one arm (or none), so bad dates / an empty salt FAIL the build.
function experiments(e) {
  const out = {};
  const p = e?.priceFirstAsk;
  if (p) {
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    const start = String(p.start ?? "");
    const end = String(p.end ?? "");
    const salt = String(p.salt ?? "").trim();
    if (!ymd.test(start) || !ymd.test(end) || start >= end || !salt) {
      console.error(
        `FAIL: experiments.priceFirstAsk necesita start < end (YYYY-MM-DD, CDMX) y un salt no vacío.`,
      );
      process.exit(1);
    }
    out.priceFirstAsk = { enabled: p.enabled === true, start, end, salt };
  }
  return out;
}

// Approval-timeout policy (src/services/slack-timeouts.ts). A typo here would
// silently send drafts at the wrong time, so bad values FAIL the build.
function approvals(a) {
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
  const num = (key, def, min, max) => {
    const raw = a?.[key] ?? def;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) {
      console.error(`FAIL: approvals.${key} debe ser un número entre ${min} y ${max} (es ${JSON.stringify(raw)}).`);
      process.exit(1);
    }
    return n;
  };
  const start = String(a?.sendWindow?.start ?? "08:00");
  const end = String(a?.sendWindow?.end ?? "21:30");
  if (!hhmm.test(start) || !hhmm.test(end) || start >= end) {
    console.error(`FAIL: approvals.sendWindow necesita start < end en formato HH:MM (CDMX).`);
    process.exit(1);
  }
  const out = {
    autoSendAfterMin: num("autoSendAfterMin", 15, 1, 720),
    taskAutoSendAfterMin: num("taskAutoSendAfterMin", 60, 1, 720),
    minSureness: num("minSureness", 25, 0, 100),
    sendWindow: { start, end },
    staleCheckAfterMin: num("staleCheckAfterMin", 20, 1, 720),
    expireAfterHours: num("expireAfterHours", 12, 1, 24),
  };
  if (a?.overnightMinSureness != null) {
    out.overnightMinSureness = num("overnightMinSureness", 75, 0, 100);
    if (out.overnightMinSureness < out.minSureness) {
      console.error(`FAIL: approvals.overnightMinSureness no puede ser menor que minSureness.`);
      process.exit(1);
    }
  }
  if (out.expireAfterHours * 60 <= out.autoSendAfterMin) {
    console.error(`FAIL: approvals.expireAfterHours debe ser mayor que autoSendAfterMin.`);
    process.exit(1);
  }
  return out;
}

function renderClientTs(cfg, persona, version) {
  // Persona rides in from persona.md; everything else from client.mjs. The
  // object is emitted as literal TS so the worker bundles it with zero I/O.
  const obj = {
    clientId: cfg.clientId,
    businessName: cfg.businessName,
    shortName: cfg.shortName,
    ownerName: cfg.ownerName,
    address: cfg.address ?? "",
    links: {
      booking: cfg.links?.booking ?? "",
      bookingKids: cfg.links?.bookingKids ?? cfg.links?.booking ?? "",
      schedule: cfg.links?.schedule ?? cfg.links?.booking ?? "",
      // Enrolment welcome ({link} / {group}); optional, the sender falls back.
      ...(cfg.links?.welcome ? { welcome: cfg.links.welcome } : {}),
      ...(cfg.links?.enrol ? { enrol: cfg.links.enrol } : {}),
      ...(cfg.links?.group ? { group: cfg.links.group } : {}),
    },
    services: cfg.services ?? [],
    closedDates: Array.isArray(cfg.closedDates)
      ? cfg.closedDates
          .filter((c) => c && /^\d{4}-\d{2}-\d{2}$/.test(String(c.date)))
          .map((c) => ({
            date: String(c.date),
            ...(c.reason ? { reason: String(c.reason) } : {}),
            // Non-default modes: "tbd", "special" (+ its slots/note); anything
            // else = "closed".
            ...(c.mode === "tbd" ? { mode: "tbd" } : {}),
            ...(c.mode === "special"
              ? {
                  mode: "special",
                  slots: (Array.isArray(c.slots) ? c.slots : [])
                    .filter((s) => s && /^\d{2}:\d{2}$/.test(String(s.time)) && s.discipline)
                    .map((s) => ({
                      time: String(s.time),
                      discipline: String(s.discipline),
                      ...(s.label ? { label: String(s.label) } : {}),
                      ...(["kids", "teens", "mini", "baby"].includes(s.group) ? { group: s.group } : {}),
                    })),
                  ...(c.note ? { note: String(c.note) } : {}),
                }
              : {}),
          }))
      : [],
    booking: { preferredBlocks: preferredBlocks(cfg.booking?.preferredBlocks) },
    persona,
    features: {
      booking: !!cfg.features?.booking,
      nudges: !!cfg.features?.nudges,
      nudgeDay7: !!cfg.features?.nudgeDay7,
      airtableSync: !!cfg.features?.airtableSync,
      safety: !!cfg.features?.safety,
      marketingMetrics: !!cfg.features?.marketingMetrics,
      metaCapi: !!cfg.features?.metaCapi,
      metaAudiences: !!cfg.features?.metaAudiences,
      autoConfirmBookings: !!cfg.features?.autoConfirmBookings,
      aiFollowups: !!cfg.features?.aiFollowups,
      trialQr: !!cfg.features?.trialQr,
    },
    ...(cfg.safety ? { safety: cfg.safety } : {}),
    ...(cfg.airtableLeads ? { airtableLeads: cfg.airtableLeads } : {}),
    ...(cfg.airtableMetrics ? { airtableMetrics: cfg.airtableMetrics } : {}),
    ...(cfg.gifts ? { gifts: cfg.gifts } : {}),
    ...(cfg.whatsappPricing ? { whatsappPricing: cfg.whatsappPricing } : {}),
    ...(cfg.dropIn ? { dropIn: cfg.dropIn } : {}),
    ...(Array.isArray(cfg.courses) && cfg.courses.length ? { courses: cfg.courses } : {}),
    ...(Array.isArray(cfg.events) && cfg.events.length ? { events: cfg.events } : {}),
    ...(cfg.metaAudiences ? { metaAudiences: cfg.metaAudiences } : {}),
    savedVideos: savedVideos(cfg.savedVideos),
    ...(directionsVideo(cfg.directionsVideo, cfg.savedVideos)
      ? { directionsVideo: directionsVideo(cfg.directionsVideo, cfg.savedVideos) }
      : {}),
    ...(cfg.nudgePolicy ? { nudgePolicy: nudgePolicy(cfg.nudgePolicy) } : {}),
    ...(cfg.experiments ? { experiments: experiments(cfg.experiments) } : {}),
    ...(cfg.approvals ? { approvals: approvals(cfg.approvals) } : {}),
    copy: cfg.copy,
  };
  return (
    `// GENERATED by tools/compile-kb.mjs — do not edit.\n` +
    `// client: ${cfg.clientId} · version: ${version}\n` +
    `// Source: clients/${cfg.clientId}/client.mjs + persona.md\n` +
    `import type { ClientConfig } from "./client-config.js";\n\n` +
    `export const CLIENT: ClientConfig = ${JSON.stringify(obj, null, 2)};\n`
  );
}

main().catch((err) => {
  console.error("compile-kb failed:", err);
  process.exit(1);
});
