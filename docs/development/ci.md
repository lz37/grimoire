# Nightly and local verification

[Nightly](../../.github/workflows/nightly.yml) runs only on pushes to `main`. There are no
pull-request, manual, or workflow-completion triggers. Use [Testing](testing.md) to select local
checks before merging, and [Deployment](../deployment.md) to install a published product.

## Nightly jobs

Four jobs run in parallel:

- **Workspace tests:** run `scripts/ci/verify-workspace.sh` in the locked Linux devshell and the
  fast tests for the packaging and CI scripts.
- **Linux archives:** build the portable x64 controller and node archives, including the ELF
  dependency and glibc baseline checks.
- **Windows archives:** run native MSVC Cargo tests and Clippy, then build the portable x64
  controller and node ZIPs. This job does not extract or smoke-test the ZIPs.
- **OCI archives and Cachix:** export the four Linux amd64 OCI images listed in
  [`products.json`](../../scripts/ci/products.json). Push the Nix runtime closures for the node,
  controller, and four images to Cachix, not the runner's entire store.

The publish job runs in the `nightly` environment after all four jobs succeed. It downloads the
portable archives and images from the same run, plus a private Linux OMP build input, packs the packages in the
`plugins` shell, and creates `manifest.json` and `SHA256SUMS` using the current workflow run ID
and attempt. It publishes the four `@lz37` GitHub Packages and, [when enabled](#enable-public-npm),
the four `@grimoire-lab` packages to npmjs. Both registries receive the commit-derived package
version with `npm publish --tag nightly`. On npmjs only, `latest` follows `nightly` while the
plugin's source `package.json` version is `0.0.0`. Bump that version before publishing the first
stable release so Nightly stops moving `latest`. Only GHCR images get a `sha-<commit12>` tag.
The job replaces the ten fixed-name assets of the rolling GitHub prerelease and moves only the
`nightly` Git tag.

Nightly does not install the packaged plugins or read back public artifacts after publication.
Registry visibility can lag a successful publish, and the registries and GitHub Release update
independently. See [public references](packaging.md#manifest-and-public-references) for the exact
names and pinning options.

### Enable public npm

Each `@grimoire-lab` package must exist on npmjs and have a
[trusted publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub owner `lz37`, repository
`grimoire`, workflow `nightly.yml`, and environment `nightly`. Allow **npm publish** and
**npm dist-tag** for each package. Set `NPMJS_NIGHTLY=true` in repository
Actions variables to enable npmjs publication using GitHub Actions OIDC. Without it, Nightly still
builds both variants for the manifest and publishes to GitHub Packages, GHCR, and the Release.

### Nix binary caches

The flake keeps `https://cache.nixos.org` and adds the public `devenv`, `nix-community`,
`deepseek-harness-nix`, and `zerozawa` Cachix caches. Review the signing keys in
[`flake.nix`](../../flake.nix) before accepting its settings locally. Reads require no token.
The Nightly image job's cache upload step alone uses the `CACHIX_AUTH_TOKEN` and
`CACHIX_SIGNING_KEY` repository secrets to write to `zerozawa`.

## Local verification

Start with the focused commands in [Testing](testing.md). For broader Linux workspace and Nix
checks, run from the repository root:

```sh
bash scripts/ci/with-devshell.sh bash scripts/ci/verify-workspace.sh
bash scripts/ci/verify-nix.sh
```

`with-devshell.sh` runs inside a temporary source snapshot with the flake's `devenv-root` pointed
at that snapshot. `verify-workspace.sh` checks lockfiles and toolchain pins, rebuilds generated
interfaces, builds the plugin and node, and runs `pnpm check`, `pnpm test`, and Rust formatting,
Clippy, and workspace tests. It uses a temporary `DSH_HOME` and no live model providers. The
Code Mode tests need unprivileged user namespaces and `bubblewrap`; on GitHub-hosted Ubuntu the
script uses a per-executable AppArmor allowance rather than changing the system-wide restriction.

`verify-nix.sh` requires `nix`, `git`, `jq`, and standard coreutils/findutils. It builds the node,
controller, and four image products from a locked `x86_64-linux` flake snapshot. The local flake
checks cover outputs, the NixOS node module, image exporters, workflow syntax, and script lint or
parsing. A PowerShell parse on Linux is not a native Windows test. The snapshot includes tracked
files and untracked non-ignored source inputs declared in
[`candidate-inputs.txt`](../../scripts/ci/candidate-inputs.txt), not local profiles, credentials,
caches, or build outputs.

### Native Windows

After [Windows setup](../../CONTRIBUTING.md#windows-x64-native-msvc), run the native code gates
used by [`windows-ci.ps1`](../../scripts/ci/windows-ci.ps1) in the pinned MSVC shell:

```powershell
.\scripts\windows\dev.ps1 cargo clippy --locked -p weaved -p magehand -p familiar-kernel --all-targets '--' '-D' warnings
.\scripts\windows\dev.ps1 cargo test --locked -p weaved -p magehand -p familiar-kernel
```

See [Windows packaging](packaging.md#windows-x64-archive) for building local ZIPs. For runtime
acceptance, use the extracted archives outside the checkout, with clean state and an unpackaged
PowerShell 7 executable for node shell checks. Test the real command bridge and state recovery
separately from a successful build.

### Exporting and testing products locally

Export the base image as a Docker archive without pushing anything:

```sh
artifact=$(mktemp -d)
bash scripts/ci/export-image.sh "$artifact"
cat "$artifact/image-name.txt" "$artifact/image-ref.txt"
(cd "$artifact" && sha256sum --check image.tar.sha256)
```

Pass an image name from `products.json` as the second argument to export `<product>.oci.tar`
instead. Export and digest checks do not boot an image. Use a disposable engine or cluster for
runtime acceptance; the [packaging guide](packaging.md) lists the executor VM checks and the local
[`check-plugins.sh` workflow](packaging.md#plugin-tarballs). Run
`nix build .#checks.x86_64-linux.weaved-vm` on a KVM-capable host for the NixOS node test. Live
inference, `benchmark:live`, and memory-lab tests are outside Nightly.
