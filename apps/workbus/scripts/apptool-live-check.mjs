// Apps as tools on real servers (design/workbus.md §7.5), against vite dev and the bus's wrangler dev:
// an app written by hand (a tally that records who added what), released, with a newer version in
// preview on seeded data. Without a model, through /dev/code (the code tool's run as a session runs it):
// a seat granted app:<name> adds one and reads the total, on the live version; the app is told who
// called; a seat without the grant can't reach it, even through the binding; an unlisted method and
// seed are refused; the preview is never reached. The org's reconciler refuses a seat doc naming an app
// that doesn't exist. With Haiku ("model"): a seat granted the app adds one from a script and reports
// the total, and the run records app:<name>.
//   TOKEN=<owner token> node scripts/apptool-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [model]
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832', extra = ''] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}
async function board(method, path, body) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function api(method, path, body) {
  const response = await fetch(app + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function until(fn, ms = 20000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(500)
  }
}
const run = Date.now().toString(36).slice(-6)
const name = 'tally' + run
const ada = { key: 'ada', name: 'Ada', handle: 'ada', can: { 'eng/': ['read', 'post'] } }
const code = async (script, apps = [name]) => (await api('POST', '/dev/code', { seat: ada, code: script, apps })).json

const APP = (version) => ({
  mainModule: 'app.js',
  modules: {
    'app.js': `import { DurableObject } from 'cloudflare:workers'
const VERSION = ${JSON.stringify(version)}
export class App extends DurableObject {
  #ready() { this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS adds (n INTEGER NOT NULL, actor TEXT)') }
  async seed() { this.#ready(); this.ctx.storage.sql.exec("INSERT INTO adds (n, actor) VALUES (100, 'seed')") }
  async total() { this.#ready(); return this.ctx.storage.sql.exec('SELECT coalesce(sum(n), 0) AS n FROM adds').one().n }
  // context: true in app.json, so each call's last argument is { caller }: the app records who added.
  async add(...args) {
    this.#ready()
    const context = args.length && args.at(-1) && typeof args.at(-1) === 'object' && 'caller' in args.at(-1) ? args.pop() : null
    this.ctx.storage.sql.exec('INSERT INTO adds (n, actor) VALUES (?, ?)', Number(args[0] ?? 1) || 1, context?.caller?.actor ?? null)
    return this.total()
  }
  async who() { this.#ready(); return this.ctx.storage.sql.exec('SELECT actor, sum(n) AS n FROM adds GROUP BY actor ORDER BY actor').toArray() }
  async version() { return VERSION }
  async secret() { return 'not listed' }
}
`,
  },
  methods: ['total', 'add', 'who', 'version'],
  types: { total: '() => Promise<number>', add: '(by?: number) => Promise<number>', who: '() => Promise<{ actor: string | null; n: number }[]>', version: '() => Promise<string>' },
  context: true,
  ui: '<p>Tally</p>',
})

// -- an app, released, and a newer version in preview ---------------------------------------------------------
await board('POST', '/docs', { channel: 'apps', slug: name, body: '# Tally ' + run + '\n\n```json#app@2\n' + JSON.stringify({ name: 'Tally ' + run }) + '\n```\n' })
await until(async () => (await api('GET', '/api/apps/' + name)).json?.manifest)
const v1 = (await api('POST', '/api/apps/' + name + '/versions', APP('v1'))).json
const asked = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v1' })).json
await board('POST', '/tasks/' + asked.task + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await api('GET', '/api/apps/' + name)).json?.head === v1.hash)), 'the app ' + name + ' is live at v1')
const v2 = (await api('POST', '/api/apps/' + name + '/versions', APP('v2'))).json
const preview = (await api('POST', '/api/apps/' + name + '/call', { method: 'total', args: [], preview: 'v2' })).json
check(preview?.value === 100 && v2?.n === 2, 'v2 is in preview, on seeded data (100)', preview)

// -- a seat granted app:<name> --------------------------------------------------------------------------------------
const one = await code('async () => { const after = await apps[' + JSON.stringify(name) + '].add(1); return { after, total: await apps[' + JSON.stringify(name) + '].total(), version: await apps[' + JSON.stringify(name) + '].version() } }')
check(one.result?.after === 1 && one.result.total === 1 && one.result.version === 'v1', 'a seat granted app:' + name + ' adds one and reads the total, on the live version (not the preview’s 100)', one)
check(JSON.stringify(one.apps) === JSON.stringify([name]), 'the run says it called the app', one.apps)
const who = await code('async () => apps[' + JSON.stringify(name) + '].who()')
check(JSON.stringify(who.result) === JSON.stringify([{ actor: 'worker:workbus-app+ada', n: 1 }]), 'the app runs as itself, and is told who called: it recorded Ada', who.result)
const live = (await api('POST', '/api/apps/' + name + '/call', { method: 'total', args: [] })).json
check(live?.value === 1, 'the app’s own data changed: its live total is 1', live)
const secret = await code('async () => apps[' + JSON.stringify(name) + '].secret()')
check(/isn't one of/.test(secret.error ?? ''), 'a method its version doesn’t list is refused', secret.error)
const seed = await code('async () => apps[' + JSON.stringify(name) + '].seed()')
check(/isn't one of/.test(seed.error ?? ''), 'seed is refused', seed.error)
const previewAfter = (await api('POST', '/api/apps/' + name + '/call', { method: 'total', args: [], preview: 'v2' })).json
check(previewAfter?.value === 100, 'the preview was never reached: still 100', previewAfter)

// -- a seat without it ------------------------------------------------------------------------------------------------
const without = await code('async () => ({ app: typeof apps[' + JSON.stringify(name) + '], binding: typeof env.APPS })', [])
check(without.result?.app === 'undefined' && without.result.binding === 'undefined', 'a seat without the grant has no such app, and no binding to reach it', without.result)
const other = await code('async () => env.APPS.call(' + JSON.stringify(name) + ', "add", [1])', ['notes'])
check(/forbidden/.test(other.error ?? ''), 'a seat granted another app can’t reach this one through the binding', other.error)
check((await api('POST', '/api/apps/' + name + '/call', { method: 'total', args: [] })).json?.value === 1, 'and nothing it tried changed the total')

// -- the reconciler --------------------------------------------------------------------------------------------------------
const seatDoc = (await board('GET', '/docs?path=org/seats/ada')).json
if (seatDoc?.doc) {
  const fence = /(```json#seat@[12]\n)([\s\S]*?)(\n```)/
  const original = seatDoc.body
  const withTools = (tools) => original.replace(fence, (_, open, data, close) => open + JSON.stringify({ ...JSON.parse(data), tools }, null, 2) + close)
  const tools = JSON.parse(fence.exec(original)[2]).tools
  const bad = (await board('POST', '/docs/' + seatDoc.doc.id + '/edit', { revision: seatDoc.doc.revision, body: withTools([...tools.filter((tool) => tool !== 'code'), 'code', 'app:nosuch' + run]) })).json
  const reply = await until(async () => ((await board('GET', '/messages/' + seatDoc.doc.id)).json?.replies ?? []).find((one) => one.text.includes('nosuch' + run)), 20000)
  check(/there is no app nosuch/.test(reply?.text ?? ''), 'a seat doc naming an app that doesn’t exist gets a reply, and doesn’t apply', reply?.text)
  const good = (await board('POST', '/docs/' + seatDoc.doc.id + '/edit', { revision: bad.doc.revision, body: withTools([...tools.filter((tool) => tool !== 'code'), 'code', 'app:' + name]) })).json
  const applied = await until(async () => {
    const seat = (await api('POST', '/dev/seat', { seat: 'ada', call: 'status' })).json
    return seat?.runtime?.tools?.includes('app:' + name) ? seat : null
  }, 20000)
  check(Boolean(applied), 'naming the live app applies: Ada’s tools have app:' + name)
  const restored = (await board('GET', '/docs?path=org/seats/ada')).json
  await board('POST', '/docs/' + restored.doc.id + '/edit', { revision: restored.doc.revision, body: original })
}

// -- with Haiku ---------------------------------------------------------------------------------------------------------------
if (extra.split(',').includes('model')) {
  const session = async (thread, call, ...args) => (await api('POST', '/dev/session', { seat: 'ada', thread, call, args })).json
  const thread = (await board('POST', '/messages', { channel: 'eng', text: 'A thread for the app call ' + run })).json.message.id
  await session(thread, 'configure', { ...ada, team: 'eng', tools: ['board', 'code', 'app:' + name], prompt: { charter: 'You are an engineer. Be brief.' }, revision: run })
  await session(thread, 'submit', { type: 'turn', parts: [{ type: 'text', text: 'Use your code tool to add one to the app ' + name + ', then tell me its total, as a number.' }] }, { operationId: 'cursor-1' })
  const answered = await session(thread, 'wait', 'cursor-1', 180000)
  const total = (await api('POST', '/api/apps/' + name + '/call', { method: 'total', args: [] })).json?.value
  check(total === 2 && String(answered?.text ?? '').includes('2'), 'Haiku adds one from a script and reports the total (2)', { total, text: answered?.text })
  const tools = (answered?.usage?.tools ?? []).map((tool) => tool.name)
  check(tools.includes('code') && tools.includes('app:' + name), 'the run records code and app:' + name, tools)
}

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
