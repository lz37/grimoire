# Contributing to Grimoire

Start with the [development rules](AGENTS.md) and the
[architecture map](docs/development/architecture.md). For the current user-facing behavior, see
[Grimoire](docs/index.md). Commands below run from the repository root.

## Set up a checkout

Review [.envrc](.envrc) and [flake.nix](flake.nix) before enabling the project's direnv environment.
It prepares the Pkl cache, installs the project hooks and points `DSH_HOME` at `.dsh-dev` rather
than a personal profile. Use a Linux host for Code Mode and shell bridge integration work; see
[host requirements](docs/code-mode.md#host-configuration-and-requirements). For Hindsight acceptance,
use the separate [local memory lab](docs/development/memory-lab.md); ordinary development needs no
model files or memory services.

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
build output out of the commit. A hook passing on the selected files is not evidence that the
built plugin loaded or that a request reached a node.
