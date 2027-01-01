<p align="center">
  <samp>&#10022; &nbsp; W O R K S P A C E S &nbsp; / &nbsp; A G E N T S &nbsp; / &nbsp; N O D E S &nbsp; &#10022;</samp>
</p>

<h1 align="center">Grimoire</h1>

<p align="center">
  <strong>Write on Linux. Test on Windows. Stay in one conversation.</strong><br>
  A multi-machine coding preset for DeepSeek Harness (dsh).
</p>

<p align="center">
  <a href="docs/modes.md"><img alt="dsh: Grimoire preset" src="https://img.shields.io/badge/dsh-Grimoire-176B63?style=for-the-badge&amp;labelColor=172D36"></a>
  <a href="docs/code-mode.md"><img alt="Code Mode: TypeScript" src="https://img.shields.io/badge/Code_Mode-TypeScript-235D91?style=for-the-badge&amp;labelColor=172D36"></a>
  <a href="https://github.com/lz37/grimoire/releases/tag/nightly"><img alt="Nightly: Linux and Windows x64" src="https://img.shields.io/badge/Nightly-Linux_%2B_Windows_x64-9A501F?style=for-the-badge&amp;labelColor=172D36"></a>
</p>

<p align="center">
  <strong>English</strong> &nbsp; / &nbsp; <a href="README.ZH-HANS.md">简体中文</a><br>
  <a href="#first-connection">Quick start</a> &nbsp;&middot;&nbsp;
  <a href="#install-the-dsh-plugin">dsh-grimoire</a> &nbsp;&middot;&nbsp;
  <a href="packages/dsh-scribe/README.md">dsh-scribe</a> &nbsp;&middot;&nbsp;
  <a href="docs/index.md">Tools</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md">Deploy</a> &nbsp;&middot;&nbsp;
  <a href="CONTRIBUTING.md">Contribute</a><br>
  <strong>Images</strong> &nbsp;
  <a href="docs/deployment.md#grimoire">Base</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md#grimoire-docker">Docker</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md#grimoire-kubernetes">Kubernetes</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md#grimoire-kernel">Kernel</a>
</p>

## One task, two machines

> My changes pass locally but fail on Windows. I haven't committed them yet. Copy the changed
> files to the test workspace, have a subagent build with MSVC and run the tests, then bring
> back the first failure. Leave my Linux checkout alone.

Grimoire keeps the conversation on a **controller** and runs tools where the work lives.
Each machine runs **`weaved`**, a node process that connects back to the controller. Open a
project directory on a node to give it a workspace name you can use throughout the session.

```mermaid
flowchart TB
    C(["Grimoire · dsh"]) -->|Read the changes| L["node:dev · Linux"]
    C -->|Delegate the test| W["node:win · Windows"]
    L --> A["ws:source · Bash"]
    W --> B["ws:check · PowerShell"]
    classDef host fill:#172D36,stroke:#70C9BD,color:#FFFFFF
    classDef linux fill:#D6F3EB,stroke:#228675,color:#103D36
    classDef windows fill:#E0EEFF,stroke:#4278AE,color:#153C60
    class C host
    class L,A linux
    class W,B windows
```

The parent can [copy selected files](docs/files.md#transfer) and grant the child just `ws:check`.
The child runs the native toolchain there. No push or shared filesystem is required. A transfer is
an explicit copy, not a sync service. If Windows goes offline, **the agent reports that the node
is unreachable** rather than silently running the test on Linux.

## Install the dsh plugin

Already running **dsh 0.4.0-rc.1** on Linux or Windows x64? With `pnpm` on `PATH`, add the
plugin to your [CLI-managed profile](docs/deployment.md#host-constraints-and-registration):

```sh
dsh plugin --profile web add @grimoire-lab/dsh-grimoire@nightly --ignore-scripts
```

If your registry can't resolve `@nightly`, [install the verified tarball](docs/deployment.md#anonymous-release-tarballs) instead.
[Add the node's public key](docs/deployment.md#profile-patch-and-verification), restart dsh and
select **Grimoire** for a new session. Storage is local by default. For PostgreSQL and an optional
Redis cache, see [Scribe](packages/dsh-scribe/README.md).

## First connection

Starting without dsh? Run both roles on one machine. The [rolling nightly](https://github.com/lz37/grimoire/releases/tag/nightly)
is a **prerelease**. The standalone controller includes dsh, Node.js, the Web UI and the Grimoire
plugin. No checkout or package manager is needed.

| x64     | Controller                                                                                       | Node                                                                                         | Requirements                                                                                                          |
| ------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Linux   | [grimoire](https://github.com/lz37/grimoire/releases/download/nightly/grimoire-linux-x64.tar.gz) | [weaved](https://github.com/lz37/grimoire/releases/download/nightly/weaved-linux-x64.tar.gz) | glibc 2.28+, libstdc++ with GLIBCXX 3.4.22, Bash. Tested on Debian 13 and Fedora 44.                                  |
| Windows | [grimoire](https://github.com/lz37/grimoire/releases/download/nightly/grimoire-windows-x64.zip)  | [weaved](https://github.com/lz37/grimoire/releases/download/nightly/weaved-windows-x64.zip)  | Use unpackaged PowerShell 7 for the node, not the Store alias or Windows PowerShell 5. Tested on Windows Server 2025. |

**1. Download both archives for your OS** and [SHA256SUMS](https://github.com/lz37/grimoire/releases/download/nightly/SHA256SUMS)
into a new private directory. Open a terminal there. Check both hashes **before** extracting. If
nightly changes mid-download, fetch a matching set instead of ignoring a mismatch.

<details open>
<summary><strong>Linux · Bash</strong></summary>

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

After both archives report `OK`:

```sh
mkdir controller node
tar -xzf grimoire-linux-x64.tar.gz -C controller
tar -xzf weaved-linux-x64.tar.gz -C node
./node/weaved init --name dev --sigil ws://127.0.0.1:3000/sigil \
  --state-dir "$PWD/node-state" --config "$PWD/weaved.toml" > weaved.toml
```

</details>

<details>
<summary><strong>Windows · PowerShell 7</strong></summary>

```powershell
Get-FileHash .\*-windows-x64.zip -Algorithm SHA256 | Format-List Path,Hash
Get-Content .\SHA256SUMS | Select-String 'windows-x64.zip'
```

After matching both hashes, use a short path for the installation:

```powershell
New-Item -ItemType Directory -Path controller,node
tar.exe -xf grimoire-windows-x64.zip -C controller
tar.exe -xf weaved-windows-x64.zip -C node
.\node\weaved.exe init --name dev --sigil ws://127.0.0.1:3000/sigil --state-dir "$PWD\node-state" --config "$PWD\weaved.toml" > weaved.toml
```

</details>

**2. Pair the node.** Create `controller.patch.yml` alongside `weaved.toml`. Put `- id: dsh-grimoire`
on the first line. Paste the `config:` block printed in the terminal below it, indenting the whole
block by two spaces. Only the **public** key belongs in the patch. Keep `node-state/` private.
On Windows add a `[shells]` section to `weaved.toml` with `pwsh` set to the absolute path of your
unpackaged `pwsh.exe` (use a single-quoted TOML string).

**3. Start the controller.** Once it prints `dsh web:`, run the last line in a **second terminal**
in the same directory.

```sh
# Linux
DSH_HOME="$PWD/controller-state" GRIMOIRE_CONFIG="$PWD/controller.patch.yml" \
  ./controller/grimoire-controller web --port 3000

./node/weaved --config "$PWD/weaved.toml" --state-dir "$PWD/node-state"
```

```powershell
# Windows
$env:DSH_HOME = "$PWD\controller-state"
$env:GRIMOIRE_CONFIG = "$PWD\controller.patch.yml"
.\controller\grimoire-controller.cmd web --port 3000

.\node\weaved.exe --config "$PWD\weaved.toml" --state-dir "$PWD\node-state"
```

**4. Verify.** Look for `weaved: authenticated`. Open the controller's private Web URL, choose a folder
manually if prompted, select **Grimoire** for a new session and check that `node:dev` is online.
Pairing needs no inference. To chat, configure a model provider in dsh and
[open a trusted folder](docs/modes.md#using-resources-in-web). **Standard** keeps its local tools.

Local Code Mode needs a working zero-capability AppContainer on Windows, or `ldd`, bubblewrap, user
namespaces and seccomp on Linux. If isolation is unavailable, `codeMode.enabled: auto` hides
the tool; `true` refuses startup. Direct tools still work in `auto`.

> [!IMPORTANT]
> A workspace names a directory. It does not sandbox a shell. Commands have the OS permissions of
> the account running `weaved`. Use a dedicated account when you need a narrower boundary.

## Inside the spellbook

**Compare two checkouts in one tool call.** Once both workspaces in the diagram are open, the
agent can run this [Code Mode](docs/code-mode.md) body to spot a lockfile mismatch without
sending either file into the conversation:

```ts
const lock = async (workspace: string) => {
  const text = await target(workspace).fs.readFile({ path: 'Cargo.lock' })
  return text.replace(/\r\n/g, '\n')
}
const [source, check] = await Promise.all([lock('ws:source'), lock('ws:check')])
return { sameLockfile: source === check }
```

The TypeScript kernel remembers bindings between calls in the same agent session. It has no direct
filesystem or network access. Each `target(...)` operation uses the same permissions as a direct
call. For a reusable shell script, [targetcall](docs/shell.md#command-bridge) exposes tools to the
script under the permissions of whoever runs it.

<details>
<summary><strong>What stays with a workspace?</strong></summary>

An open workspace has its own [project environment](docs/workspaces.md), [language servers](docs/lsp.md)
and MCP connections. Foreground [Bash and PowerShell](docs/shell.md#foreground-state) can keep state
between calls. A private shell reset affects only its caller. A [shared reload](docs/index.md#shared-impact-and-approval)
asks the affected agents for approval before interrupting their work.

</details>

<details>
<summary><strong>What happens to long jobs, large outputs and memory?</strong></summary>

Follow [background jobs](docs/jobs.md) independently of the foreground wait. Page through a large
[stored result](docs/index.md#results) without rerunning the command. Only the agent that produced it
can read it. [Memory](docs/memory.md) is separate: the root agent can save knowledge deliberately;
subagents can recall it within their grants.

[ModifyMemory](packages/dsh-modify-memory/README.md) can shorten the model's conversation window
without saving facts. [OMP users](packages/omp-legendlore/README.md) can opt into the same verified
remote memory from an independent profile. Neither integration is required.

</details>

## Deployment paths

- **Just adding a machine?** Only install its `weaved` archive. Use the controller's reachable
  `wss://` endpoint instead of loopback, a unique name and a fresh [node identity](docs/nodes.md#configuration).
- **Nix on Linux?** [Build the flake packages](docs/deployment.md#build-and-pair) `.#grimoire-controller`
  and `.#weaved`, or enable the [NixOS node service](docs/nodes.md#nixos-service).
- **Containers?** The [base controller](docs/deployment.md#grimoire) runs Code Mode without an
  engine socket or database. To run kernels outside the controller, pair
  the [Docker](docs/deployment.md#grimoire-docker) or [Kubernetes](docs/deployment.md#grimoire-kubernetes)
  variant with the [kernel image](docs/deployment.md#grimoire-kernel) and select that backend.

## Upgrade or remove

Save the [manifest](https://github.com/lz37/grimoire/releases/download/nightly/manifest.json) with
your archives: nightly URLs move. Stop both processes, back up configuration, state and any external
database, then unpack the next pair into **new** directories. Check both `build.json` files against
the manifest and restart with the same paths to your data. Don't repeat `init`. Test rollback on
copies of the previous state; replacing a binary does not roll back a database.

To uninstall this example, stop both processes and remove only `controller/` and `node/`. Keep
`controller-state/`, `node-state/`, `controller.patch.yml` and `weaved.toml` for recovery. Revoke
retired nodes in the controller's trusted list.

[Contribute](CONTRIBUTING.md) · [Architecture](docs/development/architecture.md)

---

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) &nbsp; &middot; &nbsp; [Third-party notices](THIRD_PARTY_NOTICES.md)
