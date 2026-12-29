# Isolated local infrastructure

This opt-in `infra` devshell provides a private local PostgreSQL 17, Valkey,
rootless Podman endpoint, an opt-in dedicated rootless Docker engine, and a
named k3d cluster for Grimoire development and acceptance on x86-64 Linux. It
is independent of the `memory` lab (its own ports, data directories, services
and runtime root) and does not change the default shell, `.envrc`, system
services, or global Docker/Podman state.

Entering the shell, changing directory, reloading, or exiting never creates or
destroys databases, containers, or clusters. Nothing runs implicitly; every
lifecycle step below is an explicit `infra` command.

## Root and safety model

State defaults to `/var/tmp/grimoire-infra-$(id -u)`. Use `--root DIR` or
`GRIMOIRE_INFRA_ROOT` for another instance. A root must be an absolute,
non-symlink, private (`0700`) directory owned by the invoking non-root user.
`prepare` refuses to take over an unmarked non-empty directory. The private
`manifest.json` records the root, uid, instance id, ports and named resources;
`destroy` requires it to match.

No command writes secrets into source, images, public reports, logs, or guest
environments. Passwords are generated with `openssl rand -hex` into mode-0600
files under `<root>/secrets/`; `infra env` never prints their values.

```sh
nix develop --impure .#infra
infra --help
```

After a build, use `nix develop --offline --impure .#infra -c infra <command>`
(or enter the shell once and run `infra` commands). Pinned PostgreSQL, Valkey,
Podman, Docker, k3d, kubectl, jq and OpenSSL come from the existing
`flake.lock`; no lockfile is edited.

## Prepare, start, verify, stop, restart

```sh
infra prepare                 # init PG cluster, configs, secrets; starts nothing
infra preflight               # read-only checks; see blockers below
infra start                   # PostgreSQL 127.0.0.1:55433, Valkey 127.0.0.1:56379
infra status
infra verify                  # real psql + valkey-cli read/write self-check
```

`prepare` defaults to PostgreSQL port `55433` and Valkey port `56379` (kept
away from the memory lab's `55432`). Ports are fixed for a root after prepare;
use `--pg-port N` / `--valkey-port N` on `prepare` for a fresh root. Both
services bind only `127.0.0.1`, run as the invoking user (root is refused), and
store data in `<root>/pgdata` and `<root>/valkey`. A port conflict is reported
with the conflicting port; the CLI never takes over another listener. Health
checks verify the actual PostgreSQL `data_directory` and Valkey `CONFIG GET
dir` match this root, not just that a port answers.

Stop retains data; restart reads it back:

```sh
infra stop                    # graceful stop, keeps PG data and Valkey AOF/RDB
infra start
infra status
```

Valkey is started with the pinned `valkey-server` using
`<root>/conf/valkey.conf` (`appendonly yes`, save points, `requirepass` from
the secret file) and checked with the pinned `valkey-cli` (`PING`, `CONFIG GET
dir`). Stop sends `SHUTDOWN SAVE` (or SIGTERM only to the verified pid).

### Real client access environment

```sh
eval "$(infra env)"
psql -Atc "select 1"
valkey-cli -h "$VALKEY_HOST" -p "$VALKEY_PORT" ping
infra env --json              # machine-readable, contains paths/ports, no secrets
infra --root "$GRIMOIRE_INFRA_ROOT" status --json
```

`infra env` exports:

- `PGHOST=127.0.0.1`, `PGPORT`, `PGUSER=grimoire`, `PGDATABASE=grimoire`,
  `PGPASSFILE=<root>/secrets/pgpass`.
- `VALKEY_HOST=127.0.0.1`, `VALKEY_PORT`, `VALKEY_PASSWORD_FILE=<root>/secrets/valkey.pass`,
  and `REDISCLI_AUTH` assigned from that file at shell evaluation time.
- `GRIMOIRE_INFRA_ROOT`, `GRIMOIRE_INFRA_PODMAN_SOCKET`,
  `GRIMOIRE_INFRA_KUBECONFIG`, and the recorded fixture/controller namespaces.

It intentionally does **not** export `KUBECONFIG`; use
`KUBECONFIG="$GRIMOIRE_INFRA_KUBECONFIG"` or `infra k3d status` so the caller's
default kubeconfig is never redirected or merged.

Persistence and cache-isolation check (two real clients):

```sh
eval "$(infra env)"
psql -Atc "CREATE TABLE IF NOT EXISTS infra_persist(v text); INSERT INTO infra_persist VALUES ('kept');"
valkey-cli -h "$VALKEY_HOST" -p "$VALKEY_PORT" SET infra:persist kept
infra cache-clear             # FLUSHALL on this isolated Valkey only
test "$(valkey-cli -h "$VALKEY_HOST" -p "$VALKEY_PORT" GET infra:persist)" = ""   # cache cleared
psql -Atc "SELECT v FROM infra_persist"        # PG untouched
infra stop && infra start
psql -Atc "SELECT v FROM infra_persist"        # still kept after PostgreSQL restart
infra verify
```

Two coexisting roots work independently (separate sockets, storage, data and
ports); neither affects the default shell or the memory lab:

```sh
infra --root /var/tmp/grimoire-infra-extra prepare --pg-port 55434 --valkey-port 56380
infra --root /var/tmp/grimoire-infra-extra start
infra --root /var/tmp/grimoire-infra-extra status
```

## Rootless Podman endpoint

The CLI manages a dedicated rootless Podman API socket and storage without
using the system/user default socket or `~/.local/share/containers`.

```sh
infra podman start
infra podman status
infra preflight               # reports socket, storage, and network DNS
infra podman stop             # refuses while containers exist
```

Podman runs with `CONTAINERS_CONF`, `CONTAINERS_STORAGE_CONF`, private `HOME`,
`XDG_RUNTIME_DIR`, data/cache/tmp and `REGISTRY_AUTH_FILE` under `<root>/podman`.
The API socket is `<root>/podman/podman.sock`; the owned network is
`grimoire-infra-net-<instance>` and is created only on explicit `podman start`
with DNS enabled (verified; k3d's Podman path is experimental and needs it).

`infra preflight` checks non-root uid, unprivileged user namespaces
(`unshare -Ur` and `user.max_user_namespaces`), cgroup v2 delegation for
`cpu cpuset io memory pids` in the invoking process's scope, host DNS config,
Podman rootless/isolated storage, k3d/kubectl, and (when the engine is started)
socket/network DNS. Delegation to a user manager alone does not guarantee
that its child scopes inherit those controllers. Preflight reports blockers
and exits nonzero without modifying system settings; do not raise privileges
to bypass a missing prerequisite.

## Opt-in dedicated rootless Docker engine

When Podman cannot work on the host, an explicit opt-in path runs a private
rootless Docker daemon (never the system Docker socket or daemon):

```sh
infra --engine docker preflight
infra docker start
infra docker status
infra --engine docker k3d create --servers 1
infra k3d status               # cluster/engine marker selects the recorded engine
infra docker stop
```

The daemon listens only on `<root>/docker/docker.sock` with data-root
`<root>/docker/data`; all `docker`/`k3d` clients receive an isolated
`DOCKER_HOST`, `DOCKER_CONFIG`, `HOME` and `XDG_RUNTIME_DIR`. The dedicated
engine is verified via `docker info` to be rootless and to report the private
data-root.

Rootless Docker prerequisites are system-provided and are **not** modified by
this CLI: `/etc/subuid` and `/etc/subgid` entries for the invoking user, plus
`newuidmap` and `newgidmap` in `PATH`, user namespaces, and cgroup v2
delegation. `infra --engine docker preflight` and `infra docker start` name the
missing items exactly (for example `no /etc/subuid entry for USER` or
`newuidmap missing from PATH`) and fail without invoking sudo or falling back
to a system daemon. `infra docker start` records its pid; stop refuses while
containers remain.

## k3d cluster and local image import

Every k3d and kubectl call receives exactly one private single-file
`KUBECONFIG` (`<root>/k3d/kubeconfig`, mode 0600) and `DOCKER_HOST` pointing at
the isolated engine socket. `k3d cluster create` passes
`--kubeconfig-update-default=false --kubeconfig-switch-context=false`; after
create the private file is fetched with `k3d kubeconfig get` directly into that
file (never `~/.k3d`). Before and after create/delete (and status/import), the
CLI fingerprints the caller's default kubeconfig and current-context and fails
if they changed. No credentials or kubeconfig text are printed. Delete also
sets `KUBECONFIG` to the same single private file so `k3d cluster delete` can
only remove its context there.

```sh
infra k3d create --servers 1                    # uses Podman by default
infra k3d status
infra k3d stop && infra k3d start
infra k3d import /absolute/path/to/archive.tar  # local archive, no registry push
infra k3d import local-image-reference:tag
infra k3d delete                                # named cluster only, no --all
```

To supply the k3s node image locally, load an archive directly for creation
(k3d otherwise pulls its default node image):

```sh
infra k3d create --servers 1 --image-archive /absolute/path/k3s.tar \
  --k3s-image docker.io/rancher/k3s:<version>-k3s1
# expand after the single-server proof:
infra k3d create --servers 1 --agents 2 --image-archive /absolute/path/k3s.tar
```

`--image-archive` loads only the node image into the isolated engine; use
`--k3s-image REF` to select an explicit reference. For offline use, also
preload the matching `k3d-proxy` and `k3d-tools` helper images into that
engine and make the required system and workload images available to k3s.
A K3s air-gap archive supplies workload images, not the k3d node or helper
images. `infra k3d import` loads a local archive into the isolated engine and
imports the resulting reference into the named cluster; it never pushes to a
registry. All k3d operations are scoped to the named cluster and isolated
engine.

## In-cluster fixture services and access policy

For cluster integration, the fixture deploys PostgreSQL and Valkey as separate
in-cluster Services with persistent volumes, generated Secrets, and a
NetworkPolicy that admits ingress only from pods in the recorded controller
namespace carrying `grimoire.io/controller=true`. Pods use Service DNS, never
host loopback:

```sh
infra k3d fixture apply --pg-image <pg-ref> --valkey-image <valkey-ref>
# or import archives first (local only):
# infra k3d import /path/pg.tar /path/valkey.tar
# infra k3d fixture apply --pg-image <pg-ref> --valkey-image <valkey-ref>
# or let apply import:
infra k3d fixture apply --pg-archive /path/pg.tar --valkey-archive /path/valkey.tar
infra k3d fixture status
infra k3d fixture check
eval "$(infra k3d fixture env)"
infra k3d fixture delete      # deletes only the fixture namespace
```

`fixture apply` creates the fixture namespace
`grimoire-infra-<instance>-fixtures` and the reserved controller namespace
`grimoire-infra-<instance>-controller`. Fixture Secrets are
`fixture-postgres` (key `password`) and `fixture-valkey` (keys `password` and
`requirepass.conf`). A controller Deployment in the controller namespace must
have the pod label `grimoire.io/controller: "true"`, mount the relevant secret
keys, and use the in-cluster addresses printed by `infra k3d fixture env`:

```sh
eval "$(infra k3d fixture env)"   # inside controller deployment context
# PGHOST=postgres.grimoire-infra-<instance>-fixtures.svc.cluster.local
# PGPORT=5432 PGUSER=grimoire PGDATABASE=grimoire
# PGPASSFILE=/run/secrets/grimoire-postgres/password
# VALKEY_HOST=valkey.grimoire-infra-<instance>-fixtures.svc.cluster.local
# VALKEY_PORT=6379 VALKEY_PASSWORD_FILE=/run/secrets/grimoire-valkey/password
```

`infra k3d fixture env --json` gives the same values plus secret names/keys
without secret values. The fixture images must be PostgreSQL-compatible
(`POSTGRES_PASSWORD_FILE`, data at `/var/lib/postgresql/data`, `pg_isready`)
and Valkey-compatible (`valkey-server`, `/bin/sh`, config `include`). They are
loaded locally; no image is pushed.

`infra k3d fixture check` runs short-lived `pg_isready` probes using the loaded
PostgreSQL fixture image in the controller namespace: a pod with the controller
label must reach PostgreSQL, while an unlabelled pod must not (the probe
verifies the container actually ran and the NetworkPolicy is enforced by the
cluster CNI). It cleans up both probe pods. It proves cluster DNS reachability
from the allowed controller identity and denial for an unlabelled identity;
guest Kernel pods still need their own isolation evidence.

## Read-only deployment diagnostics (`infra doctor`)

```sh
infra doctor
infra --root DIR doctor --json
infra --engine docker doctor
```

`doctor` is a read-only diagnosis of the current isolated root. It never
writes configs, caches, auth files, logs or kubeconfigs; never starts an
engine, service, cluster, probe pod or workload; never falls back to a system
engine socket or the caller's default kubeconfig; and never prints passwords
or secret values. It uses only the root's manifest paths, private sockets and
private kubeconfig. Global `--root DIR` selects the root; `--engine
podman|docker` selects the engine when no cluster engine marker is recorded
(a recorded k3d engine wins; an explicit mismatch is reported as a failure).
`--json` emits one machine-readable report.

Top-level categories are reported separately:

- `root`: private root and manifest validation (prepared, not prepared, or
  invalid).
- `confinement`: non-root uid, user-namespace sysctls, cgroup v2 delegation,
  host DNS, rootless Docker prerequisites (subuid/subgid, uidmap helpers,
  dockerd-rootless, rootlesskit, docker), Podman/k3d/kubectl CLI presence.
  The active `unshare -Ur` runtime check is `not_tested`; run `infra preflight`
  or another explicit acceptance step for that. Doctor does not modify system
  settings, install dependencies or trust projects.
- `engine`: selected/recorded/requested engine, reachability of the isolated
  Podman and Docker sockets, and API metadata (rootless flag, isolated storage
  roots, version, isolated network existence/DNS) when reachable.
- `cluster`: named cluster presence, Ready node count and Ready state from the
  Kubernetes API using only the private single-file kubeconfig; kubeconfig
  owner/mode check; fixture NetworkPolicy presence. `absent`/`unknown` does not
  claim readiness.
- `images`: recorded fixture image references (from `pg-image`/`valkey-image`
  markers), engine API metadata for presence, ID, digest, expanded size and
  protocol labels when the isolated engine is reachable, plus pod spec images
  and container image IDs observed through the Kubernetes API. If the engine
  or cluster is unavailable these fields are `unverified`; no presence or
  identity is inferred. Archive size, Nix closure size, shared layers and
  incremental layers are not derivable from read-only engine metadata and are
  recorded only by separate build-size evidence; doctor does not trade
  isolation for size or claim them.
- `protocol`: only protocol labels exposed by inspected image metadata are
  reported. With no such metadata, status is `unverified`; doctor never claims
  protocol compatibility or match from process/config alone.
- `storage`: configured PostgreSQL (required) and Valkey (optional) state at
  the manifest's `127.0.0.1` ports, using the existing read-only health checks
  (`pg_isready` + `SHOW data_directory`; Valkey `PING` + `CONFIG GET dir`).
  Reports `healthy`, `stopped`, `unhealthy`, `stopped-port-conflict` or
  `not_configured` without printing secrets.
- `execution`: always `unverified` by default. Doctor launches no fixture
  check, probe, pod or workload; `cluster_created`/`fixture_applied` markers
  are lifecycle markers, not execution proof. Actual execution evidence comes
  from separate acceptance runs whose output is recorded.

The report is printed in both text and `--json` modes. `doctor` exits `0` when
no check is in a failing state and nonzero otherwise; stopped/absent/unverified
components are reported without being treated as failures, so inspect the
category fields and `ok` (JSON). It does not replace `infra status`,
`infra preflight`, `infra k3d fixture check`, or real execution acceptance.

## Evidence sequence and boundaries

Use separate evidence per runtime; Podman, dedicated rootless Docker, k3d and a
real cluster do not vouch for each other:

1. Record `infra doctor --json`, `infra status --json`, `infra preflight`, and
   (for the cluster) `infra --engine <podman|docker> preflight` before starting.
   Keep the exact blocker text (user namespaces, cgroup delegation,
   subuid/subgid, uidmap helpers, DNS, storage mismatch) in the evidence when
   a step is refused.
2. Prove the single-server path first: `infra k3d create --servers 1` using a
   locally loaded image archive, `infra k3d status` for Ready nodes,
   `infra k3d import` for the local image, then run one non-privileged workload
   and `infra k3d fixture check`, and finally `infra k3d delete` (or
   `infra destroy --yes`). Inspect the actual pod node, container/process
   identity and exit receipt; a node list alone is not scheduling evidence.
3. Only then create `--servers 1 --agents 2` and repeat the local-import,
   non-privileged workload, service reachability (`fixture check`) and cleanup
   checks. Check which node actually hosts each pod and that guest pods do not
   receive controller labels, engine sockets, Node credentials or host paths.
4. If k3d's experimental Podman path causes a failure, retain its
   `<root>/logs/k3d-*.log` evidence and switch explicitly to
   `infra --engine docker ...` only after the dedicated rootless Docker
   preflight passes. Never run k3d against a system Docker daemon or raise
   privileges to unblock a host prerequisite.

`infra status` exits nonzero when PostgreSQL or Valkey is not healthy (or an
isolated engine is unhealthy/unrecorded); `infra k3d status` exits nonzero
when the recorded engine is not healthy or the named cluster is absent.
Ordinary stops retain `<root>/pgdata` and `<root>/valkey`; while stopped, those
directories plus `<root>/secrets` are the backup set for this local root.

## Cleanup and retention

Ordinary `infra stop` and `infra docker stop`/`infra podman stop` retain data
and refuse to hide active containers. To remove only this root's resources:

```sh
infra stop
infra destroy --yes
```

`destroy` requires `--yes`, validates the manifest owner/root/instance, stops
the two native services, deletes only the exact recorded named cluster (if
present) from its recorded isolated engine, removes only this root's named
engine network, verifies no containers remain, stops only the isolated engine
services with recorded pids, refuses to delete while any process still
references the root, and removes only `<root>`. It handles read-only and
UID-mapped image layers in the private Podman store without requiring root.
If the first user-namespace setup fails before Podman creates a storage driver,
`destroy` can remove the bootstrap database and empty directories. A populated
store or an unrecognized entry still requires Podman to verify the private
store and confirm there are no containers.
It never runs `podman system prune`, `docker system prune`, or `k3d cluster
delete --all`, and does not touch the default kubeconfig or the memory lab.
Back up anything you need from `<root>` before running it.
