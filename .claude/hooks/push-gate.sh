#!/bin/bash
# PreToolUse hook (Bash): blocks `git push` unless scripts/check.sh passes.
# The gates themselves live in scripts/check.sh, shared with the drafted CI check.
set -u
input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')
case "$cmd" in *"git push"*) ;; *) exit 0 ;; esac

cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

if [ ! -f scripts/check.sh ]; then
  echo "PUSH BLOCKED — scripts/check.sh is missing, so the gates cannot run" >&2
  exit 2
fi

log=$(mktemp)
if bash scripts/check.sh >"$log" 2>&1; then
  rm -f "$log"
  exit 0
fi
echo "PUSH BLOCKED — scripts/check.sh failed" >&2
tail -40 "$log" >&2
rm -f "$log"
exit 2
