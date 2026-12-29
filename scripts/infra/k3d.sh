# Named k3d cluster lifecycle on the isolated rootless engine.
# Every k3d invocation receives one private single-file KUBECONFIG and an
# isolated engine endpoint; the caller's default kubeconfig is never merged.
# shellcheck shell=bash

k3d_resolve_engine() {
  local marker="$K3D_DIR/engine"
  if [[ -f "$marker" && ! -L "$marker" ]]; then
    local recorded
    recorded="$(cat -- "$marker")"
    case "$recorded" in
      podman | docker) ;;
      *) die "invalid recorded engine in $marker" ;;
    esac
    if ((ENGINE_EXPLICIT == 1)) && [[ "$ENGINE" != "$recorded" ]]; then
      die "cluster $CLUSTER is recorded with engine $recorded, not $ENGINE"
    fi
    printf '%s\n' "$recorded"
    return 0
  fi
  printf '%s\n' "$ENGINE"
}

k3d_set_env() {
  local engine=$1
  local socket host
  socket="$(engine_socket "$engine")"
  host="unix://$socket"
  local runtime_dir
  if [[ "$engine" == "podman" ]]; then
    runtime_dir="$PODMAN_DIR/run"
  else
    runtime_dir="$DOCKER_DIR/run"
  fi
  local -a args=(
    "PATH=$PATH"
    "HOME=$K3D_DIR/home"
    "XDG_CONFIG_HOME=$K3D_DIR/config"
    "XDG_CACHE_HOME=$K3D_DIR/cache"
    "XDG_DATA_HOME=$K3D_DIR/data"
    "XDG_RUNTIME_DIR=$runtime_dir"
    "TMPDIR=$K3D_DIR/tmp"
    "KUBECONFIG=$KUBECONFIG_PRIVATE"
    "DOCKER_HOST=$host"
    "DOCKER_SOCK=$socket"
    "DOCKER_CONFIG=$K3D_DIR/docker"
    "LC_ALL=C"
  )
  if [[ "$engine" == "podman" ]]; then
    args+=(
      "CONTAINERS_CONF=$PODMAN_DIR/containers.conf"
      "CONTAINERS_STORAGE_CONF=$PODMAN_DIR/storage.conf"
      "REGISTRY_AUTH_FILE=$PODMAN_DIR/auth.json"
    )
  fi
  if [[ -n "${SSL_CERT_FILE:-}" ]]; then
    args+=("SSL_CERT_FILE=$SSL_CERT_FILE")
  fi
  K3D_ENGINE_ENV=("${args[@]}")
}

k3d_cmd() {
  local engine=$1
  shift
  k3d_set_env "$engine"
  env -i "${K3D_ENGINE_ENV[@]}" k3d "$@"
}

kubectl_private() {
  local engine=$1
  shift
  k3d_set_env "$engine"
  env -i "${K3D_ENGINE_ENV[@]}" kubectl --kubeconfig "$KUBECONFIG_PRIVATE" "$@"
}

ensure_k3d_dirs() {
  local dir
  for dir in \
    "$K3D_DIR" "$K3D_DIR/home" "$K3D_DIR/config" "$K3D_DIR/cache" \
    "$K3D_DIR/data" "$K3D_DIR/tmp" "$K3D_DIR/docker" "$K3D_DIR/fixtures"; do
    ensure_dir "$dir" 700
  done
}

ensure_private_kubeconfig() {
  ensure_k3d_dirs
  [[ "$KUBECONFIG_PRIVATE" != *:* ]] || die "private KUBECONFIG must be a single path"
  if [[ ! -f "$KUBECONFIG_PRIVATE" ]]; then
    local content
    content='apiVersion: v1
kind: Config
clusters: []
contexts: []
users: []
preferences: {}
'
    write_file_private "$KUBECONFIG_PRIVATE" "$content"
  else
    [[ ! -L "$KUBECONFIG_PRIVATE" ]] || die "private KUBECONFIG must not be a symlink"
    [[ "$(stat -c '%u' -- "$KUBECONFIG_PRIVATE")" == "$(uid_now)" ]] \
      || die "private KUBECONFIG is not owned by uid $(uid_now)"
    local mode
    mode="$(stat -c '%a' -- "$KUBECONFIG_PRIVATE")"
    [[ "${mode: -2}" == "00" ]] || die "private KUBECONFIG must be private (0600): mode $mode"
  fi
}

require_engine_ready() {
  local engine=$1
  local state
  state="$(engine_state "$engine")"
  if [[ "$state" != "healthy" ]]; then
    die "isolated $engine engine is $state; run infra $engine start first"
  fi
}

k3d_cluster_exists_engine() {
  local engine=$1
  local out
  out="$(k3d_cmd "$engine" cluster list "$CLUSTER" --no-headers 2>/dev/null || true)"
  printf '%s\n' "$out" | awk '{ print $1 }' | grep -Fxq -- "$CLUSTER"
}

k3d_cluster_state() {
  local engine
  if ! engine="$(k3d_resolve_engine 2>/dev/null)"; then
    printf 'unknown\n'
    return 0
  fi
  local state
  state="$(engine_state "$engine")"
  if [[ "$state" != "healthy" ]]; then
    printf 'unknown-%s-%s\n' "$engine" "$state"
    return 0
  fi
  if k3d_cluster_exists_engine "$engine"; then
    printf 'present\n'
  else
    printf 'absent\n'
  fi
}

load_archive_refs() {
  local engine=$1
  local archive=$2
  local output
  output="$(engine_load_archive "$engine" "$archive" 2>&1)" \
    || die "failed to load local archive into isolated $engine engine: $archive"
  printf '%s\n' "$output" | sed -n 's/^Loaded image: //p'
}

k3d_create() {
  local servers=1
  local agents=0
  local k3s_image=""
  local image_archive=""
  local timeout_arg=""
  while (($#)); do
    case "$1" in
      --servers)
        (($# >= 2)) || die "--servers requires a value"
        servers=$2
        shift 2
        ;;
      --servers=*)
        servers=${1#--servers=}
        shift
        ;;
      --agents)
        (($# >= 2)) || die "--agents requires a value"
        agents=$2
        shift 2
        ;;
      --agents=*)
        agents=${1#--agents=}
        shift
        ;;
      --k3s-image)
        (($# >= 2)) || die "--k3s-image requires a value"
        k3s_image=$2
        shift 2
        ;;
      --k3s-image=*)
        k3s_image=${1#--k3s-image=}
        shift
        ;;
      --image-archive)
        (($# >= 2)) || die "--image-archive requires a path"
        image_archive=$2
        shift 2
        ;;
      --image-archive=*)
        image_archive=${1#--image-archive=}
        shift
        ;;
      --timeout)
        (($# >= 2)) || die "--timeout requires a value"
        timeout_arg=$2
        shift 2
        ;;
      --timeout=*)
        timeout_arg=${1#--timeout=}
        shift
        ;;
      *)
        die "unknown k3d create option: $1"
        ;;
    esac
  done
  if [[ ! "$servers" =~ ^[0-9]+$ ]] || ((servers < 1)); then
    die "invalid --servers value: $servers (must be a positive integer)"
  fi
  if [[ ! "$agents" =~ ^[0-9]+$ ]]; then
    die "invalid --agents value: $agents (must be a non-negative integer)"
  fi
  if [[ -n "$image_archive" ]]; then
    [[ -f "$image_archive" && -r "$image_archive" ]] \
      || die "image archive is not a readable file: $image_archive"
    [[ ! -L "$image_archive" ]] || die "image archive must not be a symlink: $image_archive"
  fi
  need k3d
  need kubectl
  need jq
  require_prepared
  local engine
  engine="$(k3d_resolve_engine)"
  require_engine_ready "$engine"
  ensure_private_kubeconfig
  local default_state
  default_state="$(default_kube_state)"
  if k3d_cluster_exists_engine "$engine"; then
    die "cluster $CLUSTER already exists on the isolated $engine engine; delete it before creating again"
  fi

  if [[ "$engine" == "podman" ]]; then
    ensure_podman_network
  else
    ensure_docker_network
  fi

  if [[ -n "$image_archive" ]]; then
    local loaded_ref
    loaded_ref="$(load_archive_refs "$engine" "$image_archive" | tail -n 1)"
    if [[ -z "$k3s_image" ]]; then
      [[ -n "$loaded_ref" ]] \
        || die "could not determine an image reference from $image_archive; pass --k3s-image"
      k3s_image="$loaded_ref"
    fi
  fi

  write_file_private "$K3D_DIR/engine" "$engine"$'\n'
  write_file_private "$K3D_DIR/creating" "cluster=$CLUSTER"$'\n'

  local -a create_args=(
    cluster create "$CLUSTER"
    --servers "$servers"
    --agents "$agents"
    --network "$NETWORK"
    --kubeconfig-update-default=false
    --kubeconfig-switch-context=false
  )
  if [[ -n "$k3s_image" ]]; then
    create_args+=(--image "$k3s_image")
  fi
  if [[ -n "$timeout_arg" ]]; then
    create_args+=(--timeout "$timeout_arg")
  fi
  umask 077
  if ! k3d_cmd "$engine" "${create_args[@]}" \
    </dev/null >> "$ROOT/logs/k3d-create.log" 2>&1; then
    assert_default_kube_unchanged "$default_state"
    die "k3d cluster create failed; see $ROOT/logs/k3d-create.log (markers retained for cleanup)"
  fi

  local tmp_kube="$KUBECONFIG_PRIVATE.tmp.$$"
  if ! k3d_cmd "$engine" kubeconfig get "$CLUSTER" > "$tmp_kube" 2>> "$ROOT/logs/k3d-create.log"; then
    rm -f -- "$tmp_kube"
    assert_default_kube_unchanged "$default_state"
    die "k3d cluster was created but its private kubeconfig could not be retrieved; see $ROOT/logs/k3d-create.log"
  fi
  if [[ ! -s "$tmp_kube" ]]; then
    rm -f -- "$tmp_kube"
    assert_default_kube_unchanged "$default_state"
    die "k3d returned an empty kubeconfig for $CLUSTER"
  fi
  chmod 600 -- "$tmp_kube"
  mv -f -- "$tmp_kube" "$KUBECONFIG_PRIVATE"
  mv -f -- "$K3D_DIR/creating" "$K3D_DIR/created"
  assert_default_kube_unchanged "$default_state"
  note "k3d: created cluster $CLUSTER ($servers server, $agents agent) on isolated $engine"
  note "k3d: private single-file kubeconfig $KUBECONFIG_PRIVATE (default kubeconfig unchanged)"
}

k3d_status() {
  (($# == 0)) || die "usage: infra [--root DIR] k3d status"
  require_prepared
  local engine
  engine="$(k3d_resolve_engine)"
  local state
  state="$(engine_state "$engine")"
  note "k3d: engine=$engine state=$state"
  note "k3d: cluster=$CLUSTER kubeconfig=$KUBECONFIG_PRIVATE"
  if [[ "$state" != "healthy" ]]; then
    return 1
  fi
  local default_state
  default_state="$(default_kube_state)"
  if ! k3d_cluster_exists_engine "$engine"; then
    note "k3d: cluster absent"
    assert_default_kube_unchanged "$default_state"
    return 1
  fi
  k3d_cmd "$engine" cluster list "$CLUSTER" --no-headers 2>/dev/null || true
  if [[ -f "$KUBECONFIG_PRIVATE" ]]; then
    local mode
    mode="$(stat -c '%a' -- "$KUBECONFIG_PRIVATE")"
    note "k3d: kubeconfig mode=$mode"
    if ! kubectl_private "$engine" get nodes --no-headers 2>/dev/null; then
      note "k3d: nodes not ready or kubeconfig unreachable"
    fi
  else
    note "k3d: private kubeconfig missing"
  fi
  assert_default_kube_unchanged "$default_state"
  return 0
}

k3d_start_stop() {
  local action=$1
  (($# == 1)) || die "usage: infra [--root DIR] k3d $action"
  need k3d
  need kubectl
  require_prepared
  local engine
  engine="$(k3d_resolve_engine)"
  require_engine_ready "$engine"
  ensure_private_kubeconfig
  local default_state
  default_state="$(default_kube_state)"
  if ! k3d_cluster_exists_engine "$engine"; then
    die "cluster $CLUSTER does not exist"
  fi
  if ! k3d_cmd "$engine" cluster "$action" "$CLUSTER" \
    </dev/null >> "$ROOT/logs/k3d-$action.log" 2>&1; then
    assert_default_kube_unchanged "$default_state"
    die "k3d cluster $action failed; see $ROOT/logs/k3d-$action.log"
  fi
  assert_default_kube_unchanged "$default_state"
  note "k3d: $action completed for cluster $CLUSTER"
}

k3d_delete_cluster_internal() {
  local engine=$1
  need k3d
  need kubectl
  local default_state
  default_state="$(default_kube_state)"
  if k3d_cluster_exists_engine "$engine"; then
    ensure_private_kubeconfig
    if ! k3d_cmd "$engine" cluster delete "$CLUSTER" \
      </dev/null >> "$ROOT/logs/k3d-delete.log" 2>&1; then
      assert_default_kube_unchanged "$default_state"
      die "k3d cluster delete failed; see $ROOT/logs/k3d-delete.log"
    fi
    assert_default_kube_unchanged "$default_state"
    note "k3d: deleted cluster $CLUSTER on isolated $engine"
  else
    note "k3d: cluster $CLUSTER already absent"
  fi
  assert_default_kube_unchanged "$default_state"
  rm -f -- "$K3D_DIR/creating" "$K3D_DIR/created" "$K3D_DIR/fixture-applied"
  rm -f -- "$KUBECONFIG_PRIVATE"
  rm -f -- "$K3D_DIR/engine"
}

k3d_delete() {
  (($# == 0)) || die "usage: infra [--root DIR] k3d delete"
  need k3d
  need kubectl
  require_prepared
  local engine
  engine="$(k3d_resolve_engine)"
  require_engine_ready "$engine"
  k3d_delete_cluster_internal "$engine"
}

k3d_import() {
  (($# >= 1)) || die "usage: infra [--root DIR] k3d import <archive|image> [more...]"
  need k3d
  need kubectl
  require_prepared
  local engine
  engine="$(k3d_resolve_engine)"
  require_engine_ready "$engine"
  ensure_private_kubeconfig
  local default_state
  default_state="$(default_kube_state)"
  if ! k3d_cluster_exists_engine "$engine"; then
    die "cluster $CLUSTER does not exist"
  fi
  local -a refs=()
  local arg ref
  local -a archive_refs=()
  for arg in "$@"; do
    if [[ -f "$arg" ]]; then
      mapfile -t archive_refs < <(load_archive_refs "$engine" "$arg")
      ((${#archive_refs[@]} > 0)) \
        || die "could not determine an image reference from archive $arg"
      for ref in "${archive_refs[@]}"; do
        refs+=("$ref")
      done
    else
      refs+=("$arg")
    fi
  done
  if ! k3d_cmd "$engine" image import --cluster "$CLUSTER" "${refs[@]}" \
    </dev/null >> "$ROOT/logs/k3d-import.log" 2>&1; then
    assert_default_kube_unchanged "$default_state"
    die "k3d image import failed; see $ROOT/logs/k3d-import.log"
  fi
  assert_default_kube_unchanged "$default_state"
  note "k3d: imported local image(s) into cluster $CLUSTER"
}

k3d_import_archive_into_cluster() {
  local engine=$1
  local archive=$2
  [[ -f "$archive" && -r "$archive" ]] || die "image archive is not readable: $archive"
  local ref
  ref="$(load_archive_refs "$engine" "$archive" | tail -n 1)"
  [[ -n "$ref" ]] || die "could not determine image reference from $archive"
  if ! k3d_cmd "$engine" image import --cluster "$CLUSTER" "$ref" \
    </dev/null >> "$ROOT/logs/k3d-import.log" 2>&1; then
    die "k3d image import failed; see $ROOT/logs/k3d-import.log"
  fi
  printf '%s\n' "$ref"
}

cmd_k3d() {
  local sub=${1:-}
  [[ -n "$sub" ]] || die "usage: infra [--root DIR] k3d create|status|start|stop|delete|import|fixture ..."
  shift
  case "$sub" in
    create) k3d_create "$@" ;;
    status) k3d_status "$@" ;;
    start) k3d_start_stop start "$@" ;;
    stop) k3d_start_stop stop "$@" ;;
    delete) k3d_delete "$@" ;;
    import) k3d_import "$@" ;;
    fixture) cmd_fixture "$@" ;;
    *) die "unknown k3d command: $sub" ;;
  esac
}
