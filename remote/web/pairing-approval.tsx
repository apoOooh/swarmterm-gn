import { MonitorSmartphone } from 'lucide-react'
import { InstallFirst } from './install-card'
import './pairing-approval.css'

export function PairingApproval({ code, cancel }: { code: string; cancel: () => void }) {
  return (
    <article className="pc-approval">
      <div className="enrollment">
        <MonitorSmartphone size={30} aria-hidden="true" />
        <h1>Approve on your PC</h1>
        <div className="pairing-code" role="status" aria-atomic="true">
          Pairing code <strong>{code}</strong>
        </div>
        <p>
          Compare this code with the one in SwarmTerm on your PC.
          Choose <strong>Approve matching code</strong> only if they match.
        </p>
        <InstallFirst />
        <button onClick={cancel}>Cancel pairing</button>
      </div>
    </article>
  )
}
