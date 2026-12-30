# CI and local verification

[CI](../../.github/workflows/ci.yml) verifies candidates and uploads Actions artifacts, never public
releases or registry packages. [Nightly](../../.github/workflows/nightly.yml) promotes a verified
`main` push to the rolling prerelease. [Delivery](../../.github/workflows/deliver.yml) is a separate
manual, approval-gated image path. For installing any published product, see
[Deployment](../deployment.md).

## Ordinary change verification

CI runs on `pull_request`, pushes to `main`, and manual `workflow_dispatch`. It requests only
`contents: read`, confirms each checkout matches the workflow SHA, and does not persist checkout
credentials. Third-party actions are pinned by commit SHA. Product checks can fetch locked build and
install dependencies, but do not use live inference, personal services or a personal dsh profile.

- **Offline workspace checks:** rebuild generated interfaces, build the plugin and node, then run
  the TypeScript and Rust gates and offline tests in the locked Linux devshell.
- **Nix packages, static CI checks and OCI image archives:** build and check the node, controller and
  four image products, evaluate the node module, and check workflows and scripts. On the same runner,
  export `grimoire`, `grimoire-docker`, `grimoire-kubernetes` and `grimoire-kernel` as single-manifest
  `linux/amd64` OCI archives from that Nix store. Check their structure and digests without booting
  the images.
- **Linux standalone archives:** build the x86-64 glibc controller and node archives separately
  from the Nix products. The portable build checks ELF dependencies and the glibc baseline; the
  later plugin job runs against the official Node binary taken from the controller archive.
- **Windows native tests and archives:** run native MSVC Clippy and tests on `windows-2025`, build
  both ZIPs, and unpack them into a path with spaces and non-ASCII characters. Check build identity,
  notices, node version and `identity`, bundled Node and kernel, actual Headless configuration
  composition, and both plugin imports. A successful `--dump-config` is not a Web session or proof
  of AppContainer enforcement.
- **GitHub Packages and npmjs plugins:** use both archive producers' receipts to assemble four tarballs,
  then install each separately into clean stock dsh. Exercise Grimoire Web assets, `node_ls` and
  isolated Code Mode, plus Scribe startup refusal without configuration and write/read across a
  restart against disposable PostgreSQL. This CI step installs local tarballs, not packages from
  the public registry. Both this job and Nightly's registry checks use the `plugins` shell
  (`bash scripts/ci/with-devshell.sh --plugins <command>`) instead of building the Nix dsh host.

**Verified nightly candidate (read-only)** is the final CI job. It requires success from all five
jobs and the four producer artifact IDs; failure, cancellation or skipping is not a pass. It tests
candidate and recovery scripts, downloads by artifact ID, checks the image-set receipt and exact
product inventory, then writes and verifies `manifest.json` and `SHA256SUMS`. The manifest binds the
full SHA, version, CI run and attempt, archives, plugin integrity and OCI manifest digests. The
sealed artifact is named `nightly-<sha>-<run>-<attempt>` and retained for seven days. A sealed PR or
manually dispatched CI artifact is still ineligible for promotion.

### Nix binary caches

The flake keeps the default `https://cache.nixos.org` and adds the public `devenv`, `nix-community`,
`deepseek-harness-nix` and `zerozawa` Cachix caches. Review the signing keys in
[`flake.nix`](../../flake.nix) before accepting its settings locally. Reading needs no token.

Only a push to `lz37/grimoire` on `main` writes to `zerozawa`. After the Nix checks and OCI export,
CI signs and uploads the runtime closures of the verified node, controller and four image outputs,
not the runner's entire store. Only the upload step receives the `CACHIX_AUTH_TOKEN` and
`CACHIX_SIGNING_KEY` repository secrets. PRs, manual runs and Nightly do not write to Cachix.

### Reproducible local commands

Start with a focused check from [Testing](testing.md). For the two Linux workspace and Nix CI jobs,
run these commands from the repository root:

```sh
bash scripts/ci/with-devshell.sh bash scripts/ci/verify-workspace.sh
bash scripts/ci/verify-nix.sh
```

`verify-workspace.sh` requires the Nix devshell (`pnpm`, `node`, `cargo`, `wasm-bindgen`, `pkl`).
`with-devshell.sh` makes a controlled candidate snapshot, overrides the flake's `devenv-root` input
to a temporary file containing that snapshot's absolute path (matching
[`.envrc`](../../.envrc)), and runs the command inside the snapshot without writing a
development-root file into the checkout. Before removing the snapshot it compares every copied
tracked or declared candidate path against the original checkout, rejecting content, deletion,
symlink and executable-bit drift. The script checks the lockfiles and toolchain pins, removes
ignored generated outputs and rebuilds them from source, builds the plugin and node, runs
`pnpm check` (typecheck, lint,
format), runs `pnpm test` (offline unit and contract tests), and runs Rust format, clippy and
workspace tests:

```sh
pnpm install --frozen-lockfile
pnpm check:wasm-toolchain
cargo metadata --locked --format-version 1
pnpm --filter 'dsh-grimoire...' run build
cargo build --locked -p weaved
pnpm check
pnpm test
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

The script removes `packages/sigil/src/protocol.gen.ts`,
`packages/arcanist/src/contracts/generated`, `packages/schema-ts/dist` and `packages/*/lib` before
building so stale generated interfaces cannot satisfy the checks. It also isolates `DSH_HOME` in a
temporary directory and unsets live-provider variables.

`verify-nix.sh` requires `nix`, `git`, `jq` and standard coreutils/findutils. It makes a controlled
candidate snapshot with `scripts/ci/prepare-candidate.sh`: every tracked file is copied, plus
untracked non-ignored files under the declared source paths in
[`scripts/ci/candidate-inputs.txt`](../../scripts/ci/candidate-inputs.txt). Local archives,
`.env*`, keys and SQLite files are rejected even inside those paths. Existing guides, checked docs
and all tracked tests remain in the snapshot; pass `--include PATH` for an intentional new file
outside the declared paths. Ignored caches, local profiles, private evidence and build output stay
out. It then resolves the locked flake without updating `flake.lock` and builds
`packages.x86_64-linux.weaved`, `packages.x86_64-linux.grimoire-controller` and all four images in
[`products.json`](../../scripts/ci/products.json), runs `scripts/ci/check-artifacts.sh`, and builds
`checks.x86_64-linux.ci-artifacts`, `checks.x86_64-linux.ci-workflows` and
`checks.x86_64-linux.ci-scripts`.

`ci-artifacts` also checks `nixosModules.weaved` with its default-disabled service and each image's
exporter attributes. The artifact assertions check the node and controller executables and the
nix2container image metadata, including platform, user, entrypoint, layers and absence of local
build paths. `ci-workflows` runs `actionlint` (with `shellcheck`) on all three workflows.
`ci-scripts` checks Bash syntax and lint, JavaScript syntax and PowerShell parsing; parsing a
PowerShell script on Linux is not a native Windows test.

The flake exposes these checks under `checks.x86_64-linux`. To create and inspect the final
candidate snapshot locally:

```sh
candidate=$(mktemp -d)
bash scripts/ci/prepare-candidate.sh "$candidate"
nix flake metadata --json --no-update-lock-file "path:$candidate" >/dev/null
nix build --no-link --print-out-paths --no-update-lock-file \
  "path:$candidate#packages.x86_64-linux.grimoire-image"
# Keep the candidate while running the remaining package/check commands, then remove it.
rm -rf -- "$candidate"
```

The package outputs target `x86_64-linux`. Do not use development-tree shortcuts that require the
output to be in a Git index, a dirty checkout, a personal store path, or a development shell; the
candidate snapshot and `--no-update-lock-file` keep the build input explicit.

### Native Windows

After [Windows setup](../../CONTRIBUTING.md#windows-x64-native-msvc), use the pinned MSVC shell.
These are the native test and lint targets used by [Windows CI](../../scripts/ci/windows-ci.ps1):

```powershell
.\scripts\windows\dev.ps1 cargo clippy --locked -p weaved -p magehand -p familiar-kernel --all-targets '--' '-D' warnings
.\scripts\windows\dev.ps1 cargo test --locked -p weaved -p magehand -p familiar-kernel
```

Build local ZIPs with `.\scripts\windows\dev.ps1 .\scripts\windows\package.ps1` followed by a new
output directory outside the checkout. `windows-ci.ps1` wraps setup, packaging and the unpacked
smoke checks with CI candidate and runner metadata; it is not the everyday development command.
For runtime acceptance, use the actual archives outside the checkout, with clean state and an
unpackaged PowerShell 7 executable for node shell checks. Exercise Web and Headless, including Scribe
profiles when changing storage or required startup entries. Check process cleanup, the real command
bridge and state recovery independently of a successful native build.

### Checking an exported image locally

The static image check does not start a container. To export and inspect the base image in the
formal delivery format without pushing anything:

```sh
artifact=$(mktemp -d)
bash scripts/ci/export-image.sh "$artifact"
cat "$artifact/image-name.txt" "$artifact/image-ref.txt"
(cd "$artifact" && sha256sum --check image.tar.sha256)
```

`export-image.sh` builds from a controlled candidate snapshot, runs the artifact assertions, reads
the image name/reference from the flake output, and exports with
`grimoire-image.copyTo -- "docker-archive:${artifact}/image.tar:${image_ref}"`. Loading or running
that archive (`docker load`, `podman load`, or a NixOS service) needs a container runtime or VM
and is not part of ordinary pull-request checks. Passing a product name as the second argument to
`export-image.sh` selects a nightly-format `<product>.oci.tar` instead, using the product catalog.

## Capability-gated checks

Hosted CI combines static checks and selected runtime smoke tests. Full product acceptance needs
additional isolated environments:

- **Linux user namespaces / bubblewrap:** the Code Mode kernel and benchmark repair tests require
  unprivileged user namespaces. On GitHub-hosted Ubuntu runners, workspace verification uses
  `sudo apparmor_parser` to allow `userns` for the devshell's exact `bwrap` executable until the
  runner is discarded. It does not change the system-wide restriction. Local and self-hosted
  runners must provide this capability themselves; the tests fail rather than skip isolation.
- **KVM / NixOS VM:** `checks.x86_64-linux.weaved-vm` is not a hosted CI job. Run
  `nix build .#checks.x86_64-linux.weaved-vm` on a KVM-capable host after reviewing the candidate.
- **Containers and schedulers:** use a disposable engine or cluster, not a personal default context.
  The [packaging guide](packaging.md) lists the Docker Engine, Podman and executor VM checks.
  Exporting an archive or inspecting a registry digest does not start it.
- **Published product acceptance:** for a release check, download the public artifacts rather than
  reusing local builds or an Actions cache. Verify the manifest and checksums, then exercise fresh
  state and restart in Web and Headless. Native coverage includes Windows Server 2025 x64 with the
  unpackaged PowerShell 7.7.1 ZIP, and Debian 13 and Fedora 44 x86-64 as ordinary users without Nix.
  Local Code Mode is conditional on AppContainer on Windows and bubblewrap with user namespaces and
  seccomp on Linux. Public artifact checks include anonymous tarball installs into clean stock dsh
  (dsh `0.4.0-rc.1` and Node `24.24.0` for the first nightly), and real runs of the four public
  images in disposable VMs. These checks are separate from hosted CI and authenticated registry
  installation; they do not establish macOS or ARM support or real-model routing.
- **Memory lab and live inference:** the CUDA/memory-lab dependencies, paid model calls, live E2E
  and `benchmark:live` require explicit authorization and credentials outside this CI. They must
  not be added to ordinary pull-request checks.

## Nightly promotion

[The nightly prerelease](https://github.com/lz37/grimoire/releases/tag/nightly) is one rolling
release, not a stable version or `latest`. `Nightly` can promote after `CI` completes, but only a
successful `ci.yml` **push** from `lz37/grimoire` whose full SHA is still at `main` qualifies. PRs,
including forks, manual CI runs, tags, and old `main` runs cannot supply a promotion candidate.
Nightly writes are serialized; do not cancel a run in the middle of publication or assume that every
queued commit will be promoted.

1. **Select and audit (read-only).** Resolve the CI run and current attempt, bind the artifact ID and
   digest, check the repository's `nightly` deployment policy, and redownload and verify the sealed
   set without running the products. The policy must be configured explicitly with exactly one
   allowed branch, `main`, not a tag or all protected branches. Do not rely on implicit environment
   creation. Nightly uses trusted workflow scripts from `main`, not executables or lifecycle
   scripts from the downloaded candidate. Publication rechecks source and artifact binding before
   writes.
2. **Preflight (`nightly`, `contents: write`, no package writes).** Inspect drafts and the release
   journal, recover a provable missing fixed asset if needed, and refuse a foreign or conflicting
   release. The read-only audit cannot enumerate drafts.
3. **Registries (`nightly`, `packages: write`, contents read-only).** Verify or stage the exact npm
   versions and image digests under their `sha-<sha12>` references, confirm public visibility and
   association with this repository, then move the two npm and four GHCR `nightly` pointers. Npm
   versions are derived from the commit timestamp and SHA, not from the run attempt. The job-scoped
   `GITHUB_TOKEN` writes only to GitHub Packages and GHCR. When public npm is enabled, inspect its
   existing packages before these writes.
4. **Public npm (opt-in, `nightly`, `id-token: write`).** A separate GitHub-hosted job uses npm
   trusted publishing, not a stored token. Publish the two sealed `@grimoire-lab` packages with
   exact `sha-<sha12>` tags, verify both tarballs, then move their `nightly` tags. Do not move
   `latest`. After npm acknowledges a write, Nightly can wait for unchanged metadata or a new
   tarball that still returns 404. It waits up to six minutes per new version (including the
   tarball) and one minute per tag update, without repeating the write. Conflicts still stop
   promotion. A failed enabled job blocks the Release; an unconfigured channel is skipped.
5. **Release (`nightly`, `contents: write`, packages read-only).** Reverify the registry pointers,
   stage all eight public attachments, then rotate the fixed names and advance the lightweight
   `nightly` tag. An update must descend from the last published commit. The tag update is
   conditional on the old ref; the workflow never force-moves it or touches another tag. A first
   publication stages in a draft. During rotation the old assets are kept as verified backups until
   the new prerelease is complete, but a fixed download URL can briefly be missing between renames.
6. **Consume (read-only).** Install both plugins in clean stock dsh profiles from each enabled
   registry by exact version and by `@nightly`. Only GitHub Packages needs a read credential.
   A consumer failure means the workflow is not green even if public pointers already moved; it
   does not unwind promotion. Verify the unauthenticated Release downloads separately.

### Enable public npm

Leave the repository Actions variable `NPMJS_NIGHTLY` unset until both packages exist and trust
is configured. CI always builds and tests the [two registry variants](packaging.md#plugin-tarballs).
A catalog entry alone does not mean the version was published.

1. **Bootstrap once as an npm organization owner.** Use the verified `*.npmjs.tgz` files for the
   current public Nightly, not the Release `.tgz` files. If the release predates dual packaging,
   use the matching controller archives and `manifest.json` as `GRIMOIRE_CANDIDATE` to build and
   test the two variants first. From the output directory **outside the pnpm workspace**, use the
   official registry and approve each new package with 2FA:

   ```sh
   npm publish ./dsh-grimoire.npmjs.tgz --registry=https://registry.npmjs.org/ --access public --tag nightly --ignore-scripts
   npm publish ./dsh-scribe.npmjs.tgz --registry=https://registry.npmjs.org/ --access public --tag nightly --ignore-scripts
   ```

   Check the public `nightly` versions and integrity against the verified files. Never unpublish or
   reuse a version. If only one publication succeeded, complete only the missing package.

2. **Bind each package separately.** In npm Settings → Trusted Publisher → GitHub Actions, choose
   `lz37` / `grimoire`, workflow filename `nightly.yml`, environment `nightly`. Allow **npm publish**
   and **npm dist-tag**. No npm secret or token belongs in GitHub. The pinned Node 24.24.0 includes
   npm 11.21.3, which supports [both trusted operations](https://docs.npmjs.com/trusted-publishers/).
3. **Enable promotion.** Set `NPMJS_NIGHTLY` to `true` before the next eligible push. The npmjs
   `nightly` tags must match the previous public Nightly or the selected candidate. If public npm
   has fallen behind, reconcile it before enabling. Follow the first enabled run through both
   anonymous installation checks. An inspection alone does not exercise OIDC.

### Manual inspection and same-SHA recovery

Dispatch **Nightly** from `main`, not **CI** or **Delivery**. Enter the decimal CI run ID in `run` and
its current run attempt in `attempt` (not the Nightly run number or attempt). Leave `publish` false
for read-only verification and destination inspection. Set `publish` true to resume that exact
candidate after reviewing the discrepancy. The artifact must be unexpired and the original SHA
must still be the tip of `main`. A dry run cannot repair anything or establish write permission.

GitHub Packages, npmjs, GHCR and Release are not one transaction. On an interrupted write or lost response:

1. Let any active publisher finish. Record the CI SHA, run, attempt, artifact ID and digest; compare
   the actual Release ID, journal, tag and asset receipts, and each enabled registry's exact and
   `nightly` references. An error or missing response is not proof that no write occurred.
2. Reuse the original sealed candidate. Once the state is understood, rerun the failed Nightly jobs
   or dispatch **Nightly** with the same `run` and `attempt` and `publish: true`. Do not rerun CI to
   recover a staged release: a new attempt changes the manifest even at the same SHA, and a stale
   selection is rejected. Matching versions, digests and attachments are reused; the workflow
   reconciles only known missing steps. A first-release draft can resume only for its recorded
   candidate. If a fixed download is missing between asset renames, preflight can restore it from
   the verified predecessor backup while the tag still points at that predecessor. That repairs a
   download URL, not every pointer or any user's persisted data.
3. **Stop on conflicts.** An advanced `main`, changed or expired CI artifact, different pending
   candidate, unexpected tag or asset, conflicting version bytes, unknown package ownership, or
   rejected permission or protection needs operator review. For a newly staged package that is
   private or not linked, verify the recorded package and exact version or digest before correcting
   visibility or repository association; resume only confirmed project packages. Never take over a
   foreign package or treat a read error as absence. Do not delete or replace published exact
   objects, clear a draft or journal, force a tag, bypass protections, or grant broad credentials to
   get a green run. If automatic reconciliation cannot prove the next write is safe, record what
   differs and leave the state in place for authorized resolution.

## Controlled delivery

[`deliver.yml`](../../.github/workflows/deliver.yml) is `workflow_dispatch` only. It has no push,
tag, release, or pull-request trigger, and both inputs must be supplied:

- `commit`: a full 40-character lowercase commit SHA to verify.
- `publish`: boolean, default `false`.

The workflow requires dispatch from `refs/heads/main` so the workflow definition is reviewable. It
has two stages:

1. **Verify (read-only):** checks out the requested commit with read-only credentials, confirms the
   clean checkout matches the SHA, and runs the Linux offline workspace and Nix checks from
   `ci.yml`, not the full nightly product matrix. If `publish` is true it exports the base image to
   a docker archive, writes `image-name.txt`,
   `image-ref.txt`, `commit.txt` and `image.tar.sha256`, and uploads that one-day artifact.
2. **Publish (protected environment):** only runs when `publish` is true. It checks out the trusted
   default-branch workflow commit (`github.sha`) rather than candidate code, requests
   `contents: read` and `packages: write`, downloads the verified artifact, checks the commit
   metadata and SHA-256 checksum, and pushes
   `ghcr.io/<repository-owner>/<imageName>:<commit>` using the job-scoped
   `GITHUB_TOKEN`. It never uses a personal token or a stored release secret. The publish tool's
   Skopeo comes from the nixpkgs revision locked by the root flake input
   (`nodes.root.inputs.nixpkgs`). The image name comes from the verified nix2container output
   (`grimoire` currently); the tag is
   the exact commit SHA, not `nightly` or `latest`. It does not update the nightly release or npm
   registry pointers.

The repository owner must configure the `release` environment with required reviewers (and keep
the default branch protected) for independent authorization; that repository setting is not in
YAML. Without it, GitHub will not interpose the independent approval step. The workflow defaults
to `publish: false`, so a manual dispatch can verify a commit without creating an environment
deployment or pushing anything.

### Manual delivery checklist

1. Pick the exact 40-character commit SHA and confirm the ordinary `ci.yml` checks passed for that
   same commit (or run the local commands above on an equivalent controlled candidate).
2. Confirm the `release` environment has required reviewers and the dispatch is from `main` using
   the reviewed workflow file.
3. Dispatch `Delivery` with `publish: false` first. Inspect the verify log: lock checks, generated
   boundary rebuild, plugin/node build, offline tests, Nix outputs and artifact assertions must all
   pass.
4. Dispatch again with `publish: true`. Approve the `release` environment only after confirming the
   commit and workflow ref; the publish job pushes only the uploaded, checksum-verified archive.
5. Record the pushed digest and tag (`ghcr.io/<owner>/<imageName>:<commit>` as reported), and
   verify the package in GitHub Container Registry. Do not retag to `latest` or publish from an
   untrusted PR or fork.
