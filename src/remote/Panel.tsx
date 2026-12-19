import { QRCodeSVG } from 'qrcode.react'
import { Button } from '@/components/ui/button'
import { useRemote, enable, login, copyLogin, pair, confirmPhone, revoke, disable, disconnect, resume } from './desktop'

export function RemotePanel() {
  const { enabled, paused, paired, code, signInNotice, checkingRegistration, status, qr, connected, pending, savingPair, verification } = useRemote()
  return (
    <section className="space-y-5">
      <h2 className="text-xl font-semibold">Remote control</h2>
      <p>
        Read conversations and control agents from swarmterm.rudelbruder.de. A paired phone can run actions as
        your Windows user, even while the PC is locked or SwarmTerm is in the tray.
      </p>
      <strong role="status">{connected ? 'Phone connected' : savingPair ? 'Saving phone pairing…' : status}</strong>
      <div className="flex flex-wrap gap-3">
        {!enabled && status === 'Off' && <Button onClick={enable}>Enable remote control</Button>}
        {code && <Button onClick={login}>Sign in to Rudelbruder · {code}</Button>}
        {code && <Button variant="outline" onClick={copyLogin}>Copy sign-in link</Button>}
        {paused && <Button onClick={resume}>Resume remote control</Button>}
        {enabled && !paused && !code && !checkingRegistration && !paired && !savingPair && !qr && <Button onClick={pair}>Pair a phone</Button>}
        {connected && <Button onClick={disconnect}>Disconnect</Button>}
        {paired && <Button onClick={revoke}>Revoke phone</Button>}
        {enabled && (
          <Button variant="outline" onClick={disable}>
            Turn off and forget credentials
          </Button>
        )}
      </div>
      {code && (
        <p>
          To use another browser, paste the private link into its address bar. It expires three minutes
          after you enable remote control. Do not share it.
        </p>
      )}
      <p role="status" aria-atomic="true" className="empty:sr-only">{signInNotice}</p>
      {qr && (
        <>
          <p>Scan on your phone within two minutes. Keep this code private.</p>
          <QRCodeSVG value={qr} size={230} marginSize={4} />
        </>
      )}
      {pending && (
        <div className="flex gap-3">
          <Button onClick={confirmPhone}>Approve matching code · {verification}</Button>
          <Button onClick={revoke}>Reject</Button>
        </div>
      )}
    </section>
  )
}

export function RemoteIndicator() {
  const { pending, connected } = useRemote()
  if (!pending && !connected) return null
  return (
    <button
      className="fixed bottom-2 right-3 z-[100] rounded bg-orange-700 px-3 py-1 text-sm text-white"
      onClick={disconnect}
    >
      {pending ? 'Phone pairing requested · Disconnect' : 'Remote control active · Disconnect'}
    </button>
  )
}
