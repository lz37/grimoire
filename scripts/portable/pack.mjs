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

import { packageEnvironment, pluginTarget, readJson, requirePinnedPnpm } from './plugin-package.mjs'
import { plugins, root, runtimePackages } from './workspace.mjs'

const PACKAGE_JSON = 'package.json'
const NOTICES = 'THIRD_PARTY_NOTICES.md'
const NATIVE_LICENSES = ['licenses/rust', 'licenses/Zig.txt', 'licenses/LLVM-libunwind.txt']
const KERNEL = 'lib/kernel/familiar-kernel'
const GRIMOIRE = 'dsh-grimoire'

function regularFile(path) {
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`)
  return path
}

function unpack(artifacts, scratch, identity, env) {
  const linux = join(scratch, 'linux')
  mkdirSync(linux)
  const paths = ['./build.json', `./${NOTICES}`, ...NATIVE_LICENSES.map((path) => `./${path}`)]
  for (const [name, manifest] of runtimePackages) {
    const dir = `./node_modules/${name}`
    for (const item of [PACKAGE_JSON, ...manifest.files]) paths.push(`${dir}/${item}`)
  }
  const [controller] = products.archives
  const tar = join(artifacts, `${controller}-linux-x64.${products.platforms['linux-x64']}`)
  execFileSync('tar', ['-xzf', tar, '-C', linux, '--no-same-owner', '--', ...paths], { env })
  deepStrictEqual(
    readJson(regularFile(join(linux, 'build.json'))),
    identity,
    'Wrong Linux controller candidate',
  )

  const zip = join(artifacts, `${controller}-windows-x64.${products.platforms['windows-x64']}`)
  const member = `node_modules/${GRIMOIRE}/${KERNEL}.exe`
  const windows = join(scratch, 'windows')
  mkdirSync(windows)
  execFileSync('unzip', ['-q', zip, 'build.json', NOTICES, member, '-d', windows], { env })
  deepStrictEqual(
    readJson(regularFile(join(windows, 'build.json'))),
    identity,
    'Wrong Windows controller candidate',
  )
  return { linux, windows, windowsKernel: join(windows, member) }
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

function rebind(file, original, replacement, source = file) {
  const parts = readFileSync(source, 'utf8').split(original)
  if (parts.length !== 2) throw new Error(`Expected one package reference in ${file}`)
  writeFileSync(file, parts.join(replacement))
}

function mergeDependency(target, name, specifier) {
  if (Object.hasOwn(target, name) && target[name] !== specifier) {
    throw new Error(`Conflicting bundled dependency ranges for ${name}`)
  }
  target[name] = specifier
}

function stagePlugin(name, from, inputs, identity) {
  const modules = join(inputs.linux, 'node_modules')
  const bundled = new Set()
  const dependencies = Object.create(null)
  const peerDependencies = Object.create(null)

  function stage(packageName, dest) {
    const src = join(modules, packageName)
    const { files } = runtimePackages.get(packageName)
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
      if (plugins.includes(dep)) throw new Error(`Plugin ${name} requires separate plugin ${dep}`)
      if (runtimePackages.has(dep)) {
        if (!bundled.has(dep)) {
          bundled.add(dep)
          const vendored = join(from, 'node_modules', dep)
          writeJson(join(vendored, PACKAGE_JSON), stage(dep, vendored))
        }
      } else if (dep === '@deepseek-ai/dsh' || dep.startsWith('@deepseek-ai/dsh-')) {
        mergeDependency(peerDependencies, dep, specifier)
      } else {
        mergeDependency(dependencies, dep, specifier)
      }
    }
    return manifest
  }

  const manifest = stage(name, from)
  if (manifest.version !== identity.version || manifest.engines.dsh !== identity.dsh) {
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
    if (!/^[0-9~^<>=*]/u.test(specifier)) throw new Error(`Non-registry dependency: ${dep}`)
  }
  const directBundles = Object.keys(manifest.dependencies ?? {}).filter((dep) => bundled.has(dep))
  for (const dep of directBundles) dependencies[dep] = manifest.dependencies[dep]
  manifest.dependencies = dependencies
  manifest.peerDependencies = peerDependencies
  if (directBundles.length > 0) manifest.bundleDependencies = directBundles
  const declared = runtimePackages.get(name)
  deepStrictEqual(manifest.dsh, declared.dsh, `Wrong dsh metadata in staged ${name}`)
  deepStrictEqual(manifest.exports, declared.exports, `Wrong exports in staged ${name}`)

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
    mkdirSync(join(from, 'licenses'))
    copyPayload(inputs.linux, from, NATIVE_LICENSES)
    copyFileSync(
      join(import.meta.dirname, 'licenses/hindsight.txt'),
      join(from, 'licenses/hindsight.txt'),
    )
    manifest.files = [...manifest.files, NOTICES, windowsNotices, 'licenses']
  }
  copyFileSync(join(root, 'LICENSE'), join(from, 'LICENSE'))
  stageReadme(name, from, identity)
  return { manifest, bundled }
}

function writePluginTarget(name, from, inputs, manifest, target, fresh) {
  const modules = join(inputs.linux, 'node_modules')
  const source = join(modules, name)
  const declared = runtimePackages.get(name)
  const patch = declared.dsh.bundle.patch
  rebind(join(from, patch), `name: ${name}\n`, `name: '${target.name}'\n`, join(source, patch))
  if (name === GRIMOIRE) {
    const client = declared.exports['./client']
    rebind(join(from, client), `id: "${name}"`, `id: "${target.name}"`, join(source, client))
    const preset = 'lib/host/preset.js'
    rebind(
      join(from, preset),
      /["']dsh-grimoire\/mode["']/u,
      `"${target.name}/mode"`,
      join(source, preset),
    )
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

function pack(artifacts) {
  const identity = candidate()
  const pending = mkdtempSync(join(artifacts, '.plugin-pack-'))
  try {
    const scratch = mkdtempSync('/tmp/grimoire-plugin-pack-')
    try {
      const env = packageEnvironment(scratch)
      requirePinnedPnpm(scratch, env)
      const inputs = unpack(artifacts, scratch, identity, env)
      const outputs = []
      for (const name of plugins) {
        const from = join(scratch, name)
        const { manifest, bundled } = stagePlugin(name, from, inputs, identity)
        for (const [index, registry] of ['github', 'npmjs'].entries()) {
          const target = pluginTarget(name, registry)
          writePluginTarget(name, from, inputs, manifest, target, index === 0)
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
}

const [directory, extra] = process.argv.slice(2)
if (!directory || extra !== undefined || process.platform !== 'linux') {
  throw new Error('Usage (Linux): node scripts/portable/pack.mjs <artifact directory>')
}
pack(resolve(directory))
