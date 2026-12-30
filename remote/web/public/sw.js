// No fetch handler or page cache. Each notification kind has a separate scope.
const kind = new URL(self.registration.scope).pathname.split('/')[2]
const texts = {
  admin: ['Admin request', 'An agent asks for administrator access. Open SwarmTerm Remote to answer.'],
  waiting: ['Agent needs input', 'Open SwarmTerm Remote to answer.'],
}
const [title, body] = texts[kind] ?? ['SwarmTerm Remote', 'Open SwarmTerm Remote.']

self.addEventListener('install', () => self.skipWaiting())
const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function destination(data) {
  if (kind === 'waiting' && valid(data?.pc) && valid(data?.notice)) return { pc: data.pc, notice: data.notice }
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
    const chat = destination(payload)
    const wait = valid(payload?.pc) && valid(payload.wait) && (kind === 'waiting' || kind === 'admin')
    const data = wait ? { ...chat, pc: payload.pc, wait: payload.wait } : chat
    const source = chat && await label(chat).catch(() => undefined)
    await self.registration.showNotification(title, {
      body: source || (chat ? 'PC · ' + chat.pc.slice(0, 8) + ' · Tap to open chat' : body),
      tag: wait ? kind + ':' + data.pc + ':' + data.wait : chat?.notice ?? kind,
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
function ready(page, pc) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel()
    function done(value) {
      clearTimeout(timer)
      port1.close()
      resolve(value)
    }
    const timer = setTimeout(() => done(false), 1200)
    port1.onmessage = event => done(event.data === 'matching' ? 2 : event.data === 'ready' ? 1 : 0)
    page.postMessage({ checkInput: pc }, [port2])
  })
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const apps = pages.filter(client => new URL(client.url).pathname === '/')
    const data = destination(event.notification.data)
    const input = data ? '#input=' + data.pc + '.' + data.notice : ''
    // Prefer a tab already connected to this PC. Another tab would need
    // to take over its session and might hold unrelated unsent work.
    const scores = await Promise.all(apps.map(page => data ? ready(page, data.pc).catch(() => 0) : 1))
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
