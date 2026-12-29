#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: local-docker-controller.sh <command> [options]

commands:
  export <artifact-directory>
      Build the controller-only image from the current working candidate and write
      a Docker-loadable archive. Does not require a Docker daemon.
  load <artifact-directory>
      Load image.tar into the local default Docker Engine.
  run <artifact-directory> --config <patch-file> [options]
      Start an isolated controller container from an already loaded image.
      Options: --name NAME (default: grimoire-local)
               --port PORT (default: 3000)
               --subnet CIDR (default: 10.89.52.0/24)
               --ip ADDRESS (default: 10.89.52.2)
  stop [--name NAME]
      Stop the helper-owned container; keep its state volume.
  cleanup [--name NAME]
      Remove the helper-owned container, network and state volume.
EOF
}

fail() {
  printf 'local-docker-controller: %s\n' "$*" >&2
  exit 1
}

require_value() {
  if [[ $# -lt 2 ]]; then
    usage
    exit 2
  fi
}

validate_name() {
  [[ "$1" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || fail "invalid instance name: $1"
}

validate_port() {
  [[ "$1" =~ ^[0-9]+$ ]] || fail "invalid port: $1"
  local port=$((10#$1))
  ((port >= 1 && port <= 65535)) || fail "invalid port: $1"
}

# Keep all Docker commands on a local engine. Never honor a remote context or
# remote DOCKER_HOST; a local unix-socket DOCKER_HOST is allowed for rootless
# engines.
assert_local_docker() {
  command -v docker >/dev/null 2>&1 || fail "docker CLI is required"
  if [[ -n "${DOCKER_HOST:-}" ]]; then
    case "$DOCKER_HOST" in
      unix://*) ;;
      *) fail "local Docker only: refusing DOCKER_HOST=$DOCKER_HOST" ;;
    esac
    return
  fi
  local endpoint
  endpoint=$(
    env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
      docker --context default context inspect default --format '{{.Endpoints.docker.Host}}'
  ) || fail "unable to inspect the default Docker context"
  case "$endpoint" in
    unix://*) ;;
    *) fail "local Docker only: default context endpoint is $endpoint" ;;
  esac
}

docker_local() {
  local -a command=(docker)
  if [[ -n "${DOCKER_HOST:-}" ]]; then
    case "$DOCKER_HOST" in
      unix://*) command+=(--host "$DOCKER_HOST") ;;
      *) fail "local Docker only: refusing DOCKER_HOST=$DOCKER_HOST" ;;
    esac
  else
    command+=(--context default)
  fi
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    "${command[@]}" "$@"
}

resolve_artifact() {
  local artifact=$1
  [[ -d "$artifact" ]] || fail "artifact directory does not exist: $artifact"
  artifact=$(realpath -e -- "$artifact") || fail "cannot resolve artifact directory: $artifact"
  [[ -f "$artifact/image.tar" ]] || fail "missing archive: $artifact/image.tar"
  [[ -f "$artifact/image-ref.txt" ]] || fail "missing image reference: $artifact/image-ref.txt"
  printf '%s\n' "$artifact"
}

read_image_ref() {
  local artifact=$1 image_ref
  image_ref=$(<"$artifact/image-ref.txt")
  [[ -n "$image_ref" && "$image_ref" != *[[:space:]]* ]] ||
    fail "invalid image reference in $artifact/image-ref.txt"
  printf '%s\n' "$image_ref"
}

resource_names() {
  local kind=$1 name=$2
  case "$kind" in
    container)
      docker_local container ls --all --filter "name=$name" --format '{{.Names}}'
      ;;
    network)
      docker_local network ls --filter "name=$name" --format '{{.Name}}'
      ;;
    volume)
      docker_local volume ls --filter "name=$name" --format '{{.Name}}'
      ;;
    image)
      docker_local image ls --filter "reference=$name" --format '{{.Repository}}:{{.Tag}}'
      ;;
    *) fail "unknown Docker resource kind: $kind" ;;
  esac
}

resource_present() {
  local kind=$1 name=$2 names existing
  names=$(resource_names "$kind" "$name") ||
    fail "cannot query Docker $kind: $name"
  while IFS= read -r existing; do
    if [[ "$existing" == "$name" ]]; then
      return 0
    fi
  done <<<"$names"
  return 1
}

container_present() {
  resource_present container "$1"
}

network_present() {
  resource_present network "$1"
}

volume_present() {
  resource_present volume "$1"
}

image_present() {
  resource_present image "$1"
}

readonly MANAGER_LABEL_KEY='grimoire.local.manager'
readonly MANAGER_LABEL_VALUE='local-docker-controller'
readonly INSTANCE_LABEL_KEY='grimoire.local.instance'
readonly CONTAINER_LABEL_FORMAT='{{with .Config.Labels}}{{index . "grimoire.local.manager"}}|{{index . "grimoire.local.instance"}}{{end}}'
readonly RESOURCE_LABEL_FORMAT='{{with .Labels}}{{index . "grimoire.local.manager"}}|{{index . "grimoire.local.instance"}}{{end}}'

resource_identity() {
  local kind=$1 name=$2
  case "$kind" in
    container) docker_local container inspect --format "$CONTAINER_LABEL_FORMAT" "$name" ;;
    network) docker_local network inspect --format "$RESOURCE_LABEL_FORMAT" "$name" ;;
    volume) docker_local volume inspect --format "$RESOURCE_LABEL_FORMAT" "$name" ;;
    *) fail "unknown Docker resource kind: $kind" ;;
  esac
}

assert_owned() {
  local kind=$1 instance=$2 resource=$3 identity
  identity=$(resource_identity "$kind" "$resource") ||
    fail "cannot inspect Docker $kind: $resource"
  [[ "$identity" == "$MANAGER_LABEL_VALUE|$instance" ]] ||
    fail "refusing to modify pre-existing Docker $kind: $resource"
}

container_running() {
  local name=$1 running
  running=$(docker_local container inspect --format '{{.State.Running}}' "$name") ||
    fail "cannot inspect container: $name"
  [[ "$running" == true ]]
}

cmd=${1:-}
case "$cmd" in
  export | load | run | stop | cleanup) shift ;;
  -h | --help)
    usage
    exit 0
    ;;
  *)
    usage
    exit 2
    ;;
esac

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)

case "$cmd" in
  export)
    [[ $# -eq 1 ]] || {
      usage
      exit 2
    }
    [[ "$1" != -* ]] || {
      usage
      exit 2
    }
    artifact=$1
    if [[ "$artifact" != /* ]]; then
      artifact="$PWD/$artifact"
    fi
    artifact=$(realpath -m -- "$artifact") || fail "cannot resolve artifact directory: $artifact"
    bash "$repo_root/scripts/ci/export-image.sh" "$artifact"
    image_ref=$(read_image_ref "$artifact")
    printf 'image reference: %s\n' "$image_ref"
    ;;

  load)
    [[ $# -eq 1 && "$1" != -* ]] || {
      usage
      exit 2
    }
    assert_local_docker
    artifact=$(resolve_artifact "$1")
    if [[ -f "$artifact/image.tar.sha256" ]]; then
      command -v sha256sum >/dev/null 2>&1 ||
        fail "sha256sum is required to verify $artifact/image.tar"
      if ! (cd "$artifact" && sha256sum --check --status image.tar.sha256); then
        fail "image archive checksum verification failed: $artifact/image.tar"
      fi
    fi
    image_ref=$(read_image_ref "$artifact")
    docker_local load -i "$artifact/image.tar"
    docker_local image inspect "$image_ref" >/dev/null ||
      fail "loaded archive does not contain $image_ref"
    printf 'loaded %s\n' "$image_ref"
    ;;

  run)
    artifact=
    config=
    name=grimoire-local
    port=3000
    subnet=10.89.52.0/24
    ip=10.89.52.2
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --config)
          require_value "$@"
          config=$2
          shift 2
          ;;
        --name)
          require_value "$@"
          name=$2
          shift 2
          ;;
        --port)
          require_value "$@"
          port=$2
          shift 2
          ;;
        --subnet)
          require_value "$@"
          subnet=$2
          shift 2
          ;;
        --ip)
          require_value "$@"
          ip=$2
          shift 2
          ;;
        -h | --help)
          usage
          exit 0
          ;;
        -*)
          fail "unknown option: $1"
          ;;
        *)
          [[ -z "$artifact" ]] || fail "unexpected argument: $1"
          artifact=$1
          shift
          ;;
      esac
    done
    [[ -n "$artifact" ]] || {
      usage
      exit 2
    }
    [[ -n "$config" ]] || fail "--config is required"
    validate_name "$name"
    validate_port "$port"
    assert_local_docker
    artifact=$(resolve_artifact "$artifact")
    config=$(realpath -e -- "$config") || fail "config file does not exist: $config"
    [[ -f "$config" && -r "$config" ]] || fail "config is not a readable file: $config"
    image_ref=$(read_image_ref "$artifact")
    if ! image_present "$image_ref"; then
      fail "image is not loaded in local Docker: $image_ref (run load $artifact)"
    fi

    network="${name}-net"
    volume="${name}-state"
    container_exists=0
    network_exists=0
    volume_exists=0

    if container_present "$name"; then
      assert_owned container "$name" "$name"
      if container_running "$name"; then
        fail "container is already running: $name (run stop $name first)"
      fi
      container_exists=1
    fi
    if network_present "$network"; then
      assert_owned network "$name" "$network"
      network_exists=1
    fi
    if volume_present "$volume"; then
      assert_owned volume "$name" "$volume"
      volume_exists=1
    fi

    created_network=0
    created_volume=0
    if ((!network_exists)); then
      docker_local network create --driver bridge --subnet "$subnet" \
        --label "$MANAGER_LABEL_KEY=$MANAGER_LABEL_VALUE" \
        --label "$INSTANCE_LABEL_KEY=$name" \
        "$network" >/dev/null
      created_network=1
    fi
    if ((!volume_exists)); then
      if ! docker_local volume create \
        --label "$MANAGER_LABEL_KEY=$MANAGER_LABEL_VALUE" \
        --label "$INSTANCE_LABEL_KEY=$name" \
        "$volume" >/dev/null; then
        if ((created_network)); then
          docker_local network rm "$network" >/dev/null 2>&1 || true
        fi
        fail "failed to create state volume: $volume"
      fi
      created_volume=1
    fi

    if ((container_exists)); then
      docker_local rm "$name" >/dev/null
    fi

    if ! docker_local run --detach --pull=never \
      --name "$name" \
      --label "$MANAGER_LABEL_KEY=$MANAGER_LABEL_VALUE" \
      --label "$INSTANCE_LABEL_KEY=$name" \
      --read-only \
      --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
      --cap-drop ALL \
      --security-opt no-new-privileges:true \
      --network "$network" \
      --ip "$ip" \
      --publish "127.0.0.1:${port}:3000" \
      --volume "${volume}:/var/lib/grimoire:rw" \
      --volume "${config}:/etc/grimoire/controller.patch.yml:ro" \
      --env GRIMOIRE_CONFIG=/etc/grimoire/controller.patch.yml \
      "$image_ref" web \
      --host "$ip" \
      --port 3000 \
      --public-url "http://127.0.0.1:${port}" \
      --trusted-host "127.0.0.1:${port}" >/dev/null; then
      if ((created_volume)); then
        docker_local volume rm "$volume" >/dev/null 2>&1 || true
      fi
      if ((created_network)); then
        docker_local network rm "$network" >/dev/null 2>&1 || true
      fi
      fail "failed to start container: $name"
    fi
    printf 'container: %s\nweb: http://127.0.0.1:%s\n' "$name" "$port"
    ;;

  stop)
    name=grimoire-local
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --name)
          require_value "$@"
          name=$2
          shift 2
          ;;
        -h | --help)
          usage
          exit 0
          ;;
        *)
          fail "unexpected argument: $1"
          ;;
      esac
    done
    validate_name "$name"
    assert_local_docker
    if ! container_present "$name"; then
      printf 'container %s is not present\n' "$name"
      exit 0
    fi
    assert_owned container "$name" "$name"
    if container_running "$name"; then
      docker_local stop "$name" >/dev/null
    fi
    printf 'stopped %s\n' "$name"
    ;;

  cleanup)
    name=grimoire-local
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --name)
          require_value "$@"
          name=$2
          shift 2
          ;;
        -h | --help)
          usage
          exit 0
          ;;
        *)
          fail "unexpected argument: $1"
          ;;
      esac
    done
    validate_name "$name"
    assert_local_docker
    network="${name}-net"
    volume="${name}-state"
    container_exists=0
    network_exists=0
    volume_exists=0
    if container_present "$name"; then
      assert_owned container "$name" "$name"
      container_exists=1
    fi
    if network_present "$network"; then
      assert_owned network "$name" "$network"
      network_exists=1
    fi
    if volume_present "$volume"; then
      assert_owned volume "$name" "$volume"
      volume_exists=1
    fi
    if ((container_exists)); then
      if container_running "$name"; then
        docker_local stop "$name" >/dev/null
      fi
      docker_local rm "$name" >/dev/null
    fi
    if ((network_exists)); then
      docker_local network rm "$network" >/dev/null
    fi
    if ((volume_exists)); then
      docker_local volume rm "$volume" >/dev/null
    fi
    printf 'cleaned up %s\n' "$name"
    ;;
esac
