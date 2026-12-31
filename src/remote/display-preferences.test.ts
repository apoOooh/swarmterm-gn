import { describe, expect, it } from 'vitest'
import { defaults, displayKey, legacyKey, readDisplay } from '../../remote/web/display-preferences'

function storage(values: Record<string, string>) {
  return {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => { values[key] = value },
  }
}

describe('Remote display preferences', () => {
  it.each([['Default', undefined], ['Large', 18], ['Larger', 21], ['other', undefined]] as const)(
    'migrates %s once, preserving display switches', (size, chat) => {
      const flags = { compact: true, timestamps: true, motion: true, nowrap: true }
      const data = storage({ [legacyKey]: JSON.stringify({ size, ...flags }) })
      expect(readDisplay(data)).toEqual({ ...flags, app: 16, chat })
      data.setItem(legacyKey, '{}')
      expect(JSON.parse(data.getItem(displayKey)!)).toEqual({ ...flags, app: 16, chat })
      expect(readDisplay(data)).toEqual({ ...flags, app: 16, chat })
    })

  it('accepts independent integer sizes and ignores invalid fields', () => {
    for (const invalid of ['null', '[]', 'invalid', '{"app":"20","chat":14.1,"workspaces":25,"motion":"true"}']) {
      expect(readDisplay(storage({ [displayKey]: invalid }))).toEqual(defaults)
    }
    const sizes = { app: 24, chat: 14, workspaces: 23 }
    expect(readDisplay(storage({ [displayKey]: JSON.stringify(sizes) }))).toEqual({ ...defaults, ...sizes })
  })

  it('uses the old preference in memory even if migration cannot be saved', () => {
    const data = storage({ [legacyKey]: '{"size":"Larger","timestamps":true}' })
    data.setItem = () => { throw Error('Read-only') }
    expect(readDisplay(data)).toEqual({ ...defaults, chat: 21, timestamps: true })
  })
})
