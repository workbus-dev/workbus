// Apps and the Powerbox (design/workbus.md §7.2), in the browser: a spec doc's manifest asks for two
// wants, and each is a card in the owner's inbox ("App access: Lets the app … read in eng/."). It opens
// in the thread pane as an approval card; Approve grants it, and the /apps page shows it granted with a
// Revoke; Revoke takes it back (declined, with Ask again); Ask again makes a new card; and a card
// declined from the /apps page stays declined. No model, no app code: the cards and the grants alone.
import { hydrated, until } from '../lib.mjs'

export async function run({ page, base, owner, run: id, step, must }) {
  const name = 'brw-' + id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20)
  const manifest = { name: 'Browser ' + id, board: { 'eng/': ['read'] }, egress: ['example.com'] }
  const doc = (await owner.post('/docs', { channel: 'apps', slug: name, body: '# Browser ' + id + '\n\n```json#app@2\n' + JSON.stringify(manifest) + '\n```\n' })).message
  const row = (key) => page.locator('[data-app="' + name + '"] [data-want="' + key + '"]')
  const state = (key) => row(key).getAttribute('data-state').catch(() => null)

  await page.goto(base + '/apps')
  await hydrated(page)
  await must('the /apps page lists the app', await until(async () => (await page.locator('[data-app="' + name + '"]').count()) === 1, 15_000))
  await step('with a card asked for each want', await until(async () => (await state('board:eng/')) === 'asked' && (await state('egress:example.com')) === 'asked', 15_000), [await state('board:eng/'), await state('egress:example.com')])
  await step('each in plain words', (await row('egress:example.com').innerText()).includes('Lets the app ' + name + ' reach example.com: any request, with whatever it sends.'), await row('egress:example.com').innerText())
  const card = await row('board:eng/').locator('[data-action=open]').innerText().then((text) => /#(\d+)/.exec(text)?.[1] ?? null)

  await page.goto(base + '/')
  await hydrated(page)
  const item = page.locator('[data-testid=inbox] [data-item="' + card + '"]')
  await step('the card is in the inbox', await until(async () => (await item.count()) === 1, 10_000), card)
  await step('saying what the app asks for', (await item.innerText()).includes('App access: Lets the app ' + name + ' read in eng/.'), await item.innerText().catch(() => ''))
  await item.click()
  const approval = page.locator('[data-testid=approval][data-kind=capability]')
  await step('it opens as an approval card', await until(() => approval.isVisible(), 5_000))
  await approval.getByRole('button', { name: /Approve/ }).click()
  await step('Approve answers it on the board', await until(async () => (await owner.get('/messages/' + card + '?limit=1')).message.task.answer?.decision === 'approved', 8_000))

  await page.goto(base + '/apps')
  await hydrated(page)
  await step('/apps shows the want granted, with a Revoke', await until(async () => (await state('board:eng/')) === 'granted' && (await row('board:eng/').locator('[data-action=revoke]').count()) === 1, 10_000), await state('board:eng/'))
  await row('board:eng/').locator('[data-action=revoke]').click()
  await step('Revoke takes it back: declined, with Ask again', await until(async () => (await state('board:eng/')) === 'declined' && (await row('board:eng/').locator('[data-action=ask]').count()) === 1, 8_000), await state('board:eng/'))
  await row('board:eng/').locator('[data-action=ask]').click()
  await step('Ask again makes a new card', await until(async () => (await state('board:eng/')) === 'asked', 8_000), await state('board:eng/'))

  await row('egress:example.com').locator('[data-action=open]').click()
  await step('a card opens from /apps in the thread pane', await until(() => approval.isVisible(), 5_000))
  await approval.getByRole('button', { name: /Decline/ }).click()
  await page.reload()
  await hydrated(page)
  await step('Decline leaves the want declined', await until(async () => (await state('egress:example.com')) === 'declined', 10_000), await state('egress:example.com'))
  void doc
}
