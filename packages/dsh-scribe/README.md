# Scribe for dsh

`dsh-scribe` supplies PostgreSQL-backed domains and session history for dsh 0.4.0-rc.1. It does not replace session search, query, projection, or Web. A profile that does not include this bundle keeps the official local backends and does not connect to PostgreSQL or Redis.

Include `dsh-scribe` after `@deepseek-ai/dsh-base` in the profile's bundle list. This example uses Scribe for selected Grimoire domains and dsh sessions:

```yaml
# Require the provider here, independently of the bundle. dsh may otherwise
# skip an unavailable bundle and start with memory-only sessions.
- id: agent-loop
  inject: [scribeReady]
- id: session-data-persisted
  inject: [scribeReady]
- id: dsh-scribe
  config:
    deployment: lab-controller
    postgresUrlEnv: SCRIBE_POSTGRES_URL
    kv: true
    sessions: true
    # Omit to disable Redis.
    redisUrlEnv: SCRIBE_REDIS_URL

- id: storage-domain
  config:
    backend: json
    routes:
      grimoire_agents: scribe
      grimoire_files: scribe
      grimoire_releases: scribe

- id: session-persistence-jsonl
  disabled: true
```

Set the configured environment variables in the controller launcher, not in the profile. `postgresUrlEnv` defaults to `SCRIBE_POSTGRES_URL`; its value must be a PostgreSQL URL that names a database. A configured Redis variable must contain a `redis:` or `rediss:` URL. The bundle delays the native Agent loop and session-data service until Scribe is ready; selecting Scribe never silently changes to disk or memory when PostgreSQL is unavailable.

For KV only, omit `sessions`, `redisUrlEnv`, and the JSONL patch. For sessions only, omit `kv` and the `storage-domain` patch. When routing domains, keep the intended `backend` default: profile patches replace the entire `config` object. Do not select both Scribe and native JSONL as session providers.

## Ownership and recovery

Use a direct PostgreSQL connection to a UTF-8 database, or a proxy that preserves PostgreSQL sessions for the lifetime of the connection. Transaction pooling is not supported. Scribe holds an exclusive writer lock per deployment until PostgreSQL closes that connection. Ordinary pause leaves the lock held; a second controller refuses to start, even with another `DSH_HOME`. A controller that loses its connection cannot recover write ownership itself. Start a new process only after the old writer's database connection has ended. An absent commit receipt is not proof that a write failed: inspect the reopened state before deciding whether to retry.

A dsh Domain's synchronous reads are snapshots; disconnection is surfaced at the next durable operation, not as a network check on every read.

The Scribe schema is `dsh_scribe`, version 1. A new dedicated database can initialize it with a role allowed to create schemas. An existing incompatible or unversioned Scribe schema is not adopted or modified; use the matching release, or restore the pre-upgrade PostgreSQL backup. This version adds no import from local JSON or JSONL. A schema backup includes the version row, deployment identities, domain records, session headers and history chunks. Back up dsh attachments and application-specific state separately. Do not run a controller against a partial restore.

Redis stores disposable, committed read-only history chunks. The current session identity, range, and chunk identities are resolved in PostgreSQL before reading Redis. Resuming and writing use PostgreSQL even if Redis is warm. Redis errors and evictions fall back to PostgreSQL; no Redis data is needed in backups. `ctx.scribeReady.cacheStats()` reports chunk hits, misses, rejected cache values, unavailable reads, and chunks loaded from PostgreSQL for cache-enabled reads.

## Focused integration tests

Build first for the stock dsh profile test:

```sh
pnpm --filter dsh-scribe build
pnpm --filter dsh-scribe typecheck
pnpm --filter dsh-scribe test
```

Supply dedicated, loopback-only test endpoints; absent variables skip the corresponding service tests. Do not use a production or personal database, Redis, or profile:

- `SCRIBE_TEST_POSTGRES_URL`: PostgreSQL database for KV, session, lifecycle, and writer tests. The role must be able to initialize the Scribe schema and cancel/terminate its own connections. Tests clean up only their generated deployments. The lost-acknowledgement test uses a private TCP relay and needs PostgreSQL to accept plain connections on this endpoint.
- `SCRIBE_TEST_REDIS_URL`: optional Valkey or Redis with permission for cache reads/writes and test-client listing/termination. Tests only remove keys they created and terminate their own cache connection.
- `SCRIBE_TEST_SCHEMA_POSTGRES_URL`: separate, disposable PostgreSQL database for the physical schema version refusal test. Do not point this at the database used by concurrent tests or other controllers.
- `SCRIBE_TEST_DSH`: executable for the actual dsh 0.4.0-rc.1 CLI. The native test uses private temporary homes, tests real SessionStore checkpoints, isolates credentials, and never starts a model.

## Reproduce storage measurements

Export all three of `SCRIBE_TEST_DSH`, `SCRIBE_TEST_POSTGRES_URL`, and `SCRIBE_TEST_REDIS_URL` for a
stock dsh 0.4.0-rc.1 executable and dedicated loopback-only services as described above. The Valkey
role also needs `SCAN` and `DEL` for test history cleanup. From the repository root:

```sh
pnpm --filter dsh-scribe build
SCRIBE_MEASURE=1 pnpm --filter dsh-scribe exec vitest run test/measure.test.ts --silent=false --reporter=verbose
```

Save the `SCRIBE_MEASURE` JSON lines from stdout with the candidate revision and service versions.
The test runs three serial trials in rotated backend order against official dsh JSONL, PostgreSQL,
and PostgreSQL with Valkey. Each arm writes identical 16- and 2,048-event sessions in batches of at
most 128, exits after the durability barriers without closing the writers, and checks all events and
sequence bounds from a fresh dsh process. Valkey reads are cache-cold, warm, then disconnected (only
that trial's Scribe client is killed); neither the OS page cache nor PostgreSQL buffers are flushed.
Profiles, deployments, and Valkey history keys are scoped to the trial. No model runs.

Rows contain process and operation times in milliseconds (including the append-to-barrier split),
process RSS and heap used in bytes, peak process RSS in KiB, and Scribe cache counters before and
after each cache-enabled read. Memory excludes the database servers. These are raw observations;
assertions check storage and cache behavior, not speed.
