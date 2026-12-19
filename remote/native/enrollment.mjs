import assert from 'node:assert/strict'

// Tauri's invoke is non-configurable. Keep the actual plugin wrappers, but
// divert these two calls before Vite bundles them in this private server.
// There is deliberately no fallback to native IPC when capture is inactive.
const commands = {
  '@tauri-apps/plugin-opener': 'plugin:opener|open_url',
  '@tauri-apps/plugin-clipboard-manager': 'plugin:clipboard-manager|write_text',
}
export const enrollmentIsolation = {
  optimizeDeps: { exclude: Object.keys(commands) },
  plugins: [{
    name: 'native-smoke-enrollment',
    enforce: 'pre',
    transform(source, id) {
      for (const [pkg, command] of Object.entries(commands)) {
        if (!id.split('?')[0].endsWith('/' + pkg + '/dist-js/index.js')) continue
        const call = "invoke('" + command + "',"
        if (source.split(call).length !== 2) throw Error('unexpected enrollment plugin source')
        return source.replace(call, "window.__captureEnrollment('" + command + "',") +
          '\nwindow[' + JSON.stringify(command) + '] = true;'
      }
    },
  }],
}

export async function copiedFragment(page, enrollment, button) {
  assert(/^[0-9a-f]{64}$/.test(enrollment))
  const expected = 'https://swarmterm.rudelbruder.de/#enroll=' + enrollment
  const [open, copy] = Object.values(commands)
  const capture = await page.evaluateHandle(({ open, copy, expected }) => {
    if (window[open] !== true || window[copy] !== true || '__captureEnrollment' in window)
      throw Error('missing enrollment isolation')
    let calls = 0, fragment
    window.__captureEnrollment = async (command, args) => {
      if (++calls === 1 && command === open && args.url === expected) return
      if (calls === 2 && command === copy && args.text === expected) {
        fragment = new URL(args.text).hash.slice(1)
        return
      }
      calls = -1
      throw Error('unexpected enrollment IPC')
    }
    return {
      openedOnce: () => calls === 1,
      copied: () => calls === 2 && fragment,
    }
  }, { open, copy, expected })
  try {
    await button(page, 'Sign in to Rudelbruder · ' + enrollment.slice(0, 8)).dispatchEvent('click')
    assert(await capture.evaluate((state) => state.openedOnce()))
    await button(page, 'Copy sign-in link').dispatchEvent('click')
    await page.getByText('Sign-in link copied.', { exact: true }).waitFor()
    const fragment = await capture.evaluate((state) => state.copied())
    assert(fragment)
    return fragment
  } finally {
    await page.evaluate(() => { delete window.__captureEnrollment })
    await capture.dispose()
  }
}

export async function readQr(page, mode, enrollment) {
  await page.locator('section svg[width="230"]').waitFor()
  const qr = await page.evaluate(async (mode) => {
    const { setupQr, pairQr } = await import('/src/remote/desktop.ts')
    return mode === 'setup' ? setupQr() : pairQr()
  }, mode)
  const value = new URL(qr).hash.slice(1)
  assert(qr === 'https://swarmterm.rudelbruder.de/#' + value)
  assert(/^(setup|pair)=[0-9a-f]{64}\.[0-9a-f]{64}$/.test(value))
  assert(value.startsWith(mode + '='))
  if (mode === 'setup') {
    assert(value.startsWith('setup=' + enrollment + '.'))
    assert(!value.endsWith('.' + enrollment))
  }
  return value
}
