import { Link2, Smartphone } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { Button } from '@/components/ui/button'
import { isWindowsPlatform } from '@/lib/platform'
import { useEdition } from '@/store/policy-store'
import { TaskSharing } from './TaskSharing'
import { BootSettings } from './BootSettings'
import { AdminServers } from './AdminServers'
import {
  useRemote, enable, login, copyLogin, pair, confirmPhone, revoke, disable, disconnect, resume, setupQr, pairQr,
} from './desktop'

function ScanPhone({ code }: { code: string }) {
  const value = code ? setupQr() : pairQr()
  if (!value) return null
  const title = code ? 'Sign in on your phone' : 'Pair your phone'
  return (
    <div className="flex flex-wrap items-center gap-5 rounded-xl border border-border bg-card p-4">
      <QRCodeSVG
        value={value}
        title={title}
        size={230}
        level="M"
        marginSize={4}
        bgColor="#ffffff"
        fgColor="#000000"
        className="h-auto max-w-full rounded-lg"
      />
      <div className="min-w-48 flex-1 space-y-3">
        <h3 className="flex items-center gap-2 font-semibold">
          <Smartphone className="size-4" aria-hidden />{title}
        </h3>
        <ol className="list-decimal space-y-2 pl-5 text-sm">
          <li>Scan this QR code and sign in to Rudelbruder.</li>
          {code && (
            <li>
              Check that the phone shows <strong className="font-mono tracking-wider">{code}</strong>.
              Then tap <strong>Register this PC</strong>.
            </li>
          )}
          <li>Compare the pairing code on both screens and approve it here on your PC.</li>
        </ol>
        <p className="text-xs text-muted-foreground">
          This private QR code expires in {code ? 'three' : 'two'} minutes. Do not share it.
        </p>
      </div>
    </div>
  )
}

export function RemotePanel() {
  const edition = useEdition()
  const {
    enabled, removalFailed, paused, paired, code, signInNotice, checkingRegistration, status,
    pairingMode, connected, pending, savingPair, verification,
  } = useRemote()
  const canPair = enabled && !paused && !code && !checkingRegistration && !paired && !savingPair && !pending
  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-semibold">Remote control</h2>
        <strong role="status" className="rounded-full bg-muted px-3 py-1 text-xs font-medium">
          {connected ? 'Phone connected' : savingPair ? 'Saving phone pairing…' : status}
        </strong>
      </div>
      <p className="text-sm text-muted-foreground">
        Read conversations and control agents from swarmterm.rudelbruder.de. A paired phone can run actions as
        your Windows user, even while the PC is locked or SwarmTerm is in the tray.
      </p>
      {(code || (canPair && pairingMode === 'pair')) && <ScanPhone code={code} />}
      {code && (
        <div className="space-y-2">
          <h3 className="flex items-center gap-2 text-sm font-medium">
            <Link2 className="size-4" aria-hidden />Or register in a browser on this PC
          </h3>
          <p className="text-sm text-muted-foreground">
            To use another browser, paste the private link into a new tab within three minutes.
            After registration, choose Pair a phone.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={login}>Sign in to Rudelbruder · {code}</Button>
            <Button variant="outline" onClick={copyLogin}>Copy sign-in link</Button>
          </div>
        </div>
      )}
      <p role="status" aria-atomic="true" className="empty:sr-only">{signInNotice}</p>
      {canPair && pairingMode === 'setup' && (
        <p className="text-sm">
          Keep the sign-in page open on your phone until the pairing code appears.
          If you registered on this PC, choose <strong>Pair a phone</strong> for a new QR code.
        </p>
      )}
      {pending && (
        <div className="space-y-3 rounded-xl border border-border bg-card p-5">
          <h3 className="font-semibold">Does this code match your phone?</h3>
          <p aria-live="polite" className="whitespace-pre font-mono text-3xl font-semibold tracking-widest">
            {verification}
          </p>
          <p className="text-sm text-muted-foreground">
            Pairing enables task titles, chat links, captured logs, shared commands, scheduling and stopping tasks.
            You can change these permissions under Tasks on the paired device.
            Reject the request if the codes differ or you did not scan a QR code.
          </p>
          <div className="flex flex-wrap gap-3">
            <Button onClick={() => confirmPhone(verification)}>Approve matching code · {verification}</Button>
            <Button variant="outline" onClick={revoke}>Reject</Button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        {removalFailed && <Button onClick={disable}>Retry credential removal</Button>}
        {!enabled && status === 'Off' && <Button onClick={enable}>Enable remote control</Button>}
        {paused && <Button onClick={resume}>Resume remote control</Button>}
        {canPair && pairingMode !== 'pair' && <Button onClick={pair}>Pair a phone</Button>}
        {canPair && pairingMode && <Button variant="outline" onClick={revoke}>Cancel pairing</Button>}
        {connected && <Button onClick={disconnect}>Disconnect</Button>}
        {paired && <Button onClick={revoke}>Revoke phone</Button>}
        {enabled && (
          <Button variant="outline" onClick={disable}>
            Turn off and forget credentials
          </Button>
        )}
      </div>
      {enabled && paired && !savingPair && isWindowsPlatform() && <TaskSharing />}
      {edition === 'standard' && isWindowsPlatform() && (
        <BootSettings paired={enabled && paired && !savingPair} />
      )}
      {edition === 'standard' && isWindowsPlatform() && <AdminServers />}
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
