import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { usePolicyStore } from '@/store/policy-store'
import { adminEnable, adminProbe, adminServerAdd, adminServerRemove } from '@/tauri/admin'
import { refreshAdmin, useAdmin } from './admin'

const empty = { label: '', user: '', host: '', port: '22' }
const names = { label: 'Name for agents', user: 'User', host: 'Host', port: 'Port' }
type Field = keyof typeof empty

/** The only place where servers are added. Rust checks every value again. */
export function AdminServers() {
  const admin = useAdmin(s => s.admin)
  const blocked = usePolicyStore(s => s.policy.disableRemoteControl)
  const [form, edit] = useState(empty)
  const [probe, setProbe] = useState<{ fingerprint: string; plink: string }>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  useEffect(() => { void refreshAdmin() }, [])

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    fail('')
    try {
      await action()
    } catch (reason) {
      fail(typeof reason === 'string' ? reason : 'This did not work. Try again.')
    } finally {
      setBusy(false)
      void refreshAdmin()
    }
  }
  const read = () => run(async () => {
    const port = Number(form.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw 'Check the user, host and port.'
    setProbe(await adminProbe(form.user, form.host, port))
  })
  const add = () => run(async () => {
    const { fingerprint } = probe!
    await adminServerAdd(form.label, fingerprint)
    setProbe(undefined)
    edit(empty)
  })
  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-semibold">Admin requests</h3>
        <span role="status" className="rounded-full bg-muted px-3 py-1 text-xs font-medium">
          {!admin ? 'Status unavailable' : !admin.loaded ? 'Saved servers unavailable · retrying' : admin.enabled ? 'On' : 'Off'}
        </span>
      </div>
      {blocked ? <p>Remote control is disabled by administrator policy.</p> : <>
        <p className="text-muted-foreground">
          Off by default. An agent can ask for root on a Linux server listed here. You answer each request with the
          sudo password on your paired phone or on this PC. While a session is open, every agent and program that can
          sign in to that server as this user can run commands as root. Needs PuTTY with your key in Pageant.
        </p>
        <Button variant="outline" disabled={busy || !admin} onClick={() => void run(() => adminEnable(!admin?.enabled))}>
          {admin?.enabled ? 'Turn off admin requests' : 'Turn on admin requests'}
        </Button>
        {!!admin?.servers.length && <ul className="space-y-2">
          {admin.servers.map(s => (
            <li key={s.label} className="flex flex-wrap items-center gap-3">
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <strong>{s.label}</strong> · {s.target}
                <small className="block text-muted-foreground">{s.fingerprint}<br />{s.plink}</small>
              </span>
              <Button variant="outline" disabled={busy} aria-label={'Remove ' + s.label}
                onClick={() => void run(() => adminServerRemove(s.label))}>Remove</Button>
            </li>
          ))}
        </ul>}
        <fieldset className="space-y-2" disabled={busy || !admin}>
          <legend className="font-medium">Add a server</legend>
          <div className="grid grid-cols-2 gap-2">
            {(Object.keys(empty) as Field[]).map(name => (
              <label key={name}>{names[name]}
                <input className="mt-1 block w-full rounded border bg-background p-2" value={form[name]}
                  autoComplete="off" spellCheck={false} inputMode={name === 'port' ? 'numeric' : undefined}
                  onChange={e => { setProbe(undefined); edit({ ...form, [name]: e.target.value }) }} />
              </label>
            ))}
          </div>
          {probe ? <>
            <p>The server at {form.host} showed this host key:<br /><code className="[overflow-wrap:anywhere]">{probe.fingerprint}</code></p>
            <p>Compare it on the server itself: <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> (or the
              matching key type). Only add the server if both are the same. Otherwise someone could receive your password.</p>
            <p className="text-muted-foreground">Uses {probe.plink}</p>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setProbe(undefined)}>Cancel</Button>
              <Button onClick={() => void add()}>The keys match, add server</Button>
            </div>
          </> : <Button variant="outline" disabled={!form.label || !form.user || !form.host}
            onClick={() => void read()}>{busy ? 'Working…' : 'Read host key'}</Button>}
        </fieldset>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </>}
    </div>
  )
}
