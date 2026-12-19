import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import test from 'node:test'
import * as oidc from 'openid-client'
import { createAuth } from './auth.mjs'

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
    assert.ok(challenge === params.get('code_challenge'))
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
  const { authenticate, oidc: login, close } = createAuth(origin, config)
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
  assert.ok(cookie === '__Host-flow=' + params.get('state'))
  const callback = (state = params.get('state'), result = 'code=fixture-code', headers = { cookie }) =>
    login({ method: 'GET', url: '/auth/callback?' + result + '&state=' + state, headers }, response)
  const begin = () => login({ method: 'GET', url: '/auth/login', headers: {} }, response)
  return { begin, callback, authenticate, requests, response, close }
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

for (const lifetime of [60, 1800]) {
  test(`signed PKCE login expires at the earlier of token expiry and 15 minutes (token ${lifetime}s)`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
    const { callback, authenticate, response, close } = await start({ lifetime })
    t.after(close)
    await callback()
    assert.equal(response.status, 303)
    assert.equal(response.headers.Location, '/')
    const [flow, session] = response.headers['Set-Cookie']
    assert.match(flow, /^__Host-flow=; .*Max-Age=0$/)
    assert.match(session, /^__Host-remote=\w+; Secure; HttpOnly; Path=\/; SameSite=Lax; Max-Age=900$/)
    const req = { headers: { cookie: session.split(';')[0] } }
    await expectFailure(callback(), response)
    t.mock.timers.tick(Math.min(lifetime, 900) * 1000 - 1)
    assert.equal(authenticate(req).owner, JSON.stringify([issuer, 'alice']))
    t.mock.timers.tick(1)
    assert.equal(authenticate(req), undefined)
  })
}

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
