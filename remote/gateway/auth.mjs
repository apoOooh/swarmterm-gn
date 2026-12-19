import * as oidc from 'openid-client'
import { random } from './relay.mjs'

export function createAuth(origin, config) {
  oidc.enableNonRepudiationChecks(config)
  const sessions = new Map(),
    flows = new Map()
  const cookie = (req, name) =>
    req.headers.cookie
      ?.split('; ')
      .find((x) => x.startsWith(name + '='))
      ?.split('=')[1]
  const set = (name, value, age) =>
    name + '=' + value + '; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + age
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
    sessions.set(sid, {
      owner: JSON.stringify([claims.iss, claims.sub]),
      expires: Math.min(claims.exp * 1000, Date.now() + 900000),
    })
    res.writeHead(303, {
      Location: '/',
      'Set-Cookie': [set('__Host-flow', '', 0), set('__Host-remote', sid, 900)],
    })
    res.end()
  }
  async function handleAuth(req, res) {
    try {
      await login(req, res)
    } catch {
      // Keep provider errors and callback parameters out of the landing page.
      if (!res.headersSent) res.writeHead(303, { Location: '/sign-in-failed.html' })
      res.end()
    }
  }
  return { authenticate, oidc: handleAuth, close: () => clearInterval(sweep) }
}
