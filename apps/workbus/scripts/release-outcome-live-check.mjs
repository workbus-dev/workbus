// An app's releases make outcomes (fix/release-outcomes), on real servers (vite dev and the bus's
// wrangler dev), no model. An app written by hand, its card approved, v1 released (applied) and v2
// declined: the AppHost tells the Watch, which reads the app's cards as its profile (dm/app-<name> is
// private) and keeps each release as an outcome. A second Watch that saw none of it reads the same two
// from the cards (the backfill).
//   TOKEN=<owner token> node scripts/release-outcome-live-check.mjs http://localhost:8831 http://127.0.0.1:8832
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
const name = 'rel' + run
const started = new Date().toISOString()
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
async function until(fn, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(1000)
  }
}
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

const read = async () => (await api('GET', '/api/outcomes?since=' + encodeURIComponent(started))).json
const releases = (outcomes) => (outcomes ?? []).filter((one) => one.kind === 'release' && one.app === name)
const got = await until(async () => (releases((await read())?.outcomes).length >= 2 ? releases((await read()).outcomes) : null), 60_000)
const applied = got?.find((one) => one.result === 'applied')
const declined = got?.find((one) => one.result === 'declined')
check(Boolean(applied) && applied.subject === 'v1' && applied.task === String(one.task) && applied.actor === 'workbus:user:jared' && applied.channel === 'dm/app-' + name && applied.cost === null && applied.msToDone >= 0, 'the release applied is an outcome: the app, v1, its card, who answered, time to done', applied ?? (await read())?.outcomes?.slice(0, 3))
check(Boolean(declined) && declined.subject === 'v2' && declined.task === String(two.task) && declined.msToDone === null, 'the release declined is one too: v2, no time to done', declined)
check(got?.length === 2, 'two, once each', got?.length)

// The backfill: a Watch that saw none of it reads every app's cards as each profile.
const other = 'rel-backfill-' + run
const watch = (call, ...args) => fetch(app + '/dev/seat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat: other, call, args }) }).then((r) => r.json())
const cards = await watch('watch.appCards')
check(cards?.kept >= 2, "a second Watch reads the apps' cards: their releases kept", cards)
const again = await watch('watch.appCards', name)
check(again?.kept === 0, 'read again, nothing new (each by its event\'s cursor)', again)
const filled = await until(async () => {
  const answer = await watch('watch.readOutcomes', { since: Date.parse(started) })
  const mine = releases(answer?.outcomes)
  return mine.length >= 2 ? mine : null
}, 60_000)
const same = filled && got && filled.every((one) => got.some((live) => live.id === one.id && live.result === one.result && live.subject === one.subject && live.actor === one.actor && live.msToDone === one.msToDone))
check(Boolean(same) && filled.length === 2, 'the backfilled releases are the live ones (id, result, version, who, time to done)', filled)
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
