# Standalone deployment

Grimoire is distributed as Nix flake packages, portable Linux and Windows archives, public OCI
images, and dsh plugins for an existing dsh installation. The
[Nightly workflow](development/ci.md) runs on pushes to `main` and updates one rolling GitHub
prerelease. Nightly provides x86-64 Linux and Windows archives and Linux amd64 OCI images. It
does not provide a stable release, macOS/ARM build, or SLA.

Run the controller as a dedicated user with a private, absolute `DSH_HOME`. Keep writable state
separate from the installation. The controller reads the operator patch at `GRIMOIRE_CONFIG` in place.
A build can fetch locked dependencies; an installed controller does not install plugins or
download Web assets on first launch. Model providers and remote nodes still need their configured
network routes.

## Delivery channels

| Delivery                 | Public artifact or command                                                                                                                          | Use when                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Nix packages             | `packages.x86_64-linux.grimoire-controller`, `weaved`, and `nixosModules.weaved`                                                                    | Building and pairing from a Nix flake checkout            |
| Portable archives        | `grimoire-linux-x64.tar.gz`, `weaved-linux-x64.tar.gz`, and the Windows x64 ZIP archives                                                            | Running without Nix, a repository, or a development shell |
| Existing dsh plugins     | `dsh-grimoire`, optional `dsh-scribe` and [ModifyMemory](../packages/dsh-modify-memory/README.md) under `@lz37` (GitHub) or `@grimoire-lab` (npmjs) | Adding Grimoire to an installed dsh 0.4.0-rc.1            |
| Existing OMP             | [omp-legendlore](../packages/omp-legendlore/README.md) and Node 24                                                                                  | Sharing approved memory with Grimoire; not a dsh plugin   |
| OCI images (Linux amd64) | `ghcr.io/lz37/grimoire`, `grimoire-docker`, `grimoire-kubernetes`, `grimoire-kernel`                                                                | Running the controller or a separate scheduler executor   |

Public downloads live at
[https://github.com/lz37/grimoire/releases/tag/nightly](https://github.com/lz37/grimoire/releases/tag/nightly)
with fixed asset paths under
`https://github.com/lz37/grimoire/releases/download/nightly/`. `manifest.json` records the commit,
snapshot version, runtime versions, sizes, SHA-256 checksums, package integrity, and OCI digests.
Unchanged artifacts retain their original commit and version across snapshots.
`SHA256SUMS` covers the archives, plugin tarballs, and `manifest.json`. Download all files from the
same completed nightly and verify them before installing. Updated assets replace the same names;
keep copies of the files and checksums if you need to reinstall that build.

## Install a portable controller and node

### Download and verify

On x86-64 Linux, download the controller, node, checksums, and manifest:

```sh
base=https://github.com/lz37/grimoire/releases/download/nightly
mkdir -p "$HOME/grimoire-download"
cd "$HOME/grimoire-download"
curl -fLO "$base/grimoire-linux-x64.tar.gz"
curl -fLO "$base/weaved-linux-x64.tar.gz"
curl -fLO "$base/manifest.json"
curl -fLO "$base/SHA256SUMS"
sha256sum --ignore-missing --check SHA256SUMS
```

On x86-64 Windows, download the corresponding ZIP archives and metadata, then compare the SHA-256
hashes with `SHA256SUMS` and `manifest.json`:

```powershell
$base = 'https://github.com/lz37/grimoire/releases/download/nightly'
New-Item -ItemType Directory -Force "$HOME\grimoire-download" | Out-Null
Set-Location "$HOME\grimoire-download"
Invoke-WebRequest "$base/grimoire-windows-x64.zip" -OutFile .\grimoire-windows-x64.zip
Invoke-WebRequest "$base/weaved-windows-x64.zip" -OutFile .\weaved-windows-x64.zip
Invoke-WebRequest "$base/manifest.json" -OutFile .\manifest.json
Invoke-WebRequest "$base/SHA256SUMS" -OutFile .\SHA256SUMS
Get-FileHash -Algorithm SHA256 .\grimoire-windows-x64.zip, .\weaved-windows-x64.zip | Format-List Path,Hash
Get-Content .\SHA256SUMS
```

### Linux x64 archive

Use a non-root account on GNU/Linux x86-64. You need `/bin/sh`, the GNU loader
`/lib64/ld-linux-x86-64.so.2`, glibc 2.28+, `libgcc_s.so.1` and `libstdc++.so.6` with
GLIBCXX 3.4.22 or newer. Install Bash for the default node shell. For local Code Mode, make
`ldd` and `bwrap` available in `/usr/bin` or `/bin` and allow user namespaces and seccomp.

### Windows x64 archive

The native x64 ZIPs need no WSL, installer or development tools. Use a short, private path.
For the node, install an unpackaged PowerShell 7 build, such as the official ZIP. Store-packaged
PowerShell can launch commands outside the node's Job Object. Add `[shells]` to `weaved.toml` and
set `pwsh` to the absolute path of the unpackaged executable, using TOML single quotes. The
Windows controller can host local Code Mode in a zero-capability AppContainer.

### Pair before starting the node

Follow the [first connection walkthrough](../README.md#first-connection) in the download directory.
Both archives have files at the root: extract into **separate** empty directories. The controller
includes the Node runtime, dsh, plugins, Web assets and kernel. The node archive is independent.

1. Run `weaved init` once on the node. Redirect stdout to `weaved.toml`. Keep `identity.toml` and
   the rest of the node state private. For a remote controller replace loopback with the reachable
   `wss://` endpoint ending in `/sigil`.
2. Copy the public trust entry printed on stderr into the `dsh-grimoire` row of the operator
   patch. For an existing list append only the `name` and `key` pair. Set `DSH_HOME` and
   `GRIMOIRE_CONFIG` to absolute paths **outside** the installation.
3. Start or restart `grimoire-controller web` (`grimoire-controller.cmd web` on Windows) with that
   patch. Keep the Web login URL private. Then start `weaved` (`weaved.exe` on Windows) with the
   original state and config. A rejected key stops the node; fix trust, restart the controller,
   then start the node again.

For other launch modes see [controller options](#launch-the-installed-controller). Substitute
these portable executable paths for the Nix `bin/` paths. Stop Web before reusing its state for
Headless. Sending a prompt to Headless uses your configured model provider.

### Scribe or the default local stores

`web` and `headless` use dsh's stock local JSON/JSONL stores and never connect to PostgreSQL or
Redis. `scribe` and `scribe-headless` select the bundled `dsh-scribe` profile and require an
absolute `GRIMOIRE_CONFIG` containing the Scribe row and routing patch plus a PostgreSQL URL
resolved at startup. `postgresUrlEnv` (default `SCRIBE_POSTGRES_URL`) and optional `redisUrlEnv`
keep their existing field names; they name credentials, not URLs.

With dsh's native credentials provider, those references resolve from
`$DSH_HOME/.credentials.yaml` (`version: 1`, `refs`, owner-only mode `0600` on POSIX, merged with
existing entries) before the inherited launch environment, `.env` in dsh's working directory, and
`$DSH_HOME/.env`. The `scribe` Web profile enables the store by default. `scribe-headless` uses
launch-time values unless you explicitly enable the `credentials` entry with `disabled: false`
in `GRIMOIRE_CONFIG` for the whole profile. Restart dsh after changing a credential; there is no
`*_FILE` indirection. Optional Valkey/Redis caching is enabled only by an explicit `redisUrlEnv`
with `sessions: true`. Missing or invalid Scribe configuration, a credential-provider error, or an
unavailable PostgreSQL connection fails startup; it never falls back to local storage or an
in-memory backend.

For example, the operator patch can select both Scribe facets and route the Grimoire domains:

```yaml
- id: dsh-scribe
  config:
    deployment: my-controller
    kv: true
    sessions: true
    # redisUrlEnv: SCRIBE_REDIS_URL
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

For KV-only, omit `sessions`, `redisUrlEnv`, and the JSONL patch; for sessions-only, omit `kv` and
the storage-domain patch. Supply the PostgreSQL URL at runtime through
`$DSH_HOME/.credentials.yaml` or the launch environment, not in the patch or archive. See the
[Scribe deployment overlay](development/packaging.md#scribe-deployment-overlay) for the complete
settings and [credential examples](../packages/dsh-scribe/README.md#connect-postgresql). Launch
the packaged controller with `scribe` or `scribe-headless` instead of `web` or `headless`.

**Stock dsh:** the packaged launcher adds readiness requirements independently of the bundle.
When installing Scribe separately, include these rows in the profile patch too. Otherwise dsh
can skip an unavailable bundle and start without durable sessions when JSONL is disabled.

```yaml
- id: agent-loop
  inject: [scribeReady]
- id: session-data-persisted
  inject: [scribeReady]
```

See [PostgreSQL setup](../packages/dsh-scribe/README.md#connect-postgresql) for the credential
file and environment examples, and the
[optional Redis cache](../packages/dsh-scribe/README.md#optional-cache-read-only-history) for
Redis setup. Installing the package alone does not migrate data.

## Install plugins in an existing dsh

An existing dsh installation can use the plugin packages without downloading a controller archive.
Install Grimoire into the dsh profile you already use. Install Scribe only in profiles that use
PostgreSQL. Pick one source per plugin: the scopes are different package names for the same plugin,
not different plugins to register together.

### Host constraints and registration

- Use dsh `0.4.0-rc.1`. The packages declare `engines.dsh` `0.4.0-rc.1`, and dsh enforces that
  against the runtime shown by `dsh --version`. Do not expect another dsh version to load them
  without an explicit compatibility exemption.
- Run dsh on an official Node build satisfying dsh's engine (dsh 0.4.0-rc.1 declares
  `^24.22.3 || >=26.13.1`; tested with official Node 24.24.0). Stock dsh's native addon depends on
  the official Node build, not merely the same version from a distribution package. Keep a `pnpm`
  executable on `PATH` for `dsh plugin` (tested with pnpm 12.9.0); dsh forwards plugin management
  to pnpm in the profile directory.
- Supported platforms are x86-64 Linux and x86-64 Windows. There is no macOS or ARM package.
- The target profile must be CLI-managed under `$DSH_HOME/profiles/<profile>` (the default dsh home
  is `~/.dsh` when `DSH_HOME` is unset). The reserved `desktop` profile must be managed through
  Desktop's bundled CLI, not the npm CLI. `dsh plugin add` registers the package in the profile's
  dependency list and its `dsh.profile.bundles`; do not add a second dsh/Cordis installation or copy
  plugin files into the host.
- The plugin declares its dsh/Cordis peer dependencies and resolves them against the existing dsh
  host. Run `dsh --profile <profile> --dump-config` to inspect the composed profile privately after
  installation.

### Public npm: exact version or `@nightly`

Public npm installs need no token. Until a plugin's first stable release, the default `latest`
tag points to `nightly`. Use `@nightly` to stay on this channel after that, or pin an exact
version. Omit the second command unless the profile is configured for
[Scribe](#scribe-or-the-default-local-stores).

```sh
dsh plugin --profile web add @grimoire-lab/dsh-grimoire@nightly --ignore-scripts
dsh plugin --profile web add @grimoire-lab/dsh-scribe@nightly --ignore-scripts
```

For standalone [ModifyMemory](../packages/dsh-modify-memory/README.md#choose-one-installation),
install `@grimoire-lab/dsh-modify-memory@nightly` in a dedicated Headless profile, not Web.
Install [OMP LegendLore](../packages/omp-legendlore/README.md#install) separately from
`@grimoire-lab/omp-legendlore@nightly`; it is an OMP extension, not a dsh plugin.

Use the package's `version` and integrity under `npmjs` in `manifest.json`, not `packages` or
the top-level version. Check `published`: public npm is opt-in, and registry visibility can lag a
successful publish. If a version is unavailable, use a [Release tarball](#anonymous-release-tarballs)
instead. If your mirror lags, set the `@grimoire-lab` registry to `https://registry.npmjs.org/` in
the profile as shown below for GitHub Packages.

### GitHub Packages: exact version or `@nightly`

The GitHub variant uses `https://npm.pkg.github.com/` under the
`@lz37` scope. Public visibility of a GitHub Packages npm package does not permit anonymous npm
installs: GitHub Packages npm requires authentication. Use a temporary token with only
`read:packages` permission, keep it out of profile files and shell history, and delete the
temporary config afterward.

Register the `@lz37` scope in the selected profile's `pnpm-workspace.yaml` so pnpm never looks for
these names on npmjs. Merge this key into an existing file; do not overwrite other profile settings:

```yaml
registries:
  '@lz37': https://npm.pkg.github.com/
```

After configuring that profile, supply a read-only token through `GH_TOKEN` in a private shell
with tracing off. This POSIX example scopes the registry configuration to the install. To install
Scribe instead, substitute `@lz37/dsh-scribe@nightly` and configure [Scribe readiness](#scribe-or-the-default-local-stores)
before starting the profile. For a pinned install replace `nightly` with the manifest version.

```sh
(
  set -eu
  umask 077
  auth=$(mktemp)
  trap 'rm -f "$auth"' EXIT
  printf '@lz37:registry=https://npm.pkg.github.com/\n//npm.pkg.github.com/:@lz37:_authToken=%s\n' \
    "${GH_TOKEN:?GitHub Packages read token required}" > "$auth"
  unset GH_TOKEN
  PNPM_CONFIG_USERCONFIG="$auth" npm_config_userconfig="$auth" \
    dsh plugin --profile web add @lz37/dsh-grimoire@nightly --ignore-scripts
)
```

The `nightly` dist-tag moves as new package versions are published. For a reproducible install,
use that package's `version` under `packages` in `manifest.json`; the lockfile records the version
and integrity. Recreate the temporary auth config for later GitHub Packages installs or upgrades;
a running profile does not need the token after installation.

### Anonymous Release tarballs

If you cannot use GitHub Packages authentication, download the fixed-name tarball from the public
Release and install that file into the same dsh profile. This path needs no GitHub login, token,
or private registry configuration; it still needs the dsh host constraints above:

```sh
(
  set -eu
  base=https://github.com/lz37/grimoire/releases/download/nightly
  download=$(mktemp -d)
  cd "$download"
  file=dsh-grimoire.tgz  # or dsh-scribe.tgz
  curl -fLO "$base/$file"
  curl -fLO "$base/SHA256SUMS"
  awk -v name="$file" '$2 == name {print}' SHA256SUMS | sha256sum --check -
  printf 'Keep this directory for reinstalls: %s\n' "$download"
  dsh plugin --profile web add "$download/$file" --ignore-scripts
)
```

The tarball is the
same artifact published to GitHub Packages, and its runtime dependencies resolve from public npm
registry sources without a GitHub credential. On Windows PowerShell, save the same URL to an
absolute path and pass that path to `dsh plugin --profile web add`. For optional Scribe, download
`dsh-scribe.tgz` from the same Release and add that absolute path to the profile after configuring
Scribe. Do not disable integrity checks or edit the profile lockfile by hand; keep the downloaded
tarball and record its version if you need to reinstall or roll back.

For [history compaction](../packages/dsh-modify-memory/README.md), use `dsh-modify-memory.tgz`
in a dedicated single-engine profile, or provide its package alongside Grimoire without
activating the global bundle in Web. A Grimoire-only selection needs `preset.modifyMemory`;
Standard keeps its native engine. The [OMP extension](../packages/omp-legendlore/README.md)
uses its own profile and a separate package directory. Do not install it as a dsh plugin.

### Profile patch and verification

The installed bundle inserts the `dsh-grimoire` host row. Add trusted nodes and optional settings in
the profile's `cordis.patch.yml`, not in a workspace. The patch does not need a `name` override:

```yaml
- id: dsh-grimoire
  config:
    trusted: []
    codeMode:
      enabled: auto
```

`codeMode.enabled` follows the same host behavior as the packaged controller: `auto` hides the tool
with a diagnostic when isolation is unavailable, `true` makes a separate dsh startup fail the
Grimoire plugin, and `false` skips the probe. A separate dsh controls its own startup policy. Run
`dsh --profile web --dump-config` privately to check the mounted row, then start the profile and
choose the **Grimoire** preset for a session. Pair nodes by pasting only their public trust entries
into `config.trusted`.

## Nix packages

The `x86_64-linux` flake builds `weaved`, `grimoire-controller`, `grimoire-controller-docker`,
`grimoire-controller-kubernetes`, `dsh-scribe`, and the four OCI products `grimoire-image`,
`grimoire-image-docker`, `grimoire-image-kubernetes`, and `grimoire-kernel-image`; see
[Packaging and deployable products](development/packaging.md) for the table and controller
variants. Nix packages are built from a clean candidate checkout, not from the portable archives.
The native `grimoire-controller` includes `bubblewrap` and uses the local `namespace` isolation
default; the `-docker` and `-kubernetes` variants add only the respective CLI to the controller's
explicit `PATH`.

## Build and pair

```sh
source=path:/absolute/path/to/candidate
node=$(nix build --no-write-lock-file --no-link --print-out-paths "$source#weaved")
controller=$(nix build --no-write-lock-file --no-link --print-out-paths "$source#grimoire-controller")
```

Use a clean source checkout for `candidate`. To build untracked changes locally, use a separate
candidate tree with the changes and their build inputs, not a copy of local caches, `.dsh-dev`,
credentials, `node_modules`, `target`, or test logs. Do not stage files just to make them visible
to a build.

See [Nodes](nodes.md#nixos-service) for the default-off `nixosModules.weaved` service, explicit
non-root user, runtime configuration, and pairing. `weaved init` creates the private identity in
the node state directory and prints the node configuration skeleton and controller trust entry.
Set `sigil` to the controller's `/sigil` endpoint and `[shells]` to the node's actual shell paths.
Paste only the public trust entry into the controller's operator patch. The private node state,
controller state, and credentials do not belong in a Nix expression, store file, or image layer.

## Launch the installed controller

Use a private, dedicated state directory and a separate Cordis patch file. Set `GRIMOIRE_CONFIG`
to its absolute path to layer that configuration over the bundled profile at launch. The launcher
reads the patch in place and does not modify it. Use it for the `dsh-grimoire` trusted-node list,
provider and optional memory settings. An empty trusted list admits no nodes. The `/sigil` upgrade
still requires node key authentication; browser and API routes retain dsh's own authentication.

```sh
export DSH_HOME=$(mktemp -d)
export GRIMOIRE_CONFIG=/absolute/path/to/controller.patch.yml
"$controller/bin/grimoire-controller" web --port 3000
```

Web starts without opening a browser. Choose Grimoire or Standard when creating a session. Pass a
concrete `--host` address to listen on a non-loopback interface; wildcard binds are not accepted.
`headless` uses a separate profile with Grimoire tools and a loopback Sigil listener on port 3000:

```sh
"$controller/bin/grimoire-controller" headless --json 'List my connected nodes'
```

The headless `host-webserver` row can be configured in the operator patch when its Sigil endpoint
needs a different address or port. The Web profile uses dsh's `--host` and `--port` options. Do
not run both profiles on the same state directory at once; the launcher holds an exclusive lock
until the controller stops. `--dump-config` after `web` or `headless` shows the composed profile;
inspect it privately since it may contain configured values. Run outside the development shell to
verify that no development package or source-tree link is in use.

## Public OCI images

The nightly publishes four public Linux amd64 images on GitHub Container Registry. Each image is
tagged `nightly` and `sha-<sha12>` (the image entry's commit prefix, not necessarily the
snapshot's). Only rebuilt images get new tags.
Resolve an exact digest from `manifest.json`'s `images` entry and pull by digest for reproducible
deployment. Public image pulls are anonymous:

```sh
digest=$(jq -er '.images[] | select(.name == "ghcr.io/lz37/grimoire") | .digest' manifest.json)
docker pull "ghcr.io/lz37/grimoire@$digest"
```

All controller images run as UID/GID `10001:10001`, default to local execution, and receive
provider credentials at runtime according to the trusted dsh config; never bake them into an
image or mount the project, host store, personal home, or engine socket. They share the same
state-volume layout; the Podman example below works with any already-loaded controller image
(including one pulled from GHCR).

### grimoire

`ghcr.io/lz37/grimoire` is the base controller image. It needs no database or engine socket, has
no engine CLI, and includes the packaged, syscall-restricted local `stdio` executor, so it needs
no separate kernel image. Use it for a single non-privileged container with local Code Mode; it
defaults to `stdio` isolation. Start with the
[Podman example below](#export-and-run-the-oci-image-locally). For a local Docker Engine, the
[Local Docker helper](#local-docker-helper) builds and runs this base image.

### grimoire-docker

`ghcr.io/lz37/grimoire-docker` is the controller image with the `docker` CLI on its explicit PATH.
It still defaults to local execution. Use it when Code Mode kernels should be scheduled through
an explicit Docker socket; load the separate `grimoire-kernel` image into that engine and
configure the [Docker backend](development/packaging.md#docker-backend). See
[Code Mode backend and isolation](development/packaging.md#code-mode-backend-and-isolation) for the
shared guest boundary; the same state-volume layout as the base image applies.

### grimoire-kubernetes

`ghcr.io/lz37/grimoire-kubernetes` is the controller image with `kubectl` on its explicit PATH. It
still defaults to local execution. Use it when Code Mode kernels should be scheduled in a
Kubernetes cluster; import the separate `grimoire-kernel` image into the cluster nodes and
configure the [Kubernetes backend](development/packaging.md#kubernetes-backend), which requires an
explicit kubeconfig path, context, and namespace. The same state-volume layout as the base image
applies.

### grimoire-kernel

`ghcr.io/lz37/grimoire-kernel` is the separate unprivileged `familiar-kernel` executor image, not a
controller. It has no controller, credentials, engine client, or network service; do not run it
directly as a controller or independent server. Use it only as the executor image for an
already-configured external Docker or Kubernetes backend. It is Linux amd64 only, runs as UID/GID
`10001:10001` in `/tmp` with entrypoint `/bin/familiar-kernel`, and has no shell or service
manager; the controller supplies `--stdio-isolated --memory-bytes N`. Load it into the chosen
engine or cluster as described in
[Code Mode backend and isolation](development/packaging.md#code-mode-backend-and-isolation).

## Export and run the OCI image locally

```sh
image=$(nix eval --no-write-lock-file --raw "$source#grimoire-image.imageRefUnsafe")
archive=$PWD/grimoire-image.tar
nix run --no-write-lock-file "$source#grimoire-image.copyTo" -- "docker-archive:$archive:$image"
podman load -i "$archive"
```

The image runs as UID/GID `10001:10001`. Keep one writable state volume at `/var/lib/grimoire` and
mount the operator patch read-only. For this rootless Podman example, choose an unused private
subnet and a dedicated state directory. The user mapping gives the container's Grimoire user
access to that directory without making it world-writable:

```sh
state=$(mktemp -d)
patch=/absolute/path/to/controller.patch.yml
podman network create --subnet 10.89.50.0/24 grimoire-local
podman run --pull=never --rm --name grimoire-local \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --userns=keep-id:uid=10001,gid=10001 \
  --network grimoire-local --ip 10.89.50.2 \
  --publish 127.0.0.1:3000:3000 \
  --volume "$state:/var/lib/grimoire:rw" \
  --volume "$patch:/etc/grimoire/controller.patch.yml:ro" \
  --env GRIMOIRE_CONFIG=/etc/grimoire/controller.patch.yml \
  "$image" web --host 10.89.50.2 --port 3000 \
  --public-url http://127.0.0.1:3000 --trusted-host 127.0.0.1:3000
```

The published listener in this example is local only. The browser uses `http://127.0.0.1:3000`;
local nodes pair with `ws://127.0.0.1:3000/sigil`. Supply provider credentials at runtime according
to the trusted dsh config; never bake them into the image. Do not mount the project, host store,
personal home, or container engine socket. Use `podman stop grimoire-local` for shutdown, then
`podman network rm grimoire-local` if the network is no longer needed. Keep the state directory for
recreation with the same identity and sessions. A different empty volume starts a separate
instance; do not reuse a live instance's volume or try an untrusted candidate on the only copy.

### Local Docker helper

`scripts/local-docker-controller.sh` provides a local Docker Engine entry point for the same
controller-only image. Its `export` command reuses `scripts/ci/export-image.sh`, which snapshots
the current working candidate with `scripts/ci/prepare-candidate.sh` and exports
`grimoire-image` with `grimoire-image.copyTo`. The snapshot includes tracked working-tree changes
and untracked inputs declared by `scripts/ci/candidate-inputs.txt`. Exporting does not require a
running Docker daemon:

```sh
artifact=$PWD/grimoire-docker
bash scripts/local-docker-controller.sh export "$artifact"
bash scripts/local-docker-controller.sh load "$artifact"
bash scripts/local-docker-controller.sh run "$artifact" \
  --config /absolute/path/to/controller.patch.yml
```

`load` verifies `image.tar.sha256` and loads the archive into the local default Docker Engine.
`run` expects the image to be loaded already and refuses to pull. It keeps the image's non-root
UID/GID `10001:10001`, makes the container root filesystem read-only, mounts `/tmp` as a tmpfs,
and mounts the operator patch read-only at `/etc/grimoire/controller.patch.yml`, setting
`GRIMOIRE_CONFIG` to that path. Writable state is a named volume, `grimoire-local-state`,
mounted at `/var/lib/grimoire`; Docker initializes its ownership from the image directory, so
no host directory is made writable by UID `10001`. The
patch itself must be readable by container UID `10001` (for example through an ACL or an
appropriate mode); the helper does not change its permissions.

`run` publishes Web only on `127.0.0.1:3000` and uses a private bridge network,
`grimoire-local-net`, with subnet `10.89.52.0/24` and container address `10.89.52.2`. Use
`--port` or `--name` to choose another local port or instance; `--subnet` and `--ip` must form
a matching pair. It neither adds capabilities or privileges nor disables a security policy,
shares host namespaces, or mounts the project, host store, personal home, or engine socket.
`load`, `run`, `stop`, and `cleanup` use the local `default` Docker context (or a `unix://`
`DOCKER_HOST`) and refuse remote endpoints.

Stop or remove the local instance with:

```sh
bash scripts/local-docker-controller.sh stop
bash scripts/local-docker-controller.sh cleanup
```

`stop` stops the helper-owned container and keeps its state volume. Running `run` again with the
same name after `stop` replaces the stopped container and reuses that volume, preserving the
controller's state. `cleanup` removes the helper-owned container, bridge network, and state
volume; it leaves the loaded image and archive in place. Use a different `--name` for an empty
state volume. The helper labels every resource it creates and refuses to modify a pre-existing
container, network, or volume that has the same name without those labels.

## Execution and storage

The base image runs a separate, syscall-restricted `stdio` executor on x86_64 Linux. It needs
neither a database nor a Docker socket. The native Linux controller defaults to bubblewrap; the
Windows x64 controller uses AppContainer. For an external executor, choose the
[Docker or Kubernetes variant](development/packaging.md#code-mode-backend-and-isolation) and load
the matching kernel image. The controller checks the selected policy, protocol and executor before
sending code. Keep the private state volume across restarts: it holds the controller's cleanup
records, not a saved JavaScript heap.

`web` and `headless` use the stock local stores. To opt in to PostgreSQL, select
[`scribe` or `scribe-headless`](development/packaging.md#controller-profiles-and-modes) and
configure the participating domains and sessions. Valkey is optional and cannot restore a
missing database. Back up the controller state alongside PostgreSQL; see
[Scribe recovery](../packages/dsh-scribe/README.md#ownership-and-recovery).

`code_mode` requires the chosen platform to provide its isolation conditions. By default, if the
startup probe fails, the host logs the reason and omits the tool and its instructions. Ordinary
Grimoire tools remain available. The same configuration accepts
[`codeMode.enabled`](code-mode.md#host-configuration-and-requirements) in the operator patch:
use `false` to skip the probe or `true` to stop the packaged controller before any model
request if isolation is unavailable. Check stderr or the container log for the reason. Do not add
privileges, share host namespaces, or disable a security policy to run the executor. See
[Code Mode isolation](development/decisions/0005-code-mode-isolation.md) for the execution boundary.

## Code Mode isolation by delivery

`codeMode.enabled` and `codeMode.isolation` are operator configuration, never model arguments. The
plugin never silently switches to a looser executor.

| Delivery                                   | Default local executor                                                | Requirement and failure mode                                                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Nix `grimoire-controller`                  | `local` with `namespace` isolation; the package includes `bubblewrap` | Host must allow unprivileged user namespaces and seccomp; otherwise `auto` hides Code Mode, `true` fails startup, and `false` disables it |
| Portable Linux `grimoire-controller`       | `local` with `namespace` isolation                                    | `ldd` and `bwrap` on the fixed PATH (`/usr/bin` or `/bin`), with user namespaces and seccomp                                              |
| Portable Windows `grimoire-controller.cmd` | `local` with AppContainer                                             | Working zero-capability AppContainer on Windows x64                                                                                       |
| All three controller images                | `local` with `stdio` isolation                                        | No external engine needed; the container runtime must allow the packaged sandbox to start                                                 |
| Existing dsh with the Grimoire plugin      | Linux x64 `namespace` or Windows x64 AppContainer                     | On Linux provide `ldd` and `bwrap` on PATH and allow user namespaces and seccomp. Other platforms have no local executor.                 |

The standalone kernel image is Linux amd64 only: UID/GID `10001:10001`, working directory `/tmp`,
entrypoint `/bin/familiar-kernel`, no shell or service manager. The controller supplies
`--stdio-isolated --memory-bytes N`; do not replace those arguments. External backends force
`stdio` isolation and reject an explicit `namespace` request instead of loosening it. The guest
receives no host path, engine socket, or inherited environment.

## Upgrade, rollback and data

Upgrade one deployment at a time. Stop the controller and node before replacing their files or
images; extract a new archive into a new directory or pull/load the new image rather than
overwriting a running installation. Keep the previous install and a matching backup of state and
databases before an upgrade. Reuse the same private `DSH_HOME`, node state directory, and operator
patch for the replacement, and never point two live controllers or two live nodes with the same
identity at the same state.

- **Controller state:** Keep the private `DSH_HOME` across controller upgrades and container
  recreation. It holds official sessions, local storage domains (`grimoire_agents`,
  `grimoire_files`, `grimoire_releases`), the `grimoire-releases-required` marker, attachments,
  host Result index and bodies under `grimoire/results`, memory state if configured, and cleanup
  records. Do not delete it to reset an upgrade; use a consistent backup or copy after a clean stop
  for rollback and recovery.
- **Node state:** Keep the node state directory containing `identity.toml` (`0600`) and stored
  results, plus its `weaved.toml` configuration, across node upgrades. Moving the directory keeps
  the identity; deleting it creates a new key and requires re-trusting the node. The node archive
  does not contain the controller.
- **Node/controller protocol:** The current host plugin and `weaved` protocol is exactly `"5"`.
  Upgrade the Grimoire plugin (or the packaged controller) and every `weaved` node together; a
  version-`4` peer is rejected at the handshake and there is no mixed-version deployment.
- **Scribe:** Back up PostgreSQL and the matching controller `DSH_HOME` together before an upgrade,
  including the Scribe schema metadata, deployment identities, headers, event chunks, and routed
  KV records. Redis/Valkey is a disposable history cache and does not need a backup; it cannot
  replace PostgreSQL. Scribe does not import local JSON or JSONL, and an incompatible or
  unversioned schema is refused rather than migrated; restore the matching pre-upgrade backup if
  rolling back across a schema change. Do not run against a partial restore.
- **Existing dsh plugins:** For an upgrade, install the new tarball or repeat the registry install
  with the same package scope (use fresh credentials for GitHub Packages), keeping the profile's
  `package.json`, lockfile, and `cordis.patch.yml`. To roll back, install the previous exact
  version (or the saved `.tgz`) into the same profile; do not disable lockfile integrity checks or
  hand-edit the profile manifest. Remove a plugin with
  `dsh plugin --profile <profile> remove <scoped-name>` using the installed name (for example,
  `@grimoire-lab/dsh-grimoire` or `@lz37/dsh-grimoire`) while keeping `DSH_HOME`; back up Scribe
  PostgreSQL as above before changing Scribe packages.
- **Rollback is not a pointer move:** Changing an image tag, npm dist-tag, or archive back to an
  earlier release does not undo data written by the newer version. Start the previous binary or
  image with a state/database backup that matches it, and test recovery on a disposable copy before
  using the only copy.
- **Removal:** Stop the controller and nodes, then remove extracted install directories, containers,
  images, and networks you no longer need. Keep `DSH_HOME` and node state unless you intentionally
  destroy sessions, results, and node identity; remove a Scribe database only after confirming its
  backup and that no controller owns its deployment writer lock.
