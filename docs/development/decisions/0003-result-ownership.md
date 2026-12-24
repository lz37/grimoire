# 0003: Result ownership

Status: Accepted

## Context

A node can produce far more output than an Agent needs to read. Copying every body to the host
would consume bandwidth. Exposing provider-local IDs instead would couple callers to physical
storage and confuse the right to control a job with the right to read its output.

## Decision

Leave bytes with the originating provider. The host [result index](../../../packages/arcanist/src/runtime/result-index.ts)
records metadata and maps an opaque logical path to the provider and the stable Agent that produced
the result. Only a trusted registration can publish a receipt; a business payload cannot mint one.
If registration fails, report the storage failure without a dead link or a second execution.

`read` with `target: "result"` lists the Agent's metadata at `path: "."` or reads one addressed page.
Changing model, default target or current source grants does not transfer or revoke ownership.
A parent, child or job controller does not gain access by knowing the path. Code Mode reads use the
same ownership rule and consume the program's budget; they give no filesystem write authority.

## Trade-offs

Listing needs no provider calls, but reading still depends on the original store. An owner can see
an offline provider's listing and get `node_offline` on read. Unknown, unauthorized, expired or
unverifiable addresses must not disclose existence. A replacement store at the same alias is not
the original provider.

## Consequences

Keep provider identity and workspace binding checks separate from current source grants. Reconcile
metadata after reconnect without reviving expired entries. Keep the [storage core](../../../crates/result-core/AGENTS.md)
independent of logical addresses and [job control](../../jobs.md). Exercise
[Agent isolation and registration failures](../../../packages/arcanist/test/runtime/result-index.test.ts),
[recovery](../../../packages/arcanist/test/runtime/result-recovery.test.ts) and
[provider closure](../../../packages/dsh-grimoire/test/result/provider-closure.test.ts).
