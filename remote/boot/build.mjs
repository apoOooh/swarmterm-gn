import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises'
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

// Standard's background worker needs Node even on a PC with only native
// agent executables. Stage the official Windows binary at build time only.
// Update the version, win-x64/node.exe digest from SHASUMS256.txt and
// upstream LICENSE together. Never package whichever node is on PATH.
if (!test && process.platform === 'win32') {
  const release = 'v24.20.0'
  const digest = '5c976096e04e5c2c1f091938926234cc9fbebfe9787ddd149351b3b0ecc707b5'
  const dir = resolve(here, 'dist/boot-runtime')
  const target = resolve(dir, 'node.exe')
  const verified = bytes => createHash('sha256').update(bytes).digest('hex') === digest
  await mkdir(dir, { recursive: true })
  if (!verified(await readFile(target).catch(() => Buffer.alloc(0)))) {
    let bytes = await readFile(process.execPath)
    if (!verified(bytes)) {
      const response = await fetch('https://nodejs.org/dist/' + release + '/win-x64/node.exe', {
        signal: AbortSignal.timeout(120000),
      })
      if (!response.ok) throw new Error('Node.js download failed: ' + response.status)
      bytes = Buffer.from(await response.arrayBuffer())
      if (!verified(bytes)) throw new Error('Unexpected Windows Node.js runtime digest')
    }
    await writeFile(target, bytes)
  }
  await copyFile(resolve(here, '../../third-party-licenses/Node.js-' + release + '.txt'), resolve(dir, 'LICENSE.txt'))
}
