#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
. "$script_dir/common.sh"
# shellcheck source=engines.sh
. "$script_dir/engines.sh"
# shellcheck source=services.sh
. "$script_dir/services.sh"
# shellcheck source=k3d.sh
. "$script_dir/k3d.sh"
# shellcheck source=fixture.sh
. "$script_dir/fixture.sh"
# shellcheck source=doctor.sh
. "$script_dir/doctor.sh"

usage() {
  cat <<'EOF'
usage: infra [--root DIR] [--engine podman|docker] <command> [options]

Isolated local experiment infrastructure. Nothing starts implicitly on shell
entry, exit, cd, or reload. State defaults to /var/tmp/grimoire-infra-$(id -u);
override with --root DIR or GRIMOIRE_INFRA_ROOT. Services bind 127.0.0.1 only.

Native services:
  prepare [--pg-port N] [--valkey-port N]  Create the private root, secrets, configs, PG cluster.
  start [postgres|valkey|all]            Start the selected native service(s).
  status [--json]                        Show service/engine/cluster state.
  doctor [--json]                        Read-only deployment diagnostics; no probes or writes.
  stop [postgres|valkey|all]             Gracefully stop; retain data.
  restart [postgres|valkey|all]          Stop then start the selected service(s).
  verify                                 Real psql and valkey-cli read/write checks.
  cache-clear                            FLUSHALL only the isolated Valkey.
  env [--json]                           Print client env access commands (no secrets echoed).
  preflight [--json]                     Read-only check of userns, cgroup, DNS, podman storage.
  destroy --yes                          Remove only this root's recorded resources; no global prune.

Rootless engines:
  podman start|status|stop               Dedicated rootless Podman API socket/storage.
  docker start|status|stop               Opt-in dedicated rootless Docker daemon (private socket).

k3d:
  k3d create [--servers N] [--agents N] [--k3s-image REF] [--image-archive PATH] [--timeout DURATION]
  k3d status
  k3d start|stop|delete
  k3d import <archive|image> [...]       Load a local archive into the isolated engine and cluster.
  k3d fixture apply --pg-image REF --valkey-image REF [--pg-archive PATH] [--valkey-archive PATH]
  k3d fixture env [--json]
  k3d fixture status
  k3d fixture check
  k3d fixture delete

The k3d lifecycle always uses one private single-file KUBECONFIG below the root
and never updates or switches the caller's default kubeconfig.
EOF
}

if [[ -n "${GRIMOIRE_INFRA_ROOT:-}" ]]; then
  requested_root="$GRIMOIRE_INFRA_ROOT"
else
  requested_root=""
fi
if [[ -n "${GRIMOIRE_INFRA_ENGINE:-}" ]]; then
  set_engine_name "$GRIMOIRE_INFRA_ENGINE"
  ENGINE_EXPLICIT=1
fi

while (($#)); do
  case "$1" in
    --root)
      (($# >= 2)) || die "--root requires a path"
      requested_root=$2
      shift 2
      ;;
    --root=*)
      requested_root=${1#--root=}
      shift
      ;;
    --engine)
      (($# >= 2)) || die "--engine requires podman or docker"
      set_engine_name "$2"
      ENGINE_EXPLICIT=1
      shift 2
      ;;
    --engine=*)
      set_engine_name "${1#--engine=}"
      ENGINE_EXPLICIT=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      die "unknown global option: $1 (see infra --help)"
      ;;
    *)
      break
      ;;
  esac
done

if [[ -z "$requested_root" ]]; then
  requested_root="/var/tmp/grimoire-infra-$(uid_now)"
fi
set_root "$requested_root"

command_name=${1:-}
if (($#)); then
  shift
fi

case "$command_name" in
  prepare) cmd_prepare "$@" ;;
  start) cmd_start "$@" ;;
  status) cmd_status "$@" ;;
  stop) cmd_stop "$@" ;;
  restart) cmd_restart "$@" ;;
  verify) cmd_verify "$@" ;;
  cache-clear) cmd_cache_clear "$@" ;;
  doctor) cmd_doctor "$@" ;;
  env) cmd_env "$@" ;;
  preflight) cmd_preflight "$@" ;;
  podman) cmd_podman "$@" ;;
  docker) cmd_docker "$@" ;;
  k3d) cmd_k3d "$@" ;;
  destroy) cmd_destroy "$@" ;;
  "")
    usage
    exit 2
    ;;
  -h | --help)
    usage
    ;;
  *)
    die "unknown command: $command_name (see infra --help)"
    ;;
esac
