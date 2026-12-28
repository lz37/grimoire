# 0005: Code Mode isolation

Status: Accepted

## Context

Code Mode runs untrusted, model-authored TypeScript on the dsh host and keeps
state between an Agent's calls. It needs a process boundary for guest code
without creating a second path to Grimoire files, tools, or stored results.

## Decision

Run [Familiar's QuickJS executor](../../../crates/familiar-kernel/src/engine.rs)
under [bubblewrap](../../../packages/dsh-grimoire/src/kernel/platform.ts) on
Linux. Give the child a private filesystem and network namespace, mount only
its trusted binary and required libraries from the host, and clear inherited
environment and capabilities. Refuse guest execution if isolation cannot start;
never run in the dsh process or an unconfined child.

On Linux x86_64, do not mount a guest `/proc` or depend on writing the user
namespace sysctl. After bubblewrap establishes the namespaces, the executor
sets `no_new_privs` and installs a mandatory seccomp filter before reading stdin.
The filter denies process and thread creation, execution of other binaries,
namespace creation and entry, and alternate x86 syscall ABIs. The host sends
source only after the executor confirms the required filter during startup.
An older executor, a failed filter, or a missing confirmation refuses Code Mode
without falling back. Other Linux architectures still use bubblewrap to prevent
nested user namespaces and provide a private `/proc`.

Exchange bounded JSON frames over pipes with the
[host worker](../../../packages/dsh-grimoire/src/kernel/worker.ts). Send tool
requests through [Arcanist's program dispatcher](../../../packages/arcanist/src/program/session.ts)
as the calling Agent. Explicit receivers are addresses, not grants: the normal
contract and dispatch path checks current permissions and resource identity.

Keep one live Kernel per Agent. Serialize its rounds through cleanup while
allowing concurrent inner calls and independent Agents. Preserve lexical state
across rounds without replaying source; do not carry pending callbacks forward.

## Trade-offs

Require Linux and a working bubblewrap installation only on the dsh host, not
on remote nodes. The x86_64 profile can run under rootless OCI when the outer
policy permits bubblewrap's namespace setup and unprivileged seccomp; it does
not need a new procfs mount or a writable namespace sysctl. Separate processes
and framed calls cost startup time and memory, but the host can bound and
terminate a Kernel independently of the Agent's conversation or other Kernels.

## Consequences

The [host pool](../../../packages/dsh-grimoire/src/kernel/pool.ts) counts queue
time in the round budget, reserves worker memory until exit, and reclaims only
idle Kernels with no queued work. A reset replaces the executor and discards
file observations; fatal loss or eviction also rejects queued work as not executed
and notifies only the owner on its next accepted inference. Registered jobs
and stored results survive Kernel loss. Cancellation does not roll back effects;
inspect receipts rather than replaying source. See the [Code Mode docs](../../code-mode.md)
for caller behavior and recovery.
