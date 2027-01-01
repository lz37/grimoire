# Scribe for dsh

Keep dsh sessions in **PostgreSQL** and optionally cache reads of old conversations in **Redis or
Valkey**. Scribe works without Grimoire. You keep dsh's own search and Web UI. Profiles that don't
load Scribe keep their local storage.

[PostgreSQL](#connect-postgresql) · [Profile](#configure-the-web-profile) · [Redis](#optional-cache-read-only-history) · [Recovery](#ownership-and-recovery)

## Install

For [dsh 0.4.0-rc.1](../../docs/deployment.md#host-constraints-and-registration) with `pnpm` on
`PATH`, install into your CLI-managed profile. This example uses `web`:

```sh
dsh plugin --profile web add @grimoire-lab/dsh-scribe@nightly --ignore-scripts
```

If your registry can't resolve `@nightly`, [install the verified `dsh-scribe.tgz`](../../docs/deployment.md#anonymous-release-tarballs)
instead. Keep the bundle after `@deepseek-ai/dsh-base`. Using the packaged Grimoire controller?
[Select its built-in Scribe profile](../../docs/deployment.md#scribe-or-the-default-local-stores)
instead of installing another copy.

**Existing sessions aren't imported.** Keep your JSONL and JSON files. Try a fresh profile before
switching an existing one.

## Optional queue connection

Set `exposePostgres: true` in the Scribe entry to let trusted host components open a separate
connection pool after Scribe obtains deployment ownership. This works without the KV, Session
or Redis facets. It is off by default. The [durable memory queue](../../docs/memory.md#delivery)
owns its schema, leases and temporary bodies. Scribe never consumes jobs. Stop and drain the old
queue before changing this setting; a failed selected database does not trigger local delivery.

## Connect PostgreSQL

Use a dedicated UTF-8 database. On an existing PostgreSQL server, run this once in `psql` as a
provisioning administrator. `\password` prompts for the new login's password:

```sql
CREATE ROLE scribe LOGIN;
\password scribe
CREATE DATABASE scribe OWNER scribe ENCODING 'UTF8' TEMPLATE template0;
```

Scribe creates the `dsh_scribe` schema at first startup. If you use a managed database, give the
login permission to connect and create a schema. Use a direct connection or session pooling, not
transaction pooling: the writer lock belongs to the connection.

For the example above, use `postgresql://scribe:<password>@127.0.0.1:5432/scribe`. Replace
`<password>` with the URL-encoded password. The final `/scribe` is the database name.

The profile keeps the existing `postgresUrlEnv` field (default `SCRIBE_POSTGRES_URL`); it names a
credential reference, not a URL. With dsh's native credentials provider, save the URL in
`$DSH_HOME/.credentials.yaml` (default `~/.dsh/.credentials.yaml`). Merge `refs` into any existing
file rather than replacing it. The file is owner-only: dsh refuses a POSIX file readable by other
users, so keep mode `0600`. This protects it from other OS users, not from processes running as the
same user. Do not commit it.

```yaml
version: 1
refs:
  SCRIBE_POSTGRES_URL: postgresql://scribe:<password>@127.0.0.1:5432/scribe
  # SCRIBE_REDIS_URL: redis://default:<password>@cache:6379/0
```

Web checks the stored file first, then the inherited launch environment, then `.env` in dsh's
working directory, then `$DSH_HOME/.env`. Keep secrets out of project `.env` files. There is no
`*_FILE` indirection.

**Headless** skips the managed file by default and uses launch-time values. To use the file in
Headless, add this row to that profile's `cordis.patch.yml` or its `--patch` overlay. This enables
stored credentials for the whole profile, not just Scribe.

```yaml
- id: credentials
  disabled: false
```

Alternatively, set `SCRIBE_POSTGRES_URL` in the environment of the process that starts dsh. In
Bash, paste the full URL at the prompt so it stays out of shell history:

```bash
read -rsp 'PostgreSQL URL: ' SCRIBE_POSTGRES_URL; echo
export SCRIBE_POSTGRES_URL
```

Scribe resolves credentials once at startup, so restart dsh after changing the file or
environment; it does not hot-reconnect a running process. A missing or malformed configured URL,
or a credential-provider error, fails startup instead of falling back. For a service, inject the
URL as a secret at every start. For a container, use the database's reachable hostname instead of
`127.0.0.1` unless both processes share a network namespace.

## Configure the web profile

Merge these rows into `$DSH_HOME/profiles/web/cordis.patch.yml` (default:
`~/.dsh/profiles/web/cordis.patch.yml`). The two `*UrlEnv` settings take **credential reference
names** (environment variable names in a minimal host), not URLs. This example starts with
PostgreSQL only.

```yaml
- id: agent-loop
  inject: [scribeReady]
- id: session-data-persisted
  inject: [scribeReady]
- id: dsh-scribe
  config:
    deployment: lab-controller
    postgresUrlEnv: SCRIBE_POSTGRES_URL
    sessions: true
    # redisUrlEnv: SCRIBE_REDIS_URL
- id: session-persistence-jsonl
  disabled: true
```

Keep `deployment` stable across restarts. It identifies your data and writer in PostgreSQL, not a
local directory. Choose a different name for each independent deployment (1–48 ASCII letters,
digits, underscores or hyphens). `postgresUrlEnv` defaults to `SCRIBE_POSTGRES_URL`. Redis caching
requires both an explicit `redisUrlEnv` and `sessions: true`; setting a credential or environment
variable alone does not enable it. Keep both `inject` rows so dsh cannot skip an unavailable bundle
and start with memory-only sessions. Don't run Scribe and native JSONL as session providers
together.

## Optional: cache read-only history

Use a Redis or Valkey instance reachable from dsh. No tables or keys need to be created. Uncomment
`redisUrlEnv: SCRIBE_REDIS_URL` in the same profile; it requires `sessions: true`. Supply
`SCRIBE_REDIS_URL` in `.credentials.yaml` or the launch environment **before restarting dsh**. For
a private, loopback-only test instance without authentication, database 0:

```sh
export SCRIBE_REDIS_URL='redis://127.0.0.1:6379/0'
```

For an authenticated server use `redis://default:<password>@cache:6379/0` or, with TLS,
`rediss://<user>:<password>@cache:6379/0`. Inject the URL privately as for PostgreSQL. The cache
needs `MGET` and `SET` with expiry on `dsh-scribe:history:*`. Treat that data as private session
content. Omit `redisUrlEnv` to disable caching; setting the credential or variable alone does not
enable it.

A missing or malformed configured URL, or a credential-provider error, fails startup. An
unreachable cache or an evicted entry falls back to PostgreSQL. Redis never replaces PostgreSQL
for writes, resume or backups.

## Verify the profile

Inspect `dsh --profile web --dump-config` privately, then start the `web` profile with the same
credential file or environment. Create a test conversation and reopen it after restarting dsh.
Connect with `psql -h 127.0.0.1 -U scribe -d scribe` and check the stored session count without
printing messages:

```sql
SELECT count(*) FROM dsh_scribe.sessions WHERE deployment = 'lab-controller';
```

If caching is enabled, read an existing conversation's history twice without resuming it. Creating
a session alone does not fill Redis. On the local test instance, count cached history chunks
without printing their contents (use `valkey-cli` for Valkey):

```sh
redis-cli --scan --pattern 'dsh-scribe:history:*' | wc -l
```

This counts keys across deployments, not hits. A dsh plugin can use `ctx.scribeReady.cacheStats()`
to distinguish hits from misses and reads served by PostgreSQL.

## Optional: route Grimoire domains

If the profile already uses Grimoire, add `kv: true` to the existing `dsh-scribe` config and merge
this routing row into the profile patch:

```yaml
- id: storage-domain
  config:
    backend: json
    routes:
      grimoire_agents: scribe
      grimoire_files: scribe
      grimoire_releases: scribe
```

Only the listed domains go to Scribe; `backend: json` keeps other domains on the local JSON store.
Patches replace the entire `config` object, so preserve any other settings and routes you need. For
KV only, omit `sessions` and `redisUrlEnv`, and leave native JSONL enabled.

## Ownership and recovery

Scribe holds an exclusive writer lock per deployment in a database until PostgreSQL closes the
connection. Pausing the process does not release it; a second controller is refused even with a
separate `DSH_HOME`. A controller that loses its connection cannot regain write ownership. Start a
new process only after the old writer's database connection has ended. A missing commit receipt
does not prove a write failed: inspect the reopened state before retrying. A dsh domain's synchronous
reads are snapshots; disconnection surfaces at the next durable operation, not on every read.

The `dsh_scribe` schema is version 1. Scribe refuses an incompatible or unversioned schema rather
than migrating it. Use the matching release or restore the matching pre-upgrade backup. Back up the
schema metadata, deployment identities, domain records, session headers, and history chunks together
with the matching `DSH_HOME`. Keep attachments and application state stored elsewhere with that same
recovery point. Do not run against a partial restore. For Grimoire, see the
[recovery guide](../../docs/development/recovery.md#what-to-keep) for the separate controller and node
state to preserve.

<details>
<summary>For contributors: integration tests and measurements</summary>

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

</details>
