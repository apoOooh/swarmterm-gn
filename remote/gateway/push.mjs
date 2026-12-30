import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

// Each kind has a service worker scope and so a push subscription of its own.
// Legacy subscriptions still receive empty notifications.
import { encrypt } from 'web-push'
export const KINDS = ['admin', 'waiting']
// Seconds a push service keeps a message for a phone that is off. An admin
// request expires on the PC after five minutes.
const TTL = { admin: 300, waiting: 3600 }
// Rows per PC. Ten browsers with both kinds.
export const PUSH_LIMIT = 20
const SEND_MS = 10000
// Per PC and kind: a few at once, then one a minute.
const BURST = 5
const REFILL_MS = 60000

const HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']
const SUFFIXES = ['.push.apple.com', '.notify.windows.com']

/** The gateway only ever contacts push services of the known browsers. */
export function validEndpoint(value) {
  if (typeof value !== 'string' || value.length > 1024) return false
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return url.href === value && url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash &&
    (HOSTS.includes(url.hostname) || SUFFIXES.some(suffix => url.hostname.endsWith(suffix)))
}

/** Made once. A damaged file is an error, since a new key would silently
 * invalidate every subscription. */
export function vapidKey(filename) {
  if (!filename) return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  let pem
  try {
    pem = readFileSync(filename, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    // A crash while writing must not leave half a key under the final name.
    const partial = filename + '.new'
    rmSync(partial, { force: true })
    writeFileSync(partial, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
    renameSync(partial, filename)
    return privateKey
  }
  const key = createPrivateKey(pem)
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw Error('Unexpected key type')
  return key
}

/** Tokens for a few events at once, then one per interval. */
export function limiter(burst = BURST, refill = REFILL_MS) {
  const used = new Map()
  return (id) => {
    const now = Date.now()
    // `full` is when the bucket would be full again.
    for (const [key, full] of used) if (full <= now) used.delete(key)
    const full = Math.max(used.get(id) ?? now, now) + refill
    if (full - now > burst * refill) return false
    used.set(id, full)
    return true
  }
}

const encode = (value) => Buffer.from(value).toString('base64url')

/** Returns how to remove a PC's subscriptions. Works without a usable key, so
 * that a revoked phone stays revoked once the key is restored. */
export function pushTable(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS push(endpoint TEXT NOT NULL, device TEXT NOT NULL, owner TEXT NOT NULL, ' +
      'kind TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(endpoint, device))',
  )
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_keys(endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS clean_push_keys AFTER DELETE ON push
    WHEN NOT EXISTS (SELECT 1 FROM push WHERE endpoint=OLD.endpoint)
    BEGIN DELETE FROM push_keys WHERE endpoint=OLD.endpoint; END;
  `)
  return (device) => void db.prepare('DELETE FROM push WHERE device=?').run(device)
}

/**
 * Needs `pushTable` first. `log` never receives an endpoint. Whoever knows one can address the browser,
 * though only the VAPID key can send to it.
 */
export function createPush({ db, origin, keyFile, log, request = fetch }) {
  const key = vapidKey(keyFile)
  const { x, y } = createPublicKey(key).export({ format: 'jwk' })
  const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')
  const allowed = limiter()
  const testAllowed = limiter()

  function authorization(endpoint) {
    const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: origin }
    const token = encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + encode(JSON.stringify(claims))
    const signature = sign('sha256', Buffer.from(token), { key, dsaEncoding: 'ieee-p1363' })
    return 'vapid t=' + token + '.' + signature.toString('base64url') + ', k=' + publicKey
  }
  async function deliver({ endpoint, kind, device, notice, wait, p256dh, auth }) {
    // Checked again, so that an edited or restored database cannot widen it.
    if (!validEndpoint(endpoint)) return 'refused'
    try {
      const headers = { Authorization: authorization(endpoint), TTL: String(TTL[kind]), Urgency: 'high', Topic: kind }
      let body
      if ((notice || wait) && p256dh && auth) {
        body = encrypt(p256dh, auth, JSON.stringify({ pc: device, notice, wait }), 'aes128gcm').cipherText
        headers['Content-Encoding'] = 'aes128gcm'
        headers['Content-Type'] = 'application/octet-stream'
        // A replay can replace only this same wait. The push provider sees
        // an opaque topic, never the token used to check it with the PC.
        headers.Topic = wait ? createHash('sha256').update(device + kind + wait).digest('base64url').slice(0, 32) : notice.slice(0, 32)
      }
      const response = await request(endpoint, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(SEND_MS),
        headers, ...(body && { body }),
      })
      void response.body?.cancel().catch(() => {})
      if (response.status === 404 || response.status === 410) {
        db.prepare('DELETE FROM push WHERE endpoint=?').run(endpoint)
        return 'gone'
      }
      return response.ok ? 'sent' : response.status
    } catch {
      return 'unreachable'
    }
  }
  async function deliverAll(rows, device) {
    const results = await Promise.all(rows.map(deliver))
    const count = (result) => results.filter(r => r === result).length
    log({
      event: 'push', device: device.slice(0, 8), kind: rows[0].kind, sent: count('sent'), gone: count('gone'),
      failed: results.length - count('sent') - count('gone'),
      status: results.find(r => typeof r === 'number'),
    })
    return results
  }
  return {
    publicKey,
    /** To every browser its owner subscribed for this PC. */
    async notify(device, owner, kind, notice, wait) {
      const rows = db.prepare('SELECT endpoint,kind,device,p256dh,auth FROM push LEFT JOIN push_keys USING(endpoint) WHERE device=? AND owner=? AND kind=?')
        .all(device, owner, kind).map(row => ({ ...row, notice, wait }))
      if (!rows.length || !allowed(device + kind)) return
      await deliverAll(rows, device)
    },
    /** Answers `/api/push/<action>`. The caller has checked the session and
     * that `device`, if any, belongs to its owner. */
    async act(action, { owner }, device, { endpoint, kind, keys }) {
      if (!validEndpoint(endpoint)) return [400]
      if (action === 'unsubscribe') {
        if (device) db.prepare('DELETE FROM push WHERE endpoint=? AND owner=? AND device=?').run(endpoint, owner, device)
        else db.prepare('DELETE FROM push WHERE endpoint=? AND owner=?').run(endpoint, owner)
        // The browser may end its subscription once no PC uses it.
        const { left } = db.prepare('SELECT count(*) AS left FROM push WHERE endpoint=? AND owner=?').get(endpoint, owner)
        return [200, { left }]
      }
      if (!device || !KINDS.includes(kind)) return [400]
      function saveKeys() {
        if (typeof keys?.p256dh === 'string' && /^[\w-]{87}$/.test(keys.p256dh) &&
            typeof keys.auth === 'string' && /^[\w-]{22}$/.test(keys.auth))
          db.prepare('INSERT OR REPLACE INTO push_keys VALUES(?,?,?)').run(endpoint, keys.p256dh, keys.auth)
      }
      if (action === 'subscribe') {
        // The browser has changed hands if its endpoint was someone else's.
        db.prepare('DELETE FROM push WHERE endpoint=? AND (owner<>? OR kind<>?)').run(endpoint, owner, kind)
        db.prepare('INSERT OR REPLACE INTO push VALUES(?,?,?,?,?)').run(endpoint, device, owner, kind, Date.now())
        saveKeys()
        // The oldest make room. They are most likely browsers no longer used.
        db.prepare(
          'DELETE FROM push WHERE device=? AND rowid NOT IN (SELECT rowid FROM push WHERE device=? ORDER BY rowid DESC LIMIT ?)',
        ).run(device, device, PUSH_LIMIT)
        return [200]
      }
      const row = db.prepare('SELECT endpoint,kind FROM push WHERE endpoint=? AND device=? AND owner=? AND kind=?')
        .get(endpoint, device, owner, kind)
      if (row && action === 'status') saveKeys()
      if (action === 'status') return [200, { on: !!row }]
      if (action !== 'test' || !row) return [404]
      if (!testAllowed(owner)) return [429]
      const [result] = await deliverAll([row], device)
      return result === 'sent' ? [200] : [502]
    },
  }
}
