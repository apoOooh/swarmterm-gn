import type { Response } from '../../src/remote/protocol'
import { Usage } from './accounts'
import { useDialog } from './dialog'

export function AlertAccount({row, close}: {
  row?: NonNullable<Response['alertAccounts']>[number]; close: () => void
}) {
  const ref = useDialog(undefined, 'h2', '.rs-open')
  return <dialog className="remote-dialog rs-dialog" ref={ref} aria-label="Account usage" onCancel={close}>
    <div className="rs-content">
      <h2 tabIndex={-1}>Account usage</h2>
      {row ? <div className="rs-card">
        <h3>{row.agent === 'codex' ? 'Codex' : 'Claude Code'} · <bdi>{row.name}</bdi></h3>
        <Usage usage={row.usage} />
      </div> : <p role="status">This account is no longer available or the PC is disconnected.</p>}
      <button onClick={close}>Close</button>
    </div>
  </dialog>
}
