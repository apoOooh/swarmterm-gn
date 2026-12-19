import * as oidc from 'openid-client'
import { gateway } from './relay.mjs'
import { createAuth } from './auth.mjs'
const origin = 'https://swarmterm.rudelbruder.de'
const issuer = new URL('https://auth.rudelbruder.de/application/o/swarmterm/')
const secret = process.env.OIDC_SECRET
if (!secret) throw Error('Missing OIDC_SECRET')
const config = await oidc.discovery(issuer, 'swarmterm', secret)
gateway({ origin, filename: '/data/remote.sqlite', ...createAuth(origin, config) }).listen(3080, '0.0.0.0')
