// The release backfill on a board shaped like workbus.dev's (fix/release-backfill): an app released
// (v1 applied, v2 declined) under #71's code, with more than one page of the log (200 rows) before its
// cards, and the Watch's log backfill done; then #72's code, or this fix, on that Watch. One event
// wakes it; its alarm reads the apps' cards as each app's profile, and the releases become outcomes.
//   TOKEN=<owner token> node scripts/release-backfill-live-check.mjs setup <state.json> [app] [bus]   # under #71's code
//   TOKEN=<owner token> node scripts/release-backfill-live-check.mjs check <state.json> [app] [bus]   # under the code being checked
import { readFileSync, writeFileSync } from 'node:fs'
const [phase, statePath, app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token || !statePath || !['setup', 'check'].includes(phase)) throw new Error('usage: TOKEN=… release-backfill-live-check.mjs setup|check <state.json> [app] [bus]')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 500)))
}
async function board(method, path, body) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function api(method, path, body, headers = {}) {
  const response = await fetch(app + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function until(fn, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(1000)
  }
}

if (phase === 'setup') {
  const run = Date.now().toString(36).slice(-6)
  const name = 'rel' + run
  // More than a page of the log (200 rows) before the app's cards, as on workbus.dev.
  for (let i = 0; i < 260; i++) await board('POST', '/messages', { channel: 'eng', text: 'noise ' + run + ' ' + i })
  const version = (n) => ({ mainModule: 'app.js', modules: { 'app.js': "import { DurableObject } from 'cloudflare:workers'\nexport class App extends DurableObject { async hello() { return 'v" + n + "' } }\n" }, methods: ['hello'], ui: '<p>v' + n + '</p>' })
  await board('POST', '/docs', { channel: 'apps', slug: name, body: '# Rel ' + run + '\n\n```json#app@2\n' + JSON.stringify({ name: 'Rel ' + run, board: { 'eng/': ['read'] } }) + '\n```\n' })
  const card = await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.[0]?.card)
  await board('POST', '/tasks/' + card + '/unblock', { decision: 'approved' })
  await until(async () => (await api('GET', '/api/apps/' + name)).json?.wants?.[0]?.state === 'granted')
  const v1 = (await api('POST', '/api/apps/' + name + '/versions', version(1))).json
  const one = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v1' })).json
  await board('POST', '/tasks/' + one.task + '/unblock', { decision: 'approved' })
  check(Boolean(await until(async () => (await api('GET', '/api/apps/' + name)).json?.head === v1.hash)), 'v1 of ' + name + ' applied (card #' + one.task + ')')
  await api('POST', '/api/apps/' + name + '/versions', version(2))
  const two = (await api('POST', '/api/apps/' + name + '/releases', { version: 'v2' })).json
  await board('POST', '/tasks/' + two.task + '/unblock', { decision: 'declined' })
  check(Boolean(await until(async () => (await board('GET', '/messages/' + two.task)).json?.message?.task?.state === 'completed')), 'v2 declined (card #' + two.task + ')')
  // The Watch's log backfill, done, as on workbus.dev before #72.
  const done = await until(async () => {
    const answer = (await api('GET', '/api/outcomes?since=2000-01-01T00:00:00Z')).json
    return answer?.backfill?.done ? answer : null
  }, 120_000)
  check(Boolean(done), "the Watch's log backfill is done", done?.backfill)
  check(!(done?.outcomes ?? []).some((one) => one.kind === 'release' && one.app === name), "and, under #71's code, the releases made no outcome")
  writeFileSync(statePath, JSON.stringify({ name, applied: String(one.task), declined: String(two.task) }))
} else {
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  // One event wakes the Watch (a person's post: its wake brings it), as the 👍 did on workbus.dev.
  await board('POST', '/messages', { channel: 'eng', text: 'wake the Watch ' + Date.now() })
  const releases = (answer) => (answer?.outcomes ?? []).filter((one) => one.kind === 'release' && one.app === state.name)
  const read = async () => (await api('GET', '/api/outcomes?since=2000-01-01T00:00:00Z')).json
  const got = await until(async () => {
    const answer = await read()
    return releases(answer).length >= 2 ? answer : null
  }, 60_000)
  const answer = got ?? (await read())
  const mine = releases(answer)
  check(mine.length === 2 && mine.some((one) => one.task === state.applied && one.result === 'applied' && one.subject === 'v1') && mine.some((one) => one.task === state.declined && one.result === 'declined' && one.subject === 'v2'), "the app's releases, made before, are outcomes now: v1 applied, v2 declined", mine.map((one) => one.task + ' ' + one.result + ' ' + one.subject))
  check(answer?.cards?.done === true && answer.cards.error === null && answer.cards.apps?.includes(state.name) && answer.cards.kept >= 2, "GET /api/outcomes shows the cards' state: done, no error, the app, what it kept", answer?.cards ?? null)
  const again = await api('POST', '/api/outcomes/cards')
  check(again.status === 200 && again.json?.kept === 0 && again.json?.error === null && again.json?.cards?.done === true, 'POST /api/outcomes/cards reads them again: nothing new', again.json)
  const fromStart = await api('POST', '/api/outcomes/cards?from=start')
  check(fromStart.status === 200 && fromStart.json?.kept === 0 && fromStart.json?.read >= 2, 'from the start: it reads the cards again, and keeps nothing twice', fromStart.json)
  check(releases(await read()).length === 2, 'still two')
  check((await api('POST', '/api/outcomes/cards', undefined, { 'x-dev-token': 'not-a-token' })).status === 403, "someone who isn't the owner can't run it")
  check((await api('POST', '/api/outcomes/cards?from=yesterday')).status === 400, 'from is start or absent')
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
