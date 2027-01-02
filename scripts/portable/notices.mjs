import { execFileSync } from 'node:child_process'
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '../..')
const platforms = {
  linux: { target: 'x86_64-unknown-linux-gnu', suffix: '', label: 'Linux x64' },
  win32: { target: 'x86_64-pc-windows-msvc', suffix: '.exe', label: 'Windows x64' },
}
const wasm = 'wasm32-unknown-unknown'
const cargoEnv = { ...process.env, RUSTUP_AUTO_INSTALL: '0' }
const licenseName = /^(?:licen[cs]es?|copying|unlicense)(?:$|[-_. ])/iu
const noticeName = /^(?:notice|copyright)s?(?:$|[-_. ])/iu

// These crate archives omit the license from their upstream workspace. Keep the
// exceptions version-specific so a lock update cannot silently reuse them.
const publisherLicenses = new Map(
  [
    [
      ['base64-simd@0.8.0', 'vsimd@0.8.0'],
      'nugine-simd',
      'Nugine/simd/blob/d74c030d9dc4f3cae02146d1f497ff62726ef09a/LICENSE',
    ],
    [
      ['ts-rs@12.0.1'],
      'ts-rs',
      'Aleph-Alpha/ts-rs/blob/7182ad8289596097235406b715fa04506443b4ad/LICENSE',
    ],
    [
      ['swc_sourcemap@10.0.5'],
      'swc-sourcemap',
      'swc-project/swc-sourcemap/blob/8e6963c4e880190b1c680634bda3c565d1522daf/LICENSE',
    ],
    [
      [
        'better_scoped_tls@2.0.0',
        'swc_atoms@11.0.0',
        'swc_common@28.0.0',
        'swc_config@7.0.0',
        'swc_ecma_ast@31.0.1',
        'swc_ecma_codegen@34.0.2',
        'swc_ecma_hooks@3.0.0',
        'swc_ecma_parser@48.1.1',
        'swc_ecma_transforms_base@52.0.5',
        'swc_ecma_transforms_react@59.0.0',
        'swc_ecma_transforms_typescript@59.0.0',
        'swc_ecma_utils@37.1.2',
        'swc_ecma_visit@31.0.0',
        'swc_ts_fast_strip@62.0.0',
        'swc_visit@3.0.0',
      ],
      'swc',
      'swc-project/swc/blob/f4cab32dd2697506c071f69c385986ac481e931b/LICENSE',
    ],
    [
      ['bytes-str@0.2.9'],
      'ddbase',
      'dudykr/ddbase/blob/19f6487518dbebbc198346bfb979313ef457199e/LICENSE',
    ],
    [
      ['par-core@2.1.0'],
      'ddbase',
      'dudykr/ddbase/blob/d38f3237feeefca6033666858bc0b5737faab378/LICENSE',
    ],
  ].flatMap(([keys, file, source]) => keys.map((key) => [key, { file, source }])),
)

const tag = ({ name, version }) => `${name}@${version}`
const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)

class LicenseMaterialError extends Error {}

function cargoJson(command, args, { offline = true } = {}) {
  return JSON.parse(
    execFileSync('cargo', [command, '--locked', ...(offline ? ['--offline'] : []), ...args], {
      cwd: root,
      env: cargoEnv,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  )
}

function metadata(args = []) {
  // Full workspace metadata resolves other feature sets and can require sources
  // that neither product built. Only ask about manifests of the linked units.
  return cargoJson('metadata', ['--no-deps', '--format-version', '1', ...args])
}

function unitGraph(command, target, args, options) {
  const graph = cargoJson(
    command,
    ['--release', '--target', target, '-Z', 'unstable-options', '--unit-graph', ...args],
    options,
  )
  if (graph.version !== 1) throw new Error('Unsupported Cargo unit graph version')
  return graph
}

function collectLinked(graph, rootId, target, packages) {
  const { roots, units } = graph
  const index = roots.find((i) => units[i].pkg_id === rootId)
  if (index === undefined) throw new Error(`No release unit for ${target} build root`)
  const stack = [index]
  const seen = new Set()
  while (stack.length) {
    const i = stack.pop()
    if (seen.has(i)) continue
    seen.add(i)
    const unit = units[i]
    // Host proc macros and build scripts are not shipped; C libraries that a
    // linked crate builds are covered by that crate's additional notices.
    if (unit.platform !== target || unit.mode !== 'build') continue
    packages.set(unit.pkg_id, unit)
    for (const dependency of unit.dependencies) stack.push(dependency.index)
  }
}

function requireArtifact(stage, ...parts) {
  if (!statSync(join(stage, ...parts), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Stage is missing ${parts.join('/')}`)
  }
}

async function collectControllerWasm(workspace, units, stage, options) {
  const { runtimePackages } = await import('./workspace.mjs')
  const libraries = new Map()
  for (const pkg of workspace) {
    for (const target of pkg.targets) {
      if (target.kind.includes('lib')) libraries.set(target.name, pkg)
    }
  }
  for (const [name, manifest] of runtimePackages) {
    const asset = manifest.exports?.['./wasm'] ?? manifest.imports?.['#wasm']
    const filename = asset && basename(asset).replace(/\.js$/u, '_bg.wasm')
    if (stage) {
      const dir = join(stage, 'node_modules', name, 'lib', 'wasm')
      if (filename) requireArtifact(dir, filename)
      if (filename || statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        const unexpected = readdirSync(dir).find(
          (file) => /\.wasm$/iu.test(file) && file !== filename,
        )
        if (unexpected) throw new Error(`Untracked staged WASM module: ${name}/${unexpected}`)
      }
    }
    if (!filename) continue
    const pkg = libraries.get(basename(filename, '_bg.wasm'))
    if (!pkg) throw new Error(`No workspace crate owns ${name}'s ${filename}`)
    const graph = unitGraph(
      'rustc',
      wasm,
      ['-p', pkg.name, '--lib', '--crate-type', 'cdylib'],
      options,
    )
    collectLinked(graph, pkg.id, wasm, units)
  }
}

function manifestPath(unit) {
  const id = unit.pkg_id
  const separator = id.lastIndexOf('#')
  if (id.startsWith('path+file:')) {
    return join(fileURLToPath(id.slice(5, separator)), 'Cargo.toml')
  }
  // The graph locates the unpacked crate in either Cargo's cache or Nix's vendor directory.
  const crate = id.slice(separator + 1)
  if (id.startsWith('registry+') && crate.includes('@')) {
    const directory = crate.replace('@', '-')
    let parent = dirname(unit.target.src_path)
    while (dirname(parent) !== parent) {
      if (basename(parent) === directory) return join(parent, 'Cargo.toml')
      parent = dirname(parent)
    }
  }
  throw new Error(`Cannot locate the local manifest for ${crate}`)
}

function normalize(text) {
  return text.replaceAll('\r\n', '\n').trimEnd()
}

function checkedLicenseText(input, label) {
  const text = normalize(input)
  if (!text || text.includes('\0') || text.includes('\uFFFD')) {
    throw new LicenseMaterialError(`${label} is not UTF-8 license text`)
  }
  return text
}

function licenseText(file) {
  return checkedLicenseText(readFileSync(file, 'utf8'), basename(file))
}

function publisherText(file) {
  return licenseText(join(import.meta.dirname, 'licenses', `${file}.txt`))
}

function sourceNotice(file, pattern) {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(8192)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    const text = pattern.exec(buffer.toString('utf8', 0, bytes))?.[1]
    if (!text) throw new LicenseMaterialError(`Missing embedded attribution in ${basename(file)}`)
    return normalize(text)
  } finally {
    closeSync(fd)
  }
}

function legalMaterial(pkg, byTag) {
  const dir = dirname(pkg.manifest_path)
  const files = new Map()
  const unicodeData = pkg.license?.includes('AND Unicode-3.0')
  let hasLicense = false
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile()) continue
    const isLicense = licenseName.test(file.name)
    if (isLicense || noticeName.test(file.name)) files.set(file.name, file.name)
    hasLicense ||= isLicense && (!unicodeData || file.name !== 'LICENSE-UNICODE')
  }
  if (pkg.license_file) {
    const declared = relative(realpathSync(dir), realpathSync(resolve(dir, pkg.license_file)))
    if (isAbsolute(declared) || declared === '..' || declared.startsWith(`..${sep}`)) {
      throw new LicenseMaterialError('Declared license-file is outside the crate')
    }
    hasLicense = true
    files.set(declared, basename(declared))
  }

  const texts = []
  if (!hasLicense) {
    const publisher = publisherLicenses.get(tag(pkg))
    if (publisher) {
      texts.push([
        `[Publisher license](https://github.com/${publisher.source})`,
        publisherText(publisher.file),
      ])
    } else if (tag(pkg) === 'rquickjs-core@0.15.0' || tag(pkg) === 'rquickjs-sys@0.15.0') {
      // Both bindings crates are from the same upstream revision as rquickjs.
      const bindings = byTag.get('rquickjs@0.15.0')
      if (!bindings) throw new LicenseMaterialError('Missing rquickjs workspace MIT license')
      texts.push([
        'rquickjs workspace MIT',
        licenseText(join(dirname(bindings.manifest_path), 'LICENSE')),
      ])
    } else {
      throw new LicenseMaterialError(
        `No local license text for ${pkg.license ?? 'undeclared license'}`,
      )
    }
  }

  // Only read audited embedded notices. A recursive copy would also ship
  // notices for tests and for rquickjs-sys's unrelated WASI sysroot.
  if (unicodeData) files.set('LICENSE-UNICODE', 'Unicode data license')
  if (pkg.name === 'rquickjs-sys') {
    files.set('quickjs/LICENSE', 'QuickJS-NG MIT')
    texts.push([
      'QuickJS-NG Unicode data',
      sourceNotice(
        join(dir, 'quickjs', 'libunicode-table.h'),
        /\/\*\s*(UNICODE LICENSE V3[\s\S]*?)\*\//u,
      ),
    ])
  }
  if (pkg.name === 'ring') {
    files.set('LICENSE-BoringSSL', 'BoringSSL')
    files.set('LICENSE-other-bits', 'ring ISC')
    files.set('third_party/fiat/LICENSE', 'fiat-crypto')
    files.set('src/polyfill/once_cell/LICENSE-APACHE', 'once_cell Apache-2.0')
    files.set('src/polyfill/once_cell/LICENSE-MIT', 'once_cell MIT')
  }
  if (pkg.name === 'regex-syntax') {
    files.set('src/unicode_tables/LICENSE-UNICODE', 'Unicode data license')
  }
  if (pkg.name === 'image') {
    texts.push([
      'Independent JPEG Group',
      sourceNotice(
        join(dir, 'src', 'codecs', 'jpeg', 'transform.rs'),
        /^\/\*\s*(fdct is a Rust translation[\s\S]*?)\*\//u,
      ),
    ])
  }
  if (tag(pkg) === 'hstr@5.1.1') {
    texts.push([
      '[WTF-8 MIT](https://github.com/SimonSapin/rust-wtf8/blob/1f782eb460d979e97ec6057131599c3f09bedcda/LICENSE)',
      publisherText('rust-wtf8'),
    ])
  }
  if (tag(pkg) === 'swc_common@28.0.0') {
    texts.push([
      'Code adapted from the Rust project (Apache-2.0 option)',
      [2012, '2012-2014', '2012-2015', 2016, 2017, 2018]
        .map((years) => `Copyright ${years} The Rust Project Developers.`)
        .join('\n'),
    ])
  }
  if (tag(pkg) === 'ts-rs@12.0.1') {
    texts.push([
      'Code adapted from the Rust project (MIT option)',
      sourceNotice(join(dir, 'src', 'export', 'path.rs'), /^\/\/ (Copyright .+)$/mu),
    ])
  }
  for (const [file, label] of [...files].sort(byName)) {
    texts.push([label, licenseText(join(dir, file))])
  }
  return texts
}

function linkedMetadata(units, members) {
  const packages = new Map()
  for (const unit of units.values()) {
    if (members.has(unit.pkg_id)) continue
    const manifest = manifestPath(unit)
    const pkg = metadata(['--manifest-path', manifest]).packages.find(
      (p) => resolve(p.manifest_path) === manifest,
    )
    if (!pkg) throw new Error(`Cargo returned no metadata for ${basename(dirname(manifest))}`)
    packages.set(unit.pkg_id, pkg)
  }
  return packages
}

function collectMaterials(units, members) {
  const packages = linkedMetadata(units, new Set(members))
  const byTag = new Map([...packages.values()].map((pkg) => [tag(pkg), pkg]))
  const material = new Map()
  const missing = []
  for (const [id, pkg] of packages) {
    try {
      material.set(id, legalMaterial(pkg, byTag))
    } catch (error) {
      if (error.code === 'ENOENT') missing.push(`${tag(pkg)}: Missing ${basename(error.path)}`)
      else if (error instanceof LicenseMaterialError) missing.push(`${tag(pkg)}: ${error.message}`)
      else throw error
    }
  }
  if (missing.length) {
    missing.sort()
    throw new Error(`Incomplete Rust license material:\n${missing.join('\n')}`)
  }
  return { packages, material }
}

function commonNotices() {
  return normalize(readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8'))
}

function nodeCommonNotices(input) {
  // Only the controller ships the Arcanist LSP preset dataset.
  return input
    .split(/(?=^## )/mu)
    .filter((section) => !section.startsWith('## oh-my-pi LSP preset data\n'))
    .join('')
    .trimEnd()
}

function render(input, units, { packages, material }, description, runtime) {
  const texts = new Map()
  const linked = []
  for (const id of units.keys()) {
    const pkg = packages.get(id)
    if (pkg) linked.push({ key: tag(pkg), pkg, id })
  }
  const lines = [input, '', ...runtime, '## Linked Rust dependencies', '', description, '']
  linked.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  for (const { key, pkg, id } of linked) {
    const references = []
    for (const [source, text] of material.get(id)) {
      if (!texts.has(text)) texts.set(text, texts.size + 1)
      const number = texts.get(text)
      references.push(`${source} ([text ${number}](#license-text-${number}))`)
    }
    lines.push(`- \`${key}\`${pkg.license ? ` (${pkg.license})` : ''}: ${references.join('; ')}`)
  }
  lines.push('', '## License texts', '')
  for (const [text, number] of texts) {
    lines.push(`### License text ${number}`, '', text.replace(/^/gmu, '    '), '')
  }
  return lines.join('\n')
}

function toolchainNotices(stages, { includeZig = false } = {}) {
  if (stages.length) {
    const sysroot = execFileSync('rustc', ['--print', 'sysroot'], {
      cwd: root,
      env: cargoEnv,
      encoding: 'utf8',
    }).trim()
    const rustDocs = join(sysroot, 'share', 'doc', 'rust')
    const rustNotice = 'COPYRIGHT-library.html'
    const rustLicenses = join(rustDocs, 'licenses')
    for (const stage of stages) {
      const rust = join(stage, 'licenses', 'rust')
      // Create product directories instead of importing the Nix store's read-only modes.
      const licenseDir = join(rust, 'licenses')
      mkdirSync(licenseDir, { recursive: true })
      copyFileSync(join(rustDocs, rustNotice), join(rust, rustNotice))
      for (const name of readdirSync(rustLicenses)) {
        copyFileSync(join(rustLicenses, name), join(licenseDir, name))
      }
    }
  }
  const lines = [
    '## Native toolchain components',
    '',
    '- [Rust standard library and bundled components](licenses/rust/COPYRIGHT-library.html)',
  ]
  if (includeZig) {
    const zigLib = process.env.GRIMOIRE_BUILD_ZIG_LIB_DIR
    if (!zigLib || !isAbsolute(zigLib)) throw new Error('Expected a pinned Zig library directory')
    const unwind = licenseText(join(zigLib, 'libunwind', 'LICENSE.TXT'))
    const zig = publisherText('zig')
    for (const stage of stages) {
      writeFileSync(join(stage, 'licenses/Zig.txt'), `${zig}\n`, { flag: 'wx' })
      writeFileSync(join(stage, 'licenses/LLVM-libunwind.txt'), `${unwind}\n`, { flag: 'wx' })
    }
    lines.push(
      '- [Zig compiler runtime (MIT)](licenses/Zig.txt)',
      '- [LLVM libunwind](licenses/LLVM-libunwind.txt)',
    )
  }
  return [...lines, '']
}

function writeNotices(stage, notices) {
  copyFileSync(join(root, 'LICENSE'), join(stage, 'LICENSE'))
  writeFileSync(join(stage, 'THIRD_PARTY_NOTICES.md'), notices)
}

export async function writeImageNotices(stage, { target, controller }) {
  const { workspace_members: members, packages: workspace } = metadata()
  const native = unitGraph('build', target, [
    '--package',
    'familiar-kernel',
    '--bin',
    'familiar-kernel',
  ])
  const units = new Map()
  collectLinked(native, workspace.find((pkg) => pkg.name === 'familiar-kernel').id, target, units)
  if (controller) await collectControllerWasm(workspace, units)

  const material = collectMaterials(units, members)
  const input = controller ? commonNotices() : '# Third-party notices'
  const description = controller
    ? 'Familiar kernel and controller WebAssembly modules.'
    : 'Familiar kernel.'
  const runtime = toolchainNotices([stage])
  writeNotices(stage, render(input, units, material, description, runtime))
}

function stagedPackage(stage, name, version) {
  const dir = join(stage, 'node_modules', name)
  if (!statSync(dir, { throwIfNoEntry: false })) return undefined
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  if (manifest.name !== name || manifest.version !== version) {
    throw new LicenseMaterialError(`Review redistribution terms for ${tag(manifest)}`)
  }
  return dir
}

async function dependencyNotices(controller) {
  const { vipsNotices } = await import('./native-notices.mjs')
  const windows = process.platform === 'win32'
  const notices = vipsNotices(controller)
  const client = stagedPackage(controller, '@vectorize-io/hindsight-client', '1.4.1')
  if (client) {
    // The published package lacks the MIT text from vectorize-io/hindsight@7dcd90ed76fe.
    copyFileSync(join(import.meta.dirname, 'licenses/hindsight.txt'), join(client, 'LICENSE'))
    notices.push('- [Hindsight client](node_modules/@vectorize-io/hindsight-client/LICENSE)')
  }
  const libreOffice = stagedPackage(
    controller,
    windows
      ? '@deepseek-ai/libreoffice-kit-win32-x64'
      : '@deepseek-ai/libreoffice-kit-linux-x64-glibc',
    '0.2.4',
  )
  if (libreOffice) {
    for (const file of [
      windows ? 'licenses/LibreOffice-MPL-2.0.txt' : 'program/LICENSE',
      'program/NOTICE',
      'licenses/LibreOffice-third-party.html',
      'sources/core-source.json',
    ]) {
      requireArtifact(libreOffice, file)
    }
    notices.push(
      '- LibreOffice Kit native engine: see the license and source recipes in its installed package,',
      '  including `program/NOTICE`, `licenses/` and `sources/`.',
    )
  }
  return notices
}

async function main(args) {
  if (args.length < 2 || args.length > 3) {
    throw new Error(
      'Usage: node scripts/portable/notices.mjs <node stage|-> <controller stage|-> [plugin stage]',
    )
  }
  const [node, controller, plugin] = args.map((dir) =>
    dir === '-' ? undefined : realpathSync(dir),
  )
  const kernelStage = controller ?? plugin
  if ((!node && !kernelStage) || (controller && plugin) || (node && node === kernelStage)) {
    throw new Error('Expected distinct staging directories for the selected products')
  }
  const platform = platforms[process.platform]
  if (!platform || process.arch !== 'x64') {
    throw new Error(`Unsupported portable notice platform: ${process.platform}-${process.arch}`)
  }
  const { target, suffix, label } = platform
  const roots = []
  if (node) {
    requireArtifact(node, `weaved${suffix}`)
    roots.push('-p', 'weaved')
  }
  if (kernelStage) {
    requireArtifact(
      kernelStage,
      'node_modules',
      'dsh-grimoire',
      'lib',
      'kernel',
      `familiar-kernel${suffix}`,
    )
    roots.push('-p', 'familiar-kernel')
  }
  if (controller) requireArtifact(controller, 'LICENSE.node')

  const { workspace_members: members, packages: workspace } = metadata()
  const native = unitGraph('build', target, roots)
  const nodeUnits = new Map()
  const controllerUnits = new Map()
  if (node) collectLinked(native, workspace.find((p) => p.name === 'weaved').id, target, nodeUnits)
  const windowsKernelOnly = plugin && process.platform === 'win32'
  if (kernelStage) {
    collectLinked(
      native,
      workspace.find((p) => p.name === 'familiar-kernel').id,
      target,
      controllerUnits,
    )
    // The package ships the Linux producer's WASM. Resolve its notices here
    // without compiling any WASM or TypeScript for the Windows private ZIP.
    await collectControllerWasm(
      workspace,
      controllerUnits,
      windowsKernelOnly ? undefined : kernelStage,
      {
        offline: !windowsKernelOnly,
      },
    )
  }

  const material = collectMaterials(new Map([...nodeUnits, ...controllerUnits]), members)
  const input = commonNotices()
  const nativeNotices = toolchainNotices(
    [node, controller, windowsKernelOnly ? undefined : plugin].filter(Boolean),
    {
      includeZig: process.platform === 'linux',
    },
  )
  if (node) {
    writeNotices(
      node,
      render(
        nodeCommonNotices(input),
        nodeUnits,
        material,
        `weaved${suffix} (${label}).`,
        nativeNotices,
      ),
    )
  }
  if (kernelStage) {
    const runtime = controller
      ? [
          ...nativeNotices,
          '## Bundled Node.js and npm components',
          '',
          '- [Node.js license and attribution](LICENSE.node)',
          '- dsh and its dependencies retain their original license files in `node_modules/`.',
          '- ModifyMemory includes the Snap font; see',
          '  [its upstream notices](node_modules/dsh-modify-memory/THIRD_PARTY_NOTICES.md).',
          ...(await dependencyNotices(controller)),
          '',
        ]
      : nativeNotices
    const notice = render(
      input,
      controllerUnits,
      material,
      `Familiar kernel (${label}) and controller WebAssembly modules.`,
      runtime,
    )
    if (controller) writeNotices(controller, notice)
    else writeFileSync(join(kernelStage, 'THIRD_PARTY_NOTICES.md'), notice)
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
