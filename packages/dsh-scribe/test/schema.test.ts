import { SessionId, buildSessionHeader } from '@deepseek-ai/dsh-session'
import { expect, test } from 'vitest'

import { TestDeployment, admin, host, localUrl } from './support.ts'

const schemaEnv = 'SCRIBE_TEST_SCHEMA_POSTGRES_URL'
const schemaUrl = process.env[schemaEnv]

test.runIf(schemaUrl !== undefined)(
  'refuses incompatible schemas without rewriting a committed session',
  async () => {
    await using control = await admin(localUrl(schemaUrl))
    await using deployment = new TestDeployment(control)
    const id = SessionId('schema-test')
    {
      await using first = await host(deployment.name, { sessions: true }, schemaEnv)
      const writer = await first.ctx.sessionPersistence.create(buildSessionHeader(id))
      await writer.flush()
      await writer.close()
    }
    const { rows } = await control.query<{ deployment: string }>(
      'SELECT deployment FROM dsh_scribe.deployments',
    )
    expect(rows).toEqual([{ deployment: deployment.name }])
    const expectRefusal = async (version: number) => {
      await control.query('UPDATE dsh_scribe.schema_version SET version = $1', [version])
      await expect(host(deployment.name, { sessions: true }, schemaEnv)).rejects.toThrow(
        /requires PostgreSQL schema version 1/,
      )
      const observed = await control.query<{ version: number }>(
        'SELECT version FROM dsh_scribe.schema_version',
      )
      expect(observed.rows).toEqual([{ version }])
    }
    try {
      await expectRefusal(0)
      await expectRefusal(2)
    } finally {
      await control.query('UPDATE dsh_scribe.schema_version SET version = 1')
    }
    await using replacement = await host(deployment.name, { sessions: true }, schemaEnv)
    expect(await replacement.ctx.sessionPersistence.stat(id)).toMatchObject({
      header: { id },
      eventCount: 0,
    })
  },
)
