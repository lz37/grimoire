export type RecoveryBackend = 'local' | 'scribe'

export function recoveryBackend(args: readonly string[]): RecoveryBackend {
  if (args.length === 0 || (args.length === 1 && args[0] === '--backend=local')) return 'local'
  if (args.length === 1 && args[0] === '--backend=scribe') return 'scribe'
  throw new Error('Usage: e2e:recovery [--backend=local|scribe]')
}

export function postgresEnvironment(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const url = URL.parse(env.SCRIBE_POSTGRES_URL ?? '')
  // Explicitly match the plugin and inspection clients. Do not inherit libpq
  // service/hostaddr overrides, the operator's HOME, or a remote endpoint.
  if (
    url === null ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    url.search ||
    url.hash ||
    env.PGHOST !== url.hostname ||
    !env.PGPORT ||
    env.PGPORT !== (url.port || '5432') ||
    !env.PGDATABASE ||
    !/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(env.PGDATABASE) ||
    url.pathname !== `/${env.PGDATABASE}` ||
    !env.PGUSER ||
    url.username !== env.PGUSER
  ) {
    throw new Error(
      'Scribe recovery requires SCRIBE_POSTGRES_URL and matching PGHOST=127.0.0.1, PGPORT, PGDATABASE and PGUSER for a disposable database',
    )
  }
  return {
    HOME: home,
    PATH: env.PATH,
    PGHOST: env.PGHOST,
    PGPORT: env.PGPORT,
    PGDATABASE: env.PGDATABASE,
    PGUSER: env.PGUSER,
    PGPASSFILE: env.PGPASSFILE,
    PGPASSWORD: env.PGPASSWORD,
    PGCONNECT_TIMEOUT: '5',
    PGOPTIONS: '-c statement_timeout=5000 -c lock_timeout=3000',
  }
}
