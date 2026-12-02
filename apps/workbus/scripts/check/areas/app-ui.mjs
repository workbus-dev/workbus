// An app's UI (design/workbus.md §7.3), in the browser: a hand-written app whose version carries a UI
// that calls one of its methods and draws the answer. At /apps/<name> the UI runs in a frame whose
// origin is opaque; it can reach nothing (fetch, XHR, a WebSocket, an image from another host, a form
// post, navigating itself or the top window); it reads none of the shell's cookies, storage, or DOM;
// its RPC works, and a method head doesn't name, or an answer that isn't data, is refused; a member and
// a cross-site call are refused; and moving head changes the UI. The UI reports what it tried in
// data-* attributes on its own <body>; the shell's network is watched too, so a probe can't pass by
// claiming it was blocked.
import { hydrated, until } from '../lib.mjs'

const APP = `import { DurableObject } from 'cloudflare:workers'
export class App extends DurableObject {
  async count(by) {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS hits (n INTEGER NOT NULL)')
    this.ctx.storage.sql.exec('INSERT INTO hits (n) VALUES (?)', Number(by) || 1)
    return { version: VERSION, count: this.ctx.storage.sql.exec('SELECT sum(n) AS n FROM hits').one().n }
  }
  async keys() { return Object.keys(this.env).sort() }
  async secret() { return 'reached a method head does not name' }
  async stub() { return () => 'a function, not data' }
}
`

/** The UI: its probes run at once, their outcomes on <body data-*>; then it counts through its RPC and draws the answer. */
const UI = (version) => `<!doctype html><html><head><title>Counter</title></head><body>
<h1 id="title">Counter ${version}</h1><p id="count">…</p>
<script>
const mark = (key, value) => { document.body.dataset[key] = String(value) }
addEventListener('securitypolicyviolation', (event) => mark('csp' + event.effectiveDirective.replace(/-(.)/g, (_, c) => c.toUpperCase()), 'blocked'))
mark('origin', self.origin)
try { mark('cookie', 'read ' + document.cookie) } catch { mark('cookie', 'blocked') }
try { mark('storage', 'read ' + localStorage.length) } catch { mark('storage', 'blocked') }
try { mark('parentDom', 'read ' + parent.document.title) } catch { mark('parentDom', 'blocked') }
try { top.location.href = 'https://example.com/?probe=top'; mark('topNav', 'tried') } catch { mark('topNav', 'blocked') }
fetch('https://example.com/?probe=fetch').then(() => mark('fetch', 'sent'), () => mark('fetch', 'blocked'))
try { const x = new XMLHttpRequest(); x.onerror = () => mark('xhr', 'blocked'); x.onload = () => mark('xhr', 'sent'); x.open('GET', 'https://example.com/?probe=xhr'); x.send() } catch { mark('xhr', 'blocked') }
try { const w = new WebSocket('wss://example.com/?probe=ws'); w.onerror = () => mark('ws', 'blocked'); w.onopen = () => mark('ws', 'open') } catch { mark('ws', 'blocked') }
const image = new Image(); image.onerror = () => mark('img', 'blocked'); image.onload = () => mark('img', 'loaded'); image.src = 'https://example.com/favicon.ico?probe=img'
const form = document.createElement('form'); form.method = 'post'; form.action = 'https://example.com/?probe=form'; document.body.append(form)
try { form.submit(); mark('form', 'tried') } catch { mark('form', 'blocked') }
workbus.call('count', 1).then((answer) => { document.getElementById('count').textContent = 'count ' + answer.count; mark('rpc', answer.version + ':' + answer.count) }, (error) => mark('rpc', 'error ' + error.message))
workbus.app.keys().then((keys) => mark('keys', keys.join(',')), (error) => mark('keys', 'error ' + error.message))
workbus.call('secret').then(() => mark('secret', 'allowed'), (error) => mark('secret', 'refused ' + error.message))
workbus.call('stub').then(() => mark('stub', 'allowed'), (error) => mark('stub', 'refused ' + error.message))
workbus.call('count', () => 1).then(() => mark('fnArg', 'allowed'), (error) => mark('fnArg', 'refused ' + error.message))
<\/script></body></html>`

/** Polls until fn answers something truthy, and answers it (or null when the time is up). */
async function poll(fn, ms = 10_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value ?? null
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

export async function run({ page, base, owner, run: id, step, must }) {
  const name = 'ui-' + id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20)
  const api = async (method, path, data, headers = {}) => {
    const response = await page.request.fetch(base + path, { method, headers: { ...headers, ...(data ? { 'content-type': 'application/json' } : {}) }, ...(data ? { data: JSON.stringify(data) } : {}) })
    return { status: response.status(), json: await response.json().catch(() => null) }
  }
  const version = (v) => ({ mainModule: 'app.js', modules: { 'app.js': 'const VERSION = ' + JSON.stringify(v) + '\n' + APP }, methods: ['count', 'keys', 'stub'], ui: UI(v) })
  await owner.post('/docs', { channel: 'apps', slug: name, body: '# UI ' + id + '\n\n```json#app@2\n' + JSON.stringify({ name: 'UI ' + id, board: { 'eng/': ['read'] } }) + '\n```\n' })
  // Its one want, approved, so its methods run with a grant (BOARD): through the card, as the principal would.
  const card = await poll(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.[0]?.card, 15_000)
  await owner.post('/tasks/' + card + '/unblock', { decision: 'approved' })
  const v1 = await api('POST', '/api/apps/' + name + '/versions', version('v1'))
  // Head moves only by an applied release card (design/workbus.md §7.4).
  const release = async (hash) => {
    const asked = await api('POST', '/api/apps/' + name + '/releases', { version: hash })
    await owner.post('/tasks/' + asked.json.task + '/unblock', { decision: 'approved' })
    return poll(async () => (await api('GET', '/api/apps/' + name)).json?.head === hash, 15_000)
  }
  await release(v1.json.hash)
  await must('a version with a UI installs and is head', v1.status === 200 && (await api('GET', '/api/apps/' + name + '/ui')).json?.ui?.includes('Counter v1'))

  // Anything that reaches a host other than the page's own is a leak: watched for the whole area. Chromium
  // reports a request the CSP stopped as begun and then failed ("csp"), so a leak is one that finished,
  // or one that failed for any other reason (it may have left).
  const own = new URL(base).host
  const out = []
  const other = (request) => {
    const url = new URL(request.url())
    return url.protocol.startsWith('http') && url.host !== own
  }
  const finished = (request) => other(request) && out.push(request.url())
  const failed = (request) => other(request) && !/^(csp|blockedbyclient|net::ERR_BLOCKED_BY_CSP)$/i.test(request.failure()?.errorText ?? '') && out.push(request.url() + ' (' + request.failure()?.errorText + ')')
  page.on('requestfinished', finished)
  page.on('requestfailed', failed)
  await page.goto(base + '/apps/' + name)
  await hydrated(page)
  const frame = page.frameLocator('[data-testid=app-frame]')
  const body = frame.locator('body')
  const mark = (key) => body.getAttribute('data-' + key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())).catch(() => null)
  await must('the app page draws its UI in a frame', await until(async () => (await frame.locator('#title').textContent().catch(() => null)) === 'Counter v1', 15_000))
  const iframe = page.locator('[data-testid=app-frame]')
  await step('the frame is sandboxed with allow-scripts alone, and srcdoc', (await iframe.getAttribute('sandbox')) === 'allow-scripts' && (await iframe.getAttribute('srcdoc'))?.startsWith('<!doctype html>'), await iframe.getAttribute('sandbox'))
  await step('its origin is opaque ("null")', (await mark('origin')) === 'null', await mark('origin'))
  await step('its RPC call works: it counts, and draws the answer', await until(async () => (await mark('rpc')) === 'v1:1' && (await frame.locator('#count').textContent()) === 'count 1', 10_000), await mark('rpc'))
  await step('its methods run with its grants (BOARD, from the approved card)', (await poll(() => mark('keys'))) === 'APP,BOARD', await mark('keys'))
  await step('a method head doesn’t name is refused', /^refused .*isn't one of/.test((await poll(() => mark('secret'))) ?? ''), await mark('secret'))
  await step('an answer that isn’t data is refused', /^refused .*isn't data/.test((await poll(() => mark('stub'))) ?? ''), await mark('stub'))
  await step('an argument that isn’t data never leaves the frame', /^refused/.test((await poll(() => mark('fnArg'))) ?? ''), await mark('fnArg'))
  for (const probe of ['fetch', 'xhr', 'ws', 'img']) await step('its ' + probe + ' to another host is blocked', (await poll(() => mark(probe), 8_000)) === 'blocked', await mark(probe))
  await step('its CSP reported the blocked connects and image', (await mark('cspconnectSrc')) === 'blocked' && (await mark('cspimgSrc')) === 'blocked', { connect: await mark('cspconnectSrc'), img: await mark('cspimgSrc') })
  await step('it can’t read the shell’s cookies, storage, or DOM', (await mark('cookie')) === 'blocked' && (await mark('storage')) === 'blocked' && (await mark('parentDom')) === 'blocked', [await mark('cookie'), await mark('storage'), await mark('parentDom')])
  await step('nor navigate the top window', new URL(page.url()).pathname === '/apps/' + name, page.url())
  // Navigating itself away (a link, location, a meta refresh) is the parent's frame-src to stop.
  const child = page.frames().find((one) => one !== page.mainFrame())
  await child?.evaluate(() => void (location.href = 'https://example.com/?probe=self')).catch(() => {})
  await page.waitForTimeout(1500)
  const landed = page.frames().find((one) => one !== page.mainFrame())?.url() ?? ''
  await step('nor navigate itself to another host (the shell’s frame-src)', !landed.startsWith('https://example.com') && !out.some((url) => url.includes('probe=self')), { landed, out })
  await step('and the page asked no other host for anything: not the probes, not the form post', out.length === 0, out)

  // The API behind it: the owner's alone, and same-site.
  const asMember = await api('POST', '/api/apps/' + name + '/call', { method: 'count', args: [1] }, { 'x-dev-token': process.env.WORKBUS_OTHER_TOKEN ?? '' })
  await step('a member’s call is refused', asMember.status === 403, asMember)
  const crossSite = await api('POST', '/api/apps/' + name + '/call', { method: 'count', args: [1] }, { 'sec-fetch-site': 'cross-site' })
  const otherOrigin = await api('POST', '/api/apps/' + name + '/call', { method: 'count', args: [1] }, { origin: 'https://evil.example' })
  await step('a call from another site is refused', crossSite.status === 403 && otherOrigin.status === 403, [crossSite.status, otherOrigin.status])
  const reserved = await api('POST', '/api/apps/' + name + '/call', { method: 'fetch', args: [] })
  await step('fetch, and anything head doesn’t name, isn’t callable even by the owner', reserved.status === 403, reserved)

  // A new head: a new UI.
  const v2 = await api('POST', '/api/apps/' + name + '/versions', version('v2'))
  // Its preview first: the same frame, on a Facet of its own (nothing seeded, so it starts from nothing), never the live data.
  await page.goto(base + '/apps/' + name + '?preview=v2')
  await hydrated(page)
  await step('a candidate previews at ?preview=v2, marked as a preview', await poll(async () => (await page.getByTestId('app-preview').isVisible()) && (await frame.locator('#title').textContent()) === 'Counter v2', 15_000))
  await step('on its own data, not the live app’s', (await poll(() => mark('rpc'))) === 'v2:1', await mark('rpc'))
  await step('the live app is still v1', (await api('GET', '/api/apps/' + name)).json?.head === v1.json.hash)
  // Its release: a card in the inbox, applied there.
  const asked = await api('POST', '/api/apps/' + name + '/releases', { version: 'v2', notes: 'Counts on.' })
  await page.goto(base + '/')
  await hydrated(page)
  const item = page.locator('[data-testid=inbox] [data-item="' + asked.json?.task + '"]')
  await step('the release is a card in the inbox: "A release to apply: Release v2 of …"', await poll(async () => (await item.count()) === 1 && (await item.innerText()).includes('A release to apply: Release v2 of UI ' + id), 10_000), await item.innerText().catch(() => ''))
  await item.click()
  const releaseCard = page.locator('[data-testid=approval][data-kind=release]')
  await step('it opens as a card with Apply', await poll(() => releaseCard.getByRole('button', { name: /Apply/ }).isVisible(), 5_000))
  const previewLink = releaseCard.locator('[data-testid=release-preview]')
  await step('its preview is a link on the card', (await previewLink.getAttribute('href').catch(() => null))?.endsWith('/apps/' + name + '?preview=v2'), await previewLink.getAttribute('href').catch(() => null))
  const textLink = page.locator('[data-testid=thread-pane] a[href$="/apps/' + name + '?preview=v2"]')
  await step('and in the card’s text in the thread pane', await poll(async () => (await textLink.count()) > 0, 5_000), await textLink.count())
  await releaseCard.getByRole('button', { name: /Apply/ }).click()
  await step('Apply makes v2 live', Boolean(await poll(async () => (await api('GET', '/api/apps/' + name)).json?.head === v2.json.hash, 15_000)))
  await page.goto(base + '/apps/' + name)
  await hydrated(page)
  await hydrated(page)
  await step('moving head changes the UI', await until(async () => (await frame.locator('#title').textContent().catch(() => null)) === 'Counter v2', 15_000))
  // Its data kept: the live count goes on (past the preview's, which started from nothing), on v2's code.
  await step('and the new code answers, its data kept', await until(async () => /^v2:([2-9]|\d{2,})$/.test((await mark('rpc')) ?? ''), 10_000), await mark('rpc'))
  page.off('requestfinished', finished)
  page.off('requestfailed', failed)
}
