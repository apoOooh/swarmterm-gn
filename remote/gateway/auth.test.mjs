import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import test from 'node:test'
import * as oidc from 'openid-client'
import { CAP_MS, createAuth, IDLE_MS } from './auth.mjs'

const origin = 'https://remote.invalid'
const issuer = 'https://issuer.invalid/'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

async function start({
  lifetime = 60,
  invalidSignature = false,
  profile = { groups: ['swarmterm'] },
} = {}) {
  const config = new oidc.Configuration(
    {
      issuer,
      authorization_endpoint: issuer + 'authorize',
      token_endpoint: issuer + 'token',
      jwks_uri: issuer + 'keys',
    },
    'swarmterm',
    'fixture',
  )
  const challenges = new Map()
  const requests = []
  config[oidc.customFetch] = async (url, options) => {
    requests.push(String(url))
    if (String(url) === issuer + 'keys') {
      return Response.json({ keys: [publicKey.export({ format: 'jwk' })] })
    }
    assert.equal(String(url), issuer + 'token')
    const body = new URLSearchParams(options.body)
    assert.equal(body.get('code'), 'fixture-code')
    assert.equal(body.get('redirect_uri'), origin + '/auth/callback')
    const challenge = createHash('sha256').update(body.get('code_verifier')).digest('base64url')
    const params = challenges.get(challenge)
    assert.ok(params)
    const iat = Math.floor(Date.now() / 1000)
    const claims = {
      ...profile,
      iss: issuer, sub: 'alice', aud: 'swarmterm', nonce: params.get('nonce'), iat, exp: iat + lifetime,
    }
    const input = encode({ alg: 'RS256' }) + '.' + encode(claims)
    const signature = sign('sha256', Buffer.from(input), privateKey)
    if (invalidSignature) signature[0] ^= 1
    return Response.json({
      access_token: 'fixture',
      token_type: 'Bearer',
      id_token: input + '.' + signature.toString('base64url'),
    })
  }
  const events = []
  const { authenticate, idleExpired, renew, logout, oidc: login, close } = createAuth(origin, config, (event) => events.push(event))
  const response = {
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end() {},
  }
  await login({ method: 'GET', url: '/auth/login', headers: {} }, response)
  assert.equal(response.status, 302)
  const location = new URL(response.headers.Location)
  assert.equal(location.origin + location.pathname, issuer + 'authorize')
  const params = location.searchParams
  assert.equal(params.get('code_challenge_method'), 'S256')
  assert.equal(params.get('redirect_uri'), origin + '/auth/callback')
  assert.ok(params.get('nonce') && params.get('state'))
  const cookie = response.headers['Set-Cookie'].split(';')[0]
  challenges.set(params.get('code_challenge'), params)
  const callback = (state = params.get('state'), result = 'code=fixture-code', headers = { cookie }) =>
    login({ method: 'GET', url: '/auth/callback?' + result + '&state=' + state, headers }, response)
  const begin = async (headers = {}) => {
    await login({ method: 'GET', url: '/auth/login', headers }, response)
    if (response.status !== 302) return
    const next = new URL(response.headers.Location).searchParams
    challenges.set(next.get('code_challenge'), next)
    return next.get('state')
  }
  return { cookie, logout, begin, callback, authenticate, idleExpired, renew, events, requests, response, close }
}

async function expectFailure(result, response) {
  await result
  assert.equal(response.status, 303)
  assert.deepEqual(response.headers, { Location: '/sign-in-failed.html' })
}

test('provider denial redirects without reflecting the error description', async (t) => {
  const { callback, requests, response, close } = await start()
  t.after(close)
  await expectFailure(callback(undefined, 'error=access_denied&error_description=private'), response)
  assert.deepEqual(requests, [])
})

test('expired sign-in flows redirect without exchanging the code', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const { callback, requests, response, close } = await start()
  t.after(close)
  t.mock.timers.tick(180000)
  await expectFailure(callback(), response)
  assert.deepEqual(requests, [])
})

async function signedIn(t, lifetime) {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const f = await start({ lifetime })
  t.after(f.close)
  await f.callback()
  assert.equal(f.response.status, 303)
  assert.equal(f.response.headers.Location, '/')
  const [flow, session] = f.response.headers['Set-Cookie']
  assert.match(flow, /^__Host-flow-\w+=; .*Max-Age=0$/)
  assert.match(session, /^__Host-remote=\w+; Secure; HttpOnly; Path=\/; SameSite=Lax; Max-Age=43200$/)
  return { ...f, req: { headers: { cookie: session.split(';')[0] } } }
}

for (const lifetime of [60, 86400]) {
  test(`signed PKCE login ends an hour after its last use, whatever the token lifetime (${lifetime}s)`, async (t) => {
    const { authenticate, renew, callback, events, response, req } = await signedIn(t, lifetime)
    assert.deepEqual(events, [{ event: 'session_created', idle_s: 3600, cap_s: 43200, id_token_ttl_s: lifetime }])
    await expectFailure(callback(), response)
    t.mock.timers.tick(IDLE_MS - 1)
    const user = authenticate(req)
    assert.equal(user.owner, JSON.stringify([issuer, 'alice']))
    renew(user)
    t.mock.timers.tick(IDLE_MS - 1)
    // Checking the cookie, as an open page does by itself, is not a use.
    assert.ok(authenticate(req))
    t.mock.timers.tick(1)
    assert.equal(authenticate(req), undefined)
  })
}

test('an idle timeout can prompt fresh SSO but cannot restore access or bypass the cap', async t => {
  const { authenticate, idleExpired, req } = await signedIn(t)
  assert.equal(idleExpired(req), false)
  t.mock.timers.tick(IDLE_MS + 1)
  assert.equal(authenticate(req), undefined)
  assert.equal(idleExpired(req), true)
  assert.equal(idleExpired({ headers: {} }), false)
  t.mock.timers.tick(CAP_MS)
  assert.equal(idleExpired(req), false)
})

test('explicit logout cannot trigger automatic sign-in after standby', async t => {
  const { authenticate, idleExpired, logout, req } = await signedIn(t)
  logout(req, authenticate(req))
  t.mock.timers.tick(IDLE_MS)
  assert.equal(idleExpired(req), false)
})

test('a live socket keeps its session for at most twelve hours after sign-in', async (t) => {
  const { authenticate, renew, req } = await signedIn(t)
  const user = authenticate(req)
  const end = Date.now() + CAP_MS
  while (Date.now() < end - 1800000) {
    t.mock.timers.tick(1800000)
    renew(user)
    assert.ok(user.expires > Date.now())
  }
  assert.equal(user.expires, end)
  t.mock.timers.tick(1799999)
  assert.ok(authenticate(req))
  t.mock.timers.tick(1)
  renew(user)
  assert.equal(authenticate(req), undefined)
})

test('a signed-out session cannot be renewed', async (t) => {
  const { authenticate, renew, req } = await signedIn(t)
  const user = authenticate(req)
  user.expires = 0
  renew(user)
  assert.equal(authenticate(req), undefined)
})

test('a callback in another browser leaves the original sign-in flow intact', async (t) => {
  const { callback, authenticate, requests, response, close } = await start()
  t.after(close)
  await expectFailure(callback(undefined, undefined, {}), response)
  assert.deepEqual(requests, [])

  await callback()
  assert.equal(response.headers.Location, '/')
  const session = response.headers['Set-Cookie'][1].split(';')[0]
  assert.equal(authenticate({ headers: { cookie: session } }).owner, JSON.stringify([issuer, 'alice']))
})

test('wrong callback state is rejected before exchanging the code', async (t) => {
  const { callback, requests, response, close } = await start()
  t.after(close)
  await expectFailure(callback('wrong'), response)
  assert.deepEqual(requests, [])
})

test('login requires explicit swarmterm group membership in the signed profile', async (t) => {
  for (const profile of [{}, { groups: ['other'] }, { groups: 'swarmterm' }]) {
    const { callback, response, close } = await start({ profile })
    t.after(close)
    await expectFailure(callback(), response)
  }
})

test('a bad ID token signature cannot start a session', async (t) => {
  const { callback, requests, response, close } = await start({ invalidSignature: true })
  t.after(close)
  await expectFailure(callback(), response)
  assert.deepEqual(requests, [issuer + 'token', issuer + 'keys'])
})

test('pending sign-in cap rejects new flows and frees a slot after completion', async (t) => {
  const { begin, callback, response, close } = await start()
  t.after(close)
  for (let i = 1; i < 500; i++) {
    await begin()
    assert.equal(response.status, 302)
  }
  await expectFailure(begin(), response)
  await callback()
  assert.equal(response.headers.Location, '/')
  await begin()
  assert.equal(response.status, 302)
})

for (const reverse of [false, true]) {
  test('overlapping sign-ins retire earlier sessions, reverse=' + reverse, async t => {
    const { cookie, begin, callback, response, authenticate, close } = await start()
    t.after(close)
    const second = await begin({ cookie })
    const jar = { cookie: cookie + '; ' + response.headers['Set-Cookie'].split(';')[0] }
    await callback(reverse ? second : undefined, undefined, jar)
    assert.equal(response.headers.Location, '/')
    const previous = response.headers['Set-Cookie'][1].split(';')[0]
    const user = authenticate({ headers: { cookie: previous } })
    jar.cookie += '; ' + previous
    await callback(reverse ? undefined : second, undefined, jar)
    assert.equal(response.headers.Location, '/')
    assert.equal(user.expires, 0)
    assert.equal(authenticate({ headers: { cookie: previous } }), undefined)
  })
}

test('logout invalidates pending callbacks in the same browser', async t => {
  const { begin, callback, response, authenticate, logout, req, requests } = await signedIn(t)
  const pending = await begin(req.headers)
  req.headers.cookie += '; ' + response.headers['Set-Cookie'].split(';')[0]
  logout(req, authenticate(req))
  const count = requests.length
  await expectFailure(callback(pending, undefined, req.headers), response)
  assert.equal(requests.length, count)
  assert.equal(authenticate(req), undefined)
})
