import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

const VOICE_BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle'
// Every member of this list is reachable only from the opt-in voice-input
// bundle. Keep TTS/read-aloud packages: they serve a separate feature.
const VOICE_PACKAGES = [
  VOICE_BUNDLE,
  '@deepseek-ai/dsh-experimental-api-speech-to-text',
  '@deepseek-ai/dsh-experimental-client-ui-voice-input',
  '@deepseek-ai/dsh-experimental-speech-to-text',
  '@deepseek-ai/dsh-experimental-speech-to-text-sensevoice',
  '@deepseek-ai/dsh-speech-to-text-deepseek',
]
const VOICE_ENCODED = VOICE_PACKAGES.map(
  (name) => `@deepseek-ai+${name.slice('@deepseek-ai/'.length)}@`,
)
const PTY_HELPERS = {
  'linux-x64': ['pty.node'],
  'win32-x64': [
    'conpty.node',
    'conpty_console_list.node',
    'conpty/conpty.dll',
    'conpty/OpenConsole.exe',
  ],
}

function replace(file, content) {
  rmSync(file)
  writeFileSync(file, content)
}

function visitFiles(dir, visit) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    visit(path, entry)
    if (entry.isDirectory() && !entry.isSymbolicLink()) visitFiles(path, visit)
  }
}

function pruneNodePty(modules) {
  const packageDir = join(modules, 'node-pty')
  if (!existsSync(packageDir)) return
  const runtime = `${process.platform}-${process.arch}`
  const helpers = PTY_HELPERS[runtime]
  if (!helpers) throw new Error(`Unsupported node-pty runtime platform: ${runtime}`)
  const prebuilds = join(packageDir, 'prebuilds')
  for (const entry of readdirSync(prebuilds)) {
    if (entry !== runtime) rmSync(join(prebuilds, entry), { recursive: true, force: true })
  }
  rmSync(join(packageDir, 'third_party'), { recursive: true, force: true })
  if (!existsSync(join(packageDir, 'LICENSE'))) throw new Error('Missing node-pty LICENSE')
  const expected = new Set(helpers.map((helper) => `prebuilds/${runtime}/${helper}`))
  visitFiles(packageDir, (path, entry) => {
    if (!entry.isFile()) return
    if (entry.name.endsWith('.pdb')) rmSync(path)
    else if (/\.(?:exe|dll|node)$/iu.test(entry.name) || entry.name === 'spawn-helper') {
      const file = relative(packageDir, path).replaceAll('\\', '/')
      if (!expected.delete(file)) throw new Error(`Unexpected node-pty runtime file: ${file}`)
    }
  })
  if (expected.size)
    throw new Error(`Missing node-pty runtime helpers: ${[...expected].join(', ')}`)
}

function pruneVoiceTree(modules) {
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const scopedVoice =
        basename(dir) === '@deepseek-ai' && VOICE_PACKAGES.includes(`@deepseek-ai/${entry.name}`)
      const encodedVoice = VOICE_ENCODED.some((prefix) => entry.name.startsWith(prefix))
      if (
        scopedVoice ||
        encodedVoice ||
        (entry.name.startsWith('sherpa-onnx') && !entry.isFile())
      ) {
        rmSync(path, { recursive: true, force: true })
        continue
      }
      if (/sherpa/iu.test(entry.name)) {
        throw new Error(`Unaccounted Sherpa runtime remains: ${path}`)
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(path)
    }
  }
  visit(modules)
}

// Remove active dependency edges to the dropped voice closure. devDependencies
// describe publisher builds and are not part of the installed runtime.
function pruneVoiceManifests(modules) {
  const scope = join(modules, '@deepseek-ai')
  if (!existsSync(scope)) return
  for (const entry of readdirSync(scope)) {
    const file = join(scope, entry, 'package.json')
    if (!existsSync(file)) continue
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    let changed = false
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of VOICE_PACKAGES) {
        if (manifest[field] && Object.hasOwn(manifest[field], name)) {
          delete manifest[field][name]
          changed = true
        }
      }
    }
    if (changed) replace(file, JSON.stringify(manifest, null, 2) + '\n')
  }
}

// Keep the plugin manager's optional-bundle catalog consistent so it does not
// advertise a bundle whose package was removed.
function pruneOfficialBundles(modules) {
  const file = join(modules, '@deepseek-ai', 'dsh-official-bundles', 'lib', 'index.js')
  if (!existsSync(file)) return
  const entry = `\t"${VOICE_BUNDLE}",\n`
  const source = readFileSync(file, 'utf8')
  if (source.split(entry).length - 1 !== 3) {
    throw new Error(`Unexpected dsh optional bundle catalog for ${VOICE_BUNDLE}`)
  }
  replace(file, source.replaceAll(entry, ''))
}

export function pruneRuntime(modules) {
  const root = resolve(modules)
  pruneNodePty(root)
  pruneVoiceTree(root)
  pruneVoiceManifests(root)
  pruneOfficialBundles(root)
}
