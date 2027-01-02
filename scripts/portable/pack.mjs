import { deepStrictEqual } from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'

import { candidate, writeJson } from '../ci/candidate.mjs'
import products from '../ci/products.json' with { type: 'json' }
import { readSelection } from '../ci/selection.mjs'

import { portableInputs } from './inputs.mjs'
import {
  packageEnvironment,
  pluginTarget,
  publishedPackages,
  readJson,
  requirePinnedPnpm,
} from './plugin-package.mjs'
import { collectWorkspacePackages, plugins, root } from './workspace.mjs'

const PACKAGE_JSON = 'package.json'
const NOTICES = 'THIRD_PARTY_NOTICES.md'
const NATIVE_LICENSES = ['licenses/rust', 'licenses/Zig.txt', 'licenses/LLVM-libunwind.txt']
const KERNEL = 'lib/kernel/familiar-kernel'
const GRIMOIRE = 'dsh-grimoire'
const HINDSIGHT = '@vectorize-io/hindsight-client'
const REGISTRY_VERSION = /^(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?[0-9~^<>=*]/u

function regularFile(path) {
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`)
  return path
}

function unpackLinux(archive, destination, packages, identity, env, extras = []) {
  mkdirSync(destination)
  const paths = ['./build.json', ...extras.map((path) => `./${path}`)]
  for (const [name, manifest] of packages) {
    const dir = `./node_modules/${name}`
    for (const item of [PACKAGE_JSON, ...manifest.files]) paths.push(`${dir}/${item}`)
  }
  execFileSync(
    'tar',
    ['-xzf', regularFile(archive), '-C', destination, '--no-same-owner', '--', ...paths],
    {
      env,
    },
  )
  deepStrictEqual(
    readJson(regularFile(join(destination, 'build.json'))),
    identity,
    `Wrong Linux candidate: ${basename(archive)}`,
  )
}

function unpack(artifacts, extensionArchive, scratch, identity, env, plan) {
  const needsKernel = plan.targets.has(GRIMOIRE)
  const inputs = {}
  if (plan.dsh.length) {
    const archive = join(artifacts, plan.linux.controller ?? plan.linux.pluginInput)
    inputs.linux = join(scratch, 'linux')
    inputs.linuxPackages = collectWorkspacePackages(plan.dsh)
    const extras = needsKernel ? [NOTICES, ...NATIVE_LICENSES] : []
    unpackLinux(archive, inputs.linux, inputs.linuxPackages, identity, env, extras)
  }
  if (plan.linux.extension) {
    inputs.extension = join(scratch, 'extension')
    inputs.extensionPackages = collectWorkspacePackages([products.extension])
    unpackLinux(extensionArchive, inputs.extension, inputs.extensionPackages, identity, env)
  }
  if (needsKernel) {
    const zip = join(artifacts, plan.windows.controller ?? plan.windows.kernelInput)
    const member = `node_modules/${GRIMOIRE}/${KERNEL}.exe`
    inputs.windows = join(scratch, 'windows')
    mkdirSync(inputs.windows)
    execFileSync(
      'unzip',
      ['-q', regularFile(zip), 'build.json', NOTICES, member, '-d', inputs.windows],
      { env },
    )
    deepStrictEqual(
      readJson(regularFile(join(inputs.windows, 'build.json'))),
      identity,
      `Wrong Windows candidate: ${basename(zip)}`,
    )
    inputs.windowsKernel = join(inputs.windows, member)
  }
  return inputs
}

function copyPayload(source, target, files) {
  mkdirSync(target, { recursive: true })
  for (const item of files) {
    cpSync(join(source, item), join(target, item), {
      recursive: true,
      filter(path) {
        const stat = lstatSync(path)
        if (!stat.isDirectory() && !stat.isFile()) throw new Error(`Invalid staged entry: ${path}`)
        return !basename(path).endsWith('.map')
      },
    })
  }
}

function copyNativeNotices(source, file) {
  const notices = readFileSync(regularFile(join(source, NOTICES)), 'utf8')
  const sections = notices.split(/(?=^## )/mu)
  const included = sections.filter(
    (text) => !text.startsWith('## Bundled Node.js and npm components\n'),
  )
  writeFileSync(file, included.join(''))
}

function stageReadme(name, from, identity) {
  const source = name === GRIMOIRE ? 'README.md' : `packages/${name}/README.md`
  const base = `https://github.com/${identity.repository}/blob/${identity.commit ?? 'main'}/${source}`
  const markdown = readFileSync(join(root, source), 'utf8')
  // A registry page has no checkout to resolve Markdown links or the HTML navigation against.
  const linked = markdown.replace(
    /(\]\(|href=")(?!#|https?:)([^"\s)]+)/gu,
    (_, prefix, href) => prefix + new URL(href, base).href,
  )
  writeFileSync(join(from, 'README.md'), linked)
}

function rebind(file, source, replacements) {
  let text = readFileSync(source, 'utf8')
  for (const [original, replacement] of replacements) {
    const parts = text.split(original)
    if (parts.length !== 2) throw new Error(`Expected one ${original} reference in ${file}`)
    text = parts.join(replacement)
  }
  writeFileSync(file, text)
}

function mergeDependency(target, name, specifier) {
  if (Object.hasOwn(target, name) && target[name] !== specifier) {
    throw new Error(`Conflicting bundled dependency ranges for ${name}`)
  }
  target[name] = specifier
}

function stagePlugin(name, from, inputs, identity) {
  const dsh = plugins.includes(name)
  const modules = join(dsh ? inputs.linux : inputs.extension, 'node_modules')
  const packages = dsh ? inputs.linuxPackages : inputs.extensionPackages
  const bundled = new Set()
  const dependencies = Object.create(null)
  const peerDependencies = Object.create(null)

  function stage(packageName, dest) {
    const src = join(modules, packageName)
    const { files } = packages.get(packageName)
    const manifest = readJson(regularFile(join(src, PACKAGE_JSON)))
    if (manifest.name !== packageName) throw new Error(`Wrong staged package: ${packageName}`)
    copyPayload(src, dest, files)
    delete manifest.devDependencies
    delete manifest.scripts
    for (const [key, declaration] of Object.entries(manifest.imports ?? {})) {
      if (declaration.types?.startsWith('./src/') && declaration.default?.endsWith('.js')) {
        manifest.imports[key].types = declaration.default.replace(/\.js$/u, '.d.ts')
      }
    }
    for (const [dep, specifier] of Object.entries(manifest.peerDependencies ?? {})) {
      mergeDependency(peerDependencies, dep, specifier)
    }
    for (const [dep, specifier] of Object.entries(manifest.dependencies ?? {})) {
      if (publishedPackages.includes(dep)) {
        throw new Error(`${name} requires separate package ${dep}`)
      }
      if (packages.has(dep)) {
        if (!bundled.has(dep)) {
          bundled.add(dep)
          const vendored = join(from, 'node_modules', dep)
          writeJson(join(vendored, PACKAGE_JSON), stage(dep, vendored))
        }
      } else if (dsh && (dep === '@deepseek-ai/dsh' || dep.startsWith('@deepseek-ai/dsh-'))) {
        mergeDependency(peerDependencies, dep, specifier)
      } else {
        mergeDependency(dependencies, dep, specifier)
      }
    }
    return manifest
  }

  const manifest = stage(name, from)
  const dshVersion = dsh ? identity.dsh : undefined
  if (manifest.version !== identity.version || manifest.engines?.dsh !== dshVersion) {
    throw new Error(`Wrong version in staged ${name}`)
  }
  delete manifest.private
  manifest.gitHead = identity.commit
  manifest.repository = {
    type: 'git',
    url: `git+https://github.com/${identity.repository}.git`,
    directory: `packages/${name}`,
  }
  manifest.publishConfig = { registry: '', tag: 'nightly' }
  manifest.license = 'SEE LICENSE IN LICENSE'

  // Pack only private workspace packages; their public runtime dependencies
  // resolve from the plugin install. dsh supplies the host's shared peers.
  for (const [dep, specifier] of Object.entries({ ...dependencies, ...peerDependencies })) {
    if (!REGISTRY_VERSION.test(specifier)) throw new Error(`Non-registry dependency: ${dep}`)
  }
  const directBundles = Object.keys(manifest.dependencies ?? {}).filter((dep) => bundled.has(dep))
  for (const dep of directBundles) dependencies[dep] = manifest.dependencies[dep]
  manifest.dependencies = dependencies
  manifest.peerDependencies = peerDependencies
  if (directBundles.length > 0) manifest.bundleDependencies = directBundles
  const declared = packages.get(name)
  deepStrictEqual(manifest.dsh, declared.dsh, `Wrong dsh metadata in staged ${name}`)
  deepStrictEqual(manifest.omp, declared.omp, `Wrong OMP metadata in staged ${name}`)
  deepStrictEqual(manifest.exports, declared.exports, `Wrong exports in staged ${name}`)

  const hindsight = dependencies[HINDSIGHT]
  if (name === GRIMOIRE || hindsight) {
    mkdirSync(join(from, 'licenses'))
    manifest.files.push('licenses')
  }
  if (hindsight) {
    if (hindsight !== '1.4.1') {
      throw new Error(`Review redistribution terms for ${HINDSIGHT}@${hindsight}`)
    }
    copyFileSync(
      join(import.meta.dirname, 'licenses/hindsight.txt'),
      join(from, 'licenses/hindsight.txt'),
    )
  }
  if (name === GRIMOIRE) {
    const linuxKernel = regularFile(join(from, KERNEL))
    accessSync(linuxKernel, constants.X_OK)
    if (lstatSync(`${linuxKernel}.libs`, { throwIfNoEntry: false })) {
      throw new Error('Linux Familiar contains a build-host library list')
    }
    copyFileSync(regularFile(inputs.windowsKernel), `${linuxKernel}.exe`, constants.COPYFILE_EXCL)
    const windowsNotices = 'THIRD_PARTY_NOTICES.windows.md'
    copyNativeNotices(inputs.linux, join(from, NOTICES))
    copyNativeNotices(inputs.windows, join(from, windowsNotices))
    copyPayload(inputs.linux, from, NATIVE_LICENSES)
    manifest.files.push(NOTICES, windowsNotices)
  }
  copyFileSync(join(root, 'LICENSE'), join(from, 'LICENSE'))
  stageReadme(name, from, identity)
  return { manifest, bundled, source: join(modules, name) }
}

function writePluginTarget(from, source, manifest, target, fresh) {
  const { name } = manifest
  if (manifest.dsh) {
    const patch = manifest.dsh.bundle.patch
    rebind(join(from, patch), join(source, patch), [
      [`name: ${name}\n`, `name: '${target.name}'\n`],
    ])
  }
  if (name === GRIMOIRE) {
    const client = manifest.exports['./client']
    rebind(join(from, client), join(source, client), [[`id: "${name}"`, `id: "${target.name}"`]])
    const preset = 'lib/host/preset.js'
    const scope = target.name.split('/')[0]
    rebind(join(from, preset), join(source, preset), [
      [/["']dsh-grimoire\/mode["']/u, `"${target.name}/mode"`],
      [/\bname: ["']dsh-modify-memory["']/u, `name: "${scope}/dsh-modify-memory"`],
    ])
  }
  const file = join(from, PACKAGE_JSON)
  const targetManifest = {
    ...manifest,
    name: target.name,
    publishConfig: { registry: target.registry, tag: 'nightly' },
  }
  if (fresh) writeJson(file, targetManifest)
  else writeFileSync(file, JSON.stringify(targetManifest, null, 2) + '\n')
}

function pack(artifacts, extensionArchive) {
  const selection = readSelection()
  const plan = portableInputs(selection)
  if (plan.targets.size === 0) return
  const identity = candidate()
  if (selection && identity.commit !== selection.commit) {
    throw new Error('Selection differs from the package candidate')
  }
  if (
    selection &&
    plan.linux.extension &&
    extensionArchive !== join(artifacts, plan.linux.extension)
  ) {
    throw new Error(`Expected ${plan.linux.extension} in the artifact directory`)
  }
  const pending = mkdtempSync(join(artifacts, '.plugin-pack-'))
  try {
    const scratch = mkdtempSync('/tmp/grimoire-plugin-pack-')
    try {
      const env = packageEnvironment(scratch)
      requirePinnedPnpm(scratch, env)
      const inputs = unpack(artifacts, extensionArchive, scratch, identity, env, plan)
      const outputs = []
      for (const [name, registries] of plan.targets) {
        const from = join(scratch, name)
        const { manifest, bundled, source } = stagePlugin(name, from, inputs, identity)
        for (const [index, registry] of registries.entries()) {
          const target = pluginTarget(name, registry)
          writePluginTarget(from, source, manifest, target, index === 0)
          const output = join(pending, target.file)
          execFileSync('pnpm', ['pack', '--out', output], { cwd: from, env, stdio: 'inherit' })
          const files = execFileSync('tar', ['-tzf', output], { env, encoding: 'utf8' })
          const paths = new Set(files.trimEnd().split('\n'))
          if (!paths.has('package/README.md'))
            throw new Error(`${target.file} is missing README.md`)
          for (const dep of bundled) {
            if (!paths.has(`package/node_modules/${dep}/${PACKAGE_JSON}`)) {
              throw new Error(`${name} is missing bundled ${dep}`)
            }
          }
          outputs.push(target.file)
        }
      }
      for (const file of outputs) {
        renameSync(join(pending, file), join(artifacts, file))
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  } finally {
    rmSync(pending, { recursive: true, force: true })
  }
  if (selection) {
    for (const file of [plan.linux.pluginInput, plan.linux.extension, plan.windows.kernelInput]) {
      if (file) rmSync(join(artifacts, file))
    }
  }
}

const [directory, extensionArchive, extra] = process.argv.slice(2)
if (!directory || !extensionArchive || extra !== undefined || process.platform !== 'linux') {
  throw new Error(
    'Usage (Linux): node scripts/portable/pack.mjs <artifact directory> <OMP build archive>',
  )
}
pack(resolve(directory), resolve(extensionArchive))
