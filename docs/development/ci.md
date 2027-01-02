# Nightly and local verification

[Nightly](../../.github/workflows/nightly.yml) runs only on pushes to `main`. There are no
pull-request, manual, or workflow-completion triggers. Use [Testing](testing.md) to select local
checks before merging, and [Deployment](../deployment.md) to install a published product.

## Nightly jobs

Workspace tests and product selection start in parallel. Every push still runs the Linux
workspace checks, packaging script tests and native Windows Cargo tests and Clippy. Test
compilation does not mean a release archive will be built.

Selection compares the last completed `nightly` snapshot with the pushed commit, including
both sides of moves and dependencies removed since that snapshot. The log lists the baseline,
selected products, reasons and required jobs. The first release builds everything. An unreadable
or inconsistent release is an error, not evidence of an empty change set.

- **Documentation or tests only:** no delivery when the changed files are not shipped. The root
  README ships with `dsh-grimoire`, so changing it does affect a package.
- **OMP extension only:** stage its Linux build input and pack the extension, with no controller,
  node or image build. A change to the private `legendlore` library also affects `dsh-grimoire`
  through `arcanist`, both controller archives and the three controller images, not the standalone
  Scribe or ModifyMemory packages, weaved or the kernel image.
- **Other products:** build only the required archives, private inputs and Linux amd64 images.
  The cache job pushes selected Nix roots to Cachix. A cache-only job has no downloadable image.

The publish job requires successful tests, the planned producers and their exact artifact IDs.
It runs in the `nightly` environment only for a nonempty delivery from the current `main`.
It updates the selected packages, images and fixed-name Release files, plus the complete
`manifest.json` and `SHA256SUMS`. No post-publish installation or visibility polling runs.
See [public references](packaging.md#manifest-and-public-references) for pinning by product.

### Interrupted publication

Registries and Release uploads are not one transaction. During a rolling update, the Release
notes retain a recovery checkpoint for the previous complete catalog. If an upload fails,
rerun the failed workflow or push the next change to `main`. The next selection also repairs
interrupted products, even after a revert. Do not edit the checkpoint, move the tag by hand or
install during a partial upload. A conflicting immutable version or digest must be investigated,
not overwritten. An existing tag advances only after required channel and asset uploads succeed.
On the first release, interrupted asset uploads leave an in-progress notice and require a full
candidate on retry. Only the completed snapshot is a baseline.

### Enable public npm

Each `@grimoire-lab` package must exist on npmjs and have a
[trusted publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub owner `lz37`, repository
`grimoire`, workflow `nightly.yml`, and environment `nightly`. Allow **npm publish** and
**npm dist-tag** for each package. Set `NPMJS_NIGHTLY=true` in repository
Actions variables to enable npmjs publication using GitHub Actions OIDC. Without it, a changed
package still gets both tarball variants, but only the GitHub variant is published. Enabling npmjs
also selects missing public deliveries without republishing the other channels. Both registries use
`nightly`; only public npm moves `latest` while that package's source version is `0.0.0`. Bump the
source version before the first stable release.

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
