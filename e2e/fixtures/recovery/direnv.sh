#!/bin/sh
# Minimal direnv stand-in for the recovery drill. It records every activation
# outside the workspace and returns the JSON export direnv would print.
set -eu
value=$(sed -n 's/^[[:space:]]*export[[:space:]]*RECOVERY_ENV=//p' .envrc 2>/dev/null | tail -n 1 || true)
count=0
if [ -n "${RECOVERY_DIRENV_LOG:-}" ]; then
  printf '%s pid=%s cwd=%s\n' "$value" "$$" "$PWD" >> "$RECOVERY_DIRENV_LOG"
  count=$(wc -l < "$RECOVERY_DIRENV_LOG" | tr -d ' ')
fi
printf '{"RECOVERY_ENV":"%s","RECOVERY_DIRENV_COUNT":"%s"}\n' "$value" "$count"
