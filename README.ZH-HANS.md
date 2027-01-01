<p align="center">
  <samp>&#10022; &nbsp; 工 作 区 &nbsp; / &nbsp; 智 能 体 &nbsp; / &nbsp; 节 点 &nbsp; &#10022;</samp>
</p>

<h1 align="center">Grimoire</h1>

<p align="center">
  <strong>在 Linux 写，在 Windows 测，不换会话。</strong><br>
  DeepSeek Harness（dsh）的多机编程预设
</p>

<p align="center">
  <a href="docs/modes.md"><img alt="dsh：Grimoire 预设" src="https://img.shields.io/badge/dsh-Grimoire-176B63?style=for-the-badge&amp;labelColor=172D36"></a>
  <a href="docs/code-mode.md"><img alt="Code Mode：TypeScript" src="https://img.shields.io/badge/Code_Mode-TypeScript-235D91?style=for-the-badge&amp;labelColor=172D36"></a>
  <a href="https://github.com/lz37/grimoire/releases/tag/nightly"><img alt="每夜构建：Linux 和 Windows x64" src="https://img.shields.io/badge/Nightly-Linux_%2B_Windows_x64-9A501F?style=for-the-badge&amp;labelColor=172D36"></a>
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp; / &nbsp; <strong>简体中文</strong><br>
  <a href="#第一次连接">快速上手</a> &nbsp;&middot;&nbsp;
  <a href="#安装-dsh-插件">dsh-grimoire</a> &nbsp;&middot;&nbsp;
  <a href="packages/dsh-scribe/README.md">dsh-scribe</a> &nbsp;&middot;&nbsp;
  <a href="docs/index.md">工具手册</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md">部署</a> &nbsp;&middot;&nbsp;
  <a href="CONTRIBUTING.md">贡献</a><br>
  <strong>镜像</strong> &nbsp;
  <a href="docs/deployment.md#grimoire">基础版</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md#grimoire-docker">Docker</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md#grimoire-kubernetes">Kubernetes</a> &nbsp;&middot;&nbsp;
  <a href="docs/deployment.md#grimoire-kernel">内核</a>
</p>

## 一个任务，两台机器

> 我这组改动还没提交，本地能过，Windows 上却不行。把改过的文件传到测试工作区，让子 Agent 用 MSVC 编译、跑测试，告诉我第一处失败在哪。别动 Linux 上的工作副本。

Grimoire 把对话留在**控制端**，让工具在项目所在的机器上运行。每台机器运行一个 **`weaved`** 进程，主动连回控制端，成为一个节点。打开节点上的项目目录，就能在整个会话里用工作区名称指代它。

```mermaid
flowchart TB
    C(["Grimoire · dsh"]) -->|读取改动| L["node:dev · Linux"]
    C -->|委派测试| W["node:win · Windows"]
    L --> A["ws:source · Bash"]
    W --> B["ws:check · PowerShell"]
    classDef host fill:#172D36,stroke:#70C9BD,color:#FFFFFF
    classDef linux fill:#D6F3EB,stroke:#228675,color:#103D36
    classDef windows fill:#E0EEFF,stroke:#4278AE,color:#153C60
    class C host
    class L,A linux
    class W,B windows
```

主 Agent 可以[按需复制文件](docs/files.md#transfer)，只给子 Agent 访问 `ws:check` 的权限。子 Agent 在 Windows 上用原生工具链测试。不用先推送 Git，也不用挂共享盘。复制后两个目录不会自动同步。**Windows 节点掉线，Agent 就会报告节点不可达**，不会悄悄换到 Linux 上跑。

## 安装 dsh 插件

Linux 或 Windows x64 上已有 **dsh 0.4.0-rc.1**？确保 `PATH` 里有 `pnpm`，然后把插件加到[由 CLI 管理的配置](docs/deployment.md#host-constraints-and-registration)中：

```sh
dsh plugin --profile web add @grimoire-lab/dsh-grimoire@nightly --ignore-scripts
```

如果包源里找不到 `@nightly`，可以改用[校验过的安装包](docs/deployment.md#anonymous-release-tarballs)。[添加节点公钥](docs/deployment.md#profile-patch-and-verification)，重启 dsh，新建会话时选择 **Grimoire**。默认使用本地存储。需要 PostgreSQL 和可选的 Redis 缓存时，参阅 [Scribe 配置指南](packages/dsh-scribe/README.md)。

## 第一次连接

还没有 dsh？先在一台机器上同时运行控制端和节点。[Nightly](https://github.com/lz37/grimoire/releases/tag/nightly) 是滚动更新的**预发布版**。独立控制端已包含 dsh、Node.js、Web 界面和 Grimoire 插件，不用克隆仓库或安装包管理器。

| x64     | 控制端                                                                                           | 节点                                                                                         | 运行条件                                                                                            |
| ------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Linux   | [grimoire](https://github.com/lz37/grimoire/releases/download/nightly/grimoire-linux-x64.tar.gz) | [weaved](https://github.com/lz37/grimoire/releases/download/nightly/weaved-linux-x64.tar.gz) | glibc 2.28+、提供 GLIBCXX 3.4.22 的 libstdc++、Bash。已在 Debian 13 和 Fedora 44 验证。             |
| Windows | [grimoire](https://github.com/lz37/grimoire/releases/download/nightly/grimoire-windows-x64.zip)  | [weaved](https://github.com/lz37/grimoire/releases/download/nightly/weaved-windows-x64.zip)  | 节点使用非商店版 PowerShell 7，不用商店别名或 Windows PowerShell 5。已在 Windows Server 2025 验证。 |

**1. 下载对应平台的两个压缩包和 [SHA256SUMS](https://github.com/lz37/grimoire/releases/download/nightly/SHA256SUMS)。** 放进新建的私有目录，在这里打开终端。先核对两份摘要，再解压。下载期间如果 nightly 切版导致校验失败，请重新获取同一批文件。

<details open>
<summary><strong>Linux · Bash</strong></summary>

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

两个压缩包都显示 `OK` 后执行：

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

核对两份摘要后执行，安装目录建议选短路径：

```powershell
New-Item -ItemType Directory -Path controller,node
tar.exe -xf grimoire-windows-x64.zip -C controller
tar.exe -xf weaved-windows-x64.zip -C node
.\node\weaved.exe init --name dev --sigil ws://127.0.0.1:3000/sigil --state-dir "$PWD\node-state" --config "$PWD\weaved.toml" > weaved.toml
```

</details>

**2. 配对。** 在 `weaved.toml` 旁新建 `controller.patch.yml`。第一行写 `- id: dsh-grimoire`，下一行起粘贴终端打印的 `config:` 配置块，整块向右缩进两个空格。控制端只需要**公钥**，请妥善保管 `node-state/`。在 Windows 上，给 `weaved.toml` 加上 `[shells]` 段，用单引号把 `pwsh` 设为非商店版 `pwsh.exe` 的绝对路径。

**3. 启动控制端。** 等终端打印 `dsh web:`，再到**同一目录的第二个终端**执行对应代码块的最后一行。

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

**4. 验证。** 节点出现 `weaved: authenticated` 后，打开控制端打印的 Web 地址，别把带登录信息的链接发给别人。如有提示，先手动选择文件夹。新建会话时选择 **Grimoire**，确认 `node:dev` 在线。配对不调用模型。配置好 dsh 的模型服务后，就可以[打开你信任的目录](docs/modes.md#using-resources-in-web)开始工作。**Standard** 预设仍使用原有的本地工具。

本地 Code Mode 在 Windows 上需要可用的零能力 AppContainer，在 Linux 上需要 `ldd`、bubblewrap、用户命名空间和 seccomp。无法建立隔离时，默认的 `codeMode.enabled: auto` 会隐藏该工具，保留直接调用；设为 `true` 则拒绝启动。

> [!IMPORTANT]
> 工作区是目录的别名，不能隔离 Shell。命令使用运行 `weaved` 的系统账户权限。需要限制它能访问的文件时，请使用独立账户。

## 翻开魔法书

**一次调用，对照两份代码。** 打开图中的两个工作区后，Agent 可以用下面这段 [Code Mode](docs/code-mode.md) 脚本比较依赖锁文件，只把结论带回对话，不必把两份文件都塞进上下文：

```ts
const lock = async (workspace: string) => {
  const text = await target(workspace).fs.readFile({ path: 'Cargo.lock' })
  return text.replace(/\r\n/g, '\n')
}
const [source, check] = await Promise.all([lock('ws:source'), lock('ws:check')])
return { sameLockfile: source === check }
```

同一会话里，每个 Agent 有自己的 TypeScript 内核，下一次调用还能复用上次定义的函数和变量。脚本不能直接访问本机文件或网络，每次通过 `target(...)` 操作都要经过和直接调用工具相同的鉴权。如果要把流程交给别人反复运行，可以在 Shell 脚本中用 [targetcall](docs/shell.md#command-bridge) 调工具，权限取决于实际运行脚本的 Agent。

<details>
<summary><strong>工作区能保留什么？</strong></summary>

打开的工作区有自己的[项目环境](docs/workspaces.md)、[语言服务器](docs/lsp.md)和 MCP 连接。前台 [Bash 和 PowerShell](docs/shell.md#foreground-state) 可以跨调用保留状态。单独重置自己的 Shell 不会打断别人；[重载共享服务](docs/index.md#shared-impact-and-approval)前，需要先征得受影响的 Agent 同意。

</details>

<details>
<summary><strong>长任务、大输出和记忆怎么处理？</strong></summary>

前台等待结束后，仍可跟进[后台任务](docs/jobs.md)。输出太大时，创建它的 Agent 可以分页[读取结果](docs/index.md#results)，不用重跑命令，其他 Agent 也不能凭一个 ID 读取它。[长期记忆](docs/memory.md)是另一回事：主 Agent 可以主动保存经验，子 Agent 只能在授权范围内回忆。

[ModifyMemory](packages/dsh-modify-memory/README.md) 可以压缩对话上下文，但不会主动保存长期记忆。[OMP 扩展](packages/omp-legendlore/README.md) 可以用独立配置共享已验证的远端记忆。两者均按需启用。

</details>

## 选择部署方式

- **只加一台机器**：只需对应的 `weaved` 包。用可达的 `wss://` 控制端地址替换回环地址，为它设置独立名称和[节点身份](docs/nodes.md#configuration)。
- **Linux 上用 Nix**：[构建 flake 包](docs/deployment.md#build-and-pair) `.#grimoire-controller` 和 `.#weaved`，或启用 [NixOS 节点服务](docs/nodes.md#nixos-service)。
- **容器部署**：[基础控制端](docs/deployment.md#grimoire)无需挂载引擎套接字或连接数据库即可运行 Code Mode。要在控制端之外运行内核，选择 [Docker](docs/deployment.md#grimoire-docker) 或 [Kubernetes](docs/deployment.md#grimoire-kubernetes) 版，配套部署[内核镜像](docs/deployment.md#grimoire-kernel)，并显式启用对应后端。

## 升级与卸载

nightly 的下载地址不变，内容会变。请将[清单](https://github.com/lz37/grimoire/releases/download/nightly/manifest.json)与压缩包一起留存。升级前停止两个进程，备份配置、状态和外部数据库。把新版解压到**新目录**，将两份 `build.json` 与清单核对后，沿用原来的数据路径启动，不要重新运行 `init`。退回旧版时先用旧状态的副本验证；换回旧程序不会回滚数据库。

卸载本例时，停止进程，只移除 `controller/` 和 `node/`。保留 `controller-state/`、`node-state/`、`controller.patch.yml` 和 `weaved.toml` 便于恢复。节点永久退役时，从控制端信任列表移除它。

[贡献指南](CONTRIBUTING.md) · [架构与模块职责](docs/development/architecture.md)

---

[MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE) &nbsp; &middot; &nbsp; [第三方声明](THIRD_PARTY_NOTICES.md)
