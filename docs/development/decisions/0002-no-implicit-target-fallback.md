# 0002: No implicit target fallback

Status: Accepted

## Context

The same path or service name can mean different things on two nodes. Network access can differ
as well. If a workspace disappears during a write, trying the host or a different node could
modify unrelated data. A lost reply also does not prove the first write failed.

## Decision

A default fills an omitted [execution target](0001-target-addressing.md); it is never a recovery
route. Reject malformed or disallowed target kinds. Apply the Agent's permissions before exposing
whether a workspace exists. Refuse missing or ambiguous bindings rather than guessing a node.
If a selected service is offline, unavailable or replaced, do not silently execute elsewhere.

Selection and fallback are different. A [short shell alias](0006-shell-command-bridge.md) has a
defined lookup order among visible services. Once bound, it must not silently start calling a
different service when the catalog changes. An explicit layer selects that layer only.

## Trade-offs

A caller may need to rediscover a target or try a different authorized route explicitly. In
return, a failure describes one location, a denied lookup does not reveal hidden resources, and a
transport error cannot cause a second execution on a different machine.

## Consequences

Keep [authorization](../../../packages/arcanist/src/domain/permissions.ts) separate from
[transport lifecycle](../../../packages/sigil/AGENTS.md). Reconnecting a link restores connectivity,
not permission to replay its in-flight calls. Preserve whether a request was sent when reporting
failure. Test denied and stale routes by observing that the wrong destination received no work;
start with [target authorization](../../../packages/arcanist/test/runtime/target-authorization.test.ts)
and [link settlement](../../../packages/sigil/test/sigil/link.test.ts).
