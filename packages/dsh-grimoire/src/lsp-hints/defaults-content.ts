import defaults from './defaults.json' with { type: 'json' }

import type { LspPresetTable } from '#dsh-grimoire/lsp-hints/presets'

/**
 * Every bundled preset, keyed by entry name.
 *
 * The bundled LSP preset table, inlined into the plugin at build time.
 *
 * `./defaults.json` is OMP's preset table, kept as readable JSON beside this
 * module so the data can be reviewed and diffed without a compiler. esbuild's JSON
 * loader inlines it (see `scripts/build.ts`), so the emitted plugin reads no file
 * from disk and the JSON never depends on the deployment's working directory.
 *
 * It is example knowledge for Arcanist only: weaved never reads this data, and no
 * workspace configuration is ever merged with it.
 */
export const LSP_DEFAULTS: LspPresetTable = defaults
