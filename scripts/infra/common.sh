# Shared helpers for the opt-in isolated local infrastructure CLI.
# shellcheck shell=bash

ROOT=""
MANIFEST=""
INSTANCE=""
CLUSTER=""
NETWORK=""
FIXTURE_NAMESPACE=""
CONTROLLER_NAMESPACE=""
PODMAN_DIR=""
PODMAN_SOCKET=""
PODMAN_PID=""
KUBECONFIG_PRIVATE=""
K3D_DIR=""
DOCKER_DIR=""
DOCKER_SOCKET=""
DOCKER_PID=""
PGDATA=""
PG_PORT=""
PG_USER=""
PG_DB=""
VALKEY_PORT=""
VALKEY_DIR=""

die() {
  printf 'infra: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'infra: warning: %s\n' "$*" >&2
}

note() {
  printf '%s\n' "$*"
}

need() {
  command -v -- "$1" >/dev/null 2>&1 || die "required executable not found: $1"
}

uid_now() {
  id -u
}

set_root() {
  local candidate=$1
  [[ -n "$candidate" ]] || die "root path is empty"
  [[ "$candidate" == /* ]] || die "root must be an absolute path: $candidate"
  [[ ! -L "$candidate" ]] || die "root must not be a symlink: $candidate"
  ROOT="$(realpath -m -- "$candidate")"
  [[ "$ROOT" != "/" ]] || die "refusing to use / as the infra root"
  manifest_paths
}

manifest_paths() {
  MANIFEST="$ROOT/manifest.json"
  INSTANCE="$(printf '%s' "$ROOT" | sha256sum | cut -c1-12)"
  CLUSTER="grimoire-infra-$INSTANCE"
  NETWORK="grimoire-infra-net-$INSTANCE"
  FIXTURE_NAMESPACE="grimoire-infra-$INSTANCE-fixtures"
  CONTROLLER_NAMESPACE="grimoire-infra-$INSTANCE-controller"
  PODMAN_DIR="$ROOT/podman"
  PODMAN_SOCKET="$PODMAN_DIR/podman.sock"
  PODMAN_PID="$ROOT/run/podman.pid"
  K3D_DIR="$ROOT/k3d"
  KUBECONFIG_PRIVATE="$K3D_DIR/kubeconfig"
  DOCKER_DIR="$ROOT/docker"
  DOCKER_SOCKET="$DOCKER_DIR/docker.sock"
  DOCKER_PID="$ROOT/run/docker.pid"
  PGDATA="$ROOT/pgdata"
  VALKEY_DIR="$ROOT/valkey"
}

ensure_dir() {
  local dir=$1
  local mode=${2:-700}
  [[ ! -L "$dir" ]] || die "refusing symlink directory: $dir"
  mkdir -p -- "$dir"
  chmod "$mode" -- "$dir"
  [[ "$(stat -c '%u' -- "$dir")" == "$(uid_now)" ]] \
    || die "directory is not owned by uid $(uid_now): $dir"
}

ensure_paths_under_root() {
  local path
  for path in "$@"; do
    case "$path" in
      "$ROOT"/*) ;;
      *) die "path escapes the infra root: $path" ;;
    esac
  done
}

assert_root_private() {
  local mode
  [[ -d "$ROOT" ]] || die "infra root does not exist: $ROOT (run infra prepare)"
  [[ ! -L "$ROOT" ]] || die "infra root must not be a symlink: $ROOT"
  [[ "$(stat -c '%u' -- "$ROOT")" == "$(uid_now)" ]] \
    || die "infra root is not owned by uid $(uid_now): $ROOT"
  mode="$(stat -c '%a' -- "$ROOT")"
  [[ "${mode: -2}" == "00" ]] || die "infra root must not be group/world accessible: $ROOT (mode $mode)"
}

validate_manifest() {
  assert_root_private
  [[ -f "$MANIFEST" && ! -L "$MANIFEST" ]] \
    || die "root is not prepared or is unmarked: $ROOT (run infra prepare)"
  jq -e \
    --arg root "$ROOT" \
    --arg instance "$INSTANCE" \
    --argjson uid "$(uid_now)" \
    '.schema == 1 and .root == $root and .instance == $instance and .owner_uid == $uid' \
    "$MANIFEST" >/dev/null \
    || die "manifest does not match this root and uid: $MANIFEST"
}

load_config() {
  validate_manifest
  PG_PORT="$(jq -r '.services.postgres.port' "$MANIFEST")"
  PG_USER="$(jq -r '.services.postgres.user' "$MANIFEST")"
  PG_DB="$(jq -r '.services.postgres.database' "$MANIFEST")"
  VALKEY_PORT="$(jq -r '.services.valkey.port' "$MANIFEST")"
  [[ "$PG_PORT" =~ ^[0-9]+$ ]] || die "invalid PostgreSQL port in manifest"
  [[ "$VALKEY_PORT" =~ ^[0-9]+$ ]] || die "invalid Valkey port in manifest"
  [[ "$PG_USER" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || die "invalid PostgreSQL user in manifest"
  [[ "$PG_DB" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || die "invalid PostgreSQL database in manifest"
}

require_prepared() {
  load_config
}

random_hex() {
  openssl rand -hex 24
}

write_file_private() {
  local path=$1
  local content=$2
  local tmp
  local previous_umask
  ensure_paths_under_root "$path"
  tmp="$path.tmp.$$"
  previous_umask="$(umask)"
  umask 077
  printf '%s' "$content" > "$tmp"
  chmod 600 -- "$tmp"
  mv -f -- "$tmp" "$path"
  umask "$previous_umask"
}

pid_alive() {
  local pid=$1
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 -- "$pid" 2>/dev/null
}

process_cmdline() {
  local pid=$1
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline"
}

process_uid() {
  local pid=$1
  [[ -r "/proc/$pid/status" ]] || return 1
  awk '/^Uid:/ { print $2; exit }' "/proc/$pid/status"
}

process_matches() {
  local pid=$1
  local pattern=$2
  local cmdline uid
  pid_alive "$pid" || return 1
  uid="$(process_uid "$pid" 2>/dev/null || true)"
  [[ "$uid" == "$(uid_now)" ]] || return 1
  cmdline="$(process_cmdline "$pid" 2>/dev/null || true)"
  [[ "$cmdline" == *"$pattern"* ]]
}

port_in_use() {
  local port=$1
  ss -ltnH "sport = :$port" 2>/dev/null | grep -q .
}

pgpass_path() {
  printf '%s/secrets/pgpass\n' "$ROOT"
}

pg_env() {
  local -a env_args=(
    "PATH=$PATH"
    "HOME=$ROOT/home"
    "LC_ALL=C"
    "TZ=UTC"
    "PGPASSFILE=$(pgpass_path)"
    "PGHOST=127.0.0.1"
    "PGPORT=$PG_PORT"
    "PGUSER=$PG_USER"
    "PGCONNECT_TIMEOUT=5"
  )
  env -i "${env_args[@]}" "$@"
}

pg_psql() {
  local database=$1
  shift
  pg_env psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$database" "$@"
}

valkey_env() {
  local pass_file="$ROOT/secrets/valkey.pass"
  [[ -f "$pass_file" ]] || die "missing Valkey password file: $pass_file"
  local pass
  pass="$(cat -- "$pass_file")"
  local -a env_args=(
    "PATH=$PATH"
    "HOME=$ROOT/home"
    "LC_ALL=C"
    "REDISCLI_AUTH=$pass"
  )
  env -i "${env_args[@]}" "$@"
}

valkey_cli() {
  valkey_env valkey-cli -h 127.0.0.1 -p "$VALKEY_PORT" "$@"
}

postgres_pg_ctl_status() {
  pg_env pg_ctl status -D "$PGDATA" >/dev/null 2>&1
}

postgres_data_dir_matches() {
  local actual
  actual="$(pg_psql postgres -Atc 'SHOW data_directory' 2>/dev/null || true)"
  [[ -n "$actual" ]] || return 1
  [[ "$(realpath -m -- "$actual")" == "$(realpath -m -- "$PGDATA")" ]]
}

postgres_healthy() {
  pg_env pg_isready -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d postgres -t 3 >/dev/null 2>&1 \
    && postgres_data_dir_matches
}

valkey_dir_value() {
  local raw
  raw="$(valkey_cli --raw CONFIG GET dir 2>/dev/null || true)"
  [[ -n "$raw" ]] || return 1
  printf '%s\n' "$raw" | sed -n '2p'
}

valkey_healthy() {
  local pong dir actual
  pong="$(valkey_cli ping 2>/dev/null || true)"
  [[ "$pong" == "PONG" ]] || return 1
  dir="$(valkey_dir_value || true)"
  [[ -n "$dir" ]] || return 1
  actual="$(realpath -m -- "$dir")"
  [[ "$actual" == "$(realpath -m -- "$VALKEY_DIR")" ]]
}

valkey_pid_path() {
  printf '%s/run/valkey.pid\n' "$ROOT"
}

valkey_pid() {
  local pid_file
  pid_file="$(valkey_pid_path)"
  [[ -f "$pid_file" ]] || return 1
  head -n 1 -- "$pid_file"
}

# Capture enough of the caller's default kubeconfig state to detect any change
# without printing its contents. Our own commands always use an isolated env.
default_kube_state() {
  local -a files=()
  local -a parts=()
  local raw="${KUBECONFIG-}"
  local f ctx sum
  if [[ -n "$raw" ]]; then
    local IFS=:
    read -r -a parts <<< "$raw"
    for f in "${parts[@]}"; do
      [[ -n "$f" ]] && files+=("$f")
    done
  fi
  if [[ -n "${HOME-}" ]]; then
    local home_config="$HOME/.kube/config"
    local seen=0
    for f in "${files[@]}"; do
      [[ "$f" == "$home_config" ]] && seen=1
    done
    [[ "$seen" == 1 ]] || files+=("$home_config")
  fi
  local out=""
  for f in "${files[@]}"; do
    if [[ -f "$f" ]]; then
      sum="$(sha256sum -- "$f" | awk '{ print $1 }')"
      ctx="$(env -u KUBECONFIG kubectl config current-context --kubeconfig "$f" 2>/dev/null || true)"
      out+="$f:$sum:$ctx;"
    else
      out+="$f:missing;"
    fi
  done
  printf '%s' "$out" | sha256sum | awk '{ print $1 }'
}

assert_default_kube_unchanged() {
  local before=$1
  local after
  after="$(default_kube_state)"
  [[ "$before" == "$after" ]] \
    || die "default kubeconfig or current-context changed during the operation; refusing to continue"
}
