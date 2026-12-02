// Search (design/workbus.md §12 phase 6 step 4): ⌘K's hits as you type, a doc's section hit opening the
// doc at that section, a phrase finding its thread and opening it at the message; /search's filters
// narrowing as q's syntax says; a member, signed in as a member (vite dev: x-dev-token), never seeing
// the owner's DM in ⌘K or /search; and Ops showing what search's embedding costs. Words find all of
// it at once; meaning has its own live check (packages/workbus/scripts/search-meaning-check.mjs).
import { browser, hydrated, until } from '../lib.mjs'

export async function run({ page, base, owner, other, run: id, channel, must, step }) {
  const word = 'okapi' + id.replace(/[^a-z0-9]/g, '')
  const doc = (await owner.post('/docs', { channel: 'checks/search', slug: 'runbook-' + id, body: '# Runbook ' + id + '\n\nHow we ship.\n\n## Rollback\n\nRevert the ' + word + ' canary within five minutes.\n\n## Monitoring\n\nWatch the error rate.\n' })).message
  const root = (await owner.post('/messages', { channel, text: 'Where does the threshold stand? ' + id })).message
  const reply = (await other.post('/messages', { re: root.id, text: 'The ' + word + ' threshold stays at two percent ' + id })).message
  const task = (await owner.post('/tasks', { channel, text: 'Tidy the ' + word + ' dashboards ' + id })).task
  const dm = (await owner.post('/messages', { channel: 'dm/ada', text: 'A private ' + word + ' plan for ada ' + id })).message
  // Until the index has them (a moment after each write).
  await must('the board finds what was written', await until(async () => (await owner.get('/search?q=' + encodeURIComponent(word) + '&mode=words')).hits.length >= 4, 20_000))

  await page.goto(base + '/')
  await hydrated(page)
  const palette = page.locator('[cmdk-list]')
  const open = async () => {
    await palette.waitFor({ state: 'hidden' }).catch(() => {})
    await until(async () => {
      if (await palette.isVisible()) return true
      await page.keyboard.press('Meta+K')
      return page.getByLabel('Command').waitFor({ timeout: 700 }).then(() => true, () => false)
    }, 15_000, 0)
  }
  // ⌘K: a doc's section, marked words, and opening it at the section.
  await open()
  await page.keyboard.type('revert ' + word)
  const sectionHit = page.locator('[data-testid=search-hit]', { hasText: 'Rollback' }).first()
  await step("⌘K shows a doc's section as a hit, as you type", await until(() => sectionHit.isVisible(), 10_000))
  const marked = await sectionHit.locator('mark').allInnerTexts().catch(() => [])
  await step('with the words it matched marked in its snippet', marked.map((one) => one.toLowerCase()).includes(word), marked)
  await sectionHit.click()
  await step('choosing it opens the doc at that section', await until(async () => page.url().includes('thread=' + doc.id) && decodeURIComponent(page.url()).includes('#runbook-' + id.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '/rollback') || (await page.locator('[data-named=yes]').count()) > 0, 8_000), page.url())
  await step('the section is the one shown, marked', await until(async () => (await page.locator('[data-named=yes]').getAttribute('data-section').catch(() => '')).endsWith('/rollback'), 8_000), await page.locator('[data-named=yes]').getAttribute('data-section').catch(() => null))

  // A phrase: the reply, opened in its thread at the message.
  await open()
  await page.keyboard.type('"threshold stays at two percent ' + id + '"')
  const replyHit = page.locator('[data-testid=search-hit]', { hasText: 'stays at two percent' }).first()
  await step('a phrase finds its reply', await until(() => replyHit.isVisible(), 10_000))
  await replyHit.click()
  await step('which opens its thread at that message', await until(async () => page.url().includes('thread=' + root.id) && page.url().includes('at=' + reply.id) && (await page.locator('[data-at=yes]').getAttribute('data-id').catch(() => null)) === reply.id, 8_000), page.url())

  // /search: the filters narrow as q's syntax says.
  const results = page.getByTestId('search-result')
  const shown = async () => (await results.evaluateAll((items) => items.map((item) => ({ id: item.dataset.id, kind: item.dataset.kind, channel: item.dataset.channel }))))
  await page.goto(base + '/search?q=' + encodeURIComponent(word) + '&mode=words')
  await until(async () => (await results.count()) >= 4, 10_000)
  const all = await shown()
  await step('/search lists every hit for q', [doc.id, reply.id, task.id, dm.id].every((one) => all.some((hit) => hit.id === one)), all)
  await page.getByTestId('filter-is').selectOption('task')
  await until(async () => (await shown()).every((hit) => hit.kind === 'task') && (await results.count()) > 0, 8_000)
  await step('a kind narrows to that kind (is:task)', JSON.stringify(await shown()) === JSON.stringify([{ id: task.id, kind: 'task', channel }]) && (await page.getByTestId('search-q').innerText()).includes('is:task'), await shown())
  await page.getByTestId('filter-is').selectOption('')
  await page.getByTestId('filter-in').selectOption('checks/search')
  await until(async () => (await shown()).every((hit) => hit.channel === 'checks/search') && (await shown()).some((hit) => hit.id === doc.id), 8_000)
  await step('a channel narrows to it (in:checks/search)', (await shown()).every((hit) => hit.channel === 'checks/search') && (await shown()).some((hit) => hit.id === doc.id), await shown())
  await page.getByTestId('filter-in').selectOption('')
  await page.getByTestId('filter-from').selectOption(other.handle)
  await until(async () => (await shown()).length === 1, 8_000)
  await step('a person narrows to what they wrote (from:@' + other.handle + ')', JSON.stringify((await shown()).map((hit) => hit.id)) === JSON.stringify([reply.id]), await shown())
  await page.getByTestId('filter-from').selectOption('')
  await page.getByTestId('filter-before').fill('2000-01-01')
  await step('a date narrows (before:2000-01-01: nothing)', await until(() => page.getByTestId('search-none').isVisible(), 8_000))
  await page.goto(base + '/search?q=' + encodeURIComponent('nothing like this ' + id) + '&mode=words')
  await step('an empty answer says so', await until(() => page.getByTestId('search-none').isVisible(), 8_000))

  // Ops: what search's embedding costs, per board.
  await page.goto(base + '/ops')
  const costs = page.getByTestId('ops-search')
  await until(() => costs.isVisible(), 15_000)
  const row = costs.locator('tr[data-board=bus]')
  const text = (await row.innerText().catch(() => '')).replace(/\s+/g, ' ')
  await step("Ops shows search's embedding cost for /b/bus: indexing and queries", /\$\d/.test(text) && /tokens/.test(text) && /quer/.test(text), text)

  // A member, signed in as a member: the owner's DM never shows, in ⌘K or /search.
  const memberToken = process.env.WORKBUS_OTHER_TOKEN
  if (process.env.WORKBUS_ACCESS_TOKEN || !memberToken) return console.log('skip  a member in the browser: only in vite dev, where x-dev-token signs in as them')
  const as = await browser({ base })
  try {
    await as.context.setExtraHTTPHeaders({ 'x-dev-token': memberToken })
    const member = as.page
    await member.goto(base + '/search?q=' + encodeURIComponent(word) + '&mode=words')
    await hydrated(member)
    const memberResults = member.getByTestId('search-result')
    await until(async () => (await memberResults.count()) >= 3, 10_000)
    const seen = await memberResults.evaluateAll((items) => items.map((item) => item.dataset.id))
    const pageText = await member.locator('body').innerText()
    await step("a member's /search finds the rest, never the owner's DM", seen.includes(reply.id) && !seen.includes(dm.id) && !pageText.includes('private ' + word) && !pageText.includes('dm/ada'), seen)
    const memberPalette = member.locator('[cmdk-list]')
    await until(async () => {
      if (await memberPalette.isVisible()) return true
      await member.keyboard.press('Meta+K')
      return member.getByLabel('Command').waitFor({ timeout: 700 }).then(() => true, () => false)
    }, 15_000, 0)
    await member.keyboard.type('private ' + word + ' plan')
    await until(async () => (await member.locator('[cmdk-group]', { hasText: 'Search: ' }).count()) > 0, 8_000)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    // Its hits (not the query it echoes): none is the DM, nor says anything of it.
    const hits = await member.locator('[data-testid=search-hit]').allInnerTexts()
    await step("a member's ⌘K shows no sign of it: no hit from the DM", !hits.some((hit) => hit.includes('dm/ada') || hit.includes('for ada')), hits)
    // The same query, as the owner: the DM is a hit there.
    const ownerHits = (await owner.get('/search?q=' + encodeURIComponent('private ' + word + ' plan') + '&mode=words')).hits.map((hit) => hit.id)
    await step('(the owner, asking the same, finds it)', ownerHits.includes(dm.id), ownerHits)
  } finally {
    await as.instance.close()
  }
}
