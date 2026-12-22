import * as oidc from 'openid-client'
import { random, sparse } from './relay.mjs'

// A session ends an hour after its last use and never outlives the cap. The
// ID token only proves the sign-in. Its own expiry is not a session length.
export const IDLE_MS = 60 * 60 * 1000
export const CAP_MS = 12 * 60 * 60 * 1000

export function createAuth(origin, config, log = () => {}) {
  oidc.enableNonRepudiationChecks(config)
  const logStranger = sparse(log)
  const sessions = new Map(),
    flows = new Map()
  const cookie = (req, name) =>
    req.headers.cookie
      ?.split('; ')
      .find((x) => x.startsWith(name + '='))
      ?.split('=')[1]
  const set = (name, value, age) =>
    name + '=' + value + '; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + age
  // The gateway calls this for a use of the session. Never revive one that
  // has ended or was signed out.
  function renew(user) {
    const now = Date.now()
    if (user.expires > now) user.expires = Math.min(now + IDLE_MS, user.cap)
  }
  function authenticate(req) {
    const user = sessions.get(cookie(req, '__Host-remote'))
    if (user?.expires > Date.now()) return user
  }
  const sweep = setInterval(() => {
    for (const map of [sessions, flows]) for (const [id, v] of map) if (v.expires <= Date.now()) map.delete(id)
  }, 30000).unref()
  async function login(req, res) {
    const url = new URL(req.url, origin)
    if (url.origin !== origin || req.method !== 'GET') throw Error()
    if (url.pathname === '/auth/login') {
      if (flows.size >= 500) throw Error()
      const verifier = oidc.randomPKCECodeVerifier(),
        state = random(),
        nonce = random()
      const location = oidc.buildAuthorizationUrl(config, {
        redirect_uri: origin + '/auth/callback',
        scope: 'openid profile',
        state,
        nonce,
        code_challenge_method: 'S256',
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      })
      flows.set(state, { verifier, nonce, expires: Date.now() + 180000 })
      res.writeHead(302, { Location: location.href, 'Set-Cookie': set('__Host-flow', state, 180) })
      res.end()
      return
    }
    const state = cookie(req, '__Host-flow'),
      flow = flows.get(state)
    if (url.pathname !== '/auth/callback' || !flow || flow.expires <= Date.now()) throw Error()
    flows.delete(state)
    const tokens = await oidc.authorizationCodeGrant(config, url, {
      pkceCodeVerifier: flow.verifier,
      expectedState: state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    })
    const claims = tokens.claims()
    if (!claims?.sub || claims.iss !== config.serverMetadata().issuer) throw Error()
    if (!Array.isArray(claims.groups) || !claims.groups.includes('swarmterm')) throw Error()
    const sid = random()
    const now = Date.now()
    sessions.set(sid, {
      owner: JSON.stringify([claims.iss, claims.sub]),
      expires: now + IDLE_MS,
      cap: now + CAP_MS,
    })
    log({
      event: 'session_created', idle_s: IDLE_MS / 1000, cap_s: CAP_MS / 1000,
      id_token_ttl_s: Math.round(claims.exp - now / 1000),
    })
    res.writeHead(303, {
      Location: '/',
      // The server decides when an idle session ends. A socket cannot renew a cookie.
      'Set-Cookie': [set('__Host-flow', '', 0), set('__Host-remote', sid, CAP_MS / 1000)],
    })
    res.end()
  }
  async function handleAuth(req, res) {
    try {
      await login(req, res)
    } catch {
      logStranger({ event: 'sign_in_failed' })
      // Keep provider errors and callback parameters out of the landing page.
      if (!res.headersSent) res.writeHead(303, { Location: '/sign-in-failed.html' })
      res.end()
    }
  }
  return { authenticate, renew, oidc: handleAuth, close: () => clearInterval(sweep) }
}
