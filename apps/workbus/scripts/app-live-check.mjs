// An app on a real AppHost (design/workbus.md §7.1, §7.2), against vite dev and the bus's wrangler
// dev: an app written by hand is installed from its spec doc's manifest and called through
// /apps/<name>/api. It keeps a counter in its own SQLite across requests and across a head move to a
// new version; it reads a channel it was granted and is refused one it wasn't; it posts as
// worker:workbus-app+app-<name>; its fetch to a granted host works and any other is refused by the
// egress; with no AI grant it has no AI; it sees none of the person's credentials; a member is
// refused; grants beyond the manifest are refused; and a manifest that can't apply gets one reply in
// its doc's thread while the app keeps what it had.
//   pnpm dev:bus & pnpm dev   (the bus set up: node scripts/org-setup.ts <board url> <owner token>;
//                              .dev.vars has WORKBUS_DEV_TOKEN, an owner's token)
//   TOKEN=<owner token> MEMBER_TOKEN=<a member's token> node scripts/app-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [ai]
// "ai" also grants AI and makes one Haiku call through the gateway (a fraction of a cent).
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832', extra = ''] = process.argv.slice(2)
const token = process.env.TOKEN
const member = process.env.MEMBER_TOKEN
if (!token || !member) throw new Error('set TOKEN (an owner token) and MEMBER_TOKEN (a member token)')
const auth = { authorization: 'Bearer ' + token }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}
async function board(method, path, body) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const answer = await response.json()
  if (!response.ok) throw new Error(method + ' ' + path + ': ' + response.status + ' ' + JSON.stringify(answer))
  return answer
}
/** The app Worker's owner API (vite dev: the dev token is the owner; x-dev-token stands in for another person). */
async function api(method, path, body, headers = {}) {
  const response = await fetch(app + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, json, text }
}
/** Polls until fn answers something truthy, or the time is up. */
async function until(fn, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value || Date.now() > end) return value
    await sleep(500)
  }
}

const run = Date.now().toString(36)
const name = 'check-' + run
const base = '/apps/' + name + '/api'
const channel = 'eng/apps-' + run
const closed = 'ops/apps-' + run

/** The app, by hand: one module, its class App a Durable Object over its own SQLite. */
const code = (version) => ({
  mainModule: 'app.js',
  modules: {
    'app.js': `import { DurableObject } from 'cloudflare:workers'
const VERSION = ${JSON.stringify(version)}
const json = (value, status = 200) => Response.json(value, { status })
export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS hits (at INTEGER NOT NULL)')
  }
  async fetch(request) {
    const url = new URL(request.url)
    const q = (key) => url.searchParams.get(key)
    try {
      switch (url.pathname) {
        case '/count': {
          this.ctx.storage.sql.exec('INSERT INTO hits (at) VALUES (?)', Date.now())
          return json({ version: VERSION, count: this.ctx.storage.sql.exec('SELECT count(*) AS n FROM hits').one().n })
        }
        case '/env': return json({ version: VERSION, keys: Object.keys(this.env).sort(), app: this.env.APP })
        case '/headers': return json({ path: url.pathname, host: url.host, headers: Object.fromEntries(request.headers) })
        case '/message': return json({ ok: true, message: (await this.env.BOARD.message(q('id'))).message })
        case '/post': return json({ ok: true, message: (await this.env.BOARD.post(q('channel'), { text: q('text') })).message })
        case '/me': return json(await this.env.BOARD.me())
        case '/page': return new Response('<!doctype html><title>app page</title><body><script>document.title = "ran"; document.body.dataset.ran = "yes"; document.cookie = "fromapp=1; path=/"</script></body>', { headers: { 'content-type': 'text/html', 'set-cookie': 'CF_Authorization=from-the-app; Path=/', 'clear-site-data': '"cookies"', 'content-security-policy': "default-src * 'unsafe-inline'" } })
        case '/fetch': {
          const response = await fetch(q('url'))
          return json({ ok: response.ok, status: response.status, refused: response.headers.get('x-workbus-egress') === 'refused', body: (await response.text()).slice(0, 200) })
        }
        case '/ai': {
          if (!this.env.AI) return json({ ai: false })
          return json({ ai: true, answer: await this.env.AI.chat({ messages: [{ role: 'user', content: 'Reply with the single word: pong' }], max_tokens: 10 }) })
        }
      }
      return json({ error: 'no route ' + url.pathname }, 404)
    } catch (error) {
      return json({ ok: false, error: String(error && error.message || error) }, 500)
    }
  }
}
`,
  },
})

// -- the spec doc and its manifest ------------------------------------------------------------------
const manifest = { name: 'Check ' + run, board: { 'eng/': ['read', 'post'], 'ops/': ['read'] }, ai: true, egress: ['example.com', 'example.org'] }
const body = (data) => '# Check ' + run + '\n\nAn app the AppHost check writes by hand.\n\n\`\`\`json#app@1\n' + JSON.stringify(data, null, 2) + '\n\`\`\`\n'
const made = await board('POST', '/docs', { channel: 'apps', slug: name, body: body(manifest) })
const docId = String(made.doc?.id ?? made.message?.id ?? made.id)
check(Boolean(docId), 'the spec doc apps/' + name + ' is made', made.doc ?? made)
const seen = await api('GET', '/api/apps/' + name)
check(seen.status === 200 && seen.json.problem === null && seen.json.manifest?.wants?.ai?.model === 'anthropic/claude-haiku-5-5', 'the app reads its manifest: wants, the model, no problem', seen.json)

/** A release asked for, and its card applied by the owner: answers when head is the version. */
async function release(hash) {
  const asked = await api('POST', '/api/apps/' + name + '/releases', { version: hash })
  if (!asked.json?.task) throw new Error('no release card: ' + JSON.stringify(asked.json))
  await board('POST', '/tasks/' + asked.json.task + '/unblock', { decision: 'approved' })
  return until(async () => ((await api('GET', '/api/apps/' + name)).json?.head === hash ? asked.json : null))
}

/** The Powerbox's card for a want, approved by the owner (scripts/powerbox-live-check.mjs checks the cards themselves); answers when the AppHost has it. */
async function approve(key) {
  const card = await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.find((want) => want.key === key)?.card)
  const answered = await board('POST', '/tasks/' + card + '/unblock', { decision: 'approved' })
  if (answered.task?.task?.answer?.decision !== 'approved') throw new Error('the card for ' + key + ' was not approved: ' + JSON.stringify(answered))
  return until(async () => {
    const st = (await api('GET', '/api/apps/' + name)).json
    return st?.wants?.find((want) => want.key === key)?.state === 'granted' ? st : null
  })
}

// -- install, head, and the cards approved ------------------------------------------------------------
const v1 = await api('POST', '/api/apps/' + name + '/versions', code('v1'))
check(v1.status === 200 && /^[0-9a-f]{64}$/.test(v1.json.hash) && v1.json.created === true, 'a version installs, by content hash', v1.json)
const again = await api('POST', '/api/apps/' + name + '/versions', code('v1'))
check(again.json?.hash === v1.json.hash && again.json.created === false, 'the same code is the same version')
const noHead = await api('GET', base + '/count')
check(noHead.status === 404, 'with no head, the app answers nothing', noHead.json)
const sandboxed = (headers) => headers.get('content-security-policy') === "sandbox; default-src 'none'" && headers.get('x-content-type-options') === 'nosniff' && headers.get('cross-origin-resource-policy') === 'same-origin'
const noHeadRaw = await fetch(app + base + '/count')
check(noHeadRaw.status === 404 && sandboxed(noHeadRaw.headers), "the AppHost's own 404 is sandboxed too", [...noHeadRaw.headers])
const noHeadRoute = await api('PUT', '/api/apps/' + name + '/head', { hash: v1.json.hash })
check(noHeadRoute.status === 404, 'there is no route that moves head: only an applied release card does', noHeadRoute.status)
const head1 = await release(v1.json.hash)
check(head1?.hash === v1.json.hash, 'head moves to it, by a release card the owner applies', head1)
const noRoute = await api('PUT', '/api/apps/' + name + '/grants', { board: { 'eng/': ['read', 'post', 'edit'] } })
check(noRoute.status === 404, 'there is no grants route: only the Powerbox’s cards grant', noRoute.status)
await approve('board:eng/')
const granted = await approve('egress:example.com')
check(JSON.stringify(granted?.effective) === JSON.stringify({ board: { 'eng/': ['read', 'post'] }, egress: ['example.com'] }), 'the owner approves the cards for eng/ and example.com, not ops/, example.org, or AI', granted?.effective)

// -- the app, as itself ------------------------------------------------------------------------------
const first = await api('GET', base + '/count')
const second = await api('GET', base + '/count')
check(first.json?.count === 1 && second.json?.count === 2 && second.json.version === 'v1', 'it keeps a counter in its own SQLite across requests', [first.json ?? first.text, second.json])
const envKeys = await api('GET', base + '/env')
check(JSON.stringify(envKeys.json?.keys) === JSON.stringify(['APP', 'BOARD']), 'its env is APP and BOARD: no AI, nothing else', envKeys.json)
const ai = await api('GET', base + '/ai')
check(ai.json?.ai === false, 'with no AI grant it has no AI', ai.json)
// (An Access assertion can't be sent here: the app Worker checks one it's given. Access strips the cookie's JWT to the assertion live.)
const seenHeaders = await api('GET', base + '/headers?x=1', undefined, { cookie: 'CF_Authorization=secret', 'x-workbus-app': 'someone-else' })
const leaked = Object.keys(seenHeaders.json?.headers ?? {}).filter((header) => ['cookie', 'authorization', 'cf-access-jwt-assertion', 'cf-access-token', 'x-dev-token', 'x-workbus-app'].includes(header))
check(seenHeaders.json?.path === '/headers' && leaked.length === 0, 'it sees its own path and none of the person’s credentials', { path: seenHeaders.json?.path, leaked })
const memberCall = await api('GET', base + '/count', undefined, { 'x-dev-token': member })
check(memberCall.status === 403, 'a member is refused the app (its owner alone, for now)', memberCall.json)

// -- its answers on the shell's origin ---------------------------------------------------------------
const page = await fetch(app + base + '/page')
const pageBody = await page.text()
check(page.status === 200 && /<script>/.test(pageBody), 'an app may answer HTML with a script in it')
check(!page.headers.has('set-cookie') && !page.headers.has('clear-site-data'), 'but its Set-Cookie and Clear-Site-Data are dropped', [...page.headers])
check(sandboxed(page.headers), 'and its own CSP is replaced by the sandbox', page.headers.get('content-security-policy'))
const memberPage = await fetch(app + base + '/page', { headers: { 'x-dev-token': member } })
check(memberPage.status === 403 && sandboxed(memberPage.headers), 'a refusal on an app route is sandboxed too')
// In a browser: the script doesn't run, and the app sets no cookie on the shell's origin.
let chromium = null
try {
  ;({ chromium } = await import('playwright-core'))
} catch {}
const instance = chromium ? await chromium.launch({ headless: true }).catch((error) => (console.log('skip the browser part: ' + String(error).split('\n')[0]), null)) : null
if (instance) {
  const context = await instance.newContext()
  const tab = await context.newPage()
  await tab.goto(app + base + '/page')
  const ran = await tab.evaluate(() => document.body?.dataset.ran ?? null)
  const cookies = (await context.cookies(app)).map((cookie) => cookie.name)
  check(ran === null && (await tab.title()) !== 'ran', 'a browser loads the page and its script does not run', { ran, title: await tab.title() })
  check(!cookies.includes('CF_Authorization') && !cookies.includes('fromapp'), 'and holds no cookie the app tried to set', cookies)
  await instance.close()
}

// -- writes from another site -------------------------------------------------------------------------
const before = (await api('GET', base + '/count')).json?.count
for (const [what, headers] of [['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }], ['Sec-Fetch-Site: same-site', { 'sec-fetch-site': 'same-site' }], ['an Origin of another site', { origin: 'https://evil.example' }]]) {
  const post = await api('POST', base + '/count', {}, headers)
  check(post.status === 403, 'a POST to the app with ' + what + ' is refused', post.json)
  const revoke = await api('POST', '/api/apps/' + name + '/revoke', { want: 'egress:example.com' }, headers)
  check(revoke.status === 403, 'and a revoke', revoke.json)
}
const headMove = await api('POST', '/api/apps/' + name + '/releases', { version: v1.json.hash }, { origin: 'https://evil.example' })
const install = await api('POST', '/api/apps/' + name + '/versions', code('evil'), { 'sec-fetch-site': 'cross-site' })
check(headMove.status === 403 && install.status === 403, 'and a release or an install', [headMove.json, install.json])
const after = (await api('GET', base + '/count')).json?.count
check(after === before + 1, 'none of them reached the app', { before, after })
const own = await api('POST', base + '/count', {}, { 'sec-fetch-site': 'same-origin', origin: new URL(app).origin })
check(own.status === 200 && own.json.count === after + 1, 'a write from the shell itself goes through', own.json)
const crossRead = await api('GET', base + '/count', undefined, { 'sec-fetch-site': 'cross-site' })
check(crossRead.status === 200, 'a read is not a write', crossRead.json)

// -- the board, as app-<name> ------------------------------------------------------------------------
const open = await board('POST', '/messages', { channel, text: 'A message the app may read (' + run + ').' })
const shut = await board('POST', '/messages', { channel: closed, text: 'A message the app may not read (' + run + ').' })
const read = await api('GET', base + '/message?id=' + open.message.id)
check(read.json?.ok === true && read.json.message.id === open.message.id, 'it reads a channel it was granted', read.json)
const refused = await api('GET', base + '/message?id=' + shut.message.id)
check(refused.json?.ok === false && refused.status === 500, 'and is refused one it was not (wanted, not granted)', refused.json)
const posted = await api('GET', base + '/post?channel=' + encodeURIComponent(channel) + '&text=' + encodeURIComponent('Posted by the app (' + run + ').'))
check(posted.json?.ok === true && posted.json.message.by.actor === 'worker:workbus-app+app-' + name, 'it posts as worker:workbus-app+app-<name>', posted.json?.message?.by ?? posted.json)
const onBoard = posted.json?.ok ? await board('GET', '/messages/' + posted.json.message.id) : null
check(onBoard?.message?.by?.actor === 'worker:workbus-app+app-' + name && onBoard.message.by.profile === 'app-' + name, 'and the board says so, read as the owner', onBoard?.message?.by)
const postShut = await api('GET', base + '/post?channel=' + encodeURIComponent(closed) + '&text=no')
check(postShut.json?.ok === false, 'it may not post where it was not granted post', postShut.json)

// -- the egress ---------------------------------------------------------------------------------------
const outOk = await api('GET', base + '/fetch?url=' + encodeURIComponent('https://example.com/'))
check(outOk.json?.ok === true && outOk.json.refused === false, 'its fetch to a granted host goes out', outOk.json)
for (const url of ['https://example.org/', 'https://www.cloudflare.com/', 'http://example.com/']) {
  const out = await api('GET', base + '/fetch?url=' + encodeURIComponent(url))
  check(out.json?.refused === true && out.json.status === 403, 'the egress refuses its fetch to ' + url, out.json)
}

// -- a new version: head moves, the data stays --------------------------------------------------------
const v2 = await api('POST', '/api/apps/' + name + '/versions', code('v2'))
check(v2.json?.hash && v2.json.hash !== v1.json.hash, 'a second version installs beside the first')
const head2 = await release(v2.json.hash)
check(head2?.hash === v2.json.hash, 'its release applied, head moves to it', head2)
const third = await api('GET', base + '/count')
check(third.json?.version === 'v2' && third.json.count === crossRead.json.count + 1, 'the next request runs the new code, and the counter carries on', third.json ?? third.text)
const back = await release(v1.json.hash)
const fourth = await api('GET', base + '/count')
check(Boolean(back) && fourth.json?.version === 'v1' && fourth.json.count === third.json.count + 1, 'and back again', fourth.json)

// -- a grant change reloads the env -------------------------------------------------------------------
const wider = await approve('board:ops/')
const nowRead = await api('GET', base + '/message?id=' + shut.message.id)
check(Boolean(wider) && nowRead.json?.ok === true, 'granted ops/ read, the running app reads it on its next request', nowRead.json)
const fifth = await api('GET', base + '/count')
check(fifth.json?.count === fourth.json.count + 1, 'and its data is still there', fifth.json)

// -- a manifest that can't apply ---------------------------------------------------------------------
const { doc } = await board('GET', '/docs?path=apps/' + name)
const bad = await board('POST', '/docs/' + doc.id + '/edit', { revision: doc.revision, body: body({ ...manifest, board: { 'org/': ['read'] } }) })
const reply = await until(async () => (await board('GET', '/messages/' + doc.id)).replies.find((one) => /can't apply/.test(one.text ?? '')))
check(Boolean(reply) && /org\//.test(reply.text), 'a manifest that can’t apply gets a reply in its thread, saying why', reply?.text)
await api('GET', '/api/apps/' + name)
await sleep(1500)
const replies = (await board('GET', '/messages/' + doc.id)).replies.filter((one) => /can't apply/.test(one.text ?? ''))
check(replies.length === 1, 'once per revision, however often it is read', replies.length)
const kept = await api('GET', '/api/apps/' + name)
check(kept.json?.problem && kept.json.manifest === undefined, 'the API says why', kept.json?.problem)
const sixth = await api('GET', base + '/message?id=' + shut.message.id)
check(sixth.json?.ok === true, 'and the app keeps what it had', sixth.json)
await board('POST', '/docs/' + doc.id + '/edit', { revision: bad.doc?.revision ?? (await board('GET', '/docs?path=apps/' + name)).doc.revision, body: body({ ...manifest, board: { 'eng/': ['read', 'post'] } }) })
await api('GET', '/api/apps/' + name)
const narrowed = await api('GET', base + '/message?id=' + shut.message.id)
check(narrowed.json?.ok === false, 'a manifest that asks for less takes the rest away: ops/ is gone', narrowed.json)

if (extra.split(',').includes('ai')) {
  const withAI = await approve('ai')
  const keys = await api('GET', base + '/env')
  check(Boolean(withAI) && keys.json?.keys.includes('AI'), 'its AI card approved, it has AI', keys.json)
  const pong = await api('GET', base + '/ai')
  check(pong.json?.ai === true && /pong/i.test(pong.json.answer?.text ?? ''), 'and calls Haiku through the gateway', pong.json)
}

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
