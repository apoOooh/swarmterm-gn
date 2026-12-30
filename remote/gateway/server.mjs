import * as oidc from 'openid-client'
import { gateway } from './relay.mjs'
import { createAuth } from './auth.mjs'
const origin = 'https://swarmterm.rudelbruder.de'
const issuer = new URL('https://auth.rudelbruder.de/application/o/swarmterm/')
const secret = process.env.OIDC_SECRET
if (!secret) throw Error('Missing OIDC_SECRET')
const config = await oidc.discovery(issuer, 'swarmterm', secret)
// One JSON line per connection event. See "Connection log" in ../README.md.
const log = (event) => console.log(JSON.stringify({ time: new Date().toISOString(), ...event }))
const relay = gateway({
  origin, filename: '/data/remote.sqlite', pushKey: '/data/vapid.pem', log, ...createAuth(origin, config, log),
})
relay.listen(3080, '0.0.0.0', () => log({ event: 'start' }))
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    log({ event: 'stop', signal })
    relay.restart()
    setTimeout(() => process.exit(0), 500)
  })
}
