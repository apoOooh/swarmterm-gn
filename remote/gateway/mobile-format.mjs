import assert from 'node:assert/strict'

async function open(f, text) {
  f.content = (_, data) => {
    data.page.messages = [
      { role: 'user', text: '**literal**', key: '1' },
      { role: 'tool', text: '**literal**', key: '2' },
      { role: 'assistant', text, key: '3' },
    ]
    return data
  }
  await f.page.getByText('Remote access', { exact: true }).click()
  const answer = f.page.locator('.thread .assistant')
  await answer.waitFor()
  return answer
}

export function registerFormat(mobile) {
  mobile('assistant Markdown fits a narrow transcript and copies code verbatim', async (f) => {
    const { page } = f
    await page.setViewportSize({ width: 320, height: 800 })
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (value) => { window.copied = value } },
      })
    })
    const code = 'const msg = "' + 'x'.repeat(90) + '"'
    const answer = await open(f, [
      '## Summary', '', '> **Done**', '', '- *Try* `msg`', '',
      '| Name | Value |', '| --- | ---: |', '| test | ' + 'x'.repeat(100) + ' |', '',
      '```ts', code, '```',
    ].join('\n'))
    for (const selector of ['h2', 'blockquote strong', 'li em', 'li code', 'table td', 'pre code span']) {
      assert.ok(await answer.locator(selector).count(), selector)
    }
    assert.equal(await page.locator('.user > div').textContent(), '**literal**')
    await page.locator('.thread details summary').click()
    assert.equal(await page.locator('.thread details pre').textContent(), '**literal**')
    for (const selector of ['table', 'pre code']) {
      assert.ok(await answer.locator(selector).evaluate(({ parentElement: p }) => p.scrollWidth > p.clientWidth))
    }
    assert.ok(await page.locator('.thread').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await answer.getByText('ts', { exact: true }).waitFor()
    await answer.getByRole('button', { name: 'Copy', exact: true }).click()
    await answer.getByText('Copied', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.copied), code)
  })

  mobile('nested assistant quotes and lists keep copy reachable at 320px', async (f) => {
    await f.page.setViewportSize({ width: 320, height: 800 })
    const quote = '> '.repeat(10)
    const list = Array.from({ length: 10 }, (_, i) => '  '.repeat(i) + '- Step')
    const fence = ['```js', 'const result = 42', '```'].map((line) => ' '.repeat(20) + line)
    const answer = await open(f, [...list, ...fence].map((line) => quote + line).join('\n'))
    assert.equal(await answer.locator('blockquote').count(), 10)
    assert.equal(await answer.locator('ul').count(), 10)
    assert.ok(await f.page.locator('.thread').evaluate((el) => el.scrollWidth <= el.clientWidth))
    const copy = answer.getByRole('button', { name: 'Copy', exact: true })
    assert.ok(await copy.evaluate((el) => el.getBoundingClientRect().right <= innerWidth))
    await copy.click({ trial: true })
  })

  mobile('assistant HTML stays visible as literal text without image requests', async (f) => {
    const requests = []
    f.page.on('request', (request) => {
      if (request.url().endsWith('/inert.png')) requests.push(request.url())
    })
    const html = '<div>Deployment failed</div>'
    const answer = await open(f, html + '\n<img src="/inert.png">')
    assert.ok((await answer.innerText()).includes(html))
    assert.equal(await answer.locator('.answer div, img').count(), 0)
    assert.deepEqual(requests, [])
  })

  mobile('assistant links opt in to HTTP only and images stay inert', async (f) => {
    const answer = await open(f, [
      '[docs](https://example.invalid/) [local](file:///a) [relative](/bad) [scheme](//bad)',
      '[bad](javascript:alert(1)) [data](data:text/html,test) ![alt](https://example.invalid/a)',
      '<img src="/a" onerror="alert(1)">',
    ].join('\n'))
    assert.equal(await answer.locator('img,script,[style]').count(), 0)
    const link = answer.locator('a')
    assert.equal(await link.count(), 1)
    assert.equal(await link.getAttribute('href'), 'https://example.invalid/')
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer')
    assert.equal(await link.getAttribute('referrerpolicy'), 'no-referrer')
  })

  mobile('excessively nested assistant content falls back to intact plain text', async (f) => {
    const text = '> '.repeat(500) + '**nested**'
    const answer = await open(f, text)
    assert.equal(await answer.locator('blockquote').count(), 0)
    assert.ok((await answer.textContent()).endsWith(text))
  })
}
