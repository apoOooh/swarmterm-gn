const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })

// Transcripts supply ISO timestamps. A pending phone message instead has
// the local submission time. Never substitute the time history was loaded.
export function MessageTime({ at }: { at?: string | number }) {
  if (at === undefined || (typeof at === 'string' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(at))) return null
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return null
  return <time className="message-time" dateTime={date.toISOString()} title={full.format(date)}>
    {clock.format(date)}
  </time>
}
