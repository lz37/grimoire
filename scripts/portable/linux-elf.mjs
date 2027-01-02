import { execFileSync } from 'node:child_process'
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const loader = '/lib64/ld-linux-x86-64.so.2'
const systemLibraries = new Set([
  'ld-linux-x86-64.so.2',
  'libc.so.6',
  'libdl.so.2',
  'libgcc_s.so.1',
  'libm.so.6',
  'libpthread.so.0',
  'librt.so.1',
  'libstdc++.so.6',
  'libutil.so.1',
])
const header = Buffer.alloc(4)

function command(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
}

function isElf(file) {
  const fd = openSync(file, 'r')
  try {
    return (
      readSync(fd, header, 0, header.length, 0) === header.length &&
      header.readUInt32BE() === 0x7f454c46
    )
  } finally {
    closeSync(fd)
  }
}

function* stagedFiles(stage, directory = stage) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) yield* stagedFiles(stage, file)
    else if (entry.isFile()) yield file
    else if (entry.isSymbolicLink()) {
      if (isAbsolute(readlinkSync(file)) || !realpathSync(file).startsWith(`${stage}${sep}`)) {
        throw new Error(`Non-relocatable symlink: ${relative(stage, file)}`)
      }
    } else throw new Error(`Unexpected stage entry: ${relative(stage, file)}`)
  }
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff) return diff
  }
  return 0
}

function inspect(file, name, baseline) {
  const elf = command('readelf', ['-W', '-h', '-l', '-d', '-V', '--', file])
  const interpreter = elf.match(/Requesting program interpreter: ([^\]]+)\]/u)?.[1]
  const x64 = /^\s*Machine:\s+Advanced Micro Devices X86-64$/mu.test(elf)
  const needed = Array.from(elf.matchAll(/\(NEEDED\).*?\[([^\]]+)\]/gu), (match) => match[1])
  for (const library of needed) {
    if (library.includes('/')) throw new Error(`${name} depends on a path: ${library}`)
  }
  for (const [, paths] of elf.matchAll(/\((?:RPATH|RUNPATH)\).*?\[([^\]]*)\]/gu)) {
    if (paths.split(':').some((path) => !/^\$(?:ORIGIN|\{ORIGIN\})(?:\/|$)/u.test(path))) {
      throw new Error(`${name} has a non-relocatable RPATH/RUNPATH`)
    }
  }
  // npm packages can contain unused binaries for other CPUs and musl.
  const gnu = x64 && !needed.some((lib) => lib === 'libc.so' || lib.startsWith('libc.musl-'))
  if (interpreter?.startsWith('/nix/store/') || (gnu && interpreter && interpreter !== loader)) {
    throw new Error(`${name} has an unexpected interpreter: ${interpreter}`)
  }
  const versions = new Map()
  if (gnu) {
    const needs = elf.indexOf('Version needs section')
    if (needs !== -1) {
      for (const [, key, version] of elf
        .slice(needs)
        .matchAll(/Name: (GLIBC|GLIBCXX|CXXABI)_([0-9.]+)/gu)) {
        if (compareVersions(version, versions.get(key) ?? '0') > 0) versions.set(key, version)
      }
    }
  }
  if (baseline !== undefined) {
    if (!gnu || interpreter !== loader)
      throw new Error(`${name} is not a GNU/Linux x86-64 executable`)
    for (const lib of needed) {
      if (!systemLibraries.has(lib))
        throw new Error(`${name} requires unexpected system library ${lib}`)
    }
    const glibc = versions.get('GLIBC')
    if (
      !glibc ||
      compareVersions(glibc, baseline) > 0 ||
      /Name: GLIBC_(?:PRIVATE|ABI_)/u.test(elf)
    ) {
      throw new Error(`${name} exceeds the glibc ${baseline} baseline (${glibc ?? 'unknown'})`)
    }
    console.log(`${name}: ${loader}; ${needed.join(', ')}; GLIBC_${glibc}`)
  }
  return versions
}

function audit(stage, binaries, baseline) {
  const versions = new Map()
  const required = new Set(binaries)
  for (const file of stagedFiles(stage)) {
    const name = relative(stage, file)
    const primary = required.delete(name)
    if (name.endsWith('/familiar-kernel.libs'))
      throw new Error(`Stale kernel library file: ${name}`)
    const native =
      primary || /\.(?:so(?:\.[0-9]+)*|node)$/u.test(name) || (lstatSync(file).mode & 0o111) !== 0
    if (!native || !isElf(file)) {
      if (primary) throw new Error(`${name} is not ELF`)
      continue
    }
    for (const [key, version] of inspect(file, name, primary ? baseline : undefined)) {
      if (compareVersions(version, versions.get(key)?.version ?? '0') > 0) {
        versions.set(key, { version, name })
      }
    }
  }
  if (required.size) throw new Error(`Missing ELF executables: ${[...required].join(', ')}`)
  for (const [key, { version, name }] of versions) console.log(`${key}_${version}: ${name}`)
}

const [node, controller, baseline, plugin = '-', extra] = process.argv.slice(2)
if (!node || !controller || !baseline || extra !== undefined) {
  throw new Error(
    'Usage: node scripts/portable/linux-elf.mjs <node stage|-> <controller stage|-> <glibc baseline> [plugin stage]',
  )
}
const kernel = 'node_modules/dsh-grimoire/lib/kernel/familiar-kernel'
if (node !== '-') audit(realpathSync(resolve(node)), ['weaved'], baseline)
if (controller !== '-') audit(realpathSync(resolve(controller)), ['node', kernel], baseline)
if (plugin !== '-') audit(realpathSync(resolve(plugin)), [kernel], baseline)
