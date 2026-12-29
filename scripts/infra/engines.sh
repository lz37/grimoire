# Explicit lifecycle for the isolated rootless Podman engine and the optional
# dedicated rootless Docker engine. No system engine socket or storage is used.
# shellcheck shell=bash

ENGINE="podman"
ENGINE_EXPLICIT=0
PODMAN_ENV=()
DOCKER_ENV=()
K3D_ENGINE_ENV=()

set_engine_name() {
  local engine=$1
  case "$engine" in
    podman | docker)
      ENGINE="$engine"
      ;;
    *)
      die "unknown engine: $engine (expected podman or docker)"
      ;;
  esac
}

podman_env_extra() {
  local -a args=()
  if [[ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
    args+=("DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS")
  elif [[ -S "/run/user/$(uid_now)/bus" ]]; then
    args+=("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(uid_now)/bus")
  fi
  if [[ -n "${SSL_CERT_FILE:-}" ]]; then
    args+=("SSL_CERT_FILE=$SSL_CERT_FILE")
  fi
  PODMAN_ENV+=("${args[@]}")
}

docker_env_extra() {
  local -a args=()
  if [[ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]]; then
    args+=("DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS")
  elif [[ -S "/run/user/$(uid_now)/bus" ]]; then
    args+=("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(uid_now)/bus")
  fi
  if [[ -n "${SSL_CERT_FILE:-}" ]]; then
    args+=("SSL_CERT_FILE=$SSL_CERT_FILE")
  fi
  DOCKER_ENV+=("${args[@]}")
}

podman_set_env() {
  PODMAN_ENV=(
    "PATH=$PATH"
    "HOME=$PODMAN_DIR/home"
    "XDG_RUNTIME_DIR=$PODMAN_DIR/run"
    "XDG_DATA_HOME=$PODMAN_DIR/data"
    "XDG_CONFIG_HOME=$PODMAN_DIR/config"
    "XDG_CACHE_HOME=$PODMAN_DIR/cache"
    "TMPDIR=$PODMAN_DIR/tmp"
    "CONTAINERS_CONF=$PODMAN_DIR/containers.conf"
    "CONTAINERS_STORAGE_CONF=$PODMAN_DIR/storage.conf"
    "REGISTRY_AUTH_FILE=$PODMAN_DIR/auth.json"
    "LC_ALL=C"
  )
  podman_env_extra
}

podman_local() {
  podman_set_env
  env -i "${PODMAN_ENV[@]}" podman "$@"
}

podman_api() {
  podman_set_env
  timeout 15 env -i "${PODMAN_ENV[@]}" podman --url "unix://$PODMAN_SOCKET" "$@"
}

docker_set_env() {
  DOCKER_ENV=(
    "PATH=$PATH"
    "HOME=$DOCKER_DIR/home"
    "XDG_RUNTIME_DIR=$DOCKER_DIR/run"
    "XDG_DATA_HOME=$DOCKER_DIR/data"
    "XDG_CONFIG_HOME=$DOCKER_DIR/config"
    "XDG_CACHE_HOME=$DOCKER_DIR/cache"
    "TMPDIR=$DOCKER_DIR/tmp"
    "DOCKER_HOST=unix://$DOCKER_SOCKET"
    "DOCKER_CONFIG=$DOCKER_DIR/config"
    "DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR=$DOCKER_DIR/rootlesskit"
    "LC_ALL=C"
  )
  docker_env_extra
}

docker_cli() {
  docker_set_env
  env -i "${DOCKER_ENV[@]}" docker "$@"
}

docker_info_json() {
  docker_set_env
  timeout 15 env -i "${DOCKER_ENV[@]}" docker info --format '{{json .}}'
}

write_podman_configs() {
  local containers_conf
  containers_conf='[engine]
service_timeout = 0
[network]
network_backend = "netavark"
'
  write_file_private "$PODMAN_DIR/containers.conf" "$containers_conf"
  local storage_conf
  storage_conf="[storage]
runroot = \"$PODMAN_DIR/runroot\"
graphroot = \"$PODMAN_DIR/storage\"
"
  write_file_private "$PODMAN_DIR/storage.conf" "$storage_conf"
}

ensure_podman_dirs() {
  local dir
  for dir in \
    "$PODMAN_DIR" "$PODMAN_DIR/storage" "$PODMAN_DIR/runroot" \
    "$PODMAN_DIR/run" "$PODMAN_DIR/data" "$PODMAN_DIR/config" \
    "$PODMAN_DIR/cache" "$PODMAN_DIR/tmp" "$PODMAN_DIR/home"; do
    ensure_dir "$dir" 700
  done
  write_podman_configs
}

ensure_docker_dirs() {
  local dir
  for dir in \
    "$DOCKER_DIR" "$DOCKER_DIR/data" "$DOCKER_DIR/exec" "$DOCKER_DIR/run" \
    "$DOCKER_DIR/home" "$DOCKER_DIR/config" "$DOCKER_DIR/cache" \
    "$DOCKER_DIR/tmp" "$DOCKER_DIR/rootlesskit"; do
    ensure_dir "$dir" 700
  done
}

podman_info_matches_storage() {
  local info=$1
  local rootless graph_root run_root
  rootless="$(printf '%s' "$info" | jq -r '.host.security.rootless // false' 2>/dev/null || true)"
  [[ "$rootless" == "true" ]] || return 1
  graph_root="$(printf '%s' "$info" | jq -r '.store.graphRoot // empty' 2>/dev/null || true)"
  run_root="$(printf '%s' "$info" | jq -r '.store.runRoot // empty' 2>/dev/null || true)"
  [[ -n "$graph_root" && -n "$run_root" ]] || return 1
  [[ "$(realpath -m -- "$graph_root")" == "$(realpath -m -- "$PODMAN_DIR/storage")" ]] || return 1
  [[ "$(realpath -m -- "$run_root")" == "$(realpath -m -- "$PODMAN_DIR/runroot")" ]]
}

podman_api_info_ok() {
  [[ -S "$PODMAN_SOCKET" ]] || return 1
  local info
  info="$(podman_api info --format json 2>/dev/null)" || return 1
  podman_info_matches_storage "$info"
}

docker_info_ok() {
  [[ -S "$DOCKER_SOCKET" ]] || return 1
  local info rootless rootdir
  info="$(docker_info_json 2>/dev/null)" || return 1
  rootless="$(printf '%s' "$info" | jq -r '(.SecurityOptions // []) | map(tostring) | any(test("rootless"))' 2>/dev/null || true)"
  [[ "$rootless" == "true" ]] || return 1
  rootdir="$(printf '%s' "$info" | jq -r '.DockerRootDir // empty' 2>/dev/null || true)"
  [[ -n "$rootdir" ]] || return 1
  [[ "$(realpath -m -- "$rootdir")" == "$(realpath -m -- "$DOCKER_DIR/data")" ]]
}

podman_state() {
  local pid=""
  if [[ -f "$PODMAN_PID" ]]; then
    pid="$(head -n 1 -- "$PODMAN_PID" 2>/dev/null || true)"
  fi
  if [[ -n "$pid" ]] && pid_alive "$pid"; then
    if process_matches "$pid" "$PODMAN_SOCKET" && podman_api_info_ok; then
      printf 'healthy\n'
    else
      printf 'unhealthy\n'
    fi
    return 0
  fi
  if [[ -S "$PODMAN_SOCKET" ]]; then
    if podman_api_info_ok; then
      printf 'unrecorded\n'
    else
      printf 'stale-socket\n'
    fi
    return 0
  fi
  printf 'stopped\n'
}

docker_state() {
  local pid=""
  if [[ -f "$DOCKER_PID" ]]; then
    pid="$(head -n 1 -- "$DOCKER_PID" 2>/dev/null || true)"
  fi
  if [[ -n "$pid" ]] && pid_alive "$pid"; then
    if process_matches "$pid" "$DOCKER_SOCKET" && docker_info_ok; then
      printf 'healthy\n'
    else
      printf 'unhealthy\n'
    fi
    return 0
  fi
  if [[ -S "$DOCKER_SOCKET" ]]; then
    if docker_info_ok; then
      printf 'unrecorded\n'
    else
      printf 'stale-socket\n'
    fi
    return 0
  fi
  printf 'stopped\n'
}

ensure_podman_network() {
  if ! podman_api network inspect "$NETWORK" >/dev/null 2>&1; then
    podman_api network create --driver bridge "$NETWORK" >/dev/null \
      || die "failed to create isolated podman network $NETWORK"
  fi
  local dns
  dns="$(podman_api network inspect "$NETWORK" | jq -r '.[0].dns_enabled // false' 2>/dev/null || true)"
  [[ "$dns" == "true" ]] \
    || die "isolated podman network $NETWORK does not have DNS enabled; k3d needs a DNS-enabled Podman network"
}

ensure_docker_network() {
  if ! docker_cli network inspect "$NETWORK" >/dev/null 2>&1; then
    docker_cli network create --driver bridge "$NETWORK" >/dev/null \
      || die "failed to create isolated docker network $NETWORK"
  fi
}

start_podman_service() {
  ((EUID != 0)) || die "infra must run as a non-root user"
  need podman
  need jq
  ensure_podman_dirs
  ensure_dir "$ROOT/logs" 700

  local pid=""
  if [[ -f "$PODMAN_PID" ]]; then
    pid="$(head -n 1 -- "$PODMAN_PID" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && pid_alive "$pid"; then
      if process_matches "$pid" "$PODMAN_SOCKET"; then
        if podman_api_info_ok; then
          ensure_podman_network
          note "podman: already running (socket $PODMAN_SOCKET)"
          return 0
        fi
        tail -n 20 -- "$ROOT/logs/podman.log" >&2 || true
        die "podman: recorded service pid $pid is alive but unhealthy; see $ROOT/logs/podman.log"
      fi
      die "podman pid file references a live process that is not this service (pid $pid)"
    fi
    rm -f -- "$PODMAN_PID"
  fi
  if [[ -e "$PODMAN_SOCKET" || -L "$PODMAN_SOCKET" ]]; then
    [[ ! -L "$PODMAN_SOCKET" ]] || die "podman socket path must not be a symlink"
    if podman_api_info_ok; then
      die "a podman service is already serving $PODMAN_SOCKET without a recorded pid; refusing to take over"
    fi
    rm -f -- "$PODMAN_SOCKET"
  fi

  podman_set_env
  nohup setsid env -i "${PODMAN_ENV[@]}" podman system service --timeout 0 "unix://$PODMAN_SOCKET" \
    </dev/null >> "$ROOT/logs/podman.log" 2>&1 &
  pid=$!
  printf '%s\n' "$pid" > "$PODMAN_PID"

  for _ in $(seq 1 30); do
    if ! pid_alive "$pid"; then
      tail -n 20 -- "$ROOT/logs/podman.log" >&2 || true
      die "podman system service exited before becoming ready; see $ROOT/logs/podman.log"
    fi
    if podman_api_info_ok; then
      break
    fi
    sleep 1
  done
  if ! podman_api_info_ok; then
    tail -n 20 -- "$ROOT/logs/podman.log" >&2 || true
    die "podman did not become ready with isolated rootless storage; see $ROOT/logs/podman.log"
  fi
  ensure_podman_network
  note "podman: started isolated rootless service on unix://$PODMAN_SOCKET"
}

stop_podman_service() {
  local pstate
  pstate="$(podman_state)"
  if [[ "$pstate" == "stopped" || "$pstate" == "stale-socket" ]]; then
    rm -f -- "$PODMAN_PID" "$PODMAN_SOCKET"
    note "podman: already stopped"
    return 0
  fi
  if [[ "$pstate" == "unrecorded" || "$pstate" == "unhealthy" ]]; then
    if [[ "$pstate" == "unrecorded" ]]; then
      die "podman socket $PODMAN_SOCKET is served without a recorded pid; refusing to stop it"
    fi
  fi
  local pid
  pid="$(head -n 1 -- "$PODMAN_PID" 2>/dev/null || true)"
  if [[ -z "$pid" ]] || ! pid_alive "$pid" || ! process_matches "$pid" "$PODMAN_SOCKET"; then
    die "refusing to stop podman: recorded pid does not match this service"
  fi
  if [[ "$pstate" == "healthy" ]]; then
    if podman_api ps -aq 2>/dev/null | grep -q .; then
      die "containers still exist in the isolated podman engine; delete the k3d cluster first"
    fi
  fi
  kill -TERM -- "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! pid_alive "$pid"; then
      break
    fi
    sleep 1
  done
  if pid_alive "$pid"; then
    die "podman service did not stop within 20s (pid $pid)"
  fi
  rm -f -- "$PODMAN_PID"
  rm -f -- "$PODMAN_SOCKET"
  note "podman: stopped isolated service"
}

destroy_podman_storage() {
  local storage="$PODMAN_DIR/storage" runroot="$PODMAN_DIR/runroot"
  [[ -d "$storage" ]] || return 0
  [[ "$(realpath -m -- "$storage")" == "$storage" && "$(realpath -m -- "$runroot")" == "$runroot" ]] \
    || die "refusing to remove Podman storage outside the isolated root: $PODMAN_DIR"
  # A failed first user-namespace mapping leaves libpod metadata but no
  # graph driver. Any layer, volume content or unknown entry still needs Podman.
  local entry
  entry="$(find "$storage" -mindepth 1 -maxdepth 1 \
    ! \( -type f -name db.sql \) \
    ! \( -type d \( -name libpod -o -name volumes \) -empty \) -print -quit)" \
    || die "could not inspect isolated Podman storage: $storage"
  [[ -n "$entry" ]] || return 0

  local info containers
  info="$(podman_local info --format json)" && podman_info_matches_storage "$info" \
    || die "could not verify isolated rootless Podman storage; resources retained at $ROOT"
  containers="$(podman_local ps -aq)" \
    || die "could not list isolated Podman containers; resources retained at $ROOT"
  [[ -z "$containers" ]] || die "containers remain in the isolated podman engine; refusing to remove $ROOT"

  # Podman must unmount the graph driver and remove mapped image layers itself.
  podman_local system reset --force </dev/null >> "$ROOT/logs/podman.log" 2>&1 \
    || die "could not remove isolated Podman storage; see $ROOT/logs/podman.log"
}

docker_prereqs_check() {
  local user_name uid reasons=""
  user_name="$(id -un)"
  uid="$(uid_now)"
  if ! command -v dockerd-rootless >/dev/null 2>&1; then
    reasons+="dockerd-rootless missing; "
  fi
  if ! command -v docker >/dev/null 2>&1; then
    reasons+="docker CLI missing; "
  fi
  if ! command -v rootlesskit >/dev/null 2>&1; then
    reasons+="rootlesskit missing; "
  fi
  if [[ ! -r /etc/subuid ]] || ! grep -Eq "^(${user_name}|${uid}):" /etc/subuid; then
    reasons+="no /etc/subuid entry for $user_name; "
  fi
  if [[ ! -r /etc/subgid ]] || ! grep -Eq "^(${user_name}|${uid}):" /etc/subgid; then
    reasons+="no /etc/subgid entry for $user_name; "
  fi
  if ! command -v newuidmap >/dev/null 2>&1; then
    reasons+="newuidmap missing from PATH; "
  fi
  if ! command -v newgidmap >/dev/null 2>&1; then
    reasons+="newgidmap missing from PATH; "
  fi
  if [[ -n "$reasons" ]]; then
    printf '%s\n' "${reasons%; }"
    return 1
  fi
  return 0
}

docker_prereqs() {
  local problem
  if ! problem="$(docker_prereqs_check)"; then
    die "rootless Docker prerequisites are incomplete: $problem (infra does not modify system files; use the Podman engine or add the ranges/helpers through system configuration)"
  fi
}

start_docker_service() {
  ((EUID != 0)) || die "infra must run as a non-root user"
  need docker
  need jq
  docker_prereqs
  ensure_docker_dirs
  ensure_dir "$ROOT/logs" 700

  local pid=""
  if [[ -f "$DOCKER_PID" ]]; then
    pid="$(head -n 1 -- "$DOCKER_PID" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && pid_alive "$pid"; then
      if process_matches "$pid" "$DOCKER_SOCKET"; then
        if docker_info_ok; then
          ensure_docker_network
          note "docker: already running (socket $DOCKER_SOCKET)"
          return 0
        fi
        tail -n 20 -- "$ROOT/logs/docker.log" >&2 || true
        die "docker: recorded service pid $pid is alive but unhealthy; see $ROOT/logs/docker.log"
      fi
      die "docker pid file references a live process that is not this service (pid $pid)"
    fi
    rm -f -- "$DOCKER_PID"
  fi
  if [[ -e "$DOCKER_SOCKET" || -L "$DOCKER_SOCKET" ]]; then
    [[ ! -L "$DOCKER_SOCKET" ]] || die "docker socket path must not be a symlink"
    if docker_info_ok; then
      die "a docker daemon is already serving $DOCKER_SOCKET without a recorded pid; refusing to take over"
    fi
    rm -f -- "$DOCKER_SOCKET"
  fi

  docker_set_env
  nohup setsid env -i "${DOCKER_ENV[@]}" dockerd-rootless \
    --host "unix://$DOCKER_SOCKET" \
    --data-root "$DOCKER_DIR/data" \
    --exec-root "$DOCKER_DIR/exec" \
    --pidfile "$DOCKER_PID" \
    </dev/null >> "$ROOT/logs/docker.log" 2>&1 &
  pid=$!
  write_file_private "$ROOT/run/docker-launcher.pid" "$pid"$'\n'

  for _ in $(seq 1 60); do
    if ! pid_alive "$pid"; then
      tail -n 30 -- "$ROOT/logs/docker.log" >&2 || true
      die "rootless docker exited before becoming ready; see $ROOT/logs/docker.log"
    fi
    if docker_info_ok; then
      break
    fi
    sleep 1
  done
  if ! docker_info_ok; then
    tail -n 30 -- "$ROOT/logs/docker.log" >&2 || true
    die "rootless docker did not become ready on $DOCKER_SOCKET; see $ROOT/logs/docker.log"
  fi
  ensure_docker_network
  note "docker: started dedicated rootless engine on unix://$DOCKER_SOCKET"
}

stop_docker_service() {
  local dstate
  dstate="$(docker_state)"
  if [[ "$dstate" == "stopped" || "$dstate" == "stale-socket" ]]; then
    local stale_launcher=""
    if [[ -f "$ROOT/run/docker-launcher.pid" ]]; then
      stale_launcher="$(head -n 1 -- "$ROOT/run/docker-launcher.pid" 2>/dev/null || true)"
    fi
    if [[ -n "$stale_launcher" ]] && pid_alive "$stale_launcher" \
      && process_matches "$stale_launcher" "$DOCKER_DIR/rootlesskit"; then
      kill -TERM -- "$stale_launcher" 2>/dev/null || true
      sleep 1
    fi
    rm -f -- "$ROOT/run/docker-launcher.pid"
    rm -f -- "$DOCKER_PID" "$DOCKER_SOCKET"
    note "docker: already stopped"
    return 0
  fi
  if [[ "$dstate" == "unrecorded" ]]; then
    die "docker socket $DOCKER_SOCKET is served without a recorded pid; refusing to stop it"
  fi
  local pid
  pid="$(head -n 1 -- "$DOCKER_PID" 2>/dev/null || true)"
  if [[ -z "$pid" ]] || ! pid_alive "$pid" || ! process_matches "$pid" "$DOCKER_SOCKET"; then
    die "refusing to stop docker: recorded pid does not match this service"
  fi
  if [[ "$dstate" == "healthy" ]]; then
    if docker_cli ps -aq 2>/dev/null | grep -q .; then
      die "containers still exist in the dedicated docker engine; delete the k3d cluster first"
    fi
  fi
  kill -TERM -- "$pid" 2>/dev/null || true
  for _ in $(seq 1 30); do
    if ! pid_alive "$pid"; then
      break
    fi
    sleep 1
  done
  if pid_alive "$pid"; then
    die "docker daemon did not stop within 30s (pid $pid)"
  fi
  local launcher_pid=""
  if [[ -f "$ROOT/run/docker-launcher.pid" ]]; then
    launcher_pid="$(head -n 1 -- "$ROOT/run/docker-launcher.pid" 2>/dev/null || true)"
  fi
  if [[ -n "$launcher_pid" ]] && pid_alive "$launcher_pid" \
    && { process_matches "$launcher_pid" "$DOCKER_DIR/rootlesskit" || process_matches "$launcher_pid" "$DOCKER_SOCKET"; }; then
    kill -TERM -- "$launcher_pid" 2>/dev/null || true
    for _ in $(seq 1 15); do
      if ! pid_alive "$launcher_pid"; then
        break
      fi
      sleep 1
    done
    if pid_alive "$launcher_pid"; then
      die "rootlesskit launcher did not stop within 15s (pid $launcher_pid)"
    fi
  fi
  rm -f -- "$ROOT/run/docker-launcher.pid"
  rm -f -- "$DOCKER_PID"
  rm -f -- "$DOCKER_SOCKET"
  note "docker: stopped dedicated rootless engine"
}

cmd_podman() {
  local sub=${1:-}
  [[ -n "$sub" ]] || die "usage: infra [--root DIR] podman start|status|stop"
  shift
  case "$sub" in
    start)
      (($# == 0)) || die "usage: infra [--root DIR] podman start"
      require_prepared
      start_podman_service
      ;;
    status)
      (($# == 0)) || die "usage: infra [--root DIR] podman status"
      require_prepared
      local state
      state="$(podman_state)"
      note "podman: $state ($PODMAN_SOCKET)"
      [[ "$state" == "healthy" ]]
      ;;
    stop)
      (($# == 0)) || die "usage: infra [--root DIR] podman stop"
      require_prepared
      stop_podman_service
      ;;
    *)
      die "unknown podman command: $sub"
      ;;
  esac
}

cmd_docker() {
  local sub=${1:-}
  [[ -n "$sub" ]] || die "usage: infra [--root DIR] docker start|status|stop"
  shift
  case "$sub" in
    start)
      (($# == 0)) || die "usage: infra [--root DIR] docker start"
      require_prepared
      start_docker_service
      ;;
    status)
      (($# == 0)) || die "usage: infra [--root DIR] docker status"
      require_prepared
      local state
      state="$(docker_state)"
      note "docker: $state ($DOCKER_SOCKET)"
      [[ "$state" == "healthy" ]]
      ;;
    stop)
      (($# == 0)) || die "usage: infra [--root DIR] docker stop"
      require_prepared
      stop_docker_service
      ;;
    *)
      die "unknown docker command: $sub"
      ;;
  esac
}

engine_socket() {
  local engine=$1
  case "$engine" in
    podman) printf '%s\n' "$PODMAN_SOCKET" ;;
    docker) printf '%s\n' "$DOCKER_SOCKET" ;;
    *) die "unknown engine: $engine" ;;
  esac
}

engine_state() {
  local engine=$1
  case "$engine" in
    podman) podman_state ;;
    docker) docker_state ;;
    *) die "unknown engine: $engine" ;;
  esac
}

engine_containers_exist() {
  local engine=$1
  case "$engine" in
    podman)
      podman_api ps -aq 2>/dev/null | grep -q .
      ;;
    docker)
      docker_cli ps -aq 2>/dev/null | grep -q .
      ;;
    *) die "unknown engine: $engine" ;;
  esac
}

engine_network_inspect() {
  local engine=$1
  case "$engine" in
    podman) podman_api network inspect "$NETWORK" ;;
    docker) docker_cli network inspect "$NETWORK" ;;
    *) die "unknown engine: $engine" ;;
  esac
}

engine_network_rm() {
  local engine=$1
  case "$engine" in
    podman) podman_api network rm "$NETWORK" >/dev/null ;;
    docker) docker_cli network rm "$NETWORK" >/dev/null ;;
    *) die "unknown engine: $engine" ;;
  esac
}

engine_load_archive() {
  local engine=$1
  local archive=$2
  case "$engine" in
    podman)
      podman_local load -i "$archive"
      ;;
    docker)
      docker_cli load -i "$archive"
      ;;
    *) die "unknown engine: $engine" ;;
  esac
}

stop_engine_service() {
  local engine=$1
  case "$engine" in
    podman) stop_podman_service ;;
    docker) stop_docker_service ;;
    *) die "unknown engine: $engine" ;;
  esac
}
