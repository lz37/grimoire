# Isolated in-cluster PostgreSQL/Valkey test fixtures for the named k3d cluster.
# Services listen only on cluster Service DNS, never on host loopback, and the
# NetworkPolicy admits only controller-labelled pods in the recorded namespace.
# shellcheck shell=bash

PROBE_ENGINE=""
PROBE_NAMESPACE=""
PROBE_ALLOWED_POD=""
PROBE_DENIED_POD=""

fixture_probe_cleanup() {
  if [[ -n "${PROBE_ENGINE:-}" && -n "${PROBE_NAMESPACE:-}" ]]; then
    kubectl_private "$PROBE_ENGINE" -n "$PROBE_NAMESPACE" delete pod \
      "$PROBE_ALLOWED_POD" "$PROBE_DENIED_POD" --ignore-not-found --wait=false \
      >/dev/null 2>&1 || true
  fi
  PROBE_ENGINE=""
  PROBE_NAMESPACE=""
  PROBE_ALLOWED_POD=""
  PROBE_DENIED_POD=""
}

fixture_wait_rollout() {
  local engine=$1
  local kind=$2
  local name=$3
  if ! kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" rollout status "$kind/$name" --timeout=180s \
    >/dev/null 2>&1; then
    die "fixture $kind/$name did not become ready in namespace $FIXTURE_NAMESPACE"
  fi
}

fixture_apply_manifests() {
  local engine=$1
  local pg_image=$2
  local valkey_image=$3
  local tmp
  tmp="$ROOT/k3d/fixtures/manifests.$$.yaml"
  umask 077
  cat > "$tmp" <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $FIXTURE_NAMESPACE
---
apiVersion: v1
kind: Namespace
metadata:
  name: $CONTROLLER_NAMESPACE
---
apiVersion: v1
kind: Service
metadata:
  name: postgres
  namespace: $FIXTURE_NAMESPACE
spec:
  selector:
    app: grimoire-fixture-postgres
  ports:
    - name: postgres
      port: 5432
      targetPort: 5432
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: fixture-postgres
  namespace: $FIXTURE_NAMESPACE
spec:
  serviceName: postgres
  replicas: 1
  selector:
    matchLabels:
      app: grimoire-fixture-postgres
  template:
    metadata:
      labels:
        app: grimoire-fixture-postgres
    spec:
      containers:
        - name: postgres
          image: $pg_image
          imagePullPolicy: IfNotPresent
          env:
            - name: POSTGRES_USER
              value: grimoire
            - name: POSTGRES_DB
              value: grimoire
            - name: POSTGRES_PASSWORD_FILE
              value: /run/secrets/grimoire-postgres/password
          ports:
            - name: postgres
              containerPort: 5432
          volumeMounts:
            - name: data
              mountPath: /var/lib/postgresql/data
            - name: pg-secret
              mountPath: /run/secrets/grimoire-postgres
              readOnly: true
          readinessProbe:
            exec:
              command:
                - sh
                - -c
                - pg_isready -U grimoire -d grimoire
            initialDelaySeconds: 5
            periodSeconds: 5
      volumes:
        - name: pg-secret
          secret:
            secretName: fixture-postgres
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes:
          - ReadWriteOnce
        resources:
          requests:
            storage: 1Gi
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: fixture-valkey-config
  namespace: $FIXTURE_NAMESPACE
data:
  valkey.conf: |
    bind 0.0.0.0
    protected-mode yes
    port 6379
    dir /data
    appendonly yes
    include /run/secrets/grimoire-valkey/requirepass.conf
---
apiVersion: v1
kind: Service
metadata:
  name: valkey
  namespace: $FIXTURE_NAMESPACE
spec:
  selector:
    app: grimoire-fixture-valkey
  ports:
    - name: valkey
      port: 6379
      targetPort: 6379
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: fixture-valkey
  namespace: $FIXTURE_NAMESPACE
spec:
  serviceName: valkey
  replicas: 1
  selector:
    matchLabels:
      app: grimoire-fixture-valkey
  template:
    metadata:
      labels:
        app: grimoire-fixture-valkey
    spec:
      containers:
        - name: valkey
          image: $valkey_image
          imagePullPolicy: IfNotPresent
          command:
            - /bin/sh
            - -c
            - exec valkey-server /etc/valkey/valkey.conf
          ports:
            - name: valkey
              containerPort: 6379
          volumeMounts:
            - name: data
              mountPath: /data
            - name: valkey-config
              mountPath: /etc/valkey
              readOnly: true
            - name: valkey-secret
              mountPath: /run/secrets/grimoire-valkey
              readOnly: true
          readinessProbe:
            tcpSocket:
              port: 6379
            initialDelaySeconds: 5
            periodSeconds: 5
      volumes:
        - name: valkey-config
          configMap:
            name: fixture-valkey-config
        - name: valkey-secret
          secret:
            secretName: fixture-valkey
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes:
          - ReadWriteOnce
        resources:
          requests:
            storage: 1Gi
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: fixture-isolation
  namespace: $FIXTURE_NAMESPACE
spec:
  podSelector: {}
  policyTypes:
    - Ingress
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: $CONTROLLER_NAMESPACE
          podSelector:
            matchLabels:
              grimoire.io/controller: "true"
EOF
  if ! kubectl_private "$engine" apply -f "$tmp" >/dev/null; then
    rm -f -- "$tmp"
    die "failed to apply fixture manifests"
  fi
  rm -f -- "$tmp"
}

fixture_apply() {
  local pg_image=""
  local valkey_image=""
  local pg_archive=""
  local valkey_archive=""
  while (($#)); do
    case "$1" in
      --pg-image)
        (($# >= 2)) || die "--pg-image requires a value"
        pg_image=$2
        shift 2
        ;;
      --pg-image=*)
        pg_image=${1#--pg-image=}
        shift
        ;;
      --valkey-image)
        (($# >= 2)) || die "--valkey-image requires a value"
        valkey_image=$2
        shift 2
        ;;
      --valkey-image=*)
        valkey_image=${1#--valkey-image=}
        shift
        ;;
      --pg-archive)
        (($# >= 2)) || die "--pg-archive requires a path"
        pg_archive=$2
        shift 2
        ;;
      --pg-archive=*)
        pg_archive=${1#--pg-archive=}
        shift
        ;;
      --valkey-archive)
        (($# >= 2)) || die "--valkey-archive requires a path"
        valkey_archive=$2
        shift 2
        ;;
      --valkey-archive=*)
        valkey_archive=${1#--valkey-archive=}
        shift
        ;;
      *)
        die "unknown fixture apply option: $1"
        ;;
    esac
  done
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
  if ! k3d_cluster_exists_engine "$engine"; then
    die "cluster $CLUSTER does not exist"
  fi
  ensure_dir "$K3D_DIR/fixtures" 700

  if [[ -n "$pg_archive" ]]; then
    pg_image="$(k3d_import_archive_into_cluster "$engine" "$pg_archive")"
  fi
  if [[ -n "$valkey_archive" ]]; then
    valkey_image="$(k3d_import_archive_into_cluster "$engine" "$valkey_archive")"
  fi
  [[ -n "$pg_image" ]] || die "fixture apply requires --pg-image or --pg-archive"
  [[ -n "$valkey_image" ]] || die "fixture apply requires --valkey-image or --valkey-archive"

  ensure_secret "$K3D_DIR/fixtures/pg.pass"
  ensure_secret "$K3D_DIR/fixtures/valkey.pass"
  local valkey_requirepass
  valkey_requirepass="requirepass $(cat -- "$K3D_DIR/fixtures/valkey.pass")"
  write_file_private "$K3D_DIR/fixtures/valkey-requirepass.conf" "$valkey_requirepass"$'\n'

  kubectl_private "$engine" create namespace "$FIXTURE_NAMESPACE" --dry-run=client -o yaml \
    | kubectl_private "$engine" apply -f - >/dev/null
  kubectl_private "$engine" create namespace "$CONTROLLER_NAMESPACE" --dry-run=client -o yaml \
    | kubectl_private "$engine" apply -f - >/dev/null
  kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" create secret generic fixture-postgres \
    --from-file=password="$K3D_DIR/fixtures/pg.pass" --dry-run=client -o yaml \
    | kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" apply -f - >/dev/null
  kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" create secret generic fixture-valkey \
    --from-file=password="$K3D_DIR/fixtures/valkey.pass" \
    --from-file=requirepass.conf="$K3D_DIR/fixtures/valkey-requirepass.conf" \
    --dry-run=client -o yaml \
    | kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" apply -f - >/dev/null

  fixture_apply_manifests "$engine" "$pg_image" "$valkey_image"
  fixture_wait_rollout "$engine" statefulset fixture-postgres
  fixture_wait_rollout "$engine" statefulset fixture-valkey
  write_file_private "$K3D_DIR/fixtures/pg-image" "$pg_image"$'\n'
  write_file_private "$K3D_DIR/fixtures/valkey-image" "$valkey_image"$'\n'
  write_file_private "$K3D_DIR/fixture-applied" "$FIXTURE_NAMESPACE"$'\n'
  assert_default_kube_unchanged "$default_state"
  note "fixture: PostgreSQL and Valkey ready in namespace $FIXTURE_NAMESPACE"
  note "fixture: controller namespace $CONTROLLER_NAMESPACE (pods need label grimoire.io/controller=true)"
  note "fixture: service DNS postgres.$FIXTURE_NAMESPACE.svc.cluster.local:5432 and valkey.$FIXTURE_NAMESPACE.svc.cluster.local:6379"
  note "fixture: secrets fixture-postgres (password) and fixture-valkey (password, requirepass.conf)"
}

fixture_env() {
  local json=0
  while (($#)); do
    case "$1" in
      --json) json=1; shift ;;
      *) die "unknown fixture env option: $1" ;;
    esac
  done
  require_prepared
  if ((json)); then
    jq -n \
      --arg fixture_namespace "$FIXTURE_NAMESPACE" \
      --arg controller_namespace "$CONTROLLER_NAMESPACE" \
      --arg pg_host "postgres.$FIXTURE_NAMESPACE.svc.cluster.local" \
      --arg valkey_host "valkey.$FIXTURE_NAMESPACE.svc.cluster.local" \
      '{
        fixture_namespace: $fixture_namespace,
        controller_namespace: $controller_namespace,
        controller_pod_label: "grimoire.io/controller=true",
        postgres: {
          host: $pg_host,
          port: 5432,
          user: "grimoire",
          database: "grimoire",
          secret: "fixture-postgres",
          secret_key: "password",
          password_file: "/run/secrets/grimoire-postgres/password"
        },
        valkey: {
          host: $valkey_host,
          port: 6379,
          secret: "fixture-valkey",
          secret_key: "password",
          requirepass_config_key: "requirepass.conf",
          password_file: "/run/secrets/grimoire-valkey/password"
        }
      }'
    return 0
  fi
  cat <<EOF
export GRIMOIRE_INFRA_FIXTURE_NAMESPACE='$FIXTURE_NAMESPACE'
export GRIMOIRE_INFRA_CONTROLLER_NAMESPACE='$CONTROLLER_NAMESPACE'
export PGHOST='postgres.$FIXTURE_NAMESPACE.svc.cluster.local'
export PGPORT=5432
export PGUSER='grimoire'
export PGDATABASE='grimoire'
export PGPASSFILE='/run/secrets/grimoire-postgres/password'
export VALKEY_HOST='valkey.$FIXTURE_NAMESPACE.svc.cluster.local'
export VALKEY_PORT=6379
export VALKEY_PASSWORD_FILE='/run/secrets/grimoire-valkey/password'
export REDISCLI_AUTH="\$(cat -- /run/secrets/grimoire-valkey/password)"
EOF
}

fixture_status() {
  (($# == 0)) || die "usage: infra [--root DIR] k3d fixture status"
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
  kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" get statefulsets,services,pods,pvc 2>/dev/null || true
  kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" get networkpolicy fixture-isolation 2>/dev/null || true
  local ready
  ready="$(kubectl_private "$engine" -n "$FIXTURE_NAMESPACE" get statefulsets -o json 2>/dev/null \
    | jq -r '[.items[] | select((.status.readyReplicas // 0) == 1)] | length' 2>/dev/null || printf '0')"
  assert_default_kube_unchanged "$default_state"
  note "fixture: ready statefulsets=$ready/2"
  [[ "$ready" == "2" ]]
}

fixture_wait_pod() {
  local engine=$1
  local namespace=$2
  local pod=$3
  local phase
  for _ in $(seq 1 45); do
    phase="$(kubectl_private "$engine" -n "$namespace" get pod "$pod" \
      -o jsonpath='{.status.phase}' 2>/dev/null || true)"
    case "$phase" in
      Succeeded | Failed)
        printf '%s\n' "$phase"
        return 0
        ;;
    esac
    sleep 1
  done
  printf '%s\n' "Timeout"
  return 1
}

fixture_probe() {
  local engine=$1
  local namespace=$2
  local name=$3
  local label=$4
  local image=$5
  kubectl_private "$engine" -n "$namespace" delete pod "$name" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  if [[ -n "$label" ]]; then
    kubectl_private "$engine" -n "$namespace" run "$name" --restart=Never \
      --image-pull-policy=IfNotPresent --image "$image" --labels "$label" \
      --command -- sh -c "pg_isready -h postgres.$FIXTURE_NAMESPACE.svc.cluster.local -p 5432 -U grimoire -t 4" \
      >/dev/null 2>&1 || return 1
  else
    kubectl_private "$engine" -n "$namespace" run "$name" --restart=Never \
      --image-pull-policy=IfNotPresent --image "$image" \
      --command -- sh -c "pg_isready -h postgres.$FIXTURE_NAMESPACE.svc.cluster.local -p 5432 -U grimoire -t 4" \
      >/dev/null 2>&1 || return 1
  fi
  fixture_wait_pod "$engine" "$namespace" "$name" >/dev/null || return 1
}

fixture_check() {
  (($# == 0)) || die "usage: infra [--root DIR] k3d fixture check"
  need kubectl
  need jq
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
  if [[ ! -f "$K3D_DIR/fixtures/pg-image" ]]; then
    die "fixture is not applied (missing $K3D_DIR/fixtures/pg-image); run infra k3d fixture apply"
  fi
  local pg_image
  pg_image="$(cat -- "$K3D_DIR/fixtures/pg-image")"
  local allowed_pod="infra-probe-allowed-$$"
  local denied_pod="infra-probe-denied-$$"
  PROBE_ENGINE="$engine"
  PROBE_NAMESPACE="$CONTROLLER_NAMESPACE"
  PROBE_ALLOWED_POD="$allowed_pod"
  PROBE_DENIED_POD="$denied_pod"
  trap fixture_probe_cleanup EXIT

  if ! fixture_probe "$engine" "$CONTROLLER_NAMESPACE" "$allowed_pod" "grimoire.io/controller=true" "$pg_image"; then
    die "fixture check: allowed controller probe could not run"
  fi
  local allowed_phase allowed_logs
  allowed_phase="$(kubectl_private "$engine" -n "$CONTROLLER_NAMESPACE" get pod "$allowed_pod" \
    -o jsonpath='{.status.phase}' 2>/dev/null || true)"
  allowed_logs="$(kubectl_private "$engine" -n "$CONTROLLER_NAMESPACE" logs "$allowed_pod" 2>/dev/null || true)"
  if [[ "$allowed_phase" != "Succeeded" || "$allowed_logs" != *"accepting connections"* ]]; then
    die "fixture check: controller labelled pod cannot reach PostgreSQL (phase=$allowed_phase)"
  fi
  note "fixture check: controller-labelled pod reaches PostgreSQL over cluster DNS"

  if ! fixture_probe "$engine" "$CONTROLLER_NAMESPACE" "$denied_pod" "" "$pg_image"; then
    die "fixture check: denied probe could not run"
  fi
  local denied_phase denied_logs denied_terminated
  denied_phase="$(kubectl_private "$engine" -n "$CONTROLLER_NAMESPACE" get pod "$denied_pod" \
    -o jsonpath='{.status.phase}' 2>/dev/null || true)"
  denied_logs="$(kubectl_private "$engine" -n "$CONTROLLER_NAMESPACE" logs "$denied_pod" 2>/dev/null || true)"
  denied_terminated="$(kubectl_private "$engine" -n "$CONTROLLER_NAMESPACE" get pod "$denied_pod" -o json 2>/dev/null \
    | jq -r '[.status.containerStatuses[]? | select(.state.terminated != null)] | length' 2>/dev/null || printf '0')"
  if [[ "$denied_terminated" == "0" ]]; then
    die "fixture check: denied probe pod did not run its container (check the fixture image in the cluster)"
  fi
  if [[ "$denied_logs" == *"accepting connections"* ]]; then
    die "fixture check: unlabelled pod unexpectedly reached PostgreSQL; NetworkPolicy is not enforced"
  fi
  if [[ "$denied_phase" != "Failed" ]]; then
    die "fixture check: unlabelled probe did not fail as expected (phase=$denied_phase)"
  fi
  note "fixture check: unlabelled pod cannot reach PostgreSQL"
  fixture_probe_cleanup
  trap - EXIT
  assert_default_kube_unchanged "$default_state"
}

fixture_delete() {
  (($# == 0)) || die "usage: infra [--root DIR] k3d fixture delete"
  need kubectl
  require_prepared
  local engine
  engine="$(k3d_resolve_engine)"
  require_engine_ready "$engine"
  ensure_private_kubeconfig
  local default_state
  default_state="$(default_kube_state)"
  if ! k3d_cluster_exists_engine "$engine"; then
    rm -f -- "$K3D_DIR/fixture-applied"
    assert_default_kube_unchanged "$default_state"
    note "fixture: cluster $CLUSTER already absent"
    return 0
  fi
  if ! kubectl_private "$engine" delete namespace "$FIXTURE_NAMESPACE" --ignore-not-found \
    --wait=true --timeout=120s >/dev/null 2>&1; then
    assert_default_kube_unchanged "$default_state"
    die "failed to delete fixture namespace $FIXTURE_NAMESPACE"
  fi
  rm -f -- "$K3D_DIR/fixture-applied"
  assert_default_kube_unchanged "$default_state"
  note "fixture: deleted namespace $FIXTURE_NAMESPACE (controller namespace retained)"
}

cmd_fixture() {
  local sub=${1:-}
  [[ -n "$sub" ]] || die "usage: infra [--root DIR] k3d fixture apply|env|status|check|delete"
  shift
  case "$sub" in
    apply) fixture_apply "$@" ;;
    env) fixture_env "$@" ;;
    status) fixture_status "$@" ;;
    check) fixture_check "$@" ;;
    delete) fixture_delete "$@" ;;
    *) die "unknown fixture command: $sub" ;;
  esac
}
