import { createContext, useRef, useState, type ReactNode } from 'react'
import type { Response } from '../../src/remote/protocol'

type Outcome = 'confirmed' | 'unknown' | 'unsent'

type Resume = {
  pending: boolean
  run: (send: () => Promise<Response>, here: boolean) => Promise<Outcome>
}

export const ResumeContext = createContext<Resume | null>(null)

// Back can unmount both Recent and Session before the PC replies.
export function ResumeProvider({ children }: { children: ReactNode }) {
  const active = useRef(false)
  const [notice, show] = useState('')
  async function run(send: () => Promise<Response>, here: boolean): Promise<Outcome> {
    if (active.current) return 'unknown'
    active.current = true
    show('Resuming session on PC…')
    const reply = await send().catch(() => undefined)
    active.current = false
    if (reply?.delivery === 'unsent') {
      show('Resume request was not sent to the PC.')
      return 'unsent'
    }
    if (!reply || reply.error || reply.delivery === 'unknown') {
      show('Resume unconfirmed. Check open sessions on the PC before trying again.')
      return 'unknown'
    }
    show(here ? 'Restarting this pane with the selected session.' : 'Session resumed on PC.')
    return 'confirmed'
  }
  return (
    <ResumeContext.Provider value={{ pending: active.current, run }}>
      {notice && <div role="status" className="resume-status">
        <span>{notice}{active.current && <small>You can go back while you wait.</small>}</span>
        {!active.current && <button aria-label="Dismiss resume notice" onClick={() => show('')}>×</button>}
      </div>}
      {children}
    </ResumeContext.Provider>
  )
}
