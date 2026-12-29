#!/usr/bin/env bash
set -euo pipefail

# Ubuntu's path-based user namespace policy does not cover the Nix store.
# Load a job-local profile for the devshell's bwrap, not a system-wide sysctl.
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || exit 0
bwrap=$(realpath -e -- "$(command -v bwrap)")
if [[ ! $bwrap =~ ^/nix/store/[a-z0-9]{32}-bubblewrap-[0-9a-zA-Z.+_-]+/bin/bwrap$ ]]; then
  echo "expected the Nix bubblewrap binary, got $bwrap" >&2
  exit 1
fi
echo "[ci] allow isolated user namespaces for $bwrap"
sudo -n /usr/sbin/apparmor_parser -a <<EOF
abi <abi/4.0>,
profile grimoire-ci-bwrap $bwrap flags=(unconfined) {
  userns,
}
EOF
