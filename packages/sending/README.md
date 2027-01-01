# Sending

Durable delivery leases for jobs that must survive a controller restart. Sending runs pg-boss on an embedded PGlite database or on a PostgreSQL pool supplied by its owner. It is an internal library, not a separate message broker: there is no Redis dependency, and it stores delivery jobs, not long-term memory or authorization.

The runtime uses [pg-boss 12.44.1](https://github.com/timgit/pg-boss), its required OpenTelemetry API peer, and [PGlite 0.6.4](https://github.com/electric-sql/pglite) for embedded storage. These are package dependencies, not copied implementations. No telemetry exporter is required.

## Use

```ts
import { openSending } from 'sending'

const sending = await openSending({
  directory: '/private/controller-state/sending',
  deployment: 'memory',
  backend: { kind: 'pglite' },
})
```

`openSending({ directory, deployment, backend })` returns a `Sending` handle. `directory` is a private, stable state directory; `deployment` is a case-sensitive `[A-Za-z0-9_-]{1,48}` namespace. `backend` is one of:

- `{ kind: 'pglite' }` — embedded PostgreSQL storage under `<directory>/pglite`.
- `{ kind: 'postgres', identity, signal?, openPool() }` — a fresh, dedicated pool supplied by the owner. `identity` is a stable non-secret database identity (unchanged by credential rotation); `openPool` is called once per open; `signal` aborts ownership when the supplying capability is revoked. Sending owns and closes the pool.

`SendingError` exposes `code` as one of `invalid`, `in_use`, `unavailable`, `stopped`, or `switch_blocked`. No credential or raw database error crosses this boundary.

## Contract

| Call                                  | Behavior                                                                                                                                                                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enqueue({ id, partition, text })`    | Stores one UUID job. `partition` is a stable opaque UTF-8 key of at most 512 bytes; `text` must be well-formed UTF-8 without NUL. Returns `false` when that UUID is already retained in the partition — not that it was delivered.                 |
| `take(partition)`                     | Returns a lease for one runnable job, or `undefined`. The lease carries the job, an `AbortSignal`, `ack()`, and `releaseUnsent()`. The signal aborts on stop, lost ownership, or the processing deadline; it is not proof that the job was unsent. |
| `ack()`                               | Deletes the payload after the caller has durably recorded the business outcome. Returns `false` if already settled or the lease was aborted.                                                                                                       |
| `releaseUnsent()`                     | Retries only after the caller proves the remote submission did not occur. Returns `released`, `exhausted`, or `lost`; a spent job leaves no payload.                                                                                               |
| `inspect(partition, id)`              | Returns `pending`, `active`, `expired`, or `undefined`. `active` means a live processing lease; a failed or deadline-expired attempt is `expired`.                                                                                                 |
| `cancel(partition, id)`               | Deletes a job only when it is not held by a live processing lease. Business cancellation is separate.                                                                                                                                              |
| `recoverUnsent(partition, id)`        | Explicitly requeues an abandoned job only after durable business state proves it never sent.                                                                                                                                                       |
| `prepareSwitch(checkBusinessDrained)` | Stops admitting new work, waits for in-flight calls, runs the callback, then requires an empty queue. On success it records that a backend switch is allowed and stops the queue; otherwise it throws `switch_blocked`.                            |
| `stop()`                              | Idempotently aborts leases, waits for pending calls, and closes pg-boss, the database owner, and the state-directory lock. New calls fail with `stopped`.                                                                                          |

A delivery lease never authorizes a provider call by itself. The business layer must verify current authorization, binding, and revision before dispatch, persist its own receipt, and only then `ack()`. If the remote outcome is unknown after dispatch, record that receipt and reconcile it; do not call `releaseUnsent()` or submit the text again.

## Ownership and switching

A state directory has at most one owner: an exclusive SQLite marker in `<directory>/sending.sqlite` is acquired before the backend is touched, and PostgreSQL also takes an advisory lock keyed by the deployment on a pinned session. A second owner receives `in_use`. The marker pins the selected backend target (`deployment`, backend kind, and PostgreSQL identity), so reopening with a different target returns `switch_blocked` unless the previous owner ran a successful `prepareSwitch`.

Backend selection happens once at open. Changing configuration does not move queued jobs or hot-switch a running queue. For a switch, stop business admission, reconcile business receipts, call `prepareSwitch` with a callback that proves business state is drained, then reopen with the new backend. If the callback fails or the queue is non-empty, the queue stays blocked for the switch and can be reopened to reconcile or cancel work.

## Retention and recovery

Each queue has a 60-second processing deadline, a 24-hour job retention cap, and a 15-minute recovery window for failed or abandoned attempts. Maintenance and supervision intervals are 30 seconds. pg-boss retries are disabled; Sending's explicit `releaseUnsent()` is the only retry path, allowing two retries with a 1-second delay (three attempts total), then deleting the payload as `exhausted`.

On open, `recoverOwner()` marks any active attempt from a previous owner as failed, clears its output, and bounds its completion time by the original deadline; it removes jobs past `keep_until` or failed jobs past the 15-minute recovery window. This prevents a killed owner from leaking a lock or replaying an abandoned attempt. `recoverUnsent()` and `take()` also refuse expired or spent jobs rather than refreshing their retention.

Job bodies remain in the queue only while the job is retained. `ack()` deletes a settled row immediately; expiry and cleanup remove abandoned rows after their recovery window. Deleting queue rows does not erase backups, provider-side history, or already delivered copies. An offline operator view of pending memory obligations is provided by LegendLore's `pendingMemoryReceipts()`, not by Sending.

If authorization cannot be checked before a send, `releaseUnsent('defer')` gives the lease back without spending a network retry. It does not extend the original retention deadline. A caller that cannot confirm cleanup must keep its business record and reconcile the queue; lack of a queue connection is not proof of deletion.

## Storage and backups

The private state directory holds `sending.sqlite` (the ownership and switch marker) and, for the embedded backend, `pglite/` (the database). PostgreSQL deployments use a quoted `"gq<deployment>"` schema, so different deployments can share one database without sharing tables; preserve deployment case and do not point two owners at the same directory. Never copy a live embedded directory while it is open.

Back up the marker and embedded database together, or the PostgreSQL schema through the database's normal backup facility, before changing backends or restoring a controller. A restored queue is not permission to replay an unconfirmed dispatch: check the business receipt first. Do not remove the marker or delete the directory to work around `switch_blocked`.
