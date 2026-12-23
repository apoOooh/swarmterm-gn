// Windows net.Socket does not expose GetNamedPipeServerProcessId. Verify
// the actual connected handle before forwarding even the hello token.
// Arguments travel via the environment, never interpolated into script.
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const bridge = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -Name PipePeer -Namespace Swarm -MemberDefinition '
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint pid);'
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $env:SW_PIPE, 'InOut', 'Asynchronous', 'Identification')
try {
  $pipe.Connect(3000)
  [uint32]$server = 0
  if (![Swarm.PipePeer]::GetNamedPipeServerProcessId($pipe.SafePipeHandle,[ref]$server) -or $server -ne [uint32]$env:SW_PID) { exit 1 }
  $proc = Get-Process -Id $server -ErrorAction Stop
  if ($proc.Path -ne $env:SW_EXE) { exit 1 }
  $inputStream = [Console]::OpenStandardInput()
  $outputStream = [Console]::OpenStandardOutput()
  $up = $inputStream.CopyToAsync($pipe)
  $down = $pipe.CopyToAsync($outputStream)
  [void][Threading.Tasks.Task]::WaitAny($up,$down)
} finally { $pipe.Dispose() }
`

export function connectPipe({ pipe, pid }, exe) {
  return spawn(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', bridge], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, SW_PIPE: pipe.slice(9), SW_PID: String(pid), SW_EXE: exe },
    })
}
