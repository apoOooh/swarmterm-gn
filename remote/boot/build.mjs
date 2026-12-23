import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const gateway = createRequire(new URL('../gateway/package.json', import.meta.url))
const test = process.argv.includes('--test-runtime')
await build({
  entryPoints: [resolve(here, test ? 'runtime.mjs' : 'main.mjs')],
  outfile: resolve(here, 'dist', test ? 'runtime.mjs' : 'swarmterm-boot.mjs'),
  platform: 'node', target: 'node24', bundle: true, format: 'esm',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  alias: { ws: gateway.resolve('ws') },
  // ws optional native addons are not required in the boot bundle.
  define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
})
