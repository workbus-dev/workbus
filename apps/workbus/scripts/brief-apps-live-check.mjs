// The brief says what apps did (fix/brief-app-work), on real servers (vite dev and the bus's wrangler
// dev), with one Haiku call through the gateway (a fraction of a cent). An app written by hand, granted
// eng/ and AI: v1 released (applied), v2 declined. The principal asks Ada for a note; Ada's script
// (through /dev/code, with the ask as its request) has the app post twice and make one AI call; the
// owner's own call has it post once more. The brief, read for a window that starts after the app was
// set up (GET /api/briefs?until=), so its posts are read forward from an event the Watch kept before
// it, has the app's row (both releases with who answered, 3 posts, 2 for the request, its AI for the
// day and the month) and, under the request, the app's posts and its AI in the Spent line.
//   TOKEN=<owner token> node scripts/brief-apps-live-check.mjs [app] [bus]
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
const name = 'brief' + run
const channel = 'eng/brief' + run
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 900)))
}
const call = async (base, method, path, body) => {
  const response = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: response.status, json, text }
}
const board = (method, path, body) => call(bus + '/b/bus', method, path, body)
const api = (method, path, body) => call(app, method, path, body)
const until = async (fn, ms = 30000, every = 500) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const APP = (word) => ({
  mainModule: 'app.js',
  modules: {
    'app.js': `import { DurableObject } from 'cloudflare:workers'
const CHANNEL = ${JSON.stringify(channel)}
export class App extends DurableObject {
  async note(text) { return { message: (await this.env.BOARD.post(CHANNEL, { text: text + ' (${word})' })).message } }
  async think() { const answer = await this.env.AI.chat({ messages: [{ role: 'user', content: 'Reply with the single word: pong' }], max_tokens: 10 }); return { text: answer.text, cost: answer.cost } }
}
`,
  },
  methods: ['note', 'think'],
  ui: '<p>' + word + '</p>',
})

// -- the app, granted --------------------------------------------------------------------------------------------
await board('POST', '/docs', { channel: 'apps', slug: name, body: '# Brief ' + run + '\n\n```json#app@2\n' + JSON.stringify({ name: 'Brief ' + run, board: { 'eng/': ['read', 'post'] }, ai: true }) + '\n```\n' })
const wants = await until(async () => { const w = (await api('GET', '/api/apps/' + name)).json?.wants; return w?.length >= 2 && w.every((one) => one.card) ? w : null })
for (const want of wants ?? []) await board('POST', '/tasks/' + want.card + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.every((one) => one.state === 'granted'))), 'the app ' + name + ' is granted eng/ and AI')
// An event the Watch keeps (a task done) before the window, then the window starts.
const marker = (await board('POST', '/tasks', { channel: 'eng', text: 'Brief apps check ' + run + ': a marker' })).json
const markerId = marker?.task?.id ?? marker?.message?.id
await board('POST', '/tasks/' + markerId + '/claim', {})
await board('POST', '/tasks/' + markerId + '/complete', {})
await sleep(5000)
const since = Date.now()
await sleep(1500)

const v1 = (await api('POST', '/api/apps/' + name + '/versions', APP('one'))).json
const r1 = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v1' })).json
await board('POST', '/tasks/' + r1.task + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await api('GET', '/api/apps/' + name)).json?.head === v1.hash)), 'v1 released (applied)')
await api('POST', '/api/apps/' + name + '/versions', APP('two'))
const r2 = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v2' })).json
check((await board('POST', '/tasks/' + r2.task + '/unblock', { decision: 'declined' })).status === 200, 'v2 declined')

// -- in the window: a request's work through the app, and the owner's own call ------------------------------------
const ask = (await board('POST', '/messages', { channel: 'dm/ada', text: 'Ada, post two notes through ' + name + ' and ask it to think (' + run + ').' })).json.message
const ada = { key: 'ada', name: 'Ada', handle: 'ada', can: { 'eng/': ['read', 'post'] } }
const S = JSON.stringify(name)
const out = (await api('POST', '/dev/code', { seat: ada, code: 'async () => { const app = apps[' + S + ']; const a = await app.note("first"); const b = await app.note("second"); const t = await app.think(); return { a: a.message.id, b: b.message.id, t } }', apps: [name], request: ask.id })).json
check(out?.result?.a && out.result.b && /pong/i.test(out.result.t?.text ?? ''), "Ada's script has the app post twice and call Haiku once, for request #" + ask.id, out?.result ?? out?.error)
const mine = (await api('POST', '/api/apps/' + name + '/call', { method: 'note', args: ['the owner\'s'] })).json
check(Boolean(mine?.value?.message?.id), "the owner's own call posts once more, for no request", mine)
// Wait for the Watch to keep both releases (the AppHost tells it when it answers each card).
await sleep(8000)

const brief = (await api('GET', '/api/briefs?until=' + (since + 24 * 60 * 60 * 1000 - 1))).text
const apps = brief.split('## Apps\n\n')[1]?.split('\n\n')[0] ?? ''
const row = apps.split('\n').find((line) => line.startsWith('| ' + name + ' |')) ?? ''
check(/v1 applied by jared, v2 declined by jared|v1 applied by @\[workbus:user:jared\], v2 declined by @\[workbus:user:jared\]/.test(row) || (/v1 applied by/.test(row) && /v2 declined by/.test(row)), "the app's row: v1 applied and v2 declined, with who answered", row)
check(row.includes(' | 3 (2 for [#' + ask.id + '](/requests/' + ask.id + ')) | '), 'its posts in the window: 3, 2 of them for the request (read forward from the marker, #' + markerId + ')', row)
check(/ \| (<\$0\.0001|\$0\.\d{4}) \(1\) \| (<\$0\.0001|\$0\.\d{4}) \| \$\d/.test(row) && !row.includes('$0.0000'), 'its AI: one call in the window (a short Haiku call is under a hundredth of a cent), and the month with its budget', row)
const block = brief.split('### ').find((part) => part.startsWith('[Request #' + ask.id + ']')) ?? ''
const lines = block.split('\n').filter((line) => line.startsWith('- '))
check(lines.includes('- Apps posted for it: ' + name + ' 2.'), "the request's block: the app's 2 posts for it", lines)
check(lines.some((line) => line.startsWith('- Spent $') && line.includes('1 AI call') && line.includes(name + "'s AI ")), "and the app's AI counted in its Spent", lines)
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
