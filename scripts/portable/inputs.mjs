import { candidate } from '../ci/candidate.mjs'
import products from '../ci/products.json' with { type: 'json' }
import { readSelection } from '../ci/selection.mjs'

const [controllerProduct, nodeProduct] = products.archives
const [grimoire] = products.plugins

function artifact(name, platform) {
  return `${name}-${platform}.${products.platforms[platform]}`
}

function archives(platform, selection) {
  const selected = (name) => {
    const file = artifact(name, platform)
    return !selection || selection.archives.includes(file) ? file : undefined
  }
  return { controller: selected(controllerProduct), node: selected(nodeProduct) }
}

export function portableInputs(selection) {
  const targets = new Map()
  for (const id of [...products.plugins, products.extension]) {
    const registries = []
    if (!selection || selection.packages.includes(id)) registries.push('github')
    if (!selection || selection.npmjs.includes(id)) registries.push('npmjs')
    if (registries.length) targets.set(id, registries)
  }

  const dsh = products.plugins.filter((id) => targets.has(id))
  const linux = archives('linux-x64', selection)
  const windows = archives('windows-x64', selection)
  const needsGrimoire = targets.has(grimoire)
  linux.kernel = Boolean(linux.controller || needsGrimoire)
  if (dsh.length && !linux.controller)
    linux.pluginInput = artifact('dsh-plugins-build', 'linux-x64')
  if (targets.has(products.extension))
    linux.extension = artifact(`${products.extension}-build`, 'linux-x64')
  if (needsGrimoire && !windows.controller)
    windows.kernelInput = artifact(`${grimoire}-build`, 'windows-x64')
  return { targets, dsh, linux, windows }
}

if (import.meta.main) {
  const { dsh, linux, windows } = portableInputs(readSelection())
  switch (process.argv[2]) {
    case 'linux': {
      const { controller, node, pluginInput, extension, kernel } = linux
      if (!controller && !node && !pluginInput && !extension) break
      const identity = candidate()
      const build = controller ? products.plugins : dsh
      console.log(
        identity.node,
        identity.epoch,
        controller ?? '-',
        node ?? '-',
        pluginInput ?? '-',
        extension ?? '-',
        Number(kernel),
        extension ? products.extension : '-',
        ...build,
      )
      break
    }
    case 'windows':
      console.log(
        JSON.stringify({ ...windows, plugins: windows.controller ? products.plugins : [] }),
      )
      break
    default:
      throw new Error('Usage: inputs.mjs <linux|windows>')
  }
}
