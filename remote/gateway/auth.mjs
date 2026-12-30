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
  let disconnect = () => {}
  function retire(user) {
    if (!user) return
    user.expires = 0
    disconnect(user)
  }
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
    if (user?.owner && user.expires > Date.now()) return user
  }
  // Only an idle timeout can suggest a fresh login on wake. Keep no owner
  // after expiry and never authenticate the marker. Logout and supersession
  // set expires to zero and never qualify, even before the next sweep.
  function idleExpired(req) {
    const entry = sessions.get(cookie(req, '__Host-remote'))
    const now = Date.now()
    return !!entry && entry.expires > 0 && entry.expires <= now && now < entry.cap
  }
  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [id, user] of sessions) {
      if (!user.expires || user.cap <= now) sessions.delete(id)
      else if (user.owner && user.expires <= now) sessions.set(id, { expires: user.expires, cap: user.cap })
    }
    for (const [id, flow] of flows) if (flow.expires <= now) flows.delete(id)
  }, 30000).unref()
  async function login(req, res) {
    const url = new URL(req.url, origin)
    if (url.origin !== origin || req.method !== 'GET') throw Error()
    if (url.pathname === '/auth/login') {
      if (flows.size >= 500 || browserFlows(req).length >= 8) throw Error()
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
      // Separate browser proof from public state. Keep overlapping callbacks
      // linked even if both requests arrive before either sets a session cookie.
      const proof = random()
      flows.set(state, { verifier, nonce, proof, expires: Date.now() + 180000 })
      res.writeHead(302, { Location: location.href, 'Set-Cookie': set('__Host-flow-' + state, proof, 180) })
      res.end()
      return
    }
    const state = url.searchParams.get('state')
    const flow = flows.get(state)
    if (url.pathname !== '/auth/callback' || !flow || flow.expires <= Date.now() ||
        url.searchParams.getAll('state').length !== 1 || flow.used || flow.cancelled ||
        cookie(req, '__Host-flow-' + state) !== flow.proof) throw Error()
    flow.used = true
    const siblings = browserFlows(req)
    const previous = authenticate(req)
    try {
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
      if (flow.cancelled || flow.expires <= now) throw Error()
      const user = {
        owner: JSON.stringify([claims.iss, claims.sub]),
        expires: now + IDLE_MS,
        cap: now + CAP_MS,
      }
      const superseded = new Set([previous, ...siblings.map(sibling => sibling.session)])
      for (const old of superseded) retire(old)
      for (const sibling of siblings) {
        sibling.session = user
      }
      sessions.set(sid, user)
      log({
        event: 'session_created', idle_s: IDLE_MS / 1000, cap_s: CAP_MS / 1000,
        id_token_ttl_s: Math.round(claims.exp - now / 1000),
      })
      res.writeHead(303, {
        Location: '/',
        // The server decides when an idle session ends. A socket cannot renew a cookie.
        'Set-Cookie': [set('__Host-flow-' + state, '', 0), set('__Host-remote', sid, CAP_MS / 1000)],
      })
      res.end()
    } finally {
      flows.delete(state)
    }
  }
  function browserFlows(req) {
    const matches = []
    for (const part of req.headers.cookie?.split('; ') ?? []) {
      if (!part.startsWith('__Host-flow-')) continue
      const [name, proof] = part.split('=')
      const flow = flows.get(name.slice('__Host-flow-'.length))
      if (flow && flow.proof === proof) matches.push(flow)
    }
    return matches
  }
  function logout(req, user) {
    user.expires = 0
    for (const flow of browserFlows(req)) flow.cancelled = true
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
  return {
    authenticate, idleExpired, renew, oidc: handleAuth, logout,
    onSuperseded(handler) { disconnect = handler },
    close: () => clearInterval(sweep),
  }
}
