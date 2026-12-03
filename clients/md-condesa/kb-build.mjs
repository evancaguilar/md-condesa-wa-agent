// MD Condesa — custom KB builder (client-specific, zero deps).
//
// Mirrors the ethos of the site's tools/build.js: reads the canonical site
// sources (schedule + NAP + content pages) plus this client's intake.md and
// returns a tight bilingual markdown KB body + the flattened booking slots.
//
// Invoked by tools/compile-kb.mjs when this file exists in the client folder:
//   buildKb({ intake, cfg }) → { body, slots, sources }
//
// Fuentes:
//   - ../md-condesa-site/js/schedule-data.js   (browser IIFE → window shim)
//   - ../md-condesa-site/content/site.js        (CommonJS NAP)
//   - ../md-condesa-site/content/pages/*.js      (disciplinas + FAQs)
//   - ../md-condesa-site/content/en-hub.js       (hub EN)
//   - ../md-condesa-site/content/founder.js      (confianza / linaje)
//   - clients/md-condesa/intake.md               (precios, VERBATIM)

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
const SITE_ORIGIN = "https://mdcondesa.com";

// ---- where the site checkout lives --------------------------------------
//
// THE TRAP (2026-09-21): only `js/schedule-data.js` and `content/site.js` are
// served in raw form by the live site. `content/pages/*`, `en-hub.js` and
// `founder.js` are compiled into HTML, so they can ONLY come from a local
// checkout — and loadContent() below simply returned nothing when it was
// missing. The build printed no error and produced a KB roughly 2 300 tokens
// short (~8 000 instead of ~10 340): no disciplines, no FAQs, no founder.
//
// The default path is the sibling checkout, which does not exist inside a git
// WORKTREE (`<repo>/.claude/worktrees/<id>/../md-condesa-site`), so every
// worktree build silently shipped the truncated KB. Hence MD_SITE_DIR and the
// hard failure in buildKb.

/** Absolute path of the md-condesa-site checkout this build should read. */
function resolveSiteDir() {
  const override = (process.env.MD_SITE_DIR || "").trim();
  if (override) return isAbsolute(override) ? override : join(REPO, override);
  return join(REPO, "..", "md-condesa-site");
}

const SITE_LOCAL = resolveSiteDir();

/** The checkout is usable only if the LOCAL-ONLY content actually sits there. */
function siteCheckoutPresent() {
  return existsSync(join(SITE_LOCAL, "content", "pages"));
}

/**
 * Whether a KB built without the checkout may still be produced. Only two
 * things grant it: an explicit opt-in, or CI — Cloudflare Workers Builds runs
 * `npm run build` (docs/phase0-checklist.md §5) and does NOT check out the
 * site repo, so failing there would break push-to-deploy. CI is kept working
 * and the degraded output is caught downstream instead: compile-kb.mjs refuses
 * to let a degraded build overwrite a larger, already-committed kb.md.
 */
function remoteAllowed() {
  if (process.env.KB_ALLOW_REMOTE === "1") return true;
  return Boolean(
    process.env.WORKERS_CI ||
      process.env.CI ||
      process.env.CF_PAGES ||
      process.env.GITHUB_ACTIONS,
  );
}

/** The error a local build gets instead of a silently truncated KB. */
function missingSiteError() {
  return new Error(
    [
      `No encuentro el repo del sitio en:`,
      `  ${SITE_LOCAL}`,
      ``,
      `Sin él, content/pages/*, en-hub.js y founder.js NO se pueden leer (el`,
      `sitio no sirve esos .js en crudo) y el KB saldría TRUNCADO —`,
      `~8 000 tokens en lugar de ~10 340, sin disciplinas, FAQs ni fundador.`,
      `Antes esto no fallaba: por eso ahora sí.`,
      ``,
      `Elige una:`,
      `  MD_SITE_DIR=/ruta/a/md-condesa-site npm run build`,
      `  ln -s ~/md-condesa-site <carpeta-padre-de-este-repo>/md-condesa-site`,
      `  KB_ALLOW_REMOTE=1 npm run build      (acepta el KB truncado a propósito)`,
    ].join("\n"),
  );
}

// ---- source loaders (local checkout first, else fetch) -------------------

/** Fetch text from the live site (build-time only; Node v24 has global fetch). */
async function fetchText(pathname) {
  const res = await fetch(SITE_ORIGIN + pathname);
  if (!res.ok) throw new Error(`fetch ${pathname} → HTTP ${res.status}`);
  return await res.text();
}

/** Load a source file's raw text, preferring the local sibling checkout. */
async function loadSource(relPath, urlPath) {
  const local = join(SITE_LOCAL, relPath);
  if (existsSync(local)) return readFileSync(local, "utf8");
  return await fetchText(urlPath);
}

/** Evaluate the schedule IIFE with a window shim and return {MD_SCHEDULE, I18N}. */
function evalSchedule(code) {
  const win = {};
  // The file is an IIFE assigning window.MD_SCHEDULE / _I18N / _TIME.
  new Function("window", code)(win);
  if (!win.MD_SCHEDULE || !win.MD_SCHEDULE_I18N) {
    throw new Error("schedule-data.js did not populate window.MD_SCHEDULE*");
  }
  return { schedule: win.MD_SCHEDULE, i18n: win.MD_SCHEDULE_I18N };
}

/** Evaluate a CommonJS module's source and return its module.exports. */
function evalCjs(code, dir = null) {
  const mod = { exports: {} };
  // Site pages may `require("../pricing")` (precios.js, 2026-11-11): resolve
  // RELATIVE paths against the file's own folder, nothing else.
  const req = (spec) => {
    if (!dir || !/^\.\.?\//.test(spec)) throw new Error(`kb-build: require("${spec}") no soportado`);
    const base = join(dir, spec);
    const file = [base, `${base}.js`, join(base, "index.js")].find((f) => existsSync(f) && !f.endsWith("/"));
    if (!file || !/\.js$/.test(file)) throw new Error(`kb-build: no encuentro ${spec} desde ${dir}`);
    return evalCjs(readFileSync(file, "utf8"), dirname(file));
  };
  new Function("module", "exports", "require", code)(mod, mod.exports, req);
  return mod.exports;
}

// ---- schedule rendering --------------------------------------------------

/** "7:00 AM" from a 24h hour, honoring an explicit slot.t label. */
function fmtTime(slot) {
  if (slot.t) return slot.t;
  const h = slot.h;
  const ampm = h < 12 ? "AM" : "PM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:00 ${ampm}`;
}

/** "HH:mm" (24h) from a slot — used for the machine-readable slots. Minutes
 *  come from the display time (e.g. "3:15 PM"), NOT just the hour int — Mini
 *  Muay Thai runs at :15 and flattening it to :00 made validateSlot reject
 *  the real slot (and accept a nonexistent one). */
function hhmm(slot) {
  const m = /:(\d{2})/.exec(slot.t || "");
  return String(slot.h).padStart(2, "0") + ":" + (m ? m[1] : "00");
}

/** Human label for one class within a slot, in the given language. */
function classLabel(cls, i18n, lang) {
  if (cls.rename) return cls.rename[lang];
  const t = i18n[lang];
  let name = t.progName[cls.n] || cls.n;
  const bits = [];
  if (cls.n === "jiu" && cls.v) bits.push(cls.v === "gi" ? t.gi : t.nogi);
  if (cls.a) bits.push(t.aud[cls.a] || cls.a);
  if (cls.l) bits.push(cls.l);
  if (cls.s) bits.push(t.sparring);
  return bits.length ? `${name} (${bits.join(", ")})` : name;
}

/**
 * Classes the site grid still lists under an old program, renamed by the owner.
 * The site's schedule-data.js is the source of truth for hours, but a rename
 * there lags (or the site keeps the old program key for styling), and one
 * contrary rule line in intake.md loses to three schedule tables that all say
 * the old name — the brain kept offering "sábado 12 pm (Jiu-Jitsu)" a day
 * after the change (2026-10-10). So the rename is applied HERE, to every
 * rendered view and to the generated slot (`name`), while the booking key
 * (`n`) stays what book_trial / Airtable expect.
 *
 * Matches an adult class (no `a:`) by day, "HH:mm" and program.
 */
const RENAMED_CLASSES = [
  // Owner, 2026-10-09: sábado 12 pm ya no es Jiu-Jitsu Gi. Se agenda como `jiu`
  // (src/cron/seed-campaigns.ts, BLINDAJE_8) — es la fila del grid donde se da.
  {
    day: "sab",
    time: "12:00",
    n: "jiu",
    es: "Blindaje 8 (Defensa Personal)",
    en: "Blindaje 8 (Self-Defense)",
    short: "Blindaje 8",
  },
];

/** A copy of the schedule with RENAMED_CLASSES tagged (`cls.rename`). Pure. */
function applyRenames(schedule) {
  const days = {};
  for (const day of schedule.order) {
    days[day] = (schedule.days[day] || []).map((slot) => ({
      ...slot,
      c: slot.c.map((cls) => {
        const r = RENAMED_CLASSES.find(
          (x) => x.day === day && x.time === hhmm(slot) && x.n === cls.n && !cls.a,
        );
        return r ? { ...cls, rename: r } : cls;
      }),
    }));
  }
  return { ...schedule, days };
}

/**
 * Render the schedule TWICE: grouped by discipline (what leads ask — "when is
 * Muay Thai?") and by day. Compact one-liners keep the KB tight.
 */
function renderSchedule(schedule, i18n, lang) {
  const t = i18n[lang];
  const order = schedule.order;
  const days = schedule.days;

  // --- by discipline ---
  // program → day → [time labels]
  const byProg = {};
  // Renamed classes (RENAMED_CLASSES) are listed under their own name, never
  // under the program they borrow their booking key from.
  const renamed = new Map(); // display name → [`Sáb 12:00 PM`, …]
  for (const day of order) {
    for (const slot of days[day] || []) {
      for (const cls of slot.c) {
        if (cls.rename) {
          const name = cls.rename[lang];
          if (!renamed.has(name)) renamed.set(name, []);
          renamed.get(name).push(`${t.dayShort[day]} ${fmtTime(slot)}`);
          continue;
        }
        (byProg[cls.n] ||= {});
        (byProg[cls.n][day] ||= []).push({ time: fmtTime(slot), cls });
      }
    }
  }

  const progLines = [];
  // Stable, lead-relevant program order.
  const progOrder = ["jiu", "muay", "mma", "box", "baby"];
  for (const p of progOrder) {
    if (!byProg[p]) continue;
    const dayParts = [];
    for (const day of order) {
      const entries = byProg[p][day];
      if (!entries) continue;
      // Collapse to "Lun 7 AM, 8 AM, 6 PM (Kids)" — dedupe identical time labels,
      // append audience/variant hints only when non-adult/non-plain.
      const labels = entries.map((e) => {
        const extra = classExtra(e.cls, i18n, lang);
        return extra ? `${e.time} ${extra}` : e.time;
      });
      dayParts.push(`${t.dayShort[day]} ${labels.join(", ")}`);
    }
    progLines.push(`- **${t.progName[p]}**: ${dayParts.join(" · ")}`);
  }
  for (const [name, when] of renamed) progLines.push(`- **${name}**: ${when.join(" · ")}`);

  // --- by day ---
  const dayLines = [];
  for (const day of order) {
    const slots = days[day] || [];
    if (!slots.length) {
      dayLines.push(`- **${t.dayFull[day]}**: ${t.closed}`);
      continue;
    }
    const parts = slots.map((slot) => {
      const classes = slot.c.map((c) => classLabel(c, i18n, lang)).join(" / ");
      return `${fmtTime(slot)} ${classes}`;
    });
    dayLines.push(`- **${t.dayFull[day]}**: ${parts.join("; ")}`);
  }

  return { progLines, dayLines, sparNote: t.sparNote };
}

/** Parenthetical variant/audience hint for the by-discipline view (or ""). */
function classExtra(cls, i18n, lang) {
  const t = i18n[lang];
  const bits = [];
  if (cls.n === "jiu" && cls.v) bits.push(cls.v === "gi" ? t.gi : t.nogi);
  if (cls.a) bits.push(t.aud[cls.a] || cls.a);
  if (cls.l) bits.push(cls.l);
  if (cls.s) bits.push(t.sparring);
  return bits.length ? `(${bits.join(", ")})` : "";
}

// ---- slots (machine-readable, for validateSlot) --------------------------

// The model resolves relative dates to a weekday; the executor maps that
// weekday to schedule days via this order-index. 0 = Monday … 6 = Sunday.
const WEEKDAY_KEYS = ["lun", "mar", "mie", "jue", "vie", "sab", "dom"];

/** Audience of a class: 'kid' for kids/teens/mini, else 'adult'. */
function audienceOf(cls) {
  return cls.a ? "kid" : "adult";
}

/** Age group the class is for (slots.gen.ts `group`): the site's `a:` tag
 *  (kids 6–12 | teens 13–17 | mini 3–5), baby for Baby Fight Club, else adult. */
function groupOf(cls) {
  if (cls.n === "baby") return "baby";
  if (cls.a === "kids" || cls.a === "teens" || cls.a === "mini") return cls.a;
  return cls.a ? "kids" : "adult";
}

/** Classes where a parent trains alongside the child: the model's `audience`
 *  tag is unpredictable, so emit the slot under BOTH audiences.
 *  baby = no `a:` tag at all; mini = a:'mini' (Mini Muay Thai, 3-5 años). */
function parentParticipates(cls) {
  return cls.n === "baby" || (cls.n === "muay" && cls.a === "mini");
}

/**
 * Flatten the schedule into valid booking slots. One entry per
 * (weekday, time, discipline, audience). Discipline is the compact program key
 * (jiu/muay/mma/box/baby) so validateSlot can match the model's tool input.
 *
 * Two internal markers ride along:
 *   - `trial: false` → the class exists but never takes a trial booking.
 *     Carried through to the generated slots so validateSlot can say WHY
 *     instead of "no such class". POLICY CHANGE (owner, 2026-08-25): the Muay
 *     Thai sparring hours (`s: true` on the site — jue 6/7 pm, sáb 11 am) are
 *     bookable again; the professor pulls first-timers aside for a mini-lesson
 *     while the group spars. So NO slot sets this flag today — the mechanism
 *     stays wired end to end (here → renderSlotsTs → validateSlot) for the next
 *     class that needs it.
 *     UPDATE (owner, 2026-10-03, new poster): two sparring sessions do NOT
 *     take trials — sáb 11 am Muay Thai sparring and mié 8 pm MMA sparring
 *     (NO_TRIAL_SPARRING). The other sparring hours (mié 7 am, jue 6/7 pm
 *     Muay Thai) still do.
 *   - `dual: true`   → parent-participation class; expandDualAudience() below
 *     mirrors it into the other audience. Stripped before emission.
 */
/** `${weekdayIdx}|${HH:mm}|${program}` of sparring sessions closed to trials. */
const NO_TRIAL_SPARRING = new Set(["5|11:00|muay", "2|20:00|mma"]);

function buildSlots(schedule) {
  const byKey = new Map();
  for (const day of schedule.order) {
    const idx = WEEKDAY_KEYS.indexOf(day);
    for (const slot of schedule.days[day] || []) {
      for (const cls of slot.c) {
        const time = hhmm(slot);
        const audience = audienceOf(cls);
        // The age group is part of the key: Kids and Teens share hours (L–J
        // 5 pm Jiu-Jitsu is both on the site) and must each get their own row,
        // or Teens silently lose the class (2026-10-21).
        const key = `${idx}|${time}|${cls.n}|${audience}|${groupOf(cls)}`;
        const prev = byKey.get(key);
        if (prev) {
          // Same (day, time, program, audience) twice: read it the permissive
          // way — any class at that hour makes the slot bookable.
          delete prev.trial;
          if (parentParticipates(cls)) prev.dual = true;
          continue;
        }
        const out = {
          weekday: idx, // 0=Mon … 6=Sun
          time, // "HH:mm" 24h CDMX
          discipline: cls.n, // jiu|muay|mma|box|baby
          audience, // 'adult'|'kid'
          group: groupOf(cls), // adult|kids|teens|mini|baby
        };
        if (cls.rename) out.name = cls.rename.short;
        // Sparring hours take trials (owner, 2026-08-25 — see the header
        // note) EXCEPT the two in NO_TRIAL_SPARRING (owner, 2026-10-03).
        if (cls.s && NO_TRIAL_SPARRING.has(`${idx}|${time}|${cls.n}`)) out.trial = false;
        if (parentParticipates(cls)) out.dual = true;
        byKey.set(key, out);
        // MMA Striking (lun–vie 9 am) is, for all practical purposes, a Muay
        // Thai class with MMA elements mixed in (owner, 2026-10-03): a lead
        // who asks for Muay Thai books it as `muay`, one who asks for MMA as
        // `mma` — so the hour must validate under BOTH disciplines.
        if (cls.n === "mma" && cls.l === "Striking" && !cls.a) {
          const mk = `${idx}|${time}|muay|${audience}`;
          if (!byKey.has(mk)) byKey.set(mk, { weekday: idx, time, discipline: "muay", audience, group: "adult" });
        }
      }
    }
  }
  return [...byKey.values()];
}

/**
 * Baby Fight Club: the site schedule only lists the MEMBER classes (mié 12:00,
 * sáb 15:00) and intake.md forbids booking trials there ("NUNCA agendes una
 * prueba ahí"). The bookable TRIAL slots — mié 13:00 y sáb 2:15 pm — don't appear
 * on the site at all, so flattening the site schedule made validateSlot reject
 * every legitimate baby booking (seen live 2026-08-18: leads told "ya quedó
 * agendado" with no Airtable record). Swap member slots for trial slots here.
 * The both-audiences half of that fix now lives in expandDualAudience(): baby
 * carries `dual` because parents train too, so the mirrored 'kid' entry is
 * generated there instead of being hand-written twice.
 */
function withBabyTrialSlots(slots) {
  // `months` = [min, max) age window the row is for: the brain / book_trial
  // reject a baby outside it (age-band.ts slotFitsAge). Nivel 0 (6–11 months)
  // is Friday 12 pm from 2026-10-23 (Evan); 12–36 months keep Wed / Sat.
  const babyTrials = [
    { weekday: 2, time: "13:00", months: [12, 36] }, // miércoles 1 pm (cambió de 11 am el 2026-09-18)
    { weekday: 4, time: "12:00", months: [6, 12] }, // viernes 12 pm — Nivel 0 (desde 2026-10-23)
    { weekday: 5, time: "14:15", months: [12, 36] }, // sábado 2:15 pm (era 2 pm hasta el 2026-12-03)
  ];
  const out = slots.filter((s) => s.discipline !== "baby");
  for (const t of babyTrials) {
    // 'adult' matches the site's audience tag for baby (no `a:` field);
    // `dual` mirrors it to 'kid' below.
    out.push({
      weekday: t.weekday,
      time: t.time,
      discipline: "baby",
      audience: "adult",
      group: "baby",
      months: t.months,
      dual: true,
    });
  }
  return out;
}

/**
 * Mirror every parent-participation slot into the opposite audience and strip
 * the internal `dual` marker. Baby Fight Club and Mini Muay Thai are booked by
 * a parent FOR a toddler and trained by both, so the model labels them 'adult'
 * about as often as 'kid' — a single-audience entry is a trap that rejects a
 * perfectly real booking (the 2026-08-18 baby incident above). Existing entries
 * win: the mirror never overwrites a slot the schedule already declared.
 */
function expandDualAudience(slots) {
  const keyOf = (s) => `${s.weekday}|${s.time}|${s.discipline}|${s.audience}`;
  // `dual` is build-internal; what ships is `pp: true` (parent participation)
  // on BOTH sides of the mirror. validateSlot accepts pp slots for either
  // audience, but nextTrialSlot must never PROPOSE one to a generic lead —
  // that is how adults got nudged with "Baby Fight Club hoy 11:00 am"
  // (2026-08-26 incident).
  const strip = ({ dual, ...rest }) => (dual ? { ...rest, pp: true } : rest);
  const seen = new Set(slots.map(keyOf));
  const out = slots.map(strip);
  for (const s of slots) {
    if (!s.dual) continue;
    const mirrored = { ...strip(s), audience: s.audience === "kid" ? "adult" : "kid" };
    const key = keyOf(mirrored);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mirrored);
  }
  return out;
}

// ---- content curation (distilled, not dumped) ----------------------------

const stripHtml = (s) => (s || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

/**
 * Distill discipline blurbs + a few FAQs. We keep the lead (one sentence) and
 * up to `faqMax` FAQs per page, ES + EN, to stay tight.
 */
function curatePages(pages) {
  const blurbEs = [];
  const blurbEn = [];
  const faqEs = [];
  const faqEn = [];
  const faqMax = 1; // one distilled FAQ per discipline keeps the KB tight

  // Only the disciplines a lead asks about; skip drop-in (folded into policies).
  const order = [
    "jiu-jitsu",
    "muay-thai",
    "mma",
    "box",
    "defensa-personal",
    "defensa-personal-mujeres",
    "clases-para-ninos",
    "baby-fight-club",
  ];
  const byslug = new Map(pages.map((p) => [p.slug, p]));
  // Drop-in FAQs never reach the KB: the site quotes the visitor rate, and the
  // bot must not (intake.md: "el drop-in NO se cotiza por chat — escala").
  const notDropIn = (f) => !/drop[- ]?in|de visita|visitante/i.test(`${f.q} ${f.a}`);

  for (const slug of order) {
    const p = byslug.get(slug);
    if (!p) continue;
    if (p.es) {
      blurbEs.push(`- **${stripHtml(p.es.h1 || p.es.serviceName)}**: ${stripHtml(p.es.lead)}`);
      for (const f of (p.es.faqs || []).filter(notDropIn).slice(0, faqMax)) {
        faqEs.push(`- **${stripHtml(f.q)}** ${stripHtml(f.a)}`);
      }
    }
    if (p.en) {
      blurbEn.push(`- **${stripHtml(p.en.h1 || p.en.serviceName)}**: ${stripHtml(p.en.lead)}`);
      for (const f of (p.en.faqs || []).filter(notDropIn).slice(0, faqMax)) {
        faqEn.push(`- **${stripHtml(f.q)}** ${stripHtml(f.a)}`);
      }
    }
  }
  return { blurbEs, blurbEn, faqEs, faqEn };
}

/** One-paragraph founder/trust distillation (ES + EN). */
function curateFounder(f) {
  const es = f.es
    ? `${stripHtml(f.es.lead)} ${stripHtml(f.es.pullQuote || "")}`.trim()
    : "";
  const en = f.en
    ? `${stripHtml(f.en.lead)} ${stripHtml(f.en.pullQuote || "")}`.trim()
    : "";
  return { es, en };
}

/** Load content pages/en-hub/founder from the local sibling (best effort). */
function loadContent() {
  const pagesDir = join(SITE_LOCAL, "content", "pages");
  const pages = [];
  if (existsSync(pagesDir)) {
    for (const f of readdirSync(pagesDir).filter((n) => n.endsWith(".js")).sort()) {
      pages.push(evalCjs(readFileSync(join(pagesDir, f), "utf8"), pagesDir));
    }
  }
  const enHubPath = join(SITE_LOCAL, "content", "en-hub.js");
  const enHub = existsSync(enHubPath) ? evalCjs(readFileSync(enHubPath, "utf8")) : {};
  const founderPath = join(SITE_LOCAL, "content", "founder.js");
  const founder = existsSync(founderPath) ? evalCjs(readFileSync(founderPath, "utf8")) : {};
  return { pages, enHub, founder };
}

// ---- assembly ------------------------------------------------------------

/** intake.md minus its `<!-- … -->` editor notes, trimmed. Pure. */
export function stripComments(md) {
  return md.replace(/<!--[\s\S]*?-->\s*/g, "").trim();
}

function assembleMarkdown({ cfg, site, schedEs, schedEn, curated, founderTxt, intake }) {
  const nap = site.address;
  const lines = [];

  lines.push(`# MD Self Defense Academy Condesa — Knowledge Base`);
  lines.push("");
  lines.push(
    `Academia de artes marciales (Jiu-Jitsu, Muay Thai, MMA, Box) en la Condesa, CDMX. Linaje directo Renzo Gracie. Bilingüe: español (principal) e inglés. Este KB es la única fuente de datos del bot: horario, contacto, disciplinas, confianza y precios.`,
  );
  lines.push("");

  // --- Contacto / NAP ---
  lines.push(`## Contacto y ubicación`);
  lines.push("");
  lines.push(`- **Nombre**: ${site.name}`);
  lines.push(`- **Dirección**: ${nap.display} (CP ${nap.postalCode})`);
  lines.push(`- **Referencia**: ${nap.landmark.es} / ${nap.landmark.en}`);
  lines.push(`- **WhatsApp / teléfono**: ${site.phoneDisplay}`);
  lines.push(`- **Google Maps**: ${site.mapsUrl}`);
  lines.push(`- **Instagram**: ${site.instagram}`);
  lines.push(`- **Agendar clase de prueba (adultos)**: ${cfg.links.booking}`);
  lines.push(`- **Agendar clase de prueba (niños)**: ${cfg.links.bookingKids}`);
  lines.push("");

  // --- Horario ES ---
  lines.push(`## Horario (America/Mexico_City)`);
  lines.push("");
  // ES: by-discipline (how leads ask "¿cuándo hay Muay Thai?") + by-day.
  lines.push(`### Por disciplina`);
  lines.push(...schedEs.progLines);
  lines.push("");
  lines.push(`### Por día`);
  lines.push(...schedEs.dayLines);
  lines.push("");
  lines.push(`> ${schedEs.sparNote}`);
  lines.push("");
  // EN: compact by-discipline only (the by-day ES grid above is the full grid;
  // EN readers get the same data condensed to disciplines to save tokens).
  lines.push(`### Schedule (English, by discipline)`);
  lines.push(...schedEn.progLines);
  lines.push("");

  // --- Disciplinas ---
  lines.push(`## Disciplinas`);
  lines.push("");
  lines.push(`### Español`);
  lines.push(...curated.blurbEs);
  lines.push("");
  lines.push(`### English`);
  lines.push(...curated.blurbEn);
  lines.push("");

  // --- Confianza / fundador ---
  lines.push(`## Fundador y confianza`);
  lines.push("");
  if (founderTxt.es) lines.push(`- ${founderTxt.es}`);
  if (founderTxt.en) lines.push(`- ${founderTxt.en}`);
  lines.push("");

  // --- FAQs ---
  lines.push(`## Preguntas frecuentes`);
  lines.push("");
  lines.push(`### Español`);
  lines.push(...curated.faqEs);
  lines.push("");
  lines.push(`### English`);
  lines.push(...curated.faqEn);
  lines.push("");

  // --- Precios (intake VERBATIM) ---
  lines.push(`## Precios y políticas`);
  lines.push("");
  // HTML comments in intake.md are editor notes, not knowledge: never ship them.
  lines.push(stripComments(intake));
  lines.push("");

  return lines.join("\n");
}

/** Entry point called by tools/compile-kb.mjs. */
export async function buildKb({ intake, cfg }) {
  // Fail LOUDLY rather than quietly shipping a KB missing a fifth of itself.
  const haveSite = siteCheckoutPresent();
  if (!haveSite && !remoteAllowed()) throw missingSiteError();
  if (!haveSite) {
    console.warn(
      `WARN: sin checkout del sitio en ${SITE_LOCAL} — el KB se compila SIN ` +
        `content/pages/*, en-hub.js ni founder.js (disciplinas, FAQs, fundador).`,
    );
  }

  const scheduleCode = await loadSource("js/schedule-data.js", "/js/schedule-data.js");
  const { schedule: rawSchedule, i18n } = evalSchedule(scheduleCode);
  const schedule = applyRenames(rawSchedule);

  const siteCode = await loadSource("content/site.js", "/content/site.js");
  const site = evalCjs(siteCode);

  // Content pages: load from local sibling only (fetching each raw .js from the
  // live site isn't served — they're compiled into HTML). If the sibling is
  // absent we degrade to schedule+contact+intake, which is still a usable KB.
  const { pages, founder } = loadContent();

  const schedEs = renderSchedule(schedule, i18n, "es");
  const schedEn = renderSchedule(schedule, i18n, "en");
  const curated = curatePages(pages);
  const founderTxt = curateFounder(founder);
  const slots = expandDualAudience(withBabyTrialSlots(buildSlots(schedule)));

  const body = assembleMarkdown({
    cfg,
    site,
    schedEs,
    schedEn,
    curated,
    founderTxt,
    intake,
  });

  return {
    body,
    slots,
    sources: haveSite
      ? "schedule-data.js, site.js, content/pages/*, en-hub.js, founder.js, intake.md"
      : "schedule-data.js, site.js, intake.md (SIN checkout del sitio)",
    /** compile-kb.mjs refuses to overwrite a larger committed KB with this. */
    degraded: !haveSite,
  };
}
