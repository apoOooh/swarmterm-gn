export const textSizes = { min: 14, max: 24, default: 16 }
export const displayKey = 'swarmterm.display.v2'
export const legacyKey = 'swarmterm.display.v1'

export type DisplayPreferences = {
  app: number
  chat?: number
  workspaces?: number
  compact: boolean
  timestamps: boolean
  motion: boolean
  nowrap: boolean
}

export const defaults: DisplayPreferences = {
  app: textSizes.default, compact: false, timestamps: false, motion: false, nowrap: false,
}

function size(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= textSizes.min && value <= textSizes.max
    ? value : undefined
}

export function readDisplay(storage: Pick<Storage, 'getItem' | 'setItem'>, onFailure?: () => void): DisplayPreferences {
  const saved = storage.getItem(displayKey)
  const raw = saved ?? storage.getItem(legacyKey)
  if (!raw) return defaults
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return defaults
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaults
  const prefs: DisplayPreferences = {
    app: saved ? size(value.app) ?? defaults.app : defaults.app,
    chat: saved ? size(value.chat) : value.size === 'Large' ? 18 : value.size === 'Larger' ? 21 : undefined,
    workspaces: saved ? size(value.workspaces) : undefined,
    compact: value.compact === true,
    timestamps: value.timestamps === true,
    motion: value.motion === true,
    nowrap: value.nowrap === true,
  }
  if (!saved) {
    // Keep the choices in memory even in a browser with read-only storage.
    try { storage.setItem(displayKey, JSON.stringify(prefs)) } catch { onFailure?.() }
  }
  return prefs
}
