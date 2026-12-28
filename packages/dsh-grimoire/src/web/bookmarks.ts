import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { CoreError } from 'arcanist'
import { z } from 'zod'

import { webTarget } from '#dsh-grimoire/web/contract'

/** How many recent directories one owner keeps. */
export const RECENT_LIMIT = 20

const nonEmpty = z.string().min(1)
const storedDirectory = z.object({
  target: webTarget,
  path: nonEmpty,
  node: nonEmpty.optional(),
  nodeId: nonEmpty.optional(),
  workspace: nonEmpty.optional(),
  registration: nonEmpty.optional(),
  root: nonEmpty.optional(),
})
const storedBookmark = z.object({ label: nonEmpty, directory: storedDirectory })

/** The source facts that make a durable bookmark independent of alias reuse. */
export type StoredDirectory = Readonly<z.infer<typeof storedDirectory>>

/** One durable user bookmark. */
export type StoredBookmark = Readonly<z.infer<typeof storedBookmark>>

/** The complete private bookmark document. */
export interface BookmarkData {
  readonly favorites: readonly StoredBookmark[]
  readonly recent: readonly StoredBookmark[]
}

const VERSION = 1
const bookmarkFile = z.object({
  favorites: z.array(storedBookmark),
  recent: z.array(storedBookmark),
})
const EMPTY: BookmarkData = { favorites: [], recent: [] }

function parse(text: string): BookmarkData {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new CoreError('upstream_error', 'bookmark file is not valid JSON')
  }
  if (typeof value !== 'object' || !value || !('version' in value) || value.version !== VERSION) {
    throw new CoreError('upstream_error', 'bookmark file has an unsupported version')
  }
  const parsed = bookmarkFile.safeParse(value)
  if (!parsed.success)
    throw new CoreError('upstream_error', 'bookmark file contains malformed entries')
  const { favorites, recent } = parsed.data
  return { favorites, recent }
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = error.code
  return typeof code === 'string' ? code : undefined
}

/** Read the owner's bookmark document, empty on first use. */
export async function readBookmarks(): Promise<BookmarkData> {
  let text: string
  try {
    text = await readFile(dshHomePath('grimoire', 'web-bookmarks.json'), 'utf8')
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return EMPTY
    throw error
  }
  return parse(text)
}

async function write(data: BookmarkData): Promise<void> {
  const destination = dshHomePath('grimoire', 'web-bookmarks.json')
  const directory = dirname(destination)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${destination}.${randomUUID()}.tmp`
  const body = JSON.stringify({ version: VERSION, ...data })
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(body, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

let chain: Promise<void> = Promise.resolve()

/** Serialize read-modify-write of one private bookmark document. */
export function updateBookmarks(
  change: (current: BookmarkData) => BookmarkData,
): Promise<BookmarkData> {
  const work = async (): Promise<BookmarkData> => {
    const next = change(await readBookmarks())
    await write(next)
    return next
  }
  const result = chain.then(work, work)
  chain = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}
