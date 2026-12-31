import type { Workspace, Response } from '../../src/remote/protocol'

// Only this browser can associate an opaque push with a name. The worker
// never reads pairing keys. Opting out deletes the names in the same write.
function labels(pc?: string, change?: (store: IDBObjectStore, current: unknown) => void) {
  return new Promise<boolean>((resolve, reject) => {
    const db = indexedDB.open('remote-labels', 1)
    db.onupgradeneeded = () => db.result.createObjectStore('labels')
    db.onerror = db.onblocked = () => reject(Error())
    db.onsuccess = () => {
      const conn = db.result
      const tx = conn.transaction('labels', change ? 'readwrite' : 'readonly')
      const store = tx.objectStore('labels')
      const row = store.get(pc ?? '')
      row.onsuccess = () => change?.(store, row.result)
      tx.oncomplete = () => resolve(!!row.result)
      tx.onabort = () => reject(Error())
      conn.close()
    }
  })
}
export const showsNames = (pc: string) => labels(pc)
export async function showNames(pc: string | undefined, on: boolean) {
  await labels(pc, store => {
    if (!pc) store.clear()
    else if (!on) store.delete(pc)
    else store.put({}, pc)
  })
  window.dispatchEvent(new Event('notification-labels'))
}

// Use a separate key so permission to store chat labels never implies
// permission to expose account labels on the lock screen.
const accountKey = (pc: string) => 'account.' + pc
export const showsAccountNames = (pc: string) => labels(accountKey(pc))
export async function showAccountNames(pc: string | undefined, on: boolean) {
  await labels(pc && accountKey(pc), store => {
    if (!pc) store.clear()
    else if (!on) store.delete(accountKey(pc))
    else store.put({}, accountKey(pc))
  })
  window.dispatchEvent(new Event('notification-labels'))
}
export function rememberAccountLabels(pc: string, accounts: NonNullable<Response['alertAccounts']>) {
  const names: Record<string, string> = {}
  for (const account of accounts) names[account.id] = clean(account.name)
  saveIfEnabled(accountKey(pc), names)
}

export function updateNames(pc: string, rows: Workspace[]) {
  const names: Record<string, string> = {}
  for (const w of rows) for (const p of w.panes)
    if (p.notice) names[p.notice] = clean(w.name) + ' · ' + clean(p.name)
  saveIfEnabled(pc, names)
}
const clean = (s: string) => s.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 48)
function saveIfEnabled(pc: string, names: Record<string, string>) {
  const next = JSON.stringify(names)
  void labels(pc, (store, current) => {
    if (current && JSON.stringify(current) !== next) store.put(names, pc)
  }).catch(() => {})
}
