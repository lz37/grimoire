import fs from 'node:fs'
import path from 'node:path'

import { submissionFile } from '../runtime/workspace-files.ts'

const FD_ROOT = '/proc/self/fd'
const MAX_READ = 1024 * 1024

function openDirectory(target: string): number | undefined {
  try {
    return fs.openSync(
      target,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
    )
  } catch {
    return undefined
  }
}

export function impactSubmission(work: string, source: string, maxOutput: number): Buffer | string {
  if (!Number.isSafeInteger(maxOutput) || maxOutput < 0 || maxOutput > MAX_READ)
    return 'invalid grading limit'
  const root = openDirectory(path.resolve(work))
  if (root === undefined) return 'workspace is missing or unsafe'
  let output: Buffer | undefined

  const validate = (dirFd: number, sourceDir: string, rootDir: boolean): string | undefined => {
    const sourceEntries = fs.readdirSync(sourceDir, { withFileTypes: true })
    const directories = new Set<string>()
    const allowed = new Set<string>()
    for (const entry of sourceEntries) {
      if (entry.isDirectory()) directories.add(entry.name)
      else if (!entry.isFile()) return 'invalid protected project'
      allowed.add(entry.name)
    }
    const outputName = rootDir ? 'impact.json' : undefined
    if (outputName !== undefined) allowed.add(outputName)
    const reader = fs.opendirSync(`${FD_ROOT}/${dirFd}`)
    const seen = new Set<string>()
    try {
      for (;;) {
        const entry = reader.readSync()
        if (entry === null) break
        const name = entry.name
        if (!allowed.has(name) || seen.has(name)) return 'unexpected entry in workspace'
        seen.add(name)
        if (directories.has(name)) {
          const child = openDirectory(`${FD_ROOT}/${dirFd}/${name}`)
          if (child === undefined) return 'unsafe or unreadable input directory'
          try {
            const problem = validate(child, path.join(sourceDir, name), false)
            if (problem) return problem
          } finally {
            fs.closeSync(child)
          }
        } else if (name === outputName) {
          const result = submissionFile(`${FD_ROOT}/${dirFd}/${name}`, maxOutput)
          if (typeof result === 'string') return `impact.json is ${result}`
          output = result
        } else {
          const original = fs.readFileSync(path.join(sourceDir, name))
          if (original.length > MAX_READ) return 'protected input exceeds grading limit'
          const submitted = submissionFile(`${FD_ROOT}/${dirFd}/${name}`, original.length)
          if (typeof submitted === 'string')
            return submitted === 'oversized'
              ? 'workspace input changed'
              : `workspace input is ${submitted}`
          if (!original.equals(submitted)) return 'workspace input changed'
        }
      }
    } finally {
      reader.closeSync()
    }
    for (const entry of sourceEntries) if (!seen.has(entry.name)) return 'missing workspace input'
    return undefined
  }

  try {
    return validate(root, source, true) ?? output ?? 'impact.json is missing'
  } catch {
    return 'workspace or protected input could not be inspected'
  } finally {
    fs.closeSync(root)
  }
}
