# 0005: Code Mode isolation

Status: Accepted

## Context

Code Mode runs untrusted, model-authored TypeScript on the dsh host and keeps
state between an Agent's calls. It needs a process boundary for guest code
without creating a second path to Grimoire files, tools, or stored results.

## Decision

Run [Familiar's QuickJS executor](../../../familiar/crates/kernel/src/engine.rs)
under [bubblewrap](../../../packages/dsh-grimoire/src/kernel/platform.ts) on
Linux. Give the child a private filesystem and network namespace, mount only
its trusted binary and required libraries from the host, and clear inherited
environment and capabilities. Refuse guest execution if isolation cannot start;
never run in the dsh process or an unconfined child.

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
on remote nodes. Separate processes and framed calls cost startup time and
memory, but the host can bound and terminate a Kernel independently of the
Agent's conversation or other Kernels.

## Consequences

The [host pool](../../../packages/dsh-grimoire/src/kernel/pool.ts) counts queue
time in the round budget, reserves worker memory until exit, and reclaims only
idle Kernels with no queued work. A reset replaces the executor and discards
file observations; fatal loss or eviction also rejects queued work as not executed
and notifies only the owner on its next accepted inference. Registered jobs
and stored results survive Kernel loss. Cancellation does not roll back effects;
inspect receipts rather than replaying source. See the [Code Mode docs](../../code-mode.md)
for caller behavior and recovery.
