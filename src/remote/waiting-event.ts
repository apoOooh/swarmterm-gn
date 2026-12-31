import { readOwnershipDialog, readShareConsent } from '@/lib/account-ownership-dialog'

// Classification only. Never infer consent or send transcript text to the relay.
export function waitingEvent(screen: string, question: boolean, requested: boolean) {
  if (question) return 'question'
  if (readOwnershipDialog(screen) || readShareConsent(screen)) return 'transfer'
  const tail = screen.trimEnd().split('\n').slice(-14).join('').replace(/\s+/gu, '').toLowerCase()
  if (/(?:readytocode\?|wouldyouliketoimplementthisplan\?|implementthisplan\?)/.test(tail) &&
      /(?:yes,|proceed|implement|accept)/.test(tail) && /[›❯]/u.test(tail)) return 'plan'
  if (/(?:usagelimit|hit(?:your|the).*limit|outofusage)/.test(tail) &&
      /(?:continuewith|useextrausage|switchaccount|waitforreset)/.test(tail) && /[›❯]/u.test(tail)) return 'continue'
  return requested ? 'permission' : 'other'
}
