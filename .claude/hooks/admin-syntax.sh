#!/bin/bash
# PostToolUse hook (Edit|Write): syntax-checks every inline <script> in src/ui/admin.html.
# One syntax error in the inline SPA script bricks the whole dashboard.
set -u
f=$(cat | jq -r '.tool_input.file_path // ""')
case "$f" in */src/ui/admin.html|src/ui/admin.html) ;; *) exit 0 ;; esac
[ -f "$f" ] || exit 0

node - "$f" <<'JS'
const fs = require("fs"), os = require("os"), path = require("path"), { execFileSync } = require("child_process");
const file = process.argv[2];
const html = fs.readFileSync(file, "utf8");
const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
let m, n = 0, bad = 0;
while ((m = re.exec(html))) {
  const attrs = m[1], body = m[2];
  if (/\bsrc\s*=/.test(attrs) || !body.trim()) continue;
  if (/type\s*=\s*["']?(application\/json|text\/template|importmap)/i.test(attrs)) continue;
  n++;
  const ext = /type\s*=\s*["']?module/i.test(attrs) ? ".mjs" : ".js";
  const tmp = path.join(os.tmpdir(), `admin-script-${process.pid}-${n}${ext}`);
  fs.writeFileSync(tmp, body);
  try { execFileSync(process.execPath, ["--check", tmp], { stdio: ["ignore", "ignore", "pipe"] }); }
  catch (e) {
    bad++;
    const line = (html.slice(0, m.index + m[0].indexOf(body)).match(/\n/g) || []).length;
    console.error(`SYNTAX ERROR in ${file} inline <script> #${n} (starts at line ${line + 1}):\n` + String(e.stderr).replace(tmp, "<script>"));
  } finally { fs.unlinkSync(tmp); }
}
if (bad) { console.error(`admin.html has ${bad} broken <script> block(s). Fix before pushing.`); process.exit(2); }
JS
