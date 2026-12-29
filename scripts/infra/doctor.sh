# Read-only deployment diagnostics for the isolated infra root.
# Never writes files, starts services/engines, creates pods, or prints secrets.
# shellcheck shell=bash

doctor_usage() {
  cat <<'EOF'
usage: infra [--root DIR] [--engine podman|docker] doctor [--json]

Read-only deployment diagnostics for this isolated infra root. Reports engine
reachability, cluster readiness, image and protocol metadata, confinement
prerequisites, configured PostgreSQL and optional Valkey availability, and
whether actual execution evidence exists. It never starts an engine or service,
launches a probe or pod, or changes host, kubeconfig, or root state.
EOF
}

doctor_file_private() {
  local path=$1 mode
  [[ -f "$path" && ! -L "$path" ]] || return 1
  [[ "$(stat -c '%u' -- "$path" 2>/dev/null || true)" == "$(uid_now)" ]] || return 1
  mode="$(stat -c '%a' -- "$path" 2>/dev/null || true)"
  [[ "${mode: -2}" == "00" ]]
}

doctor_read_marker() {
  local path=$1
  [[ -f "$path" && ! -L "$path" ]] || return 1
  head -n 1 -- "$path" 2>/dev/null | tr -d '\r'
}

doctor_valid_port() {
  local value=$1 n
  [[ "$value" =~ ^[0-9]+$ ]] || return 1
  n=$((10#$value))
  ((n >= 1 && n <= 65535))
}

doctor_docker_cmd() {
  docker_set_env
  timeout 15 env -i "${DOCKER_ENV[@]}" docker "$@"
}

doctor_kubectl_raw() {
  local engine=$1 path=$2
  kubectl_private "$engine" --cache-dir /dev/null --request-timeout=5s \
    get --raw "$path" 2>/dev/null || true
}

doctor_collect_root() {
  local state detail mode pg_port pg_user pg_db valkey_port
  if [[ ! -e "$ROOT" && ! -L "$ROOT" ]]; then
    state="not_prepared"
    detail="root does not exist (run infra prepare)"
  elif [[ -L "$ROOT" ]]; then
    state="invalid"
    detail="root must not be a symlink"
  elif [[ ! -d "$ROOT" ]]; then
    state="invalid"
    detail="root is not a directory"
  elif [[ "$(stat -c '%u' -- "$ROOT" 2>/dev/null || true)" != "$(uid_now)" ]]; then
    state="invalid"
    detail="root is not owned by uid $(uid_now)"
  else
    mode="$(stat -c '%a' -- "$ROOT" 2>/dev/null || true)"
    if [[ "${mode: -2}" != "00" ]]; then
      state="invalid"
      detail="root is group/world accessible (mode $mode)"
    elif [[ ! -e "$MANIFEST" && ! -L "$MANIFEST" ]]; then
      state="not_prepared"
      detail="manifest missing (run infra prepare)"
    elif [[ -L "$MANIFEST" || ! -f "$MANIFEST" ]]; then
      state="invalid"
      detail="manifest is not a regular file"
    elif ! jq -e \
      --arg root "$ROOT" \
      --arg instance "$INSTANCE" \
      --argjson uid "$(uid_now)" \
      '.schema == 1 and .root == $root and .instance == $instance and .owner_uid == $uid' \
      "$MANIFEST" >/dev/null 2>&1; then
      state="invalid"
      detail="manifest does not match this root, instance, and uid"
    elif ! jq -e \
      --arg podman_socket "$PODMAN_SOCKET" \
      --arg network "$NETWORK" \
      --arg cluster "$CLUSTER" \
      --arg kubeconfig "$KUBECONFIG_PRIVATE" \
      --arg fixture_namespace "$FIXTURE_NAMESPACE" \
      --arg controller_namespace "$CONTROLLER_NAMESPACE" \
      '.podman.socket == $podman_socket and .podman.network == $network
        and .k3d.cluster == $cluster and .k3d.kubeconfig == $kubeconfig
        and .k3d.fixture_namespace == $fixture_namespace
        and .k3d.controller_namespace == $controller_namespace' \
      "$MANIFEST" >/dev/null 2>&1; then
      state="invalid"
      detail="manifest resource paths do not match this isolated root"
    else
      pg_port="$(jq -r '.services.postgres.port // empty' "$MANIFEST" 2>/dev/null || true)"
      pg_user="$(jq -r '.services.postgres.user // empty' "$MANIFEST" 2>/dev/null || true)"
      pg_db="$(jq -r '.services.postgres.database // empty' "$MANIFEST" 2>/dev/null || true)"
      valkey_port="$(jq -r '.services.valkey.port // empty' "$MANIFEST" 2>/dev/null || true)"
      if ! doctor_valid_port "$pg_port" \
        || ! doctor_valid_port "$valkey_port" \
        || [[ "$pg_port" == "$valkey_port" ]] \
        || [[ ! "$pg_user" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] \
        || [[ ! "$pg_db" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then
        state="invalid"
        detail="manifest service configuration is invalid"
      else
        PG_PORT=$((10#$pg_port))
        PG_USER=$pg_user
        PG_DB=$pg_db
        VALKEY_PORT=$((10#$valkey_port))
        state="prepared"
        detail="manifest matches this root and uid"
      fi
    fi
  fi

  DOCTOR_ROOT_STATE=$state
  local prepared=false
  [[ "$state" == "prepared" ]] && prepared=true
  DOCTOR_ROOT_JSON="$(jq -n \
    --arg path "$ROOT" \
    --arg status "$state" \
    --arg detail "$detail" \
    --argjson prepared "$prepared" \
    '{path: $path, status: $status, prepared: $prepared, detail: $detail}')"
}

doctor_confinement_check() {
  local name=$1 status=$2 detail=$3
  DOCTOR_CONFINEMENT_CHECKS="$(printf '%s' "$DOCTOR_CONFINEMENT_CHECKS" | jq -c \
    --arg name "$name" \
    --arg status "$status" \
    --arg detail "$detail" \
    '. + [{name: $name, status: $status, detail: $detail}]')"
}

doctor_collect_confinement() {
  DOCTOR_CONFINEMENT_CHECKS='[]'
  local detail max_ns clone status

  if ((EUID != 0)); then
    doctor_confinement_check "non-root" "pass" "uid $(uid_now) is non-root"
  else
    doctor_confinement_check "non-root" "fail" "infra must run as a non-root user"
  fi

  max_ns=""
  if [[ -r /proc/sys/user/max_user_namespaces ]]; then
    max_ns="$(tr -d '[:space:]' < /proc/sys/user/max_user_namespaces 2>/dev/null || true)"
  fi
  if [[ "$max_ns" =~ ^[0-9]+$ ]] && ((10#$max_ns > 0)); then
    clone=""
    if [[ -r /proc/sys/kernel/unprivileged_userns_clone ]]; then
      clone="$(tr -d '[:space:]' < /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || true)"
    fi
    if [[ -n "$clone" && "$clone" != "1" ]]; then
      doctor_confinement_check "user-namespaces" "fail" \
        "kernel.unprivileged_userns_clone is $clone (max_user_namespaces=$max_ns)"
    else
      doctor_confinement_check "user-namespaces" "pass" \
        "max_user_namespaces=$max_ns; unprivileged_userns_clone not disabled"
    fi
  else
    doctor_confinement_check "user-namespaces" "fail" \
      "user.max_user_namespaces=${max_ns:-unreadable}"
  fi

  if detail="$(preflight_controllers 2>&1)"; then
    doctor_confinement_check "cgroup-delegation" "pass" "$detail"
  else
    doctor_confinement_check "cgroup-delegation" "fail" "$detail"
  fi

  if [[ -r /etc/resolv.conf ]] && grep -Eq '^[[:space:]]*nameserver[[:space:]]' /etc/resolv.conf; then
    doctor_confinement_check "host-dns" "pass" "/etc/resolv.conf has a nameserver"
  else
    doctor_confinement_check "host-dns" "fail" "/etc/resolv.conf has no nameserver"
  fi

  if detail="$(docker_prereqs_check 2>&1)"; then
    doctor_confinement_check "rootless-docker-prereqs" "pass" \
      "subuid/subgid entries, uidmap helpers, dockerd-rootless, rootlesskit and docker CLI present"
  else
    detail="$(printf '%s' "$detail" | tr '\n' ' ')"
    doctor_confinement_check "rootless-docker-prereqs" "fail" "$detail"
  fi

  if command -v podman >/dev/null 2>&1; then
    doctor_confinement_check "podman-cli" "pass" "podman CLI present"
  else
    doctor_confinement_check "podman-cli" "fail" "podman CLI missing from PATH"
  fi

  if command -v k3d >/dev/null 2>&1 && command -v kubectl >/dev/null 2>&1; then
    doctor_confinement_check "k3d-cli" "pass" "k3d and kubectl CLIs present"
  else
    doctor_confinement_check "k3d-cli" "fail" "k3d and kubectl are required"
  fi

  doctor_confinement_check "userns-runtime" "not_tested" \
    "doctor does not run an active namespace probe; run infra preflight separately"

  DOCTOR_CONFINEMENT_FAILURES="$(printf '%s' "$DOCTOR_CONFINEMENT_CHECKS" | jq \
    '[.[] | select(.status == "fail")] | length')"
  if [[ "$DOCTOR_CONFINEMENT_FAILURES" != "0" ]]; then
    status="fail"
  else
    status="pass"
  fi
  DOCTOR_CONFINEMENT_JSON="$(jq -n \
    --arg status "$status" \
    --argjson checks "$DOCTOR_CONFINEMENT_CHECKS" \
    '{status: $status, checks: $checks, userns_runtime_probe: "not_run"}')"
}

doctor_engine_socket_json() {
  local engine=$1 path state meta='null' network='null' info raw
  if [[ "$engine" == "podman" ]]; then
    path="$PODMAN_SOCKET"
    state="$(podman_state 2>/dev/null || true)"
  else
    path="$DOCKER_SOCKET"
    state="$(docker_state 2>/dev/null || true)"
  fi
  [[ -n "$state" ]] || state="unknown"

  if [[ "$state" == "healthy" ]]; then
    if [[ "$engine" == "podman" ]]; then
      info="$(podman_api info --format json 2>/dev/null || true)"
      if [[ -n "$info" ]]; then
        meta="$(printf '%s' "$info" | jq -c \
          '{rootless: (.host.security.rootless // null),
            graph_root: (.store.graphRoot // null),
            run_root: (.store.runRoot // null),
            network_backend: (.host.networkBackend // null),
            version: (.version.Version // null)}' 2>/dev/null || printf 'null')"
      fi
      if raw="$(podman_api network inspect "$NETWORK" 2>/dev/null)"; then
        network="$(printf '%s' "$raw" | jq -c --arg name "$NETWORK" \
          'if type == "array" then .[0] else . end
           | {name: (.name // .Name // $name), exists: true, dns_enabled: (.dns_enabled // null)}' \
          2>/dev/null || printf 'null')"
      fi
    else
      info="$(docker_info_json 2>/dev/null || true)"
      if [[ -n "$info" ]]; then
        meta="$(printf '%s' "$info" | jq -c \
          '{rootless: ((.SecurityOptions // []) | map(tostring) | any(test("rootless"))),
            docker_root_dir: (.DockerRootDir // null),
            server_version: (.ServerVersion // null),
            driver: (.Driver // null)}' 2>/dev/null || printf 'null')"
      fi
      if raw="$(doctor_docker_cmd network inspect "$NETWORK" 2>/dev/null)"; then
        network="$(printf '%s' "$raw" | jq -c --arg name "$NETWORK" \
          'if type == "array" then .[0] else . end
           | {name: (.Name // $name), exists: true, dns_enabled: null, driver: (.Driver // null)}' \
          2>/dev/null || printf 'null')"
      fi
    fi
  fi

  if [[ "$network" == "null" ]]; then
    network="$(jq -n --arg name "$NETWORK" \
      '{name: $name, exists: false, dns_enabled: null}')"
  fi

  local reachable=false
  [[ "$state" == "healthy" ]] && reachable=true
  jq -n \
    --arg path "$path" \
    --arg state "$state" \
    --argjson reachable "$reachable" \
    --argjson metadata "$meta" \
    --argjson network "$network" \
    '{path: $path, state: $state, reachable: $reachable, metadata: $metadata, network: $network}'
}

doctor_collect_engine() {
  local recorded="" marker_error="" selected="$ENGINE" mismatch=false reason
  DOCTOR_ENGINE_MARKER_ERROR=""
  DOCTOR_ENGINE_MISMATCH="false"

  if [[ "$DOCTOR_ROOT_STATE" != "prepared" ]]; then
    if [[ "$DOCTOR_ROOT_STATE" == "invalid" ]]; then
      reason="root is invalid; refusing to probe paths beneath it"
    else
      reason="root is not prepared"
    fi
    local unprepared_podman unprepared_docker
    unprepared_podman="$(jq -n --arg path "$PODMAN_SOCKET" --arg detail "$reason" \
      '{path: $path, state: "unprepared", reachable: false, metadata: null, network: null, detail: $detail}')"
    unprepared_docker="$(jq -n --arg path "$DOCKER_SOCKET" --arg detail "$reason" \
      '{path: $path, state: "unprepared", reachable: false, metadata: null, network: null, detail: $detail}')"
    DOCTOR_PODMAN_STATE="unprepared"
    DOCTOR_DOCKER_STATE="unprepared"
    DOCTOR_SELECTED_ENGINE=$selected
    DOCTOR_SELECTED_ENGINE_STATE="unprepared"
    DOCTOR_ENGINE_JSON="$(jq -n \
      --arg selected "$selected" \
      --arg requested "$ENGINE" \
      --argjson mismatch "$mismatch" \
      --argjson podman "$unprepared_podman" \
      --argjson docker "$unprepared_docker" \
      '{selected: $selected, requested: $requested, recorded: null, mismatch: $mismatch,
        marker_error: null, reachable: false, sockets: {podman: $podman, docker: $docker}}')"
    return 0
  fi

  if [[ -L "$K3D_DIR/engine" || ( -e "$K3D_DIR/engine" && ! -f "$K3D_DIR/engine" ) ]]; then
    marker_error="engine marker is not a regular file"
  elif [[ -f "$K3D_DIR/engine" ]]; then
    recorded="$(doctor_read_marker "$K3D_DIR/engine" || true)"
    case "$recorded" in
      podman | docker) ;;
      *)
        marker_error="engine marker is invalid"
        recorded=""
        ;;
    esac
  fi
  if [[ -n "$recorded" ]]; then
    selected=$recorded
  fi
  if ((ENGINE_EXPLICIT == 1)) && [[ -n "$recorded" && "$ENGINE" != "$recorded" ]]; then
    mismatch=true
  fi

  local podman_json docker_json
  podman_json="$(doctor_engine_socket_json podman)"
  docker_json="$(doctor_engine_socket_json docker)"
  DOCTOR_PODMAN_STATE="$(printf '%s' "$podman_json" | jq -r '.state')"
  DOCTOR_DOCKER_STATE="$(printf '%s' "$docker_json" | jq -r '.state')"
  DOCTOR_SELECTED_ENGINE=$selected
  DOCTOR_ENGINE_MARKER_ERROR=$marker_error
  DOCTOR_ENGINE_MISMATCH=$mismatch
  DOCTOR_PODMAN_SOCKET_JSON=$podman_json
  DOCTOR_DOCKER_SOCKET_JSON=$docker_json
  if [[ "$selected" == "podman" ]]; then
    DOCTOR_SELECTED_ENGINE_STATE=$DOCTOR_PODMAN_STATE
  else
    DOCTOR_SELECTED_ENGINE_STATE=$DOCTOR_DOCKER_STATE
  fi
  DOCTOR_ENGINE_JSON="$(jq -n \
    --arg selected "$selected" \
    --arg requested "$ENGINE" \
    --arg recorded "$recorded" \
    --arg marker_error "$marker_error" \
    --argjson mismatch "$mismatch" \
    --argjson podman "$podman_json" \
    --argjson docker "$docker_json" \
    '{selected: $selected,
      requested: $requested,
      recorded: (if $recorded == "" then null else $recorded end),
      mismatch: $mismatch,
      marker_error: (if $marker_error == "" then null else $marker_error end),
      reachable: ((if $selected == "podman" then $podman else $docker end).reachable),
      sockets: {podman: $podman, docker: $docker}}')"
}

doctor_collect_pods_json() {
  local engine=$1 pods='[]' ns raw more
  for ns in "$FIXTURE_NAMESPACE" "$CONTROLLER_NAMESPACE"; do
    raw="$(doctor_kubectl_raw "$engine" "/api/v1/namespaces/$ns/pods")"
    [[ -n "$raw" ]] || continue
    more="$(printf '%s' "$raw" | jq -c --arg ns "$ns" '
      [(.items // [])[]? | {
        namespace: $ns,
        name: (.metadata.name // null),
        phase: (.status.phase // null),
        spec_images: [(.spec.containers // [])[]? | .image],
        container_statuses: [(.status.containerStatuses // [])[]?
          | {name: .name, image: .image, image_id: .imageID}]
      }]' 2>/dev/null || true)"
    [[ -n "$more" ]] || continue
    pods="$(printf '%s' "$pods" | jq -c --argjson more "$more" '. + $more' 2>/dev/null || printf '%s' "$pods")"
  done
  printf '%s' "$pods"
}

doctor_collect_cluster() {
  local engine="$DOCTOR_SELECTED_ENGINE"
  local status="unknown" present="null" ready=false nodes="null" ready_nodes="null"
  local detail="" kube_present=false kube_private=false np_present="null"
  local np_raw nodes_raw counts
  DOCTOR_PODS_JSON='null'
  DOCTOR_NETWORKPOLICY_PRESENT='null'

  if [[ "$DOCTOR_ROOT_STATE" == "invalid" ]]; then
    detail="root is invalid; refusing to probe paths beneath it"
  elif [[ "$DOCTOR_ROOT_STATE" != "prepared" ]]; then
    detail="root is not prepared"
  else
    if [[ -f "$KUBECONFIG_PRIVATE" && ! -L "$KUBECONFIG_PRIVATE" ]]; then
      kube_present=true
      if doctor_file_private "$KUBECONFIG_PRIVATE" && [[ -s "$KUBECONFIG_PRIVATE" ]]; then
        kube_private=true
      fi
    fi
    if [[ -n "$DOCTOR_ENGINE_MARKER_ERROR" ]]; then
      status="unknown"
      detail="engine marker is invalid; cluster engine cannot be resolved"
    elif [[ "$DOCTOR_SELECTED_ENGINE_STATE" != "healthy" ]]; then
      status="unknown"
      detail="isolated $engine engine is $DOCTOR_SELECTED_ENGINE_STATE"
    elif ! command -v k3d >/dev/null 2>&1 || ! command -v kubectl >/dev/null 2>&1; then
      status="unknown"
      detail="k3d or kubectl CLI missing"
    elif k3d_cluster_exists_engine "$engine"; then
      present=true
      if [[ "$kube_private" != "true" ]]; then
        status="kubeconfig_invalid"
        detail="private kubeconfig is missing, not private (0600), or not owned by uid $(uid_now)"
      else
        nodes_raw="$(doctor_kubectl_raw "$engine" "/api/v1/nodes")"
        if [[ -z "$nodes_raw" ]] \
          || ! printf '%s' "$nodes_raw" | jq -e '(.items // []) | type == "array"' >/dev/null 2>&1; then
          status="unreachable"
          detail="Kubernetes API unreachable or returned invalid node metadata through the private kubeconfig"
        else
          counts="$(printf '%s' "$nodes_raw" | jq -r \
            '[((.items // []) | length),
              ([(.items // [])[] | select(any(.status.conditions[]?; .type == "Ready" and .status == "True"))] | length)]
             | @tsv' 2>/dev/null || true)"
          if [[ -n "$counts" ]]; then
            nodes="${counts%%$'\t'*}"
            ready_nodes="${counts##*$'\t'}"
          fi
          if [[ "$nodes" =~ ^[0-9]+$ && "$ready_nodes" =~ ^[0-9]+$ ]] \
            && ((nodes > 0)) && ((nodes == ready_nodes)); then
            status="ready"
            ready=true
            detail="all $nodes node(s) Ready"
          else
            status="not_ready"
            if [[ "$nodes" =~ ^[0-9]+$ && "$ready_nodes" =~ ^[0-9]+$ ]]; then
              detail="$ready_nodes/$nodes node(s) Ready"
            else
              detail="could not parse node Ready status"
            fi
          fi
          DOCTOR_PODS_JSON="$(doctor_collect_pods_json "$engine")"
          np_raw="$(doctor_kubectl_raw "$engine" \
            "/apis/networking.k8s.io/v1/namespaces/$FIXTURE_NAMESPACE/networkpolicies/fixture-isolation")"
          if [[ -n "$np_raw" ]] \
            && printf '%s' "$np_raw" | jq -e '.metadata.name == "fixture-isolation"' >/dev/null 2>&1; then
            np_present=true
          else
            np_present=false
          fi
          DOCTOR_NETWORKPOLICY_PRESENT=$np_present
        fi
      fi
    else
      present=false
      status="absent"
      detail="cluster not created"
    fi
  fi

  local kube_json
  kube_json="$(jq -n \
    --arg path "$KUBECONFIG_PRIVATE" \
    --argjson present "$kube_present" \
    --argjson private "$kube_private" \
    '{path: $path, present: $present, private: $private}')"
  DOCTOR_CLUSTER_JSON="$(jq -n \
    --arg name "$CLUSTER" \
    --arg status "$status" \
    --arg detail "$detail" \
    --argjson present "$present" \
    --argjson ready "$ready" \
    --argjson nodes "$nodes" \
    --argjson ready_nodes "$ready_nodes" \
    --argjson kubeconfig "$kube_json" \
    --argjson networkpolicy_present "$DOCTOR_NETWORKPOLICY_PRESENT" \
    '{name: $name, status: $status, present: $present, ready: $ready,
      nodes: $nodes, ready_nodes: $ready_nodes, kubeconfig: $kubeconfig,
      fixture_networkpolicy_present: $networkpolicy_present, detail: $detail}')"
}

doctor_collect_images_protocol() {
  local recorded_refs='[]' observed='[]' kind path ref engine="$DOCTOR_SELECTED_ENGINE"
  local status="unverified" detail="" raw norm
  local proto_labels='{}' proto_status="unverified"
  local proto_detail="no protocol version metadata was exposed by engine/cluster API metadata; no compatibility claim made"

  if [[ "$DOCTOR_ROOT_STATE" == "prepared" ]]; then
    for kind in fixture-postgres fixture-valkey; do
      if [[ "$kind" == "fixture-postgres" ]]; then
        path="$K3D_DIR/fixtures/pg-image"
      else
        path="$K3D_DIR/fixtures/valkey-image"
      fi
      ref="$(doctor_read_marker "$path" || true)"
      if [[ -n "$ref" ]]; then
        recorded_refs="$(printf '%s' "$recorded_refs" | jq -c \
          --arg kind "$kind" --arg ref "$ref" '. + [{kind: $kind, ref: $ref}]')"
      fi
    done
  fi

  if [[ "$DOCTOR_ROOT_STATE" == "invalid" ]]; then
    detail="root is invalid; no image metadata inspected"
  elif [[ "$DOCTOR_ROOT_STATE" != "prepared" ]]; then
    detail="root is not prepared; no image metadata inspected"
  elif [[ "$DOCTOR_SELECTED_ENGINE_STATE" != "healthy" ]]; then
    detail="isolated $engine engine is $DOCTOR_SELECTED_ENGINE_STATE; no image metadata inspected"
  else
    status="inspected"
    detail="engine API inspected for recorded fixture references; no image was pulled or run"
    while IFS=$'\t' read -r kind ref; do
      [[ -n "$ref" ]] || continue
      if [[ "$engine" == "podman" ]]; then
        raw="$(podman_api image inspect --format json "$ref" 2>/dev/null || true)"
      else
        raw="$(doctor_docker_cmd image inspect "$ref" 2>/dev/null || true)"
      fi
      if [[ -n "$raw" ]] && printf '%s' "$raw" | jq -e 'type == "array" and length > 0' >/dev/null 2>&1; then
        norm="$(printf '%s' "$raw" | jq -c --arg kind "$kind" --arg ref "$ref" '
          .[0] as $i | {
            kind: $kind,
            ref: $ref,
            present: true,
            id: ($i.Id // $i.ID // null),
            digest: ($i.Digest // ($i.RepoDigests[0]? // null)),
            size_bytes: (if ($i.Size | type) == "number" then $i.Size else null end),
            repo_tags: (($i.RepoTags // $i.Names // []) | if type == "array" then . else [.] end),
            protocol_labels: (($i.Labels // $i.Config.Labels // {})
              | if type == "object" then with_entries(select(.key | test("protocol"; "i"))) else {} end)
          }' 2>/dev/null || true)"
      else
        norm="$(jq -nc --arg kind "$kind" --arg ref "$ref" \
          '{kind: $kind, ref: $ref, present: false, id: null, digest: null,
            size_bytes: null, repo_tags: [], protocol_labels: {}}')"
      fi
      if [[ -n "$norm" ]]; then
        observed="$(printf '%s' "$observed" | jq -c --argjson item "$norm" '. + [$item]' 2>/dev/null || printf '%s' "$observed")"
      fi
    done < <(printf '%s' "$recorded_refs" | jq -r '.[] | [.kind, .ref] | @tsv')
    proto_labels="$(printf '%s' "$observed" | jq -c \
      '[.[].protocol_labels // {}] | add // {}' 2>/dev/null || printf '{}')"
    if printf '%s' "$proto_labels" | jq -e 'length > 0' >/dev/null 2>&1; then
      proto_status="metadata_present"
      proto_detail="protocol labels observed in image metadata; compatibility with a running peer is not verified by doctor"
    fi
  fi

  DOCTOR_IMAGES_JSON="$(jq -n \
    --arg status "$status" \
    --arg detail "$detail" \
    --arg engine "$engine" \
    --argjson recorded_refs "$recorded_refs" \
    --argjson observed "$observed" \
    --argjson cluster_pods "$DOCTOR_PODS_JSON" \
    '{status: $status, detail: $detail, engine: $engine,
      recorded_refs: $recorded_refs, observed: $observed, cluster_pods: $cluster_pods}')"
  DOCTOR_PROTOCOL_JSON="$(jq -n \
    --arg status "$proto_status" \
    --arg detail "$proto_detail" \
    --argjson labels "$proto_labels" \
    '{status: $status, detail: $detail, observed_labels: $labels, verified: false}')"
}

doctor_collect_storage() {
  local pg_state="not_configured" vk_state="not_configured"
  local pg_available=false vk_available=false
  local pg_status="not_configured" vk_status="not_configured"
  local pg_detail="root is not prepared" vk_detail="root is not prepared"
  local status="not_configured" configured=false

  if [[ "$DOCTOR_ROOT_STATE" == "prepared" ]]; then
    configured=true
    pg_state="$(postgres_state 2>/dev/null || true)"
    vk_state="$(valkey_state 2>/dev/null || true)"
    [[ -n "$pg_state" ]] || pg_state="unknown"
    [[ -n "$vk_state" ]] || vk_state="unknown"

    case "$pg_state" in
      healthy)
        pg_available=true
        pg_status="pass"
        pg_detail="pg_isready and data_directory matched this root"
        ;;
      stopped)
        pg_status="unavailable"
        pg_detail="configured PostgreSQL is stopped (run infra start)"
        ;;
      unhealthy)
        pg_status="fail"
        pg_detail="PostgreSQL is running but pg_isready or data_directory check failed"
        ;;
      stopped-port-conflict)
        pg_status="fail"
        pg_detail="configured PostgreSQL port is in use by another process; isolated PostgreSQL is not running"
        ;;
      *)
        pg_status="fail"
        pg_detail="unexpected PostgreSQL state: $pg_state"
        ;;
    esac

    case "$vk_state" in
      healthy)
        vk_available=true
        vk_status="pass"
        vk_detail="PING and CONFIG GET dir matched this root"
        ;;
      stopped)
        vk_status="unavailable"
        vk_detail="configured Valkey is stopped (optional; run infra start to use)"
        ;;
      unhealthy)
        vk_status="fail"
        vk_detail="Valkey is running but PING or CONFIG GET dir check failed"
        ;;
      stopped-port-conflict)
        vk_status="fail"
        vk_detail="configured Valkey port is in use by another process; isolated Valkey is not running"
        ;;
      *)
        vk_status="fail"
        vk_detail="unexpected Valkey state: $vk_state"
        ;;
    esac

    if [[ "$pg_status" == "fail" || "$vk_status" == "fail" ]]; then
      status="fail"
    elif [[ "$pg_status" == "pass" && "$vk_status" == "pass" ]]; then
      status="pass"
    elif [[ "$pg_status" == "pass" ]]; then
      status="partial"
    elif [[ "$pg_status" == "unavailable" && "$vk_status" == "unavailable" ]]; then
      status="unavailable"
    else
      status="degraded"
    fi
  fi

  local pg_port_json="${PG_PORT:-null}" vk_port_json="${VALKEY_PORT:-null}"
  local pg_json vk_json
  pg_json="$(jq -n \
    --arg state "$pg_state" \
    --arg status "$pg_status" \
    --arg detail "$pg_detail" \
    --argjson available "$pg_available" \
    --argjson port "$pg_port_json" \
    --arg user "${PG_USER:-}" \
    --arg database "${PG_DB:-}" \
    --arg data_dir "$PGDATA" \
    '{required: true, optional: false, available: $available, status: $status,
      state: $state, host: "127.0.0.1", port: $port,
      user: (if $user == "" then null else $user end),
      database: (if $database == "" then null else $database end),
      data_dir: $data_dir, detail: $detail}')"
  vk_json="$(jq -n \
    --arg state "$vk_state" \
    --arg status "$vk_status" \
    --arg detail "$vk_detail" \
    --argjson available "$vk_available" \
    --argjson port "$vk_port_json" \
    --arg data_dir "$VALKEY_DIR" \
    '{required: false, optional: true, available: $available, status: $status,
      state: $state, host: "127.0.0.1", port: $port,
      data_dir: $data_dir, detail: $detail}')"
  DOCTOR_STORAGE_JSON="$(jq -n \
    --arg status "$status" \
    --argjson configured "$configured" \
    --argjson postgres "$pg_json" \
    --argjson valkey "$vk_json" \
    '{configured: $configured, status: $status, postgres: $postgres, valkey: $valkey}')"
}

doctor_collect_execution() {
  local created=false applied=false observed_pods="null"
  if [[ "$DOCTOR_ROOT_STATE" == "prepared" ]]; then
    if [[ -f "$K3D_DIR/created" && ! -L "$K3D_DIR/created" ]]; then
      created=true
    fi
    if [[ -f "$K3D_DIR/fixture-applied" && ! -L "$K3D_DIR/fixture-applied" ]]; then
      applied=true
    fi
    if printf '%s' "$DOCTOR_PODS_JSON" | jq -e 'type == "array"' >/dev/null 2>&1; then
      observed_pods="$(printf '%s' "$DOCTOR_PODS_JSON" | jq 'length')"
    fi
  fi
  local detail="doctor runs no workload, probe, or fixture check; actual execution evidence must come from separate acceptance runs and is not claimed here"
  DOCTOR_EXECUTION_JSON="$(jq -n \
    --arg detail "$detail" \
    --argjson created "$created" \
    --argjson applied "$applied" \
    --argjson observed_pods "$observed_pods" \
    '{status: "unverified", verified: false, detail: $detail,
      markers: {cluster_created: $created, fixture_applied: $applied},
      observed_cluster_pods: $observed_pods}')"
}

cmd_doctor() {
  local json=0
  while (($#)); do
    case "$1" in
      --json)
        json=1
        shift
        ;;
      -h | --help)
        doctor_usage
        return 0
        ;;
      *)
        die "unknown doctor option: $1"
        ;;
    esac
  done
  need jq

  doctor_collect_root
  doctor_collect_confinement
  doctor_collect_engine
  doctor_collect_cluster
  doctor_collect_images_protocol
  doctor_collect_storage
  doctor_collect_execution

  local failures ok_json
  failures="$(jq -n \
    --argjson root "$DOCTOR_ROOT_JSON" \
    --argjson confinement "$DOCTOR_CONFINEMENT_JSON" \
    --argjson engine "$DOCTOR_ENGINE_JSON" \
    --argjson cluster "$DOCTOR_CLUSTER_JSON" \
    --argjson storage "$DOCTOR_STORAGE_JSON" '
    [
      ($root.status == "invalid"),
      ($confinement.status == "fail"),
      ($engine.marker_error != null),
      ($engine.mismatch == true),
      ([$engine.sockets[] | select(.state == "unhealthy" or .state == "unrecorded")] | length > 0),
      ($cluster.status == "not_ready" or $cluster.status == "unreachable"
        or $cluster.status == "kubeconfig_invalid"),
      ($storage.postgres.status == "fail"),
      ($storage.valkey.status == "fail")
    ] | map(select(. == true)) | length')"
  if [[ "$failures" == "0" ]]; then
    ok_json=true
  else
    ok_json=false
  fi

  local report
  report="$(jq -n \
    --argjson ok "$ok_json" \
    --argjson root "$DOCTOR_ROOT_JSON" \
    --argjson confinement "$DOCTOR_CONFINEMENT_JSON" \
    --argjson engine "$DOCTOR_ENGINE_JSON" \
    --argjson cluster "$DOCTOR_CLUSTER_JSON" \
    --argjson images "$DOCTOR_IMAGES_JSON" \
    --argjson protocol "$DOCTOR_PROTOCOL_JSON" \
    --argjson storage "$DOCTOR_STORAGE_JSON" \
    --argjson execution "$DOCTOR_EXECUTION_JSON" \
    '{schema: 1, ok: $ok, root: $root, confinement: $confinement,
      engine: $engine, cluster: $cluster, images: $images,
      protocol: $protocol, storage: $storage, execution: $execution}')"

  if ((json)); then
    printf '%s\n' "$report"
  else
    printf '%s\n' "$report" | jq -r '
      def show: if . == null then "unknown" else tostring end;
      "root: \(.root.status) (\(.root.path)) - \(.root.detail)",
      "confinement: \(.confinement.status)",
      (.confinement.checks[] | "  \(.status) \(.name): \(.detail)"),
      "engine: selected=\(.engine.selected) requested=\(.engine.requested) recorded=\(if .engine.recorded == null then "none" else .engine.recorded end) reachable=\(.engine.reachable) mismatch=\(.engine.mismatch)",
      "  podman: \(.engine.sockets.podman.state) (\(.engine.sockets.podman.path))",
      "  docker: \(.engine.sockets.docker.state) (\(.engine.sockets.docker.path))",
      "cluster: \(.cluster.name) status=\(.cluster.status) present=\(.cluster.present | show) ready=\(.cluster.ready) nodes=\(.cluster.ready_nodes | show)/\(.cluster.nodes | show)",
      "  kubeconfig: \(.cluster.kubeconfig.path) present=\(.cluster.kubeconfig.present) private=\(.cluster.kubeconfig.private)",
      "  \(.cluster.detail)",
      "images: \(.images.status) - \(.images.detail)",
      (.images.recorded_refs[] | "  recorded \(.kind): \(.ref)"),
      (.images.observed[] | "  observed \(.kind): \(.ref) present=\(.present) id=\(.id | show) size_bytes=\(.size_bytes | show)"),
      (.images.cluster_pods[]? | "  pod \(.namespace)/\(.name) phase=\(.phase | show) images=\((.spec_images // []) | join(","))"),
      "protocol: \(.protocol.status) - \(.protocol.detail)",
      "storage: \(.storage.status)",
      "  postgres: \(.storage.postgres.state) available=\(.storage.postgres.available) required=\(.storage.postgres.required) 127.0.0.1:\(.storage.postgres.port | show) - \(.storage.postgres.detail)",
      "  valkey: \(.storage.valkey.state) available=\(.storage.valkey.available) optional=\(.storage.valkey.optional) 127.0.0.1:\(.storage.valkey.port | show) - \(.storage.valkey.detail)",
      "execution: \(.execution.status) - \(.execution.detail)",
      "ok: \(.ok)"
    '
  fi
  [[ "$ok_json" == "true" ]]
}
