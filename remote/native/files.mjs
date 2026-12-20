import assert from 'node:assert/strict'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button } from './catalog.mjs'

export async function seedFiles(cwd, id) {
  await mkdir(join(cwd, 'Evidence'))
  await writeFile(join(cwd, 'Evidence', 'Field notes.txt'), 'offline', { flag: 'wx' })
  await writeFile(join(cwd, 'files-' + id + '.test'), '', { flag: 'wx' })
}

export async function checkFiles(mobile, cwd, step, until) {
  step('reference an isolated project folder and a quoted file')
  const field = mobile.getByLabel('Message codex', { exact: true })
  const results = mobile.getByRole('group', { name: 'Project files' })
  await field.fill('Check @Evid')
  await button(results, 'Evidence').click()
  assert.equal(await field.inputValue(), 'Check @Evidence ')
  await field.pressSequentially('@Field')
  await button(results, 'Evidence/Field notes.txt').click()
  await field.pressSequentially('now')
  assert.equal(await field.inputValue(), 'Check @Evidence @"Evidence/Field notes.txt" now')

  step('stage an image and a two-chunk text file in the browser')
  const [picked, pasted] = await mobile.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 2
    const ctx = canvas.getContext('2d')
    return ['red', 'blue'].map(color => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 2, 2)
      return canvas.toDataURL('image/png').split(',')[1]
    })
  })
  const png = Buffer.from(picked, 'base64')
  const notes = Buffer.from('offline\n'.repeat(9000))
  await button(mobile, 'Attachments and references').click()
  const choosing = mobile.waitForEvent('filechooser')
  await button(mobile, 'Choose files').click()
  await (await choosing).setFiles([
    { name: 'picked.png', mimeType: 'image/png', buffer: png },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: notes },
  ])
  await button(mobile, 'Remove notes.txt').waitFor()

  step('paste a separate screenshot without reading the system clipboard')
  assert(await field.evaluate((el, encoded) => {
    const data = new DataTransfer()
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
    data.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }))
    const paste = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
    return !el.dispatchEvent(paste)
  }, pasted))
  await button(mobile, 'Remove pasted.png').waitFor()
  await until(() => mobile.locator('.attachments img').evaluateAll(images =>
    images.length === 2 && images.every(img => img.naturalWidth === 2)))

  // Resolve only direct children of the harness's synthetic TEMP directory.
  const temp = join(cwd, '..', 'AppData', 'Local', 'Temp')
  const folders = async () => (await readdir(temp)).filter(name => name.startsWith('swarmterm-phone-'))
  assert.equal((await folders()).length, 0)
  step('verify one framed delivery and exact temporary file contents')
  await button(mobile, 'Send').click()
  await mobile.locator('.attachments').waitFor({ state: 'detached' })
  const receipt = join(cwd, 'files-received.txt')
  await until(async () => {
    if (!(await readdir(cwd)).includes('files-received.txt')) return false
    const stat = await lstat(receipt)
    return stat.isFile() && stat.size === 3 * 24 + 2
  })
  const names = (await readFile(receipt, 'utf8')).split('\n')
  assert.equal(names.length, 3)
  assert.equal(new Set(names).size, 3)
  assert.equal((await folders()).length, 3)
  const expected = [png, notes, Buffer.from(pasted, 'base64')]
  for (const [i, name] of names.entries()) {
    assert(/^[a-zA-Z0-9]{24}$/.test(name))
    const dir = join(temp, 'swarmterm-phone-' + name)
    assert((await lstat(dir)).isDirectory())
    const file = join(dir, i === 1 ? 'attachment.txt' : 'attachment.png')
    const stat = await lstat(file)
    assert(stat.isFile() && stat.size === expected[i].length)
    assert((await readFile(file)).equals(expected[i]))
  }
}
