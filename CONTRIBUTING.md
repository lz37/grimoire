# Contributing to Grimoire

Start with the [development rules](AGENTS.md) and the
[architecture map](docs/development/architecture.md). This guide is for working on a checkout; to
run a published archive, plugin or image, see [Deployment](docs/deployment.md). Commands below run
from the repository root.

## Set up a checkout

### Windows x64 (native MSVC)

Use a short local checkout path, for example `C:\src\grimoire`. Start with 64-bit PowerShell
and [WinGet Configuration](https://learn.microsoft.com/windows/package-manager/winget/configure).
Review [the machine configuration](.config/configuration.winget), [the Visual Studio components](.vsconfig)
and [the setup scripts](scripts/windows/) before running them. The first command accepts the
configuration prompt and can request elevation to install Git, PowerShell 7, Rustup and C++ Build
Tools with the Windows SDK. Run it as the developer who will use the checkout.

```powershell
.\scripts\windows\setup.ps1
.\scripts\windows\doctor.ps1
.\scripts\windows\dev.ps1
```

If the machine prerequisites are already managed, use `setup.ps1 -SkipMachine`. Setup installs the
Rust toolchain declared by the checkout, prepares pinned Node, pnpm, Pkl and wasm-bindgen under
`%LOCALAPPDATA%\Grimoire\toolchains`, and runs `pnpm install --frozen-lockfile`. Rerun it after a
pin changes. The machine configuration selects components, not an immutable Windows image.

If the bootstrap shell is the Store build, setup uses the matching unpackaged PowerShell 7 ZIP for
child processes. This keeps native commands in the Windows Job Object that owns their shell.
On a slow connection, you can prefetch the x64 Node and PowerShell ZIPs, `pkl-windows-amd64.exe`
and wasm-bindgen MSVC tarball into
`%LOCALAPPDATA%\Grimoire\toolchains\downloads` under their original filenames. Setup still fetches
and checks the upstream SHA-256 manifests. This is not an offline install.

`doctor.ps1` checks the tools and compiles, links and runs a native probe. `dev.ps1` opens a child
PowerShell in the checkout with the MSVC environment and a separate `.dsh-dev` home. To run a single
command without opening a shell, try the protocol fixtures:

```powershell
.\scripts\windows\dev.ps1 cargo test --locked -p sigil-protocol --test fixtures
```

Neither daily command requires a machine install. Run native shell and command bridge checks with
unpackaged PowerShell 7, not Windows PowerShell 5 or the Store executable. For a standalone node, set
`[shells].pwsh` to the full path of that `pwsh.exe` as described in [Shell](docs/shell.md). The
protocol fixture checks the wire format, not native process cleanup, command delivery or the packaged
controller. See [native Windows verification](docs/development/ci.md#native-windows) for the product
checks.

When changing the Windows controller, exercise the packaged dsh profiles, not just the development
shell. `web` and `headless` use stock local storage; `scribe` and `scribe-headless` require a Scribe
configuration overlay and use PostgreSQL. Use a disposable database for testing. A missing required
plugin or invalid Scribe setup must fail startup, not fall back to an unmodified host or local
storage. Test a fresh state directory and restart with the same state. Windows local Code Mode
requires a working zero-capability AppContainer. Test isolation and its unavailable path separately
from ordinary shell and transport: `auto` hides Code Mode, explicit `true` fails packaged startup,
and `false` skips probing. See [Deployment](docs/deployment.md) for launch configuration.

### Nix development shell

Review [.envrc](.envrc) and [flake.nix](flake.nix) before enabling the project's direnv environment.
It prepares the Pkl cache, installs the project hooks and points `DSH_HOME` at `.dsh-dev` rather
than a personal profile. Use a Linux host for Linux namespace and OCI integration; use native
Windows for MSVC, PowerShell and AppContainer behavior. See the
[Code Mode host requirements](docs/code-mode.md#host-configuration-and-requirements). For Hindsight
acceptance, use the separate [local memory lab](docs/development/memory-lab.md); ordinary development
needs no model files or memory services.

Use the versions in [package.json](package.json), [rust-toolchain.toml](rust-toolchain.toml) and
[Cargo.toml](Cargo.toml). From a fresh checkout:

```sh
pnpm install --frozen-lockfile
pnpm build
cargo build --locked -p weaved
```

The package build generates the protocol declarations, Pkl bindings and WASM modules used by the
host. The daemon is a separate build. After changing a shared core, rebuild both consumers before
comparing them. Do not hand-edit generated output to get past an import or type error.

## Make a change

Read [Limits not to add](docs/development/limits.md) before changing a default, a budget or a data path.

1. Identify the public behavior and the module that owns it. Read its local guide, including the
   guide for the underlying core if you are changing a binding.
2. Change the source of truth and its callers together. For example, change a tool parameter in
   `conformance/tools/`, not in the compiled catalog or a copy inside a prompt.
3. Exercise the changed behavior and its callers. Use the [verification guide](docs/development/testing.md)
   to select checks. For a user-visible change, update the relevant page in [docs](docs/index.md).
4. Describe the observable change, the checks you ran and any unverified platform or route. When
   reporting a regression, include a minimal input, expected and actual outcomes, and the failing
   layer. Share redacted evidence, not a raw session.

## Submit

Keep each commit coherent: include affected callers, tests and intentional lockfile updates with
its change. Separate unrelated cleanup. Leave private profiles, transcripts, temporary plans and
build output out of the commit. `hk check --unstaged --check --no-stage` checks a file selection;
`pnpm check` adds workspace-wide TypeScript, lint and format checks, not Rust or a runtime test. A
hook passing is not evidence that the built plugin loaded or that a request reached a node.

[Nightly](docs/development/ci.md) runs code tests and publishes builds on pushes to `main`.
Run focused checks locally before submitting a PR. For changes to transport, launchers or packaging,
state which artifact and platform you exercised. Keep live inference and personal profiles out of
contributor checks.
