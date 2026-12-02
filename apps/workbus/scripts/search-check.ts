// Search in the app (src/search/model.ts), in node: q from the /search page's filters in q's syntax,
// GET /search's path, where each kind of hit opens, a snippet's marked pieces, the freshness note's
// test, and that a search runs only in the browser, as the person signed in. And, read from the
// source: nothing that reads as the app (bus(), the WORKBUS binding) asks GET /search, so a member never
// sees what the app can.
//   node scripts/search-check.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fullQ, hitHref, lagging, piecesOf, searchAs, searchPath, type Hit } from '../src/search/model.ts'

let passed = 0
const check = (what: string, fn: () => void | Promise<void>) =>
  Promise.resolve(fn()).then(() => (passed++, console.log('ok   ' + what)))

await check("the page's filters become q's syntax", () => {
  assert.equal(fullQ({ q: 'canary threshold' }), 'canary threshold')
  assert.equal(fullQ({ q: 'canary', in: 'eng', from: 'ada', is: 'task', before: '2026-12-02', after: '2026-11-01' }), 'canary in:eng from:@ada is:task before:2026-12-02 after:2026-11-01')
  assert.equal(fullQ({ q: '', in: '#eng/queue', from: '@jared' }), 'in:eng/queue from:@jared')
  assert.equal(fullQ({ q: 'x', from: 'worker:workbus-app+ada' }), 'x from:worker:workbus-app+ada')
  assert.equal(fullQ({ q: 'x', before: 'yesterday', after: '2026-13' }), 'x')
  assert.equal(fullQ({ q: 'x', in: 'a b' }), 'x in:"a b"')
})
await check("GET /search's path: q, and the mode, limit, and cursor when they're asked", () => {
  assert.equal(searchPath('a "b" in:eng'), '/search?q=a+%22b%22+in%3Aeng')
  assert.equal(searchPath('a', { mode: 'both', limit: 8 }), '/search?q=a&limit=8')
  assert.equal(searchPath('a', { mode: 'meaning', cursor: '20' }), '/search?q=a&mode=meaning&cursor=20')
})
await check('a hit opens where it is: a doc at its section, a task in its thread, a reply at itself', () => {
  const places = { thread: (id: string) => 'T' + id, message: (thread: string, id: string) => 'T' + thread + '@' + id, doc: (id: string) => '/docs/' + id }
  const hit = (over: Partial<Hit>): Hit => ({ id: '5', kind: 'message', channel: 'eng', thread: '5', by: 'a', at: '', snippet: { text: '', marks: [] }, ...over })
  assert.equal(hitHref(hit({ kind: 'doc', id: '9', thread: '9', section: 'plan/rollout' }), places), '/docs/9#plan%2Frollout')
  assert.equal(hitHref(hit({ kind: 'task', id: '7', thread: '7' }), places), 'T7')
  assert.equal(hitHref(hit({ kind: 'reply', id: '8', thread: '5' }), places), 'T5@8')
  assert.equal(hitHref(hit({}), places), 'T5')
})
await check('a mark covers the whole word it is in: "app" in "apps-check" marks "apps"', () => {
  assert.deepEqual(piecesOf({ text: 'see eng/apps-check now', marks: [[8, 11]] }), [{ text: 'see eng/', mark: false }, { text: 'apps', mark: true }, { text: '-check now', mark: false }])
  assert.deepEqual(piecesOf({ text: 'apps/standup', marks: [[0, 3], [5, 9]] }), [{ text: 'apps', mark: true }, { text: '/', mark: false }, { text: 'standup', mark: true }])
  assert.deepEqual(piecesOf({ text: 'the app', marks: [[4, 7]] }), [{ text: 'the ', mark: false }, { text: 'app', mark: true }])
})
await check("a snippet's marks as pieces, in order; a mark out of range is dropped", () => {
  assert.deepEqual(piecesOf({ text: 'the canary threshold', marks: [[11, 20], [4, 10]] }), [{ text: 'the ', mark: false }, { text: 'canary', mark: true }, { text: ' ', mark: false }, { text: 'threshold', mark: true }])
  assert.deepEqual(piecesOf({ text: 'abc', marks: [[1, 9], [2, 1]] }), [{ text: 'abc', mark: false }])
})
await check('the freshness note: the index behind the head, or a backfill running', () => {
  assert.equal(lagging({ cursor: '10', head: '10', backfill: { running: false }, meaning: { on: true, backfill: { running: false } } }), false)
  assert.equal(lagging({ cursor: '9', head: '10', backfill: { running: false } }), true)
  assert.equal(lagging({ cursor: '10', head: '10', backfill: { running: false }, meaning: { on: true, backfill: { running: true } } }), true)
})
await check('a search runs in the browser, as the person signed in: never on the server', async () => {
  let asked = ''
  const client = { get: async (path: string) => ((asked = path), { hits: [] }) } as never
  await assert.rejects(searchAs({ mode: 'server', client }, 'x'), /never on the server/)
  await assert.rejects(searchAs({ mode: 'render', client }, 'x'), /never on the server/)
  assert.equal(asked, '')
  await searchAs({ mode: 'browser', client }, 'x')
  assert.equal(asked, '/search?q=x')
})
await check('nothing that reads as the app asks GET /search', () => {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.(ts|tsx)$/.test(name)) files.push(path)
    }
  }
  walk(new URL('../src', import.meta.url).pathname)
  const asTheApp = files.filter((path) => {
    const source = readFileSync(path, 'utf8')
    return /\bbus\(\)|env\.WORKBUS\b/.test(source) && /['"`]\/search\?|searchAs\(|searchPath\(/.test(source)
  })
  assert.deepEqual(asTheApp, [], 'files that read as the app and search: ' + asTheApp.join(', '))
})
console.log(passed + ' passed')
