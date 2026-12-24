import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const app = createRequire(new URL('../../package.json', import.meta.url))
const { version } = JSON.parse(readFileSync(resolve(here, '../../package.json'), 'utf8'))
const test = process.argv.includes('--test-runtime')
await build({
  entryPoints: [resolve(here, test ? 'runtime.mjs' : 'main.mjs')],
  outfile: resolve(here, 'dist', test ? 'runtime.mjs' : 'swarmterm-boot.mjs'),
  platform: 'node', target: 'node24', bundle: true, format: 'esm',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  // Always the app's locked copy, whether or not the gateway's packages are installed.
  alias: { ws: app.resolve('ws') },
  // ws optional native addons are not required in the boot bundle.
  define: { BOOT_VERSION: JSON.stringify(version), 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
})
