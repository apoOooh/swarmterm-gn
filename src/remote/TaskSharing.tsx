import { useState } from 'react'
import { changeTaskAccess, useRemote } from './desktop'
import { grants, type TaskAccess } from './task-access'

export function TaskSharing() {
  const { taskAccess, savingTasks } = useRemote()
  const [failed, setFailed] = useState(false)
  const keys = Object.keys(grants) as (keyof TaskAccess)[]
  const none = Object.fromEntries(keys.map((k) => [k, false])) as TaskAccess
  const save = (next: TaskAccess) => {
    setFailed(false)
    void changeTaskAccess(next).catch(() => setFailed(true))
  }
  return (
    <details>
      <summary>Tasks on the paired device</summary>
      <p>
        These permissions apply across all workspaces. Commands and output can contain secrets. Stopping work can
        discard progress. Scheduling and stopping together let this device change history retention and delete older tasks.
      </p>
      <fieldset disabled={savingTasks}>
        {keys.map((k) => (
          <label key={k} style={{ display: 'block', padding: 4 }}>
            <input
              type="checkbox"
              checked={!!taskAccess?.[k]}
              onChange={(e) => save({ ...none, ...taskAccess, [k]: e.target.checked })}
            />{' '}
            {grants[k]}
          </label>
        ))}
        <button type="button" onClick={() => save(none)}>
          Return to anonymous monitoring
        </button>
      </fieldset>
      {failed && <p role="alert">Could not save task permissions. Check pairing and retry.</p>}
    </details>
  )
}
