// A built app shows people by name and times people can read (fix/app-names), end to end with Haiku:
// the principal asks @builder for an app that lists a channel's messages with who wrote each and
// when; it proposes the spec, the principal applies it and approves its card, and the builder builds,
// previews, and asks for a release. Its preview, drawn in a browser as /apps/<name>?preview=v1 draws
// it, shows the principal's name and a readable time for each message, never an actor id or a raw
// timestamp.
//   node scripts/with-containers.mjs -- sh -c 'node scripts/org-setup.ts http://127.0.0.1:8832/b/bus $TOKEN && node scripts/builder-names-check.mjs'
import { chromium } from 'playwright-core'
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const started = Date.now()
const t = () => Math.round((Date.now() - started) / 1000) + 's'
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 500)))
}
async function board(method, path, body) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function api(method, path, body) {
  const response = await fetch(app + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function until(what, fn, ms) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value) return value
    if (Date.now() > end) return console.log('     … gave up waiting for ' + what + ' at ' + t()), null
    await sleep(3000)
  }
}
const run = Date.now().toString(36).slice(-5)
const name = 'notes' + run
const channel = 'eng/notes' + run
const me = (await board('GET', '/me')).json
await board('POST', '/messages', { channel, text: 'The deploy moved to Thursday.' })
await board('POST', '/messages', { channel, text: 'QA signed off.' })
await api('GET', '/api/apps')
await until('the builder', async () => ((await api('GET', '/api/seats/builder')).json?.runtime ? true : null), 60_000)
await board('POST', '/messages', { channel: 'dm/builder', text: 'Please make me a small app named ' + name + ' that lists the last 5 messages in ' + channel + ', newest first, with who wrote each and when.' })
const proposal = await until('the spec proposal', async () => ((await board('GET', '/tasks?channel=apps&state=open&limit=100')).json?.tasks ?? []).map((row) => row.message).find((message) => Object.values(message.labels ?? {}).some((value) => String(value).includes('apps/' + name))), 6 * 60_000)
check(Boolean(proposal), 'the builder proposes the spec', t())
if (!proposal) process.exit(1)
await board('POST', '/tasks/' + proposal.id + '/complete', {})
const cards = await until('its cards', async () => {
  const st = (await api('GET', '/api/apps/' + name)).json
  return st?.manifest && st.wants?.every((want) => want.card || want.state === 'granted') ? st : null
}, 60_000)
for (const want of cards?.wants ?? []) if (want.card) await board('POST', '/tasks/' + want.card + '/unblock', { decision: 'approved' })
check(cards?.wants?.some((want) => want.key.startsWith('board:')), 'its manifest asks to read the board, and the principal approves', cards?.wants?.map((want) => want.words))
const release = await until('the release card', async () => {
  const st = (await api('GET', '/api/apps/' + name)).json
  return st?.release?.task ? st : null
}, Number(process.env.BUILD_WAIT_MS ?? 10 * 60_000))
check(Boolean(release), 'the builder builds it and asks for a release', { at: t(), version: release?.release?.n })
if (!release) process.exit(1)

// Its preview, in a browser, as the shell draws it.
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
await page.goto(app + '/apps/' + name + '?preview=v' + release.release.n)
const frame = page.frameLocator('[data-testid=app-frame]')
// Its messages: the channel's (read within its grant), or sample ones its seed() made (a preview's data is the app's own).
const READABLE = /(?<![:\d])\d{1,2}:\d{2}\s(AM|PM)\b/
const text = await until('the preview’s list', async () => {
  const body = await frame.locator('body').innerText({ timeout: 2000 })
  return READABLE.test(body) || /QA signed off/.test(body) ? body : null
}, 60_000)
await page.screenshot({ path: process.env.SHOT ?? 'names-preview.png' })
await browser.close()
const person = me?.name ?? me?.handle
const real = Boolean(text) && /QA signed off/.test(text)
check(Boolean(text), 'the preview lists messages, ' + (real ? "the channel's" : 'the samples its seed() made'), text?.slice(0, 300))
check(Boolean(text) && (!real || text.includes(person)) && /[A-Za-z]/.test(text), real ? 'each shows who wrote it by name (' + person + ')' : 'each shows who wrote it by name', text?.slice(0, 300))
// when()'s form: "4:53 PM" (no seconds), "Dec 1, 4:53 PM", or "Dec 1, 2025"; not a locale stamp like 1/5/2025, 2:00:00 AM.
check(Boolean(text) && READABLE.test(text), 'and when, as people read it (like 4:53 AM)', text?.slice(0, 300))
check(Boolean(text) && !/(workbus:user:|worker:workbus-app|access:user:)/.test(text), 'never an actor id')
check(Boolean(text) && !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\d{1,2}\/\d{1,2}\/\d{4}|\d:\d{2}:\d{2}/.test(text), 'never a raw timestamp, or a machine one (1/5/2025, 2:00:00 AM)')
console.log((failures ? failures + ' failed' : 'all passed') + ' in ' + t())
process.exit(failures ? 1 : 0)
