#!/bin/sh
# Minimal direnv stand-in for the joint E2E scenario. It reads the one exported
# variable from the workspace's .envrc, records each activation outside the
# workspace (JOINT_DIRENV_LOG), and emits the JSON export direnv would print.
set -eu
value=$(sed -n 's/^[[:space:]]*export[[:space:]]*JOINT_ENV=//p' .envrc 2>/dev/null | tail -n 1 || true)
count=0
if [ -n "${JOINT_DIRENV_LOG:-}" ]; then
  printf '%s pid=%s cwd=%s\n' "$value" "$$" "$PWD" >> "$JOINT_DIRENV_LOG"
  count=$(wc -l < "$JOINT_DIRENV_LOG" | tr -d ' ')
fi
printf '{"JOINT_ENV":"%s","JOINT_DIRENV_COUNT":"%s"}\n' "$value" "$count"
