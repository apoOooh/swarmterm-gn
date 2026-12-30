import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

// Each kind has a service worker scope and so a push subscription of its own.
// Legacy subscriptions still receive empty notifications.
import { encrypt } from 'web-push'
export const KINDS = ['admin', 'waiting', 'account']
// Seconds a push service keeps a message for a phone that is off. An admin
// request expires on the PC after five minutes.
const TTL = { admin: 300, waiting: 3600, account: 600 }
// Ten browsers can enable all three kinds. Never evict another browser.
export const PUSH_LIMIT = 30
const SEND_MS = 10000
// Per PC and kind: a few at once, then one a minute.
const BURST = 5
const REFILL_MS = 60000

// Keep the deployed gateway independent of the desktop and phone bundles.
// Only these identifiers can cross the relay. Do not copy entire PC frames.
const events = {
  waiting: ['question', 'permission', 'plan', 'transfer', 'continue', 'other'],
  account: [
    'fiveWarn', 'weekWarn', 'fiveLimit', 'weekLimit', 'fiveReset', 'weekReset',
    'last', 'noTarget', 'exhausted', 'available', 'switched', 'failed', 'unverified',
    'continueFailed', 'paused', 'resumed', 'resumeFailed', 'login', 'billing', 'stale', 'fresh',
  ],
}
const informational = new Set([
  'fiveWarn', 'weekWarn', 'fiveReset', 'weekReset', 'last', 'available', 'switched', 'resumed', 'stale', 'fresh',
])
const token = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const threshold = value => Number.isInteger(value) && value >= 5 && value <= 95 && value % 5 === 0
const list = (items, max, accepts) => Array.isArray(items) && items.length <= max &&
  new Set(items).size === items.length && items.every(accepts)

function validPolicy(kind, policy) {
  if (policy === undefined) return kind !== 'account'
  if (!policy || !events[kind] || !list(policy.events, events[kind].length, event => events[kind].includes(event))) return false
  const allowed = kind === 'waiting' ? ['events'] : ['events', 'five', 'week', 'excluded']
  return Object.keys(policy).every(k => allowed.includes(k)) &&
    (policy.five === undefined || list(policy.five, 19, threshold)) &&
    (policy.week === undefined || list(policy.week, 19, threshold)) &&
    (policy.excluded === undefined || list(policy.excluded, 16, token))
}

/** Strip unexpected detail and reject unknown event types rather than silently
 * changing them to another category that the user may have muted. */
export function pushSignal({ type, notice, wait, event, account, from, to }) {
  if (!KINDS.includes(type) || (wait !== undefined && !token(wait))) return
  const signal = { type, notice: type !== 'admin' && token(notice) ? notice : undefined, wait }
  if (type !== 'account' && event === undefined) return signal
  if (!events[type]?.includes(event)) return
  if (type === 'waiting') return { ...signal, event }
  if (!wait || (account !== undefined && !token(account))) return
  if (event === 'fiveWarn' || event === 'weekWarn' ||
      ((event === 'fiveLimit' || event === 'weekLimit') && from !== undefined && to === 100)) {
    if (!account || !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= to || to > 100) return
    return { ...signal, event, account, from, to }
  }
  return { ...signal, event, account }
}

function matches(kind, policy, { event, account, from, to }) {
  if (!policy) return kind !== 'account'
  if (!policy.events.includes(event ?? 'other') || policy.excluded?.includes(account)) return false
  if (event !== 'fiveWarn' && event !== 'weekWarn') return true
  const thresholds = event === 'fiveWarn' ? policy.five ?? [90] : policy.week ?? [95]
  return thresholds.some(n => from < n && n <= to)
}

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
    CREATE TABLE IF NOT EXISTS push_policy(endpoint TEXT NOT NULL, device TEXT NOT NULL,
      policy TEXT NOT NULL, PRIMARY KEY(endpoint, device));
    CREATE TRIGGER IF NOT EXISTS clean_push_policy AFTER DELETE ON push
    BEGIN DELETE FROM push_policy WHERE endpoint=OLD.endpoint AND device=OLD.device; END;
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
  // Early warnings cannot spend the budget for action-required alerts.
  const accountAllowed = limiter(10, 15000)
  const testAllowed = limiter()

  function authorization(endpoint) {
    const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: origin }
    const token = encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })) + '.' + encode(JSON.stringify(claims))
    const signature = sign('sha256', Buffer.from(token), { key, dsaEncoding: 'ieee-p1363' })
    return 'vapid t=' + token + '.' + signature.toString('base64url') + ', k=' + publicKey
  }
  async function deliver({ endpoint, kind, device, notice, wait, p256dh, auth, event, account, to }) {
    // Checked again, so that an edited or restored database cannot widen it.
    if (!validEndpoint(endpoint)) return 'refused'
    try {
      const headers = { Authorization: authorization(endpoint), TTL: String(TTL[kind]),
        Urgency: informational.has(event) ? 'normal' : 'high', Topic: kind }
      let body
      if (kind === 'account' && event && !(p256dh && auth)) return 'refused'
      if ((notice || wait) && p256dh && auth) {
        body = encrypt(p256dh, auth, JSON.stringify({ pc: device, notice, wait, event, account, to }), 'aes128gcm').cipherText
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
    /** Re-check subscriptions and filters even when releasing held alerts.
     * A browser reports only hashes of its own endpoints. Legacy visible
     * pages suppress all recipients until hidden, just as before. */
    async notify(device, owner, signal, visible, pending, hold) {
      const { type: kind, event } = signal
      // Visibility hashes may arrive a moment after joining. Hold progress
      // updates only until the recipient list is known, never replay on hide.
      const rows = [], deferred = []
      const subscriptions = db.prepare(`SELECT endpoint,kind,device,p256dh,auth,policy FROM push
        LEFT JOIN push_keys USING(endpoint) LEFT JOIN push_policy USING(endpoint,device)
        WHERE device=? AND owner=? AND kind=?`).all(device, owner, kind)
      for (const { policy, ...row } of subscriptions) {
        const filters = policy && JSON.parse(policy)
        let selected = signal
        if (!matches(kind, filters, signal)) {
          if (signal.to !== 100 || !['fiveLimit', 'weekLimit'].includes(event)) continue
          selected = { ...signal, event: event === 'fiveLimit' ? 'fiveWarn' : 'weekWarn' }
          if (!matches(kind, filters, selected)) continue
        }
        const recipient = createHash('sha256').update(row.endpoint).digest('hex')
        if (pending && (!pending.recipients.includes(recipient) || (!visible && informational.has(selected.event)))) continue
        if (visible && (!visible.recipients || visible.recipients.includes(recipient))) {
          if (!visible.recipients || !informational.has(selected.event)) deferred.push(recipient)
        } else rows.push({ ...row, ...selected })
      }
      if (rows.length && !pending?.charged && !(kind === 'account'
        ? accountAllowed(device + informational.has(event)) : allowed(device + kind))) return
      if (deferred.length) hold({ recipients: deferred, charged: !!rows.length || pending?.charged })
      if (!rows.length) return
      return (await deliverAll(rows, device)).includes('gone')
    },
    /** Answers `/api/push/<action>`. The caller has checked the session and
     * that `device`, if any, belongs to its owner. */
    async act(action, { owner }, device, { endpoint, kind, keys, policy }) {
      if (!validEndpoint(endpoint)) return [400]
      if (action === 'unsubscribe') {
        if (device) db.prepare('DELETE FROM push WHERE endpoint=? AND owner=? AND device=?').run(endpoint, owner, device)
        else db.prepare('DELETE FROM push WHERE endpoint=? AND owner=?').run(endpoint, owner)
        // The browser may end its subscription once no PC uses it.
        const { left } = db.prepare('SELECT count(*) AS left FROM push WHERE endpoint=? AND owner=?').get(endpoint, owner)
        return [200, { left }]
      }
      if (!device || !KINDS.includes(kind)) return [400]
      const hasKeys = typeof keys?.p256dh === 'string' && /^[\w-]{87}$/.test(keys.p256dh) &&
        typeof keys.auth === 'string' && /^[\w-]{22}$/.test(keys.auth)
      function saveKeys() {
        if (hasKeys) db.prepare('INSERT OR REPLACE INTO push_keys VALUES(?,?,?)').run(endpoint, keys.p256dh, keys.auth)
      }
      if (action === 'subscribe') {
        if (!validPolicy(kind, policy) || (kind === 'account' && !hasKeys)) return [400]
        if (db.prepare('SELECT count(*) AS n FROM push WHERE device=? AND endpoint<>?').get(device, endpoint).n >= PUSH_LIMIT)
          return [409]
        db.exec('BEGIN')
        try {
          // Explicit DELETE also cleans up the old policy. SQLite REPLACE
          // need not fire delete triggers.
          db.prepare('DELETE FROM push WHERE endpoint=? AND (owner<>? OR kind<>? OR device=?)').run(endpoint, owner, kind, device)
          db.prepare('INSERT INTO push VALUES(?,?,?,?,?)').run(endpoint, device, owner, kind, Date.now())
          if (policy) db.prepare('INSERT INTO push_policy VALUES(?,?,?)').run(endpoint, device, JSON.stringify(policy))
          saveKeys()
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        return [200]
      }
      const row = db.prepare('SELECT endpoint,kind,policy FROM push LEFT JOIN push_policy USING(endpoint,device) WHERE endpoint=? AND device=? AND owner=? AND kind=?')
        .get(endpoint, device, owner, kind)
      if (row && action === 'status') saveKeys()
      if (action === 'status') return [200, { on: !!row, ...(row?.policy && { policy: JSON.parse(row.policy) }) }]
      if (action !== 'test' || !row) return [404]
      if (!testAllowed(owner)) return [429]
      const [result] = await deliverAll([row], device)
      return result === 'sent' ? [200] : [502]
    },
  }
}
