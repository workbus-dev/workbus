// Ask and Summarize (design/workbus.md §12 phase 6 step 6), with Haiku (so it runs only when --only
// names it). A decision thread written in other words than the question: Ask in ⌘K answers citing its
// reply, and the citation opens the thread at that message; Summarize in the thread pane says what it
// came to; a member, signed in as a member (vite dev: x-dev-token), sees neither, and both server
// functions answer them 403; Ops shows the spend of each.
import { browser, hydrated, until } from '../lib.mjs'

export async function run({ page, base, owner, other, run: id, channel, must, step }) {
  const root = (await owner.post('/messages', { channel, text: 'Where should the ledger keep its sealed segments once they go cold? ' + id })).message
  await other.post('/messages', { re: root.id, text: 'Two options: keep them in SQLite forever, or move them out to object storage.' })
  const decision = (await owner.post('/messages', { re: root.id, text: 'Decided: sealed segments move to the R2 bucket after thirty days, and the ledger reads them back by fault. ' + id })).message
  await other.post('/messages', { re: root.id, text: "I'll write the archive job this week; the read-back by fault is still open." })
  const question = 'what happens to old ledger history after a month?'
  // Until search finds the decision for the question (both: meaning takes a moment to index).
  await must('search finds the decision for the question, in other words', await until(async () => (await owner.get('/search?mode=both&limit=8&q=' + encodeURIComponent(question))).hits.some((hit) => hit.id === decision.id), 240_000, 5_000))

  // What Ops counted before (earlier runs today count too).
  const calls = async () => {
    await page.goto(base + '/ops')
    await until(() => page.getByTestId('ops-assist').isVisible(), 15_000)
    const count = async (kind) => Number(/· (\d+) calls?/.exec(await page.getByTestId('assist-' + kind + '-today').innerText().catch(() => ''))?.[1] ?? NaN)
    return { ask: await count('ask'), summarize: await count('summarize') }
  }
  const before = await calls()

  // Ask in ⌘K.
  await page.goto(base + '/')
  await hydrated(page)
  await until(async () => {
    await page.keyboard.press('Meta+K')
    return page.getByLabel('Command').waitFor({ timeout: 700 }).then(() => true, () => false)
  }, 15_000, 0)
  await page.keyboard.type(question)
  const row = page.getByTestId('ask-row')
  await step('⌘K offers the owner "Ask: …"', await until(() => row.isVisible(), 8_000))
  await row.click()
  const answer = page.getByTestId('assist-answer')
  await until(() => answer.isVisible(), 60_000)
  const said = await answer.innerText().catch(() => '')
  const cites = await answer.locator('a[data-cite]').evaluateAll((links) => links.map((link) => link.dataset.cite))
  await step('Ask answers, citing the decision', cites.includes('#' + decision.id) && /R2|object storage|bucket/i.test(said), { said, cites })
  await answer.locator('a[data-cite="#' + decision.id + '"]').first().click()
  await step('its citation opens the thread at that message', await until(async () => page.url().includes('thread=' + root.id) && page.url().includes('at=' + decision.id) && (await page.locator('[data-at=yes]').getAttribute('data-id').catch(() => null)) === decision.id, 10_000), page.url())

  // Summarize in the thread pane.
  await page.getByTestId('summarize').click()
  const summary = page.getByTestId('summary').getByTestId('assist-answer')
  await until(() => summary.isVisible(), 60_000)
  const sum = await summary.innerText().catch(() => '')
  await step('Summarize says what the thread came to', /R2|bucket|object storage/i.test(sum) && /archive job|open|read/i.test(sum), sum)
  const again = await page.evaluate(async (thread) => (await (await fetch('/api/summarize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ thread }) })).json()).cached, root.id)
  await step('asked again before the thread moves on, the kept summary answers (no new call)', again === true)

  // Ops: one more of each (the kept summary was no call), each apart, with its spend.
  const after = await calls()
  const today = { ask: await page.getByTestId('assist-ask-today').innerText(), summarize: await page.getByTestId('assist-summarize-today').innerText(), before, after }
  await step('Ops counts the one Ask and the one Summarize, apart, with their spend today', after.ask === before.ask + 1 && after.summarize === before.summarize + 1 && /\$|</.test(today.ask) && /\$|</.test(today.summarize), today)

  // A summary the model wrote with a little markdown and a bare (#id): drawn bold, not as asterisks,
  // and the bare #id it was given a link, as a bracketed one is (as on workbus.dev: "**Decision (#2351, …):**").
  const d = decision.id
  const marked = { thread: root.id, last: d, omitted: 0, cached: false, answer: { text: '**Decision (#' + d + '):** sealed segments go to R2 (#' + d + '); still open [#' + d + '].', cites: [{ cite: '#' + d, link: { kind: 'message', thread: root.id, id: d } }], dropped: [] } }
  await page.route('**/api/summarize', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(marked) }))
  await page.goto(base + '/?thread=' + root.id)
  await hydrated(page)
  await page.getByTestId('summarize').click()
  const drawn = page.getByTestId('summary').getByTestId('assist-answer')
  await until(() => drawn.isVisible(), 8_000)
  const look = { text: await drawn.innerText(), bold: await drawn.locator('strong').allInnerTexts(), links: await drawn.locator('a[data-cite]').count() }
  await step('a summary with **bold** and a bare (#id) draws bold, and links every #id it was given', !look.text.includes('**') && look.bold.some((one) => one.includes('Decision')) && look.links === 3, look)
  await page.unroute('**/api/summarize')

  // The gateway failing: each says so (its 502's error), in the panel and in the strip.
  const failed = { status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'the model could not be asked: the gateway answered 500' }) }
  await page.route('**/api/ask', (route) => route.fulfill(failed))
  await page.route('**/api/summarize', (route) => route.fulfill(failed))
  await page.goto(base + '/?thread=' + root.id)
  await hydrated(page)
  await until(async () => {
    await page.keyboard.press('Meta+K')
    return page.getByLabel('Command').waitFor({ timeout: 700 }).then(() => true, () => false)
  }, 15_000, 0)
  await page.keyboard.type(question)
  await until(() => row.isVisible(), 8_000)
  await row.click()
  const askError = page.getByTestId('ask-error')
  await step("when the model can't be asked, the Ask panel says so", await until(async () => (await askError.innerText().catch(() => '')).includes('could not be asked'), 8_000), await askError.innerText().catch(() => null))
  await page.keyboard.press('Escape')
  await page.getByTestId('summarize').click()
  const sumError = page.getByTestId('summary-error')
  await step('and so does the Summary strip', await until(async () => (await sumError.innerText().catch(() => '')).includes('could not be asked'), 8_000), await sumError.innerText().catch(() => null))
  await page.unroute('**/api/ask')
  await page.unroute('**/api/summarize')

  // A member: neither in the UI, and both server functions answer 403.
  const memberToken = process.env.WORKBUS_OTHER_TOKEN
  if (process.env.WORKBUS_ACCESS_TOKEN || !memberToken) return console.log('skip  a member in the browser: only in vite dev, where x-dev-token signs in as them')
  const as = await browser({ base })
  try {
    await as.context.setExtraHTTPHeaders({ 'x-dev-token': memberToken })
    const member = as.page
    await member.goto(base + '/?thread=' + root.id)
    await hydrated(member)
    await member.getByTestId('conversation').waitFor({ timeout: 15_000 })
    await member.waitForTimeout(1_000)
    await step("a member's thread pane has no Summarize", (await member.getByTestId('summarize').count()) === 0)
    await until(async () => {
      await member.keyboard.press('Meta+K')
      return member.getByLabel('Command').waitFor({ timeout: 700 }).then(() => true, () => false)
    }, 15_000, 0)
    await member.keyboard.type(question)
    await member.waitForTimeout(1_500)
    await step("a member's ⌘K has no Ask", (await member.getByTestId('ask-row').count()) === 0)
    const refused = await member.evaluate(async (thread) => {
      const post = async (path, body) => {
        const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        return { status: response.status, body: await response.text() }
      }
      return { ask: await post('/api/ask', { q: 'what happens to old ledger history?' }), summarize: await post('/api/summarize', { thread }) }
    }, root.id)
    await step('both server functions answer a member 403', refused.ask.status === 403 && refused.summarize.status === 403 && !/R2|bucket/.test(refused.ask.body + refused.summarize.body), refused)
  } finally {
    await as.instance.close()
  }
}
