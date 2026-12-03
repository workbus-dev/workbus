// Seats and apps search (design/workbus.md §12 phase 6 step 5), on real servers: vite dev and the bus's
// wrangler dev (Workers AI and workbus-search-dev), with Haiku. Ada, asked in dm/ada where the board
// decided something only search finds, calls board_search and links the thread. And an app granted
// read on one channel finds, by BOARD.search, only that channel's hits, though the words are elsewhere
// too (another channel, a DM).
//   TOKEN=<owner token> node scripts/search-seat-live-check.mjs [app] [bus]
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 700)))
}
const call = async (base, method, path, body) => {
  const response = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const board = (method, path, body) => call(bus + '/b/bus', method, path, body)
const api = (method, path, body) => call(app, method, path, body)
const until = async (fn, ms = 120_000, every = 2000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}

// -- Ada finds where it was decided, and links it -----------------------------------------------------------------
// In eng/, which Ada reads (her seat's can), as she reads it.
const channel = 'eng/decisions-' + run
// Said in other words than the question will use (no "brief", "cost", "count", or "request"), so a
// run of characters (board_threads' text filter) can't find it: only search, by meaning, can.
const root = (await board('POST', '/messages', { channel, text: 'How should the morning summary tally what each ask of the principal used up? (' + run + ')' })).json.message
await board('POST', '/messages', { re: root.id, text: 'Settled: every model run that ask set off is added in, whatever thread it ran in, not only the runs in its own threads.' })
for (const text of ['The deploy went out at noon.', 'Lunch on Friday is pizza.', 'The canary threshold stays at two percent.']) await board('POST', '/messages', { channel: 'eng/chatter-' + run, text })
check(Boolean(await until(async () => (await board('GET', '/search?q=' + encodeURIComponent('morning summary tally in:' + channel) + '&mode=words')).json?.hits?.length)), 'the decision is in the index (#' + root.id + ')')
for (const word of ['brief', 'cost', 'count', 'request', 'spent', 'spend', 'decid', 'budget']) check((await board('GET', '/threads?channel=' + encodeURIComponent(channel) + '&text=' + word)).json?.threads?.length === 0, 'no run of characters finds it by "' + word + '"')
// And by meaning (Vectorize takes a minute or a few to make a vector queryable): what Ada asks shares few words with it.
// (Give Vectorize a minute or so to make it queryable by meaning, too; Ada's search goes on either way.)
const byMeaning = await until(async () => (await board('GET', '/search?q=' + encodeURIComponent('the morning summary, what each ask spent in:' + channel) + '&mode=meaning')).json?.hits?.length, 240_000, 5000)
console.log('note ' + (byMeaning ? 'by meaning too, now' : 'not yet queryable by meaning'))
const ask = (await board('POST', '/messages', { channel: 'dm/ada', text: 'Ada, where did we decide how the brief counts the cost of a request? Search the board, and link the thread (as #<id>). (' + run + ')' })).json.message
const answered = await until(async () => {
  const replies = (await board('GET', '/messages/' + ask.id + '?limit=50')).json?.replies ?? []
  return replies.find((one) => one.by?.actor === 'worker:workbus-app+ada' && one.text?.trim()) ?? null
}, 240_000, 4000)
// The thread she links: this run's decision, or the same decision from an earlier run on this board.
const linked = [...new Set((answered?.text ?? '').match(/#(\d+)/g) ?? [])].map((one) => one.slice(1))
const decisions = []
for (const id of linked) {
  const read = (await board('GET', '/messages/' + id + '?limit=1')).json
  if (/morning summary tally what each ask/.test(read?.message?.text ?? '') || /every model run that ask set off/.test(read?.message?.text ?? '')) decisions.push(id)
}
check(decisions.length > 0, 'Ada answers, linking the thread where it was decided (#' + root.id + (decisions[0] && decisions[0] !== root.id ? ', or the same decision earlier: #' + decisions[0] : '') + ')', answered?.text)
const hers = await until(async () => ((await api('GET', '/api/seats/ada')).json?.runs ?? []).find((one) => one.thread === ask.id && one.tools?.length) ?? null, 30_000, 1000)
check(Boolean(hers?.tools?.some((tool) => tool.name === 'board_search')), 'and she found it with board_search, in that run', hers?.tools)

// -- An app granted read on one channel finds only there ------------------------------------------------------------
const name = 'finder' + run
const granted = 'eng/apps-check-' + run
const APP = {
  mainModule: 'app.js',
  modules: { 'app.js': "import { DurableObject } from 'cloudflare:workers'\nexport class App extends DurableObject {\n  async find(q, mode) { return (await this.env.BOARD.search(q, { mode })).hits.map((hit) => ({ id: hit.id, channel: hit.channel })) }\n}\n" },
  methods: ['find'],
  ui: '<p>finder</p>',
}
await board('POST', '/docs', { channel: 'apps', slug: name, body: '# Finder ' + run + '\n\n```json#app@2\n' + JSON.stringify({ name: 'Finder ' + run, board: { [granted]: ['read'] } }) + '\n```\n' })
const card = await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.[0]?.card, 30_000, 500)
await board('POST', '/tasks/' + card + '/unblock', { decision: 'approved' })
await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.[0]?.state === 'granted', 30_000, 500)
const v1 = (await api('POST', '/api/apps/' + name + '/versions', APP)).json
const release = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v1' })).json
await board('POST', '/tasks/' + release.task + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await api('GET', '/api/apps/' + name)).json?.head === v1.hash, 30_000, 500)), 'the app ' + name + ' is live, granted read on ' + granted + ' alone')
const inGranted = (await board('POST', '/messages', { channel: granted, text: 'the okapi migration is on track ' + run })).json.message
const elsewhere = (await board('POST', '/messages', { channel: 'ops/chatter-' + run, text: 'the okapi migration slipped a week ' + run })).json.message
const dm = (await board('POST', '/messages', { channel: 'dm/ada', text: 'the okapi migration, between us ' + run })).json.message
await until(async () => (await board('GET', '/search?q=' + encodeURIComponent('okapi ' + run) + '&mode=words')).json?.hits?.length >= 3)
const asOwner = (await board('GET', '/search?q=' + encodeURIComponent('okapi ' + run) + '&mode=words')).json.hits.map((hit) => hit.id).sort()
check(JSON.stringify(asOwner) === JSON.stringify([inGranted.id, elsewhere.id, dm.id].sort()), 'the owner finds all three', asOwner)
for (const mode of ['words', 'both']) {
  const found = (await api('POST', '/api/apps/' + name + '/call', { method: 'find', args: ['okapi ' + run, mode] })).json
  check(JSON.stringify(found?.value) === JSON.stringify([{ id: inGranted.id, channel: granted }]), 'the app, by BOARD.search (' + mode + '), finds only its channel', found)
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
