# Packaging and deployable products

The `x86_64-linux` flake assembles the standalone products below. All of them
are built from the locked workspace; none of them installs plugins, downloads
assets, uses the development shell, or falls back to a source checkout at
runtime.

| Flake package                    | Contents                                                                 |
| -------------------------------- | ------------------------------------------------------------------------ |
| `grimoire-controller`            | Native controller with `bubblewrap`, namespace default; no container CLI |
| `dsh-scribe`                     | Optional Scribe dsh bundle (PostgreSQL KV and/or sessions)               |
| `dsh-modify-memory`              | Standalone dsh history bundle; the controller selects it only by preset  |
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

## Portable archives and plugin packages

The [Nightly workflow](ci.md#nightly-jobs) builds from the locked workspace on pushes to `main`.
[`products.json`](../../scripts/ci/products.json) lists the portable archives, plugins, and OCI
images. The [rolling GitHub prerelease](https://github.com/lz37/grimoire/releases/tag/nightly)
uses fixed download paths under `https://github.com/lz37/grimoire/releases/download/nightly/`.

### Linux x64 archive

`scripts/ci/package-linux.sh` runs on an x86-64 Linux devshell and writes
`grimoire-linux-x64.tar.gz` and `weaved-linux-x64.tar.gz` into a new output
directory. It refuses to overwrite an existing artifact of either name. The
packager downloads the official Node 24.24.0 Linux x64 distribution from
`nodejs.org` and checks `scripts/portable/linux-node.sha256`; builds `weaved`
and `familiar-kernel` for `x86_64-unknown-linux-gnu.2.28` with the pinned Zig
sysroot; builds the workspace plugins; and runs `scripts/portable/prepare.mjs`,
a frozen hoisted install, `scripts/portable/assemble.mjs`,
`scripts/portable/linux-elf.mjs`, and `scripts/portable/notices.mjs`. The ELF
audit checks relocatable RPATHs and interpreters, allowed standard system
libraries, and the glibc 2.28 baseline for primary executables. It stamps
`build.json` from the candidate identity and creates deterministic archives
using `SOURCE_DATE_EPOCH`.

The controller archive has the executable `grimoire-controller` at its root,
the internal `launch.mjs`/`launcher/` files, bundled `node`, `node_modules/`,
licenses, and `build.json`. The node archive has `weaved`, licenses, and
`build.json`; it contains no controller. The Linux launcher fixes its PATH to
the archive root plus `/usr/bin` and `/bin`; local Code Mode therefore needs a
host `ldd` and `bwrap` in `/usr/bin` or `/bin` (the archive does not bundle bubblewrap)
with user namespaces and seccomp.

For a local candidate build:

```sh
node scripts/ci/candidate.mjs identity /absolute/candidate-identity.json
GRIMOIRE_CANDIDATE=/absolute/candidate-identity.json \
  bash scripts/ci/with-devshell.sh bash scripts/ci/package-linux.sh /absolute/empty-output
```

### Windows x64 archive

`scripts/windows/package.ps1`, invoked through `scripts/windows/dev.ps1` in the
pinned MSVC environment, writes `grimoire-windows-x64.zip` and
`weaved-windows-x64.zip`. It builds `weaved.exe` and `familiar-kernel.exe` as
Windows x64 MSVC binaries with static CRT linkage, builds the workspace plugins,
assembles the controller with `scripts/portable/prepare.mjs` and
`scripts/portable/assemble.mjs`, stamps `build.json`, and writes
`grimoire-controller.cmd`, `node.exe`, `launch.mjs`, licenses, and the runtime
into the controller ZIP. The node ZIP contains `weaved.exe`, licenses, and
`build.json`, with no controller. The node shell requires an unpackaged official
PowerShell 7 executable, not a Store package.
Windows controller Code Mode uses a zero-capability AppContainer when available.

```powershell
./scripts/windows/dev.ps1 node.exe scripts/ci/candidate.mjs identity "$env:TEMP\candidate-identity.json"
$env:GRIMOIRE_CANDIDATE = "$env:TEMP\candidate-identity.json"
./scripts/windows/dev.ps1 ./scripts/windows/package.ps1 C:\absolute\new-output
```

The Nightly Windows job also runs the [native code gates](ci.md#native-windows) before packaging.

### Plugin tarballs

For a full local build, `scripts/portable/pack.mjs <artifact-directory> <omp-input>` packs three dsh
plugins for two registries from `grimoire-linux-x64.tar.gz` and `grimoire-windows-x64.zip`. Linux also supplies
`omp-legendlore-build-linux-x64.tar.gz` as a private input outside the release directory. This
extension includes its Node bridge and examples but is not part of either controller. Packing checks `build.json`, bundles
private workspace dependencies, and records the same version, `gitHead`, repository and `nightly`
tag in both variants. Grimoire contains the Linux and Windows kernels and notices. Scribe is
independent and does not have to be installed with Grimoire.

| Destination                 | Scope           | Files                                                                                                       |
| --------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------- |
| GitHub Packages and Release | `@lz37`         | `dsh-grimoire.tgz`, `dsh-scribe.tgz`, `dsh-modify-memory.tgz`, `omp-legendlore.tgz`                         |
| Public npm                  | `@grimoire-lab` | `dsh-grimoire.npmjs.tgz`, `dsh-scribe.npmjs.tgz`, `dsh-modify-memory.npmjs.tgz`, `omp-legendlore.npmjs.tgz` |

Each variant binds its own scoped bundle names, Web client and `publishConfig.registry`. Do not
retarget a tarball with a registry flag. The GitHub Packages files are also the Release attachments.
Both scopes include `package/README.md`, sourced from the repository `README.md` for Grimoire and
the package README for each other product, with relative links rewritten to work on npm pages.
Changing a README changes package bytes, so it requires a new version of an already published
package.

```sh
GRIMOIRE_CANDIDATE=/absolute/candidate-identity.json \
  bash scripts/ci/with-devshell.sh --plugins node scripts/portable/pack.mjs /absolute/artifact-directory /absolute/omp-legendlore-build-linux-x64.tar.gz
```

For local verification, `scripts/ci/check-plugins.sh <artifact-directory>` runs as a non-root Linux
user with the archive's official Node and `bubblewrap` available. It installs a
clean stock dsh 0.4.0-rc.1 host and verifies the Grimoire and Scribe packages separately, including
profile bundle discovery, Web assets, node listing, Code Mode, Scribe refusal without configuration,
and PostgreSQL write/restart readback. Set `GRIMOIRE_PLUGIN_REGISTRY=github` or `npmjs` to select
one pair. Add `GRIMOIRE_REGISTRY_CHECK=exact` or `nightly` to install published versions instead
of local files. GitHub Packages (the default for registry checks) requires `GH_TOKEN`; npmjs
installs are anonymous. Keep the corresponding local tarballs, Linux controller archive and
matching candidate identity for comparison:

```sh
GRIMOIRE_CANDIDATE=/absolute/candidate-identity.json \
  bash scripts/ci/with-devshell.sh --plugins bash scripts/ci/check-plugins.sh /absolute/artifact-directory
```

### Manifest and public references

Nightly runs `manifest.mjs create` once in the publish job. To create and verify a manifest
locally, use a checkout of the build's commit and the same positive run ID and attempt for
both operations (`GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT` are the defaults):

```sh
node scripts/ci/manifest.mjs create "$directory" "$run_id" "$attempt"
node scripts/ci/manifest.mjs verify "$directory" "$run_id" "$attempt"
```

A full local candidate requires four archives, both registry variants of all four packages, and
four `.oci.tar` images in one flat directory. Verification checks the platform and `build.json`,
package identity, version and `gitHead`, and the OCI manifest digest. Incremental Nightly takes
only the selected files from the current candidate. All others must come from the previous
complete manifest, without repacking or uploading unchanged bytes. Private staging inputs are
never Release assets.

The top-level commit, version, runtime versions and workflow run/attempt describe the snapshot.
Use the individual entry's `commit` and `version` for a product, not the snapshot's version. The
version format is `0.0.0-nightly.<commit-epoch>.g<commit12>` (timestamp in seconds). `SHA256SUMS`
covers the four archives, GitHub tarballs and manifest, including retained assets. The public
contract is:

- GitHub Release tag `nightly`, marked prerelease, with fixed assets
  `grimoire-linux-x64.tar.gz`, `grimoire-windows-x64.zip`, `weaved-linux-x64.tar.gz`,
  `weaved-windows-x64.zip`, `dsh-grimoire.tgz`, `dsh-scribe.tgz`, `dsh-modify-memory.tgz`, `omp-legendlore.tgz`, `manifest.json`,
  and `SHA256SUMS`.
- All four packages under `@lz37` at `npm.pkg.github.com`, with the
  commit-derived version and the `nightly` dist-tag.
- [When enabled](ci.md#enable-public-npm), the same four under `@grimoire-lab` at
  `registry.npmjs.org`, with the `nightly` dist-tag. Check each `npmjs` entry for its own
  version and `published` status; it may differ from the corresponding `packages` entry.
  Until each plugin's first stable release, its `latest` tag points to that nightly too.
- GHCR `ghcr.io/lz37/grimoire`, `ghcr.io/lz37/grimoire-docker`,
  `ghcr.io/lz37/grimoire-kubernetes`, and `ghcr.io/lz37/grimoire-kernel`, each
  linux/amd64, tagged `sha-<commit12>` and `nightly`; the manifest's per-image
  `digest` is the authoritative exact reference.

Registry visibility can lag publication. For repeatable installs, keep the checksummed archives
or pin the exact npm package version or image digest instead of using a moving tag. This workflow
does not publish stable releases or macOS or ARM artifacts.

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

The portable launchers use the same four mode names and managed profile names
(`nix-grimoire-web`, `nix-grimoire-headless`, `nix-dsh-scribe`,
`nix-dsh-scribe-headless`). Their commands are `grimoire-controller` on Linux
and `grimoire-controller.cmd` on Windows. They require `DSH_HOME` to be absolute
and outside the extracted installation directory, hold an SQLite writer lock on
the state directory, and refuse to take over an existing profile that lacks
their `.grimoire-controller-profile` marker. `scribe` and `scribe-headless`
require `GRIMOIRE_CONFIG`; stock `web` and `headless` never open a PostgreSQL or
Redis connection.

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
Entering a shell or starting the default profile creates no database. The local
plugin check uses a disposable Unix-socket-only PostgreSQL cluster, not an operator database.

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
    # This is the default credential reference name. Enable each storage feature explicitly.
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
- `postgresUrlEnv` (optional, default `SCRIBE_POSTGRES_URL`): credential
  reference name (or environment variable) holding the PostgreSQL URL
  (`postgresql:` or `postgres:`, with a database name).
- `kv` (optional, default `false`) and `sessions` (optional, default
  `false`): enable either facet or both; at least one is required.
- `redisUrlEnv` (optional): credential reference name (or environment
  variable) holding the Redis/Valkey URL (`redis:` or `rediss:`). It requires
  `sessions: true`; omit the key to disable the protocol cache entirely.

The profile contains reference names only, never connection strings. With dsh's native
credentials provider, Scribe resolves the names at startup from `$DSH_HOME/.credentials.yaml`
(`version: 1`, `refs`, owner-only mode `0600` on POSIX, merged with existing entries) first, then
the inherited launch environment, `.env` in the invocation working directory, and
`$DSH_HOME/.env`. The Web profile enables the store by default. Headless uses launch-time values
unless its patch sets `disabled: false` on `id: credentials` for the whole profile. Scribe
resolves once at startup and does not hot-reconnect, so restart dsh after changing a credential or
environment value. It does not parse credential files and has no `*_FILE` indirection for
`SCRIBE_POSTGRES_URL` or `SCRIBE_REDIS_URL`; an invalid or missing configured value or a provider
error fails startup rather than falling back. Do not put credentials in the project, profile,
image, Nix store, or `GRIMOIRE_CONFIG`. See the
[credential file and environment examples](../../packages/dsh-scribe/README.md#connect-postgresql).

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
default for native local deployments is `local` with `namespace` isolation:
bubblewrap on Linux x86_64, and a zero-capability AppContainer on Windows x86_64.
The OCI image sets `GRIMOIRE_KERNEL_ISOLATION=stdio` for a single non-privileged
container. Explicit `codeMode.isolation` wins. If enforcement fails the
controller never switches to another policy. The controller passes the
read-only operator overlay unchanged, without copying it to the state volume.
The plugin ships its own executor and runtime libraries; do not mount a host
store or source checkout.

The flavor conditions are distinct:

- **Nix controller:** `bubblewrap` is included in the package; the host must
  permit unprivileged user namespaces and seccomp.
- **Portable Linux archive:** `ldd` and `bwrap` must be on the
  controller's fixed PATH (`/usr/bin` or `/bin`) with namespaces and seccomp.
- **Portable Windows archive:** Windows x64 controller requires an operational
  zero-capability AppContainer; it was exercised on Windows Server 2025 x64.
- **Stock dsh plugin:** the host OS determines local isolation (Linux
  `ldd` and `bubblewrap`, Windows x64 AppContainer). Other operating systems or
  architectures have no local executor.
- **OCI base image:** runs the packaged syscall-restricted `stdio` executor
  inside the same unprivileged container, with no engine socket or separate
  kernel image.
- **OCI `-docker` / `-kubernetes` images:** also default to `local` and `stdio`.
  Set `codeMode.backend` explicitly to schedule the separate `grimoire-kernel`
  image with external `stdio` isolation. These backends require their
  respective CLI and an explicit dedicated Docker socket or explicit
  kubeconfig/context/namespace plus a deployment id. The guest image is loaded
  or imported beforehand; `isolation: namespace` is rejected.

In every local and external flavor, unavailable isolation with `enabled: auto`
logs the reason and omits the tool and its instructions; `enabled: true` makes
startup fail before a model request; `enabled: false` skips the probe. The
packaged kernel image is Linux amd64 only, runs as UID/GID `10001:10001` in
`/tmp`, has entrypoint `/bin/familiar-kernel` and no shell or service manager,
and receives `--stdio-isolated --memory-bytes N` from the controller.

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
- Portable archives and plugin tarballs are built from the same candidate
  identity as the Nix packages and images. Do not mix an archive, plugin
  tarball, image, and node from different nightly commits; the host-node
  protocol requires matching versions.
- Report unmeasured or unavailable evidence as unverified. Do not treat a
  successful Nix evaluation or an imported image as a real execution proof.

## Fixed-output derivation updates

The `dsh-grimoire`, `dsh-modify-memory` and `dsh-scribe` bundles use the workspace pnpm store from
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

The existing [deployment guide](../deployment.md) covers user installation
for Nix, portable archives, existing dsh plugins, public OCI images, and the
base image's Podman example; the `-docker`/`-kubernetes` variants use the same
UID/GID and state volume layout with their operator-selected socket or
kubeconfig mount.
