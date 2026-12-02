// The builder, end to end, with Haiku (design/workbus.md §7.4, §12 phase 4 step 5): the principal
// asks @builder for a tiny app in its DM; it proposes the spec doc, which the principal applies; it
// scaffolds, builds in its sandbox, installs, previews on data the app seeds, and asks for a release,
// which the principal applies; the app runs on its own data. Then the principal edits the spec doc,
// and the builder makes a new version and a new release card. A few dozen Haiku turns, a few cents.
//   With containers (the sandbox): node scripts/with-containers.mjs -- sh -c 'node scripts/org-setup.ts http://127.0.0.1:8832/b/bus $TOKEN && node scripts/builder-live-check.mjs'
//   TOKEN=<owner token> node scripts/builder-live-check.mjs [app] [bus]
const [app = 'http://127.0.0.1:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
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
    if (Date.now() > end) {
      console.log('     … gave up waiting for ' + what + ' at ' + t())
      return null
    }
    await sleep(3000)
  }
}
const run = Date.now().toString(36).slice(-5)
const name = 'tally' + run
const status = async () => (await api('GET', '/api/apps/' + name)).json
const builderRuns = async () => ((await api('GET', '/api/seats/builder')).json?.runs ?? []).map((r) => ({ status: r.status, tools: (r.tools ?? []).map((tool) => tool.name + (tool.ok ? '' : '!')).join(' '), cost: r.cost }))

// -- the builder is there -----------------------------------------------------------------------------------
await api('GET', '/api/apps')
const seat = await until('the builder seat', async () => ((await api('GET', '/api/seats/builder')).json?.runtime ? true : null), 60_000)
check(Boolean(seat), 'the builder is seeded and running', t())

// -- 1. the ask, and the spec as a proposal ----------------------------------------------------------------------
const ask = await board('POST', '/messages', { channel: 'dm/builder', text: 'Please make me a tiny app named ' + name + ': a counter, a number and an "Add one" button. The starter counter is exactly it: use it as it is. It needs nothing from the board.' })
check(ask.status < 300, 'the principal asks the builder in dm/builder', ask.json?.message?.id)
const proposal = await until('the spec proposal', async () => {
  const { json } = await board('GET', '/tasks?channel=apps&state=open&limit=100')
  return (json?.tasks ?? []).map((row) => row.message).find((message) => Object.values(message.labels ?? {}).some((value) => String(value).includes('apps/' + name))) ?? null
}, 6 * 60_000)
check(proposal?.by?.actor === 'worker:workbus-app+builder', 'the builder proposes the spec doc apps/' + name + ', a proposal the principal applies', { id: proposal?.id, at: t(), labels: proposal?.labels })
if (!proposal) {
  console.log(JSON.stringify(await builderRuns()))
  process.exit(1)
}
check(/json#app@2/.test(proposal.text) || /json#app/.test(JSON.stringify(proposal)), 'with its manifest in it')
const applied = await board('POST', '/tasks/' + proposal.id + '/complete', {})
check(applied.status < 300, 'the principal applies it (Apply in the inbox)', applied.json?.error)
const doc = await until('the spec doc', async () => (await board('GET', '/docs?path=apps/' + name)).json?.doc ?? null, 30_000)
check(Boolean(doc), 'the spec doc apps/' + name + ' exists', doc?.id)
const cards = await until('the cards', async () => {
  const st = await status()
  return st?.manifest ? st : null
}, 30_000)
for (const want of cards?.wants ?? []) if (want.card) await board('POST', '/tasks/' + want.card + '/unblock', { decision: 'approved' })
check(Boolean(cards?.manifest), 'the app reads its manifest, and any cards are approved', cards?.wants?.map((want) => want.words))

// -- 2. built, previewed, and a release card ------------------------------------------------------------------------
// BUILD_WAIT_MS shortens the wait for each build (a break that never builds needn't take 15 minutes to fail).
const BUILD_WAIT = Number(process.env.BUILD_WAIT_MS ?? 15 * 60_000)
const release1 = await until('the first release card', async () => {
  const st = await status()
  return st?.release?.task ? st : null
}, BUILD_WAIT)
check(Boolean(release1), 'the builder builds, installs, previews, and asks for a release: a card in the inbox', { version: release1?.release?.n, card: release1?.release?.task, at: t() })
if (!release1) {
  console.log(JSON.stringify(await builderRuns()))
  process.exit(1)
}
const card1 = (await board('GET', '/messages/' + release1.release.task)).json?.message
check(card1?.task?.blocked?.kind === 'release' && /^Release v\d+ of /.test(card1.task.blocked.reason), 'held for the principal, kind release: "' + card1?.task?.blocked?.reason + '"')
const v = 'v' + release1.release.n
const ui = (await api('GET', '/api/apps/' + name + '/ui?preview=' + v)).json
check(ui?.version?.preview === true && typeof ui.ui === 'string' && ui.ui.length > 1000 && ui.methods.length > 0, 'its preview has a UI (React, built in the sandbox) and methods', { methods: ui?.methods, bytes: ui?.ui?.length })
const read = ui?.methods?.find((method) => /total|count|get|value/i.test(method)) ?? ui?.methods?.[0]
const previewed = await api('POST', '/api/apps/' + name + '/call', { method: read, args: [], preview: v })
check(previewed.status === 200, 'the preview answers ' + read + '(), on data the app seeded itself', previewed.json)
// The spec doc's thread is the app's changelog (§7.1): the builder says there what it made.
const said = await until('the builder’s note', async () => {
  const thread = (await board('GET', '/messages/' + doc.id)).json?.replies ?? []
  return thread.find((message) => message.by?.actor === 'worker:workbus-app+builder' && message.text.includes('?preview=')) ?? null
}, 120_000)
check(Boolean(said), 'the builder says so in the spec doc’s thread, with the preview’s path', said?.text?.slice(0, 200))
check((await status())?.head === null, 'nothing is live yet')

// -- 3. released, and running on its own data ----------------------------------------------------------------------------
await board('POST', '/tasks/' + release1.release.task + '/unblock', { decision: 'approved' })
const live = await until('head', async () => ((await status())?.head ? await status() : null), 30_000)
check(Boolean(live?.head), 'the principal applies the release: it’s live', live?.head?.slice(0, 12))
const before = (await api('POST', '/api/apps/' + name + '/call', { method: read, args: [] })).json?.value
const write = ui?.methods?.find((method) => /add|increment|inc|plus|count/i.test(method) && method !== read)
const after = write ? (await api('POST', '/api/apps/' + name + '/call', { method: write, args: [1] })).json : null
check(before !== undefined && (before === 0 || before === null || (typeof before === 'object')) && after !== null, 'the live app runs on its own data, not the preview’s', { before, write, after })
const page = await fetch(app + '/apps/' + name)
check(page.status === 200, '/apps/' + name + ' is served')

// -- 4. a change request: the principal edits the spec doc ----------------------------------------------------------------
const current = (await board('GET', '/docs?path=apps/' + name)).json
const edited = await board('POST', '/docs/' + current.doc.id + '/edit', { revision: current.doc.revision, body: current.body.trimEnd() + '\n\nAlso a "Reset" button that sets the count back to zero.\n' })
check(edited.status < 300, 'the principal edits the spec doc: a Reset button', edited.json?.error)
const release2 = await until('the second release card', async () => {
  const st = await status()
  return st?.release?.task && st.release.n > release1.release.n ? st : null
}, BUILD_WAIT)
check(Boolean(release2), 'the builder makes a new version and asks for its release', { version: release2?.release?.n, at: t() })
if (release2) {
  await board('POST', '/tasks/' + release2.release.task + '/unblock', { decision: 'approved' })
  const v2 = await until('head v2', async () => ((await status())?.head === release2.release.hash ? await status() : null), 30_000)
  const ui2 = (await api('GET', '/api/apps/' + name + '/ui')).json
  check(Boolean(v2) && ui2?.methods?.some((method) => /reset/i.test(method)), 'applied, the new version is live, with a reset', ui2?.methods)
  const kept = (await api('POST', '/api/apps/' + name + '/call', { method: read, args: [] })).json?.value
  check(JSON.stringify(kept) !== JSON.stringify(before) || after === null, 'and the live data is kept across it', { kept })
}
console.log('builder runs: ' + JSON.stringify(await builderRuns()))
console.log((failures ? failures + ' failed' : 'all passed') + ' in ' + t())
process.exit(failures ? 1 : 0)
