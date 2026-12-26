// Test helper: the staged copy of the host under test, as the supervisor makes it.
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function stageHost(dataDir) {
  const dir = join(dataDir, 'host', '0.0.0-fixture-boot')
  await mkdir(dir, { recursive: true })
  await copyFile(process.env.SW_TEST_HOST, join(dir, 'swarmterm-host.exe'))
  return dir
}

/** Only our dedicated test host, identified by its exact staged path. */
export async function stopHost(dir) {
  const body = await readFile(join(dir, 'host-endpoint.json'), 'utf8').catch(() => undefined)
  if (!body) return
  const { pid } = JSON.parse(body)
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error('Invalid fixture')
  execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-Command',
    '$p=Get-Process -Id $env:FIXTURE_PID -ErrorAction SilentlyContinue; if ($p -and $p.Path -eq $env:FIXTURE_EXE) { $p.Kill(); $p.WaitForExit() }'],
  { windowsHide: true, env: { ...process.env, FIXTURE_PID: String(pid), FIXTURE_EXE: join(dir, 'swarmterm-host.exe') } })
}
