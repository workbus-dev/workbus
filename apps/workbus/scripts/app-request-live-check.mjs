// What an app writes during a seat's call carries that seat's request (fix/app-request), on real
// servers (vite dev and the bus's wrangler dev): an app written by hand that posts to eng/, released,
// its board card approved. A seat's script (through /dev/code, with its session's request) calls it:
// the app's post, its reply, and a post it answers only by id carry the request; an older post of the
// app's, a person's message, and what the app writes in a call with no request carry none; and an app
// can't name a request itself. With Haiku ("model"): a seat granted the app posts through it, and the
// post carries the session's request.
//   TOKEN=<owner token> node scripts/app-request-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [model]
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
const name = 'standup' + run
const channel = 'eng/standup' + run
const ada = { key: 'ada', name: 'Ada', handle: 'ada', can: { 'eng/': ['read', 'post'] } }
const code = async (script, request) => (await api('POST', '/dev/code', { seat: ada, code: script, apps: [name], ...(request ? { request } : {}) })).json
/** A message's org.request, read as the owner (a reply's from its thread). */
const requestOf = async (id) => {
  const read = (await board('GET', '/messages/' + id)).json
  const view = [read?.message, ...(read?.replies ?? [])].find((one) => one?.id === String(id))
  return view ? (view.labels?.['org.request'] ?? null) : 'unread'
}
const S = JSON.stringify(name)

const APP = {
  mainModule: 'app.js',
  modules: {
    'app.js': `import { DurableObject } from 'cloudflare:workers'
const CHANNEL = ${JSON.stringify(channel)}
export class App extends DurableObject {
  async note(text) { return { message: (await this.env.BOARD.post(CHANNEL, { text })).message } }
  async noteId(text) { return (await this.env.BOARD.post(CHANNEL, { text })).message.id }
  async reply(id, text) { return (await this.env.BOARD.reply(id, { text })).message }
  async prime(text) { const id = (await this.env.BOARD.post(CHANNEL, { text })).message.id; await this.ctx.storage.put('old', id); return 'primed' }
  async old() { return { id: await this.ctx.storage.get('old') } }
  async other(id) { return { message: { id, channel: CHANNEL } } }
  // Waits for a message someone else posts during the call, and answers it: named, made after the call began, but not the app's.
  async later(text) {
    for (let i = 0; i < 40; i++) {
      const found = (await this.env.BOARD.messages(CHANNEL, { limit: 50 })).messages.find((message) => message.text === text)
      if (found) return { message: { id: found.id, channel: CHANNEL } }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return null
  }
  async forge(text) { return (await this.env.BOARD.post(CHANNEL, { text, labels: { 'org.request': '999999' } })).message.id }
}
`,
  },
  methods: ['note', 'noteId', 'reply', 'prime', 'old', 'other', 'later', 'forge'],
  ui: '<p>standup</p>',
}

// -- the app, its card approved, released ----------------------------------------------------------------------
await board('POST', '/docs', { channel: 'apps', slug: name, body: '# Standup ' + run + '\n\n```json#app@2\n' + JSON.stringify({ name: 'Standup ' + run, board: { 'eng/': ['read', 'post', 'label'] } }) + '\n```\n' })
const card = await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.[0]?.card)
await board('POST', '/tasks/' + card + '/unblock', { decision: 'approved' })
await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.[0]?.state === 'granted')
const v1 = (await api('POST', '/api/apps/' + name + '/versions', APP)).json
const asked = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v1' })).json
await board('POST', '/tasks/' + asked.task + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => (await api('GET', '/api/apps/' + name)).json?.head === v1.hash)), 'the app ' + name + ' is live, granted eng/ read, post, and label (so it could label, were it let)')

// The app's older post (the owner's call, no request), the principal's ask, and someone's message in the channel.
await api('POST', '/api/apps/' + name + '/call', { method: 'prime', args: ['an older note ' + run] })
const oldId = (await api('POST', '/api/apps/' + name + '/call', { method: 'old', args: [] })).json?.value?.id
const ask = (await board('POST', '/messages', { channel: 'dm/ada', text: 'Ada, post a standup note through the app (' + run + ').' })).json.message
const person = (await board('POST', '/messages', { channel, text: 'A person’s message (' + run + ').' })).json.message

// -- a seat's call, with its request -----------------------------------------------------------------------------
const out = await code('async () => { const app = apps[' + S + ']; const a = await app.note("for the ask"); const d = await app.noteId("id only"); const r = await app.reply(' + JSON.stringify(person.id) + ', "a reply"); const o = await app.old(); const p = await app.other(' + JSON.stringify(person.id) + '); return { a: a.message.id, d, r: r.id, o: o.id, p: p.message.id } }', ask.id)
check(out?.result?.a && out.result.d && out.result.r, 'a seat’s script calls the app, which posts, posts again, and replies', out?.result ?? out?.error)
check((await requestOf(out.result.a)) === ask.id, 'the app’s post carries the seat’s request (#' + ask.id + ')', await requestOf(out.result.a))
check((await requestOf(out.result.d)) === ask.id, 'so does a post the app answers only by its id', await requestOf(out.result.d))
check((await requestOf(out.result.r)) === ask.id, 'and its reply', await requestOf(out.result.r))
check((await requestOf(oldId)) === null && out.result.o === oldId, 'an older post of the app’s, named in the answer, carries none', await requestOf(oldId))
check((await requestOf(person.id)) === null && out.result.p === person.id, 'nor a person’s message the answer names', await requestOf(person.id))

// A message someone else wrote during the call, named in the answer: made after the call began, and still not the app's.
const laterText = 'Written during the call (' + run + ').'
const waiting = code('async () => (await apps[' + S + '].later(' + JSON.stringify(laterText) + ')).message.id', ask.id)
await sleep(1500)
const during = (await board('POST', '/messages', { channel, text: laterText })).json.message
const laterOut = await waiting
check(laterOut?.result === during.id && (await requestOf(during.id)) === null, 'a message someone else wrote during the call, named in the answer, carries none', { named: laterOut?.result ?? laterOut?.error, request: await requestOf(during.id) })

// -- no request, a forged one, a preview -------------------------------------------------------------------------
const none = await code('async () => (await apps[' + S + '].note("no request")).message.id')
check((await requestOf(none.result)) === null, 'a call with no request stamps nothing', await requestOf(none.result))
const forged = await code('async () => apps[' + S + '].forge("forged")', ask.id)
check((await requestOf(forged.result)) === ask.id, 'an app can’t name a request itself: its own org.request is dropped, and the seat’s goes on', await requestOf(forged.result))
const owner = (await api('POST', '/api/apps/' + name + '/call', { method: 'forge', args: ['forged by the UI'] })).json?.value
check((await requestOf(owner)) === null, 'and from its UI, with no seat’s call, it carries none', await requestOf(owner))

// -- with Haiku -----------------------------------------------------------------------------------------------------
if (extra.split(',').includes('model')) {
  const session = async (thread, call, ...args) => (await api('POST', '/dev/session', { seat: 'ada', thread, call, args })).json
  await session(ask.id, 'configure', { ...ada, team: 'eng', tools: ['board', 'code', 'app:' + name], prompt: { charter: 'You are an engineer. Be brief.' }, revision: run })
  await session(ask.id, 'submit', { type: 'turn', parts: [{ type: 'text', text: 'Use your code tool to post the standup note "shipped the fix ' + run + '" through the app ' + name + ' (its note method). Answer with the new message’s id.' }] }, { operationId: 'cursor-1', request: { id: ask.id, via: 'person', reply: false } })
  const answered = await session(ask.id, 'wait', 'cursor-1', 180000)
  const posted = (await board('GET', '/messages?channel=' + channel + '&limit=100')).json?.messages?.find((message) => message.text === 'shipped the fix ' + run)
  check(posted?.labels?.['org.request'] === ask.id && posted.by.actor === 'worker:workbus-app+app-' + name, 'Haiku posts through the app from a script, and the post carries its request', { labels: posted?.labels, by: posted?.by?.actor, text: answered?.text })
}

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
