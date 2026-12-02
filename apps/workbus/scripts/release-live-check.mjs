// Versions, previews, and releases on a real AppHost (design/workbus.md §7.4, §14), against vite dev and
// the bus's wrangler dev, with an app written by hand and no model. Only an applied release card moves
// head: asking for a release holds a card for the principal ("Release v1 of …") in the app's private
// channel; declining it leaves the app as it is; applying it makes the version live, with the app's
// data. A candidate's preview runs in a Facet of its own that the app seeds itself, never on live data;
// it reads the board but writes nothing, and reaches nothing outside, even when the app may. A newer
// release closes the older card, and a member can't see or answer one.
//   TOKEN=<owner token> MEMBER_TOKEN=<a member's token> node scripts/release-live-check.mjs http://localhost:8831 http://127.0.0.1:8832
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
const member = process.env.MEMBER_TOKEN
if (!token || !member) throw new Error('set TOKEN (an owner token) and MEMBER_TOKEN (a member token)')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}
async function board(method, path, body, as = token) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + as, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function api(method, path, body, headers = {}) {
  const response = await fetch(app + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, json, text }
}
async function until(fn, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value || Date.now() > end) return value
    await sleep(400)
  }
}
const run = Date.now().toString(36)
const name = 'rel-' + run
const channel = 'eng/rel-' + run
const status = async () => (await api('GET', '/api/apps/' + name)).json
const task = async (id) => (await board('GET', '/messages/' + id)).json?.message?.task
const call = async (method, args = [], preview) => (await api('POST', '/api/apps/' + name + '/call', { method, args, ...(preview ? { preview } : {}) })).json

const code = (version) => ({
  mainModule: 'app.js',
  modules: {
    'app.js': `import { DurableObject } from 'cloudflare:workers'
const VERSION = ${JSON.stringify(version)}
export class App extends DurableObject {
  #table() { this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS hits (n INTEGER NOT NULL)') }
  async seed() { this.#table(); this.ctx.storage.sql.exec('INSERT INTO hits (n) VALUES (100)'); return 'seeded' }
  async count() { this.#table(); this.ctx.storage.sql.exec('INSERT INTO hits (n) VALUES (1)'); return { version: VERSION, count: this.ctx.storage.sql.exec('SELECT sum(n) AS n FROM hits').one().n } }
  async note(channel, text) { return (await this.env.BOARD.post(channel, { text })).message.id }
  async read(channel) { return (await this.env.BOARD.messages(channel)).messages.length }
  async ping() { const response = await fetch('https://example.com/'); return response.status }
}
`,
  },
  methods: ['count', 'note', 'read', 'ping'],
  ui: '<h1>Counter ' + version + '</h1><script>workbus.call("count").then((a) => document.body.dataset.count = a.count)</script>',
})

// -- an app, its cards approved -------------------------------------------------------------------------
await board('POST', '/docs', { channel: 'apps', slug: name, body: '# Release ' + run + '\n\n```json#app@2\n' + JSON.stringify({ name: 'Tally ' + run, board: { 'eng/': ['read', 'post'] }, egress: ['example.com'] }) + '\n```\n' })
await board('POST', '/messages', { channel, text: 'A message the app reads (' + run + ').' })
const cards = await until(async () => {
  const st = await status()
  return st?.wants?.length === 2 && st.wants.every((want) => want.card) ? st.wants.map((want) => want.card) : null
})
for (const card of cards ?? []) await board('POST', '/tasks/' + card + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await status())?.wants?.every((want) => want.state === 'granted'))), 'the app’s two wants are granted (eng/ read and post, example.com)')

// -- a release card, and only it, moves head --------------------------------------------------------------
const v1 = (await api('POST', '/api/apps/' + name + '/versions', code('v1'))).json
check(v1?.n === 1, 'a version installs as v1', v1)
check((await api('PUT', '/api/apps/' + name + '/head', { hash: v1.hash })).status === 404, 'no route moves head')
const asked1 = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v1', notes: 'The first counter.' })).json
const card1 = asked1?.task ? await task(asked1.task) : null
check(card1?.state === 'blocked' && card1.blocked?.kind === 'release' && card1.blocked.reason === 'Release v1 of Tally ' + run, 'asking for a release holds a card for the principal: "Release v1 of Tally …"', card1?.blocked)
const where = asked1?.task ? (await board('GET', '/messages/' + asked1.task)).json?.message : null
check(where?.channel === 'dm/app-' + name && /preview=v1/.test(where.text) && /The first counter/.test(where.text), 'in the app’s private channel, with its notes and where its preview is', { channel: where?.channel, text: where?.text })
check((await status())?.head === null, 'until it’s applied, nothing is live')
const memberSees = await board('GET', '/messages/' + asked1?.task, undefined, member)
const memberAnswers = await board('POST', '/tasks/' + asked1?.task + '/unblock', { decision: 'approved' }, member)
check(memberSees.status === 404 && (memberAnswers.status === 404 || memberAnswers.status === 403), 'a member can’t see the card, or apply it', [memberSees.status, memberAnswers.status])
await board('POST', '/tasks/' + asked1.task + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await status())?.head === v1.hash)), 'the owner applies it: v1 is live')
const ended1 = await task(asked1.task)
check(ended1?.state === 'completed' && /^Applied by the principal: v1 of rel-/.test(ended1.result ?? ''), 'the card ends, saying so', ended1?.result)
const live1 = await call('count')
const live2 = await call('count')
check(live1?.value?.count === 1 && live2?.value?.count === 2 && live2.value.version === 'v1', 'the live app counts on its own data: 1, 2', [live1, live2])

// -- a preview: its own Facet, seeded by the app, never live data ---------------------------------------------
const v2 = (await api('POST', '/api/apps/' + name + '/versions', code('v2'))).json
check(v2?.n === 2, 'a second version installs as v2')
const ui = (await api('GET', '/api/apps/' + name + '/ui?preview=v2')).json
check(ui?.version?.n === 2 && ui.version.preview === true && /Counter v2/.test(ui.ui) && ui.head === v1.hash, 'its UI previews at ?preview=v2, while v1 stays live', ui?.version)
const p1 = await call('count', [], 'v2')
check(p1?.value?.version === 'v2' && p1.value.count === 101, 'the preview runs v2 on data the app seeded itself (100), not the live data (2)', p1)
const p2 = await call('count', [], 'v2')
check(p2?.value?.count === 102, 'and keeps its own data while it’s previewed', p2)
const live3 = await call('count')
check(live3?.value?.version === 'v1' && live3.value.count === 3, 'the live app is untouched: still v1, at 3', live3)
const pRead = await call('read', [channel], 'v2')
check(pRead?.value === 1, 'the preview reads the board, within the app’s grants', pRead)
const pNote = await api('POST', '/api/apps/' + name + '/call', { method: 'note', args: [channel, 'from the preview ' + run], preview: 'v2' })
check(pNote.status === 500 && /forbidden/.test(pNote.json?.error ?? ''), 'but writes nothing: its board is read-only', pNote.json)
const pPing = await api('POST', '/api/apps/' + name + '/call', { method: 'ping', args: [], preview: 'v2' })
check(pPing.status === 500, 'and reaches nothing outside, though the app may', pPing.json)
const lNote = await call('note', [channel, 'from the live app ' + run])
const lPing = await call('ping')
check(typeof lNote?.value === 'string' && lPing?.value === 200, 'the live app writes and reaches example.com, as granted', [lNote, lPing])

// -- declined, then asked again and applied -----------------------------------------------------------------------
const asked2 = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v2' })).json
await board('POST', '/tasks/' + asked2.task + '/unblock', { decision: 'declined' })
const declined = await until(async () => ((await task(asked2.task))?.state === 'completed' ? await task(asked2.task) : null))
check(/^Declined by the principal: v2 of rel-/.test(declined?.result ?? '') && (await status())?.head === v1.hash, 'a declined release leaves v1 live, saying so', declined?.result)
const asked3 = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v2' })).json
check(asked3?.task && asked3.task !== asked2.task, 'asked again, it’s a new card', asked3)
await board('POST', '/tasks/' + asked3.task + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await status())?.head === v2.hash)), 'applied, v2 is live')
const live4 = await call('count')
check(live4?.value?.version === 'v2' && live4.value.count === 4, 'on the live data (4), not the preview’s (103)', live4)
check((await status())?.preview === null, 'and its preview, done, is gone')

// -- a newer release closes the older card ------------------------------------------------------------------------
const v3 = (await api('POST', '/api/apps/' + name + '/versions', code('v3'))).json
const v4 = (await api('POST', '/api/apps/' + name + '/versions', code('v4'))).json
const asked4 = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v3' })).json
const asked5 = (await api('POST', '/api/apps/' + name + '/releases', { version: v4.hash.slice(0, 12) })).json
const closed = await until(async () => ((await task(asked4.task))?.state === 'canceled' ? await task(asked4.task) : null))
check(Boolean(closed) && /newer release/.test(closed.reason ?? '') && asked5?.n === 4, 'asking for v4 closes v3’s card, saying why', closed?.reason)
const again = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v4' })).json
check(again?.task === asked5.task, 'asking for the same release twice is the same card')
const live = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v2' })).json
check(/already live/.test(live?.error ?? ''), 'the live version can’t be released again', live)
const cross = await api('POST', '/api/apps/' + name + '/releases', { version: 'v3' }, { 'sec-fetch-site': 'cross-site' })
const byMember = await api('POST', '/api/apps/' + name + '/releases', { version: 'v3' }, { 'x-dev-token': member })
check(cross.status === 403 && byMember.status === 403, 'a release from another site, or by a member, is refused', [cross.status, byMember.status])
void v3

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
