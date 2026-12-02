// The Powerbox on a real AppHost (design/workbus.md §7.2), against vite dev and the bus's wrangler dev:
// a manifest with three wants makes three cards, held for the principal in dm/app-<name>, private to the owners; the app gets
// nothing until one is approved; approve two and decline one, and it gets exactly the two (through the
// cards' wake alone); a member can't answer a card; a declined want isn't asked again; a revoke takes
// a grant away and the app restarts without it, and Ask again brings a new card; a manifest revision
// that widens a want gets a new card, and one that drops a want closes its card; and the app's AI is
// refused once its month's spend reaches the budget its card granted (real Haiku calls, a tiny budget).
//   pnpm dev:bus & pnpm dev   (the bus set up: node scripts/org-setup.ts <board url> <owner token>;
//                              .dev.vars has WORKBUS_DEV_TOKEN, an owner's token)
//   TOKEN=<owner token> MEMBER_TOKEN=<a member's token> node scripts/powerbox-live-check.mjs http://localhost:8831 http://127.0.0.1:8832
// Three Haiku calls through the gateway (a few millionths of a dollar).
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
const member = process.env.MEMBER_TOKEN
if (!token || !member) throw new Error('set TOKEN (an owner token) and MEMBER_TOKEN (a member token)')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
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
const name = 'pb-' + run
const base = '/apps/' + name + '/api'
const channel = 'eng/pb-' + run
const status = async () => (await api('GET', '/api/apps/' + name)).json
const wantOf = (st, key) => st?.wants?.find((want) => want.key === key)
const task = async (id) => (await board('GET', '/messages/' + id)).json?.message?.task

const code = {
  mainModule: 'app.js',
  modules: {
    'app.js': `import { DurableObject } from 'cloudflare:workers'
const json = (value, status = 200) => Response.json(value, { status })
export class App extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url)
    const q = (key) => url.searchParams.get(key)
    try {
      switch (url.pathname) {
        case '/env': return json({ keys: Object.keys(this.env).sort() })
        case '/read': return json({ ok: true, messages: (await this.env.BOARD.messages(q('channel'))).messages.length })
        case '/fetch': {
          const response = await fetch(q('url'))
          return json({ ok: response.ok, status: response.status, refused: response.headers.get('x-workbus-egress') === 'refused' })
        }
        case '/ai': return json({ ok: true, answer: await this.env.AI.chat({ messages: [{ role: 'user', content: 'Reply with the single word: pong' }], max_tokens: 10 }) })
      }
      return json({ error: 'no route ' + url.pathname }, 404)
    } catch (error) {
      return json({ ok: false, error: String(error && error.message || error) }, 500)
    }
  }
}
`,
  },
}
const keysOf = async () => (await api('GET', base + '/env')).json?.keys ?? null

// -- three wants, three cards ----------------------------------------------------------------------------
const manifest = { name: 'Powerbox ' + run, board: { 'eng/': ['read', 'post'] }, ai: { month: 0.000005 }, egress: ['example.com'] }
const body = (data) => '# Powerbox ' + run + '\n\nAn app the Powerbox check writes by hand.\n\n\`\`\`json#app@2\n' + JSON.stringify(data, null, 2) + '\n\`\`\`\n'
const made = await board('POST', '/docs', { channel: 'apps', slug: name, body: body(manifest) })
check(made.status === 200 || made.status === 201, 'the spec doc apps/' + name + ' is made, with three wants', made.status)
await board('POST', '/messages', { channel, text: 'A message in a channel the app wants (' + run + ').' })
const first = await until(async () => {
  const st = await status()
  return st?.wants?.length === 3 && st.wants.every((want) => want.card) ? st : null
})
check(Boolean(first), 'three cards, one per want', first?.wants?.map((want) => [want.key, want.state, want.card]))
const cards = Object.fromEntries((first?.wants ?? []).map((want) => [want.key, want.card]))
const views = await Promise.all(Object.values(cards).map(task))
check(views.every((view) => view?.state === 'blocked' && view.blocked?.kind === 'capability'), 'each a task held for the principal, kind capability', views.map((view) => [view?.state, view?.blocked?.kind]))
const held = await Promise.all(Object.values(cards).map((id) => board('GET', '/messages/' + id)))
check(held.every((one) => one.json?.message?.channel === 'dm/app-' + name), 'each in dm/app-' + name + ', the app’s private channel', held.map((one) => one.json?.message?.channel))
check(held.every((one) => one.json?.message?.by?.actor === 'worker:workbus-app+app-' + name), 'made by the app’s profile', held.map((one) => one.json?.message?.by?.actor))
const memberSees = await board('GET', '/messages/' + cards['board:eng/'], undefined, member)
check(memberSees.status === 404, 'a member can’t see a card', memberSees.status)
check(views.map((view) => view?.blocked?.reason).sort().join(' | ') === ['Lets the app ' + name + ' call claude-haiku-5-5, up to $0.000005 a month.', 'Lets the app ' + name + ' read and post in eng/.', 'Lets the app ' + name + ' reach example.com: any request, with whatever it sends.'].sort().join(' | '), 'each says in plain words what the app could do', views.map((view) => view?.blocked?.reason))
const inbox = await board('GET', '/tasks?state=blocked&channel=dm/app-' + name)
check((inbox.json?.tasks ?? []).length === 3, 'the owner sees the three held tasks (the inbox reads held tasks)', inbox.json?.tasks?.length ?? inbox)

// -- nothing until approved -------------------------------------------------------------------------------
const v1 = await api('POST', '/api/apps/' + name + '/versions', code)
// Head moves only by an applied release card.
const released = await api('POST', '/api/apps/' + name + '/releases', { version: v1.json.hash })
await board('POST', '/tasks/' + released.json?.task + '/unblock', { decision: 'approved' })
await until(async () => (await status())?.head === v1.json.hash)
check(JSON.stringify(await keysOf()) === JSON.stringify(['APP']), 'with no card approved, its env is APP alone: no BOARD, no AI', await keysOf())
const before = await api('GET', base + '/fetch?url=' + encodeURIComponent('https://example.com/'))
check(before.json?.ok === false, 'and no network', before.json)
const grantsRoute = await api('PUT', '/api/apps/' + name + '/grants', { board: { 'eng/': ['read'] } })
check(grantsRoute.status === 404 || grantsRoute.status === 405, 'there is no route that grants: only a card does', grantsRoute.status)
const byMember = await board('POST', '/tasks/' + cards['board:eng/'] + '/unblock', { decision: 'approved' }, member)
check(byMember.status === 403 || byMember.status === 404, 'nor answer one', [byMember.status, byMember.json?.task?.task?.answer ?? byMember.json?.error])

// -- approve two, decline one ---------------------------------------------------------------------------
for (const [key, decision] of [['board:eng/', 'approved'], ['ai', 'approved'], ['egress:example.com', 'declined']]) {
  const answered = await board('POST', '/tasks/' + cards[key] + '/unblock', { decision })
  check(answered.status === 200, 'the owner ' + decision + ' the card for ' + key, answered.status)
}
// Through the wake alone: the app's env is read, not /api/apps (which would read the cards back).
const got = await until(async () => {
  const keys = await keysOf()
  return JSON.stringify(keys) === JSON.stringify(['AI', 'APP', 'BOARD']) ? keys : null
})
check(Boolean(got), 'the answers reach the AppHost by its wake: the app has BOARD and AI', got ?? (await keysOf()))
const read = await api('GET', base + '/read?channel=' + encodeURIComponent(channel))
check(read.json?.ok === true && read.json.messages >= 1, 'it reads eng/, approved', read.json)
const declined = await api('GET', base + '/fetch?url=' + encodeURIComponent('https://example.com/'))
check(declined.json?.ok === false, 'and has no network: example.com was declined', declined.json)
const after = await status()
check(wantOf(after, 'board:eng/')?.state === 'granted' && wantOf(after, 'ai')?.state === 'granted' && wantOf(after, 'egress:example.com')?.state === 'declined', 'the AppHost: two granted, one declined', after?.wants?.map((want) => [want.key, want.state]))
check(JSON.stringify(after?.effective) === JSON.stringify({ board: { 'eng/': ['read', 'post'] }, ai: { model: 'anthropic/claude-haiku-5-5', month: 0.000005 } }), 'and gets exactly the two', after?.effective)
const ended = await Promise.all(Object.values(cards).map(task))
check(ended.every((view) => view?.state === 'completed'), 'each card ends, completed with what was decided', ended.map((view) => [view?.state, view?.result]))
check(ended.every((view) => /^(Approved|Declined) by the principal: /.test(view?.result ?? '') && !/:user:/.test(view?.result ?? '')), 'saying the principal answered it, never an actor ID', ended.map((view) => view?.result))
check((await status())?.wants?.every((want) => want.key !== 'egress:example.com' || (want.state === 'declined' && !want.card)), 'a declined want is not asked again')

// -- the AI's budget ----------------------------------------------------------------------------------------
const one = await api('GET', base + '/ai')
const two = await api('GET', base + '/ai')
check(one.json?.ok === true && /pong/i.test(one.json.answer.text) && one.json.answer.cost > 0, 'its AI answers, each call priced', one.json?.answer ?? one.json)
const three = await api('GET', base + '/ai')
// The call refused is the first made once the spend has reached the budget (a call is priced after it answers).
const overAt = (one.json?.answer?.spent ?? 0) >= 0.000005 ? two : three
check(overAt.json?.ok === false && /over_budget/.test(overAt.json.error) && /\$0\.000005 AI budget/.test(overAt.json.error), 'once the month’s spend reaches its budget, its AI is refused, saying so', [one.json?.answer?.spent, two.json?.answer?.spent ?? two.json, three.json])
const spend = (await status())?.ai
check(spend && spend.month === 0.000005 && spend.spent >= 0.000005 && spend.calls >= 2, 'the AppHost keeps its spend for the /apps page', spend)

// -- revoke, and ask again ------------------------------------------------------------------------------------
const revoked = await api('POST', '/api/apps/' + name + '/revoke', { want: 'board:eng/' })
check(revoked.json?.revoked === true && !revoked.json.effective.board, 'the owner revokes the board', revoked.json)
check(JSON.stringify(await keysOf()) === JSON.stringify(['AI', 'APP']), 'the app restarts without it', await keysOf())
const noCard = await status()
check(wantOf(noCard, 'board:eng/')?.state === 'declined' && !wantOf(noCard, 'board:eng/')?.card, 'and no card asks for it on its own', wantOf(noCard, 'board:eng/'))
const crossRevoke = await api('POST', '/api/apps/' + name + '/revoke', { want: 'ai' }, { 'sec-fetch-site': 'cross-site' })
const memberRevoke = await api('POST', '/api/apps/' + name + '/revoke', { want: 'ai' }, { 'x-dev-token': member })
check(crossRevoke.status === 403 && memberRevoke.status === 403, 'a revoke from another site, or by a member, is refused', [crossRevoke.status, memberRevoke.status])
const asked = await api('POST', '/api/apps/' + name + '/ask', { want: 'board:eng/' })
check(asked.json?.opened?.length === 1, 'Ask again makes a new card', asked.json)
await board('POST', '/tasks/' + asked.json?.opened?.[0] + '/unblock', { decision: 'approved' })
check(Boolean(await until(async () => ((await keysOf()) ?? []).includes('BOARD'))), 'approved, the board comes back', await keysOf())

// -- a manifest revision widens one want, adds one, then drops it -------------------------------------------
const doc = (await board('GET', '/docs?path=apps/' + name)).json.doc
const wider = { ...manifest, board: { 'eng/': ['read', 'post', 'react'] }, schedule: true }
const edited = await board('POST', '/docs/' + doc.id + '/edit', { revision: doc.revision, body: body(wider) })
const widened = await until(async () => {
  const st = await status()
  return wantOf(st, 'board:eng/')?.card && wantOf(st, 'schedule')?.card ? st : null
})
check(Boolean(widened), 'a revision that widens a want gets a new card for it (and one for the want it adds)', widened?.wants?.map((want) => [want.key, want.state, want.card]))
check(JSON.stringify(widened?.effective?.board) === JSON.stringify({ 'eng/': ['read', 'post'] }), 'while it waits, the app keeps what was granted', widened?.effective)
const scheduleCard = wantOf(widened, 'schedule')?.card
await board('POST', '/docs/' + doc.id + '/edit', { revision: edited.json?.doc?.revision, body: body({ ...wider, schedule: undefined }) })
const closed = await until(async () => {
  const view = scheduleCard ? await task(scheduleCard) : null
  return view?.state === 'canceled' ? view : null
}, 20000)
check(Boolean(closed) && /no longer asks/.test(closed?.reason ?? closed?.result ?? ''), 'a revision that drops a want closes its card, saying why', closed ?? (scheduleCard ? await task(scheduleCard) : null))
const final = await status()
check(!wantOf(final, 'schedule') && wantOf(final, 'board:eng/')?.state === 'asked', 'and its want is gone; the widened board still asks', final?.wants?.map((want) => [want.key, want.state]))

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
