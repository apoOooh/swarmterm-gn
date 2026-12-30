import { useRef } from 'react'
import { appleBrowser, homeScreenApp } from './display'
import { dismissHint, install, useHint, useInstall } from './install'
import { ReloadButton } from './reload'
import { useUpdate } from './update'

/** Settings. Says how to install the page, and reloads a window that has no control for it. */
export function InstallCard() {
  const state = useInstall()
  const update = useUpdate() !== 'none'
  const progress = useRef<HTMLDivElement>(null)
  return (
    <div className="rs-card rs-install">
      <h3>App</h3>
      {state === 'app' && <p>Installed.{!update && ' Reload to get the latest version.'}</p>}
      {state === 'app' && /Android/i.test(navigator.userAgent) && (
        <p>Links opening in the browser? In Android Settings, open <b>Apps → SwarmTerm → Open by default</b>
          {' '}and enable <b>Open supported links</b> if available.</p>
      )}
      {state === 'app' && homeScreenApp() && (
        <p>Links from other apps can open in the browser. For pairing, copy the link and use <b>Paste pairing link</b> in the app.</p>
      )}
      {/* Always there, so screen readers announce what appears in it. */}
      <div role="status" ref={progress} tabIndex={-1}>
        {state === 'added' ? 'Installed. Open SwarmTerm from the Home Screen and close this tab.'
          : state === 'adding' && 'Your device is adding SwarmTerm. Open it from the Home Screen when its icon appears, and close this tab.'}
      </div>
      {state === 'prompt' && <>
        <p>Open SwarmTerm from the Home Screen, in a window of its own.</p>
        <button onClick={() => {
          void install()
          // The button is gone after one use.
          progress.current?.focus()
        }}>Install app</button>
      </>}
      {state === 'apple' && <>
        <ol>
          <li>In Safari, tap <b>Share</b>, then <b>Add to Home Screen</b>.</li>
          <li>Keep <b>Open as Web App</b> on and tap <b>Add</b>.</li>
          <li>Open SwarmTerm from the Home Screen, sign in and pair there.</li>
        </ol>
        <p>
          The app does not share Safari’s pairing, and a PC accepts one phone. If you already paired here,
          choose <b>Revoke phone</b> and then <b>Pair a phone</b> on the PC.
        </p>
      </>}
      {state === 'menu' && <>
        <p>To install SwarmTerm on Android, open the browser’s menu:</p>
        <ul>
          <li>Chrome: <b>Install and create shortcut</b>, then <b>Install</b>, or <b>Add to Home screen</b>.</li>
          <li>Samsung Internet: <b>Add to Home screen</b>. The wording depends on the version.</li>
        </ul>
      </>}
      {update && <p>An update is ready.</p>}
      {(update || state === 'app') && <ReloadButton label="Reload app" />}
    </div>
  )
}

/** Once, after the first pairing in this browser. */
export function InstallHint() {
  const state = useInstall()
  const shown = useHint() && !['app', 'added', 'adding'].includes(state)
  return (
    <div role="status" className="update-status">
      {shown && <div className="update-notice">
        <span>SwarmTerm can be an app on this device. See Settings → App.</span>
        <button aria-label="Dismiss install hint" onClick={dismissHint}>×</button>
      </div>}
    </div>
  )
}

/** Before a pairing that the Home Screen app could not use. */
export function InstallFirst() {
  if (!appleBrowser()) return null
  return <p>Want the app on this iPhone or iPad? Install it before you pair. See Settings → App.</p>
}
