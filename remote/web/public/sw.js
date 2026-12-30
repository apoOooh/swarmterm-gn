// No fetch handler or page cache. Each notification kind has a separate scope.
const kind = new URL(self.registration.scope).pathname.split('/')[2]
const texts = {
  admin: ['Admin request', 'An agent asks for administrator access. Open SwarmTerm Remote to answer.'],
  waiting: ['Agent needs input', 'Open SwarmTerm Remote to answer.'],
  account: ['Account update', 'Open SwarmTerm Remote for details.'],
}
// Only render known descriptions. Never display raw provider or gateway text.
const titles = {
  waiting: {
    question: 'Agent has a question', permission: 'Permission requested', plan: 'Plan approval requested',
    transfer: 'Account transfer confirmation needed', continue: 'Continue after limit?',
  },
  account: {
    fiveWarn: 'Five-hour usage warning', weekWarn: 'Weekly usage warning',
    fiveLimit: 'Five-hour limit reached', weekLimit: 'Weekly limit reached',
    fiveReset: 'Five-hour limit reset', weekReset: 'Weekly limit reset',
    last: 'One usable account left', noTarget: 'No eligible alternative account',
    exhausted: 'Account pool exhausted', available: 'An account is available again',
    switched: 'Account switched', failed: 'Account switch failed', unverified: 'Account switch unverified',
    continueFailed: 'Continuation failed after switching', paused: 'Waiting for an account',
    resumed: 'Work resumed', resumeFailed: 'Automatic resume failed', login: 'Sign-in required',
    billing: 'Billing or subscription issue', stale: 'Usage data unavailable', fresh: 'Usage data restored',
  },
}
const [title, body] = texts[kind] ?? ['SwarmTerm Remote', 'Open SwarmTerm Remote.']

self.addEventListener('install', () => self.skipWaiting())
const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function destination(data) {
  if (!valid(data?.pc)) return
  if ((kind === 'waiting' || kind === 'account') && valid(data.notice)) return { pc: data.pc, notice: data.notice }
  if (kind === 'account' && valid(data.account)) return { pc: data.pc, account: data.account }
}

function label({ pc, notice }) {
  return new Promise(resolve => {
    const db = indexedDB.open('remote-labels', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('labels')
    db.onerror = db.onblocked = () => resolve()
    db.onsuccess = () => {
      const conn = db.result
      const row = conn.transaction('labels').objectStore('labels').get(pc)
      row.onsuccess = () => resolve(row.result?.[notice])
      row.onerror = () => resolve()
      conn.close()
    }
    setTimeout(resolve, 800)
  })
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload
    try { payload = event.data?.json() } catch { /* Legacy push. */ }
    const target = destination(payload)
    const wait = valid(payload?.pc) && valid(payload.wait) && ['waiting', 'admin', 'account'].includes(kind)
    const window = kind === 'account' && valid(payload?.account) && /^(five|week)(Warn|Limit|Reset)$/.exec(payload.event)?.[1]
    const quota = wait && window ? { window, account: payload.account } : undefined
    const data = wait ? { ...target, pc: payload.pc, wait: payload.wait, ...quota } : target
    const name = kind === 'account'
      ? target && valid(payload.account) && { pc: 'account.' + target.pc, notice: payload.account }
      : target
    const source = name && await label(name).catch(() => undefined)
    const detail = titles[kind]?.[payload?.event]
    const warning = kind === 'account' && ['fiveWarn', 'weekWarn'].includes(payload?.event) &&
      Number.isInteger(payload.to) && payload.to > 0 && payload.to <= 100
    const summary = target && 'PC · ' + target.pc.slice(0, 8) + (target.notice ? ' · Tap to open chat' : ' · Tap for details')
    await self.registration.showNotification(typeof detail === 'string' ? detail : title, {
      body: (warning ? payload.to + '% used · ' : '') + (source || summary || body),
      tag: quota ? 'account:' + data.pc + ':' + quota.account + ':' + quota.window :
        wait ? kind + ':' + data.pc + ':' + data.wait : target?.notice ?? kind,
      data, renotify: kind === 'admin' || !!data,
      icon: '/icon-192.png', badge: '/badge-96.png',
    })
    // Every push is visible. An open page can check this PC after display,
    // even if the answer arrived before the notification did.
    if (wait) {
      const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => [])
      for (const page of pages) if (new URL(page.url).pathname === '/') {
        try { page.postMessage({ checkWaits: data.pc }) } catch { /* Closed tab. */ }
      }
    }
  })())
})
// A client can exist before its app has mounted, or still run a version
// without notification routing. Don't silently drop a click into that tab.
function ready(page, pc, account, admin) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel()
    function done(value) {
      clearTimeout(timer)
      port1.close()
      resolve(value)
    }
    const timer = setTimeout(() => done(false), 1200)
    port1.onmessage = event => done(event.data === 'matching' ? 2 : event.data === 'ready' ? 1 : 0)
    // Older tabs know only the chat route. Never lose an account tap there.
    page.postMessage(admin ? { checkAdmin: pc } : account ? { checkAccount: pc } : { checkInput: pc }, [port2])
  })
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const apps = pages.filter(client => new URL(client.url).pathname === '/')
    const request = event.notification.data
    const admin = kind === 'admin' && valid(request?.pc) && valid(request?.wait)
    const data = admin ? { pc: request.pc } : destination(request)
    const input = admin ? '#admin=' + data.pc + ':' + request.wait :
      data?.notice ? '#input=' + data.pc + '.' + data.notice :
      data?.account ? '#account=' + data.pc + ':' + data.account : ''
    // Prefer a tab already connected to this PC. Another tab would need
    // to take over its session and might hold unrelated unsent work.
    const scores = await Promise.all(apps.map(page => data ? ready(page, data.pc, data.account, admin).catch(() => 0) : 1))
    const page = apps[scores.indexOf(2) >= 0 ? scores.indexOf(2) : scores.indexOf(1)]
    if (page) {
      try {
        await page.focus()
        if (input) page.postMessage({ input })
        return
      } catch { /* The page closed during the tap. */ }
    }
    await self.clients.openWindow('/' + input)
  })())
})
