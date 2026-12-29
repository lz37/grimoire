# Packaging and deployable products

The `x86_64-linux` flake assembles the standalone products below. All of them
are built from the locked workspace; none of them installs plugins, downloads
assets, uses the development shell, or falls back to a source checkout at
runtime.

| Flake package                    | Contents                                                                 |
| -------------------------------- | ------------------------------------------------------------------------ |
| `grimoire-controller`            | Native controller with `bubblewrap`, namespace default; no container CLI |
| `dsh-scribe`                     | Optional Scribe dsh bundle (PostgreSQL KV and/or sessions)               |
| `grimoire-image`                 | OCI image of the controller with an explicit stdio Code Mode default     |
| `grimoire-controller-docker`     | Native controller with the Docker CLI in its PATH                        |
| `grimoire-image-docker`          | OCI image of the Docker-CLI controller, stdio Code Mode default          |
| `grimoire-controller-kubernetes` | Native controller with the `kubectl` CLI in its PATH                     |
| `grimoire-image-kubernetes`      | OCI image of the kubectl-CLI controller, stdio Code Mode default         |
| `grimoire-kernel-image`          | Standalone unprivileged `familiar-kernel` executor image                 |

The ordinary controller and image keep the stock local profiles and require no
container engine, database, or cluster. External backends are opt-in through
the `-docker` and `-kubernetes` products because the controller launcher sets
an explicit PATH; the base controller does not silently inherit host tools.

## Controller profiles and modes

The launcher selects one managed dsh profile per mode:

| Mode              | dsh profile               | Bundles                            |
| ----------------- | ------------------------- | ---------------------------------- |
| `web`             | `nix-grimoire-web`        | Web + Grimoire                     |
| `headless`        | `nix-grimoire-headless`   | Headless + Grimoire                |
| `scribe`          | `nix-dsh-scribe`          | Web + Grimoire + `dsh-scribe`      |
| `scribe-headless` | `nix-dsh-scribe-headless` | Headless + Grimoire + `dsh-scribe` |

`web`, `headless`, `scribe`, and `scribe-headless` are selected as the first
argument to `grimoire-controller`. Web modes pass `--no-open`. Every mode
requires an absolute `DSH_HOME` and runs as a non-root user. Existing
`web`/`headless` invocations, `DSH_HOME`, and `GRIMOIRE_CONFIG` usage are
unchanged. Native controller packages use the plugin's namespace default; the
OCI images run those same binaries with a default of `codeMode.isolation: stdio`.

The `scribe` and `scribe-headless` profiles select the `dsh-scribe` bundle by
its declared `dsh.bundle.patch`. They require `GRIMOIRE_CONFIG` and fail at
startup without it. The packaged dsh runtime also treats `dsh-grimoire` and
(only when present in the selected profile) `dsh-scribe` as required startup
entries. Selecting Scribe and failing to load it stops startup; it never falls
back to the native file store or a database-less local backend. Stock profiles
do not select the Scribe bundle and never probe PostgreSQL or Redis.

`packages.x86_64-linux.dsh-scribe` is the standalone dsh bundle derivation
(with `nix-support/dsh-bundles.json`), so a native dsh composition can select
it through its profile `bundles` list without the Grimoire controller. The
same manifest patch applies. In a stock dsh profile, require `scribeReady`
on the consumers independently of that bundle, as shown in the
[standalone setup](../../packages/dsh-scribe/README.md). This prevents a
missing optional bundle from silently leaving those consumers on local storage.

Only the domains and sessions explicitly routed to Scribe use PostgreSQL.
Entering a shell or starting the default profile creates no database. The
packaging smoke check uses a disposable Unix-socket-only PostgreSQL cluster
for the two Scribe profiles, not an operator database.

## Scribe deployment overlay

Scribe settings live in the operator's absolute Cordis overlay file named by
`GRIMOIRE_CONFIG`. Patches replace a target row's whole `config`; restate every
key the row needs. The `dsh-scribe` row is inserted by its bundle patch and is
configured by `id`:

```yaml
# GRIMOIRE_CONFIG (keep secrets out of this file)
- id: dsh-scribe
  config:
    deployment: my-deployment
    # Optional; these are the defaults if omitted.
    postgresUrlEnv: SCRIBE_POSTGRES_URL
    kv: true
    sessions: true
    # Omit redisUrlEnv entirely to disable the optional Redis cache.
    redisUrlEnv: SCRIBE_REDIS_URL
```

`config` keys accepted by the plugin:

- `deployment` (required): 1-48 ASCII letters, digits, `_` or `-`. It is the
  logical write-ownership and storage identity; different deployments may
  share a server but not a deployment row.
- `postgresUrlEnv` (optional, default `SCRIBE_POSTGRES_URL`): environment
  variable holding the PostgreSQL URL (`postgresql:` or `postgres:`, with a
  database name).
- `kv` (optional, default `false`) and `sessions` (optional, default
  `false`): enable either facet or both; at least one is required.
- `redisUrlEnv` (optional): environment variable holding the Redis/Valkey URL
  (`redis:` or `rediss:`). It requires `sessions: true`; omit the key to
  disable the protocol cache entirely.

The plugin reads URL values with `process.env[<name>]` only. There is currently
no `*_FILE` indirection for `SCRIBE_POSTGRES_URL` or `SCRIBE_REDIS_URL`; inject
the environment variables at runtime (for example through the container
runtime's secret injection) and do not put credentials in the image, Nix
store, or `GRIMOIRE_CONFIG`.

Facet-specific companion rows:

- When `sessions: true`, disable the native JSONL provider in the same
  overlay. Scribe refuses to start if another `sessionPersistence` provider
  is active. Keep the row enabled for KV-only deployments.
- When `kv: true`, route the desired domains to the registered `scribe` KV
  backend. The base `storage-domain` config is replaced, so restate
  `backend: json` when only selected domains use Scribe:

```yaml
- id: session-persistence-jsonl
  disabled: true

- id: storage-domain
  config:
    backend: json
    routes:
      grimoire_agents: scribe
      grimoire_files: scribe
      grimoire_releases: scribe
```

A KV-only overlay omits the `session-persistence-jsonl` disable row; a
sessions-only overlay omits the `storage-domain` route row. The controller
requires `GRIMOIRE_CONFIG` for the Scribe modes and otherwise leaves these
rows to the Scribe plugin's own config validation and dsh's required-entry
startup audit; a missing or invalid Scribe row fails startup instead of
falling back to local storage.

## Code Mode backend and isolation

`dsh-grimoire` accepts the operator-selected `codeMode` configuration. The
default for desktop and native local deployments is `local` with `namespace`
isolation (bubblewrap). The OCI image sets `GRIMOIRE_KERNEL_ISOLATION=stdio`
for a single non-privileged container. Explicit `codeMode.isolation` wins.
If enforcement fails the controller never switches to another policy.
The controller passes the read-only operator overlay unchanged, without
copying it to the state volume. The plugin ships its own executor and
runtime libraries; do not mount a host store or source checkout.

```yaml
- id: dsh-grimoire
  config:
    trusted: []
    codeMode:
      enabled: auto # true fails startup before any model request when unavailable
```

`enabled: true` makes a missing or unconfirmed isolation
profile fatal; `auto` hides the tool and its instructions with a diagnostic;
`false` skips the probe entirely.

### Docker backend

Use `grimoire-controller-docker` or `grimoire-image-docker` so the Docker CLI
is on the controller's explicit PATH. The kernel image must already be loaded;
the scheduler runs with `--pull never` and never uses a default Docker context.

```yaml
- id: dsh-grimoire
  config:
    codeMode:
      enabled: auto
      backend: docker
      isolation: stdio # optional explicit; external backends use stdio
      deployment: my-deployment
      docker:
        host: unix:///run/grimoire-docker/docker.sock
        image: grimoire-kernel:local
        cpus: 1
        pidsLimit: 64
```

`docker.host` must be an explicit absolute `unix://` socket path. `deployment`
is required for external scheduling and binds instance leases and labels.
`codeMode.stateDir` is the controller's state directory
(`$DSH_HOME/grimoire/kernels`), not a guest mount. The guest receives no host
path, engine socket, or inherited environment. Mount only the dedicated
engine socket the operator chose; do not implicitly mount the default
`/var/run/docker.sock`. Each deployment chooses its own kernel image tag and
keeps the image locally available (`docker load`/`podman load`).

### Kubernetes backend

Use `grimoire-controller-kubernetes` or `grimoire-image-kubernetes` so
`kubectl` is on the controller's explicit PATH. The controller never reads the
default kubeconfig or context: all three of kubeconfig path, context, and
namespace are explicit in the operator config.

```yaml
- id: dsh-grimoire
  config:
    codeMode:
      enabled: auto
      backend: kubernetes
      isolation: stdio # optional explicit; external backends use stdio
      deployment: my-deployment
      kubernetes:
        kubeconfig: /run/grimoire-kube/config
        context: my-context
        namespace: my-namespace
        image: grimoire-kernel:local
        cpus: 1
```

`kubeconfig` must be an absolute file path, `context` an explicit non-empty
context name, and `namespace` a DNS-1123 namespace. Pods are created with
`restartPolicy: Never`, `automountServiceAccountToken: false`, no host
network, non-root, read-only root filesystem, dropped capabilities, and
`imagePullPolicy: Never`, so the kernel image must be imported into the
cluster nodes (for example with a local cluster image import). The operator
mounts only the chosen kubeconfig at the configured path; do not mount a
personal home or a broad host directory.

Both external backends force stdio isolation for the scheduled executor; an
explicit `codeMode.isolation: namespace` is rejected instead of switching to a
looser backend. The controller passes `--stdio-isolated --memory-bytes N` to
the guest entrypoint. External backends need the `-docker` or `-kubernetes`
controller variant (or image) because the base controller's explicit PATH
contains no `docker` or `kubectl`; the CLI belongs only to the trusted
controller runtime, never to the kernel executor image.

## Standalone kernel image

`grimoire-kernel-image` is an unprivileged executor-only image:

- User/group `10001:10001`, working directory `/tmp`.
- `ENTRYPOINT ["/bin/familiar-kernel"]`, no shell, no service manager.
- The Nix closure supplies the dynamic loader and shared libraries.
- The host passes `--stdio-isolated --memory-bytes N`; do not add a command or
  args to the image that replace those arguments.

Build and export it like the controller image:

```sh
source=path:/absolute/path/to/candidate
kernel_image=$(nix eval --no-write-lock-file --raw \
  "$source#grimoire-kernel-image.imageRefUnsafe")
nix run --no-write-lock-file "$source#grimoire-kernel-image.copyTo" -- \
  "docker-archive:$PWD/grimoire-kernel.tar:$kernel_image"
docker load -i grimoire-kernel.tar   # or podman load / cluster import
```

The stdio-isolated profile is Linux x86_64 only. The kernel image is separate
from the controller image so the ordinary controller does not carry an
unrelated executor image or container runtime. The Docker and Kubernetes
scheduler plans impose read-only root, dropped capabilities, no network,
resource limits, and a bounded `/tmp`.

Run `nix build -L --no-link .#checks.x86_64-linux.executor-docker-vm` or
`.#checks.x86_64-linux.executor-kubernetes-vm` on a builder with KVM. Both tests use a
disposable engine and the packaged controller, with no host socket or cluster. The
Kubernetes test uses K3s, not k3d. It also runs `s21-joint` against the built bundles
and node with Scribe and Valkey, then with Valkey stopped and caching disabled.
The joint test uses a separate scripted dsh profile; it does not test an OCI launcher.

## Build, export, and image-size notes

Build the controller and its image from the same candidate:

```sh
source=path:/absolute/path/to/candidate
controller=$(nix build --no-write-lock-file --no-link --print-out-paths \
  "$source#grimoire-controller")
image=$(nix eval --no-write-lock-file --raw "$source#grimoire-image.imageRefUnsafe")
nix run --no-write-lock-file "$source#grimoire-image.copyTo" -- \
  "docker-archive:$PWD/grimoire-image.tar:$image"
```

`grimoire-image-docker` and `grimoire-image-kubernetes` are exported the same
way and expose the same `.copyTo`, `.copyToPodman`, and `.imageRefUnsafe`
attributes. The base image remains the only ordinary controller product;
adding Docker or Kubernetes tools does not change it.

For read-only deployment diagnostics and size accounting:

- Report controller image export/import separately from the kernel image and
  from any external engine/cluster readiness; a built image is not an executed
  Code Mode proof.
- Measure local expanded size (for example `du -sb` on imported layers),
  archive size, and the layer digests in `image.json` separately. Nix2container
  defaults to one layer per image; do not assume layers are shared between
  separately built image variants. Identical digests are the only safe basis
  for shared-layer claims.
- The plugin and Scribe bundles deploy only their own dependencies and link
  peers (`cordis`, dsh host packages, `schemastery`) to the one dsh
  installation via `buildDshBundle`; this avoids packaging duplicate Cordis or
  host service copies. The kernel image contains only the executor closure and
  minimal `/etc`/`/tmp`.
- The base controller image intentionally excludes database servers and
  native database clients, `docker`, `kubectl`, development shells, `target`,
  source trees, and host store mounts. Its seeded profiles reference the
  optional `dsh-scribe` bundle (including its pure-JS `pg`/`ioredis`
  dependency closure), but stock profiles do not select or connect to it.
  The `-docker` and `-kubernetes` images add only the respective CLI; the
  kernel image is a separate product. Do not trade isolation for image size.
- Report unmeasured or unavailable evidence as unverified. Do not treat a
  successful Nix evaluation or an imported image as a real execution proof.

## Fixed-output derivation updates

Both `dsh-grimoire` and `dsh-scribe` bundles use the workspace pnpm store from
`nix/pnpm-deps.nix`; its hash is pinned in `nix/pnpm-deps.sha256`, whose source
fileset covers workspace manifests and `pnpm-lock.yaml`. After changing a
workspace `package.json` or the lockfile, the old hash is expected to mismatch:

1. Do not hand-edit `pnpm-lock.yaml`; update it with pnpm as usual and stage
   nothing merely for the build.
2. Build the affected package from a clean candidate (`nix build
   --no-write-lock-file --no-link "path:$candidate#grimoire-controller"` or
   `#grimoire-image`), and read the `got: sha256-...` value from Nix's
   fixed-output derivation hash-mismatch error.
3. Write that value (one `sha256-...` line) into `nix/pnpm-deps.sha256` and
   rebuild both the plugin and Scribe consumers. Do not update
   `flake.lock` for this.
4. Rebuild the controller image and all affected image variants after the hash
   or source changes so no old bundle is mixed with a new runtime.

The existing `docs/deployment.md` covers the base image's Podman example;
the `-docker`/`-kubernetes` variants use the same UID/GID and state volume
layout with their operator-selected socket or kubeconfig mount.
