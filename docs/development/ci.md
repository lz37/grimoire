# CI and local verification

The repository is hosted on GitHub, so the reviewable workflows live in
[`.github/workflows`](../../.github/workflows/). The ordinary change workflow is read-only, uses
no live model or personal services, and cannot publish artifacts. Controlled delivery is manual and
disabled by default.

## Ordinary change verification

[`ci.yml`](../../.github/workflows/ci.yml) runs on `pull_request`, pushes to `main`, and a manual
`workflow_dispatch`. It requests only `contents: read`, checks out without persisted credentials,
does not reference repository secrets, and sets provider/live-test credential variables to empty
strings. Its two jobs run on `ubuntu-24.04`:

- **Offline workspace checks** run
  `bash scripts/ci/with-devshell.sh bash scripts/ci/verify-workspace.sh`, which checks the snapshot
  for tracked-file drift before removing it.
- **Nix packages, artifacts and static CI checks** run `bash scripts/ci/verify-nix.sh`.

Both jobs use the locked Nix toolchain. All third-party actions are pinned by commit SHA. No
hosted job runs live inference, the memory lab, or a user's personal dsh profile.

### Reproducible local commands

Run from the repository root. These are the same commands the workflows use:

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
`packages.x86_64-linux.weaved`,
`packages.x86_64-linux.grimoire-controller` and `packages.x86_64-linux.grimoire-image`, runs
`scripts/ci/check-artifacts.sh`, and builds
`checks.x86_64-linux.ci-artifacts`, `checks.x86_64-linux.ci-workflows` and
`checks.x86_64-linux.ci-scripts`.

`ci-artifacts` also asserts that `nixosModules.weaved` evaluates with only the default module and
`services.weaved.enable == false`, and that the image exposes `.copyTo`, `.copyToPodman` and
`.imageRefUnsafe`. The artifact check verifies executable `bin/weaved` and
`bin/grimoire-controller`, and validates the nix2container image JSON: version 1, `amd64`
architecture, non-empty layers with digests, a non-empty entrypoint, a non-root `User`, and layer
paths under `/nix/store` that do not name local home, `.dsh-dev`, `target` or `e2e/.artifacts`
locations. `ci-workflows` runs `actionlint` (with `shellcheck`) on both workflow files;
`ci-scripts` runs `bash -n` and `shellcheck` on the CI scripts.

The flake exposes these checks under `checks.x86_64-linux`. To create and inspect the final
candidate snapshot locally:

```sh
candidate=$(mktemp -d)
bash scripts/ci/prepare-candidate.sh "$candidate"
nix flake metadata --json --no-update-lock-file "path:$candidate" >/dev/null
nix build --no-link --print-out-paths "path:$candidate#packages.x86_64-linux.grimoire-image"
# Keep the candidate while running the remaining package/check commands, then remove it.
rm -rf -- "$candidate"
```

The package outputs target `x86_64-linux`. Do not use development-tree shortcuts that require the
output to be in a Git index, a dirty checkout, a personal store path, or a development shell; the
candidate snapshot and `--no-update-lock-file` keep the build input explicit.

### Checking an exported image locally

The static image check does not start a container. To inspect the exported docker archive and
metadata locally without pushing anything:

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
and is deliberately not part of ordinary pull-request checks.

## Capability-gated checks

The hosted workflows exercise offline checks and static package/image metadata only. Some
acceptance paths require additional local capabilities:

- **Linux user namespaces / bubblewrap:** the Code Mode kernel and benchmark repair tests require
  unprivileged user namespaces. On GitHub-hosted Ubuntu runners, workspace verification uses
  `sudo apparmor_parser` to allow `userns` for the devshell's exact `bwrap` executable until the
  runner is discarded. It does not change the system-wide restriction. Local and self-hosted
  runners must provide this capability themselves; the tests fail rather than skip isolation.
- **KVM / NixOS VM:** `checks.x86_64-linux.weaved-vm` (backed by
  `nix/tests/weaved-service.nix`) requires `/dev/kvm`. GitHub-hosted pull-request runners do not
  expose KVM, so this check is not part of `ci.yml`. Run
  `nix build .#checks.x86_64-linux.weaved-vm` on a KVM-capable host after reviewing the target
  candidate.
- **Container runtime:** actually loading and starting the exported OCI image needs Docker, Podman,
  containerd, or a NixOS VM with an OCI runtime. The image is not booted by `ci.yml`; the static
  image JSON and export command are checked in the delivery path.
- **Memory lab and live inference:** the CUDA/memory-lab dependencies, paid model calls, live E2E
  and `benchmark:live` require explicit authorization and credentials outside this CI. They must
  not be added to ordinary pull-request checks.

## Controlled delivery

[`deliver.yml`](../../.github/workflows/deliver.yml) is `workflow_dispatch` only. It has no push,
tag, release, or pull-request trigger, and both inputs must be supplied:

- `commit`: a full 40-character lowercase commit SHA to verify.
- `publish`: boolean, default `false`.

The workflow requires dispatch from `refs/heads/main` so the workflow definition is reviewable. It
has two stages:

1. **Verify (read-only):** checks out the requested commit with read-only credentials, confirms the
   clean checkout matches the SHA, runs the same offline workspace and Nix checks as `ci.yml`. If
   `publish` is true it exports the image to a docker archive, writes `image-name.txt`,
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
   the exact commit SHA, not `latest`.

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

No remote workflow has been triggered by adding these files; remote execution, approval and
publication remain the repository owner's action.
