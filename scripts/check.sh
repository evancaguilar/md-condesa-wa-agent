#!/bin/bash
# The gates that must pass before anything reaches main. A push to main is a
# deploy (Workers Builds), so this is the last stop before the live bot changes.
#
# One script, three callers, so the gates cannot drift apart:
#   - .claude/hooks/push-gate.sh        every `git push` from Claude Code
#   - docs/github-check-workflow.yml    drafted, not active (see that file)
#   - you, by hand:                     bash scripts/check.sh
#
# Runs every gate (it does not stop at the first failure), ends with a short
# list of what failed, and exits non-zero if anything did.
#
# CHECK_SKIP_GENERATED=1 skips the "generated files are committed" gate. CI
# sets it: without the site repo the KB build is degraded there on purpose
# (clients/md-condesa/kb-build.mjs), so its output never matches git.
set -u
cd "$(dirname "$0")/.." || exit 1

failed=()
gate() {
  local name=$1
  shift
  echo
  echo "== $name"
  if "$@"; then
    echo "ok: $name"
  else
    failed+=("$name")
    echo "FAILED: $name"
  fi
}

generated_committed() {
  local dirty
  dirty=$(git status --porcelain -- \
    kb/compiled src/client.gen.ts src/brain/slots.gen.ts src/rev.gen.ts)
  [ -z "$dirty" ] && return 0
  echo "$dirty"
  echo "The build changed generated files that are not committed. Commit them first."
  return 1
}

gate "typecheck" npm run -s typecheck
gate "test" npm test --silent
gate "build" npm run -s build
gate "wrangler dry-run" npx wrangler deploy --dry-run
if [ "${CHECK_SKIP_GENERATED:-}" != "1" ]; then
  gate "generated files committed" generated_committed
fi

echo
if [ ${#failed[@]} -eq 0 ]; then
  echo "All gates passed."
  exit 0
fi
echo "Gates failed:"
printf '  - %s\n' "${failed[@]}"
exit 1
