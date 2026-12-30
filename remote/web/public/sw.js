// Shows notifications and nothing else: no fetch handler, no cache, no data.
// Registered once per kind under a scope of its own, `/notify/<kind>/`, which
// contains no page. A push has no content. The scope alone picks the text.
const kind = new URL(self.registration.scope).pathname.split('/')[2]
const texts = {
  admin: ['Admin request', 'An agent asks for administrator access. Open SwarmTerm Remote to answer.'],
  waiting: ['Agent waiting', 'An agent is waiting for your answer.'],
}
const [title, body] = texts[kind] ?? ['SwarmTerm Remote', 'Open SwarmTerm Remote.']

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('push', (event) => {
  event.waitUntil(self.registration.showNotification(title, {
    body, tag: kind, renotify: kind === 'admin', icon: '/icon-192.png', badge: '/badge-96.png',
  }))
})
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const page = pages.find((client) => new URL(client.url).pathname === '/')
    if (page) await page.focus()
    else await self.clients.openWindow('/')
  })())
})
