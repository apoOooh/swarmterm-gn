// tauri dev runs the desktop binary. Build the Windows console executable
// before Vite is ready so even the first pane can stage a matching runner.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.platform === 'win32') {
  const root = new URL('../src-tauri/', import.meta.url)
  const edition = process.argv[2]
  const env = { ...process.env }
  if (edition) {
    const file = { isolated: 'tauri.dev-instance.conf.json', corp: 'tauri.corp.conf.json' }[edition]
    if (typeof file !== 'string') throw new Error('Unsupported desktop overlay')
    // The overlay selected by beforeDevCommand also works without an
    // inherited TAURI_CONFIG. Keep custom identifier overrides when present.
    const { identifier } = JSON.parse(readFileSync(new URL(file, root), 'utf8'))
    const override = JSON.parse(env.TAURI_CONFIG || '{}')
    env.TAURI_CONFIG = JSON.stringify({ identifier, ...override })
  }
  execFileSync('cargo', ['build', '--locked', '--manifest-path', join('task-runner', 'Cargo.toml'),
    '--bin', 'swarmterm-task'], { cwd: root, env, stdio: 'inherit' })
}
