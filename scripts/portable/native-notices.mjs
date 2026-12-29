import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const vipsVersion = '8.18.7'
const bundles = [
  {
    name: '@img/sharp-libvips-linux-x64',
    version: '1.3.4',
    libraries: [`libvips-cpp.so.${vipsVersion}`],
    rustNotice: 'rust-stdlib-linux.html.txt',
  },
  {
    name: '@img/sharp-win32-x64',
    version: '0.35.5',
    libraries: ['libvips-42.dll', `libvips-cpp-${vipsVersion}.dll`],
    rustNotice: 'rust-stdlib-windows.html.txt',
  },
]
const materials = join(import.meta.dirname, 'licenses', 'libvips')
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

export function vipsNotices(controller) {
  const modules = join(controller, 'node_modules')
  const installed = bundles.filter(({ name }) =>
    statSync(join(modules, name), { throwIfNoEntry: false })?.isDirectory(),
  )
  if (installed.length !== 1) throw new Error('Expected exactly one supported Sharp libvips bundle')
  const [{ name, version, libraries, rustNotice }] = installed
  const dir = join(modules, name)
  const pkg = readJson(join(dir, 'package.json'))
  if (pkg.name !== name || pkg.version !== version) {
    throw new Error(
      `Review libvips notices for ${pkg.name}@${pkg.version}; expected ${name}@${version}`,
    )
  }

  const versions = readJson(join(dir, 'versions.json'))
  const pinned = Object.entries(readJson(join(materials, 'versions.json')))
  if (
    Object.keys(versions).length !== pinned.length ||
    pinned.some(([component, expected]) => versions[component] !== expected)
  ) {
    throw new Error(
      `Review bundled component notices for ${name}@${version}: versions.json changed`,
    )
  }
  for (const file of libraries) {
    if (!statSync(join(dir, 'lib', file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing ${name}/lib/${file}`)
    }
  }

  const destination = join(controller, 'licenses', 'libvips')
  mkdirSync(destination, { recursive: true })
  for (const file of [
    'GPL-3.0.txt',
    'LGPL-2.1.txt',
    'LGPL-3.0.txt',
    'components.txt',
    'librsvg.txt',
    'rust-licenses.txt',
    'SOURCE.md',
  ]) {
    copyFileSync(join(materials, file), join(destination, file))
  }
  copyFileSync(join(materials, rustNotice), join(destination, 'rust-stdlib.html'))

  return [
    `- Sharp includes libvips ${vipsVersion} in \`${name}@${version}\`. Libvips and its LGPL`,
    '  components are distributed under the [LGPL-3.0 or later](licenses/libvips/LGPL-3.0.txt);',
    '  see also the [GPL-3.0](licenses/libvips/GPL-3.0.txt) and the',
    '  [component copyright and license notices](licenses/libvips/components.txt).',
    '  See [corresponding source, build instructions and library replacement](licenses/libvips/SOURCE.md).',
    '  Grimoire does not restrict modifying these libraries or reverse engineering to debug',
    '  changes to them. This software is based in part on the work of the Independent JPEG Group',
    '  and the FreeType Team.',
  ]
}
