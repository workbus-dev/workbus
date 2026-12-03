// Search over cold history (design/workbus.md §12, phase 6's verification run): a board's threads
// archived as far as archival goes (sealed, cold, then frozen into R2 pages) are found by GET /search
// as before, by words and by meaning, with the same hits and snippets; a member finds the eng thread
// and never the owners' DM, in every mode; each hit read by ID (GET /messages?ids=) answers from cold;
// and the searches restore nothing (the cold threads stay cold, nothing comes back hot).
//
//   cd apps/workbus && pnpm dev:bus          (wrangler dev: workbus-search-dev and Workers AI, on a fresh state)
//   node scripts/search-cold-check.mjs [bus origin, default http://127.0.0.1:8832] [board, default evals]
//
// The board is one the bus searches (bus or evals); evals has nothing else on it. Tokens come from
// packages/workbus's issuer (its .issuer.json): the owner, and casey as a member. Exits 1 on a failure.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const origin = (process.argv[2] ?? 'http://127.0.0.1:8832').replace(/\/+$/, '')
const board = process.argv[3] ?? 'evals'
const url = origin + '/b/' + board
const issuerDir = fileURLToPath(new URL('../../../packages/workbus/', import.meta.url))
const tokenFor = (sub, role) => execFileSync('node', ['scripts/issuer.mjs', 'token', sub, 'https://workbus.dev/b/' + board], { cwd: issuerDir, encoding: 'utf8', env: { ...process.env, ROLE: role } }).trim().split('\n').at(-1)
const as = { owner: tokenFor('jared', 'owner'), member: tokenFor('casey', 'member') }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function call(who, method, path, body) {
  const response = await fetch(url + path, { method, headers: { authorization: 'Bearer ' + as[who], 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const json = await response.json().catch(() => null)
  if (!response.ok) throw new Error(method + ' ' + path + ' as ' + who + ': ' + response.status + ' ' + JSON.stringify(json))
  return json
}
const post = async (body) => (await call('owner', 'POST', '/messages', body)).message
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 600)))
}
async function until(what, test, ms, every = 2000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await test()
    if (value) return value
    if (Date.now() > end) throw new Error('timed out waiting for ' + what)
    await sleep(every)
  }
}

const run = Date.now().toString(36)
const word = 'quokka' + run
// 1. A thread in eng/ (a distinctive phrase, a reply), the owners' DM, and the thread's point in other words.
const root = await post({ channel: 'eng', text: 'The ' + word + ' rollout stops every Friday afternoon, so nothing ships into the weekend.' })
const reply = await post({ re: root.id, text: 'Agreed: the ' + word + ' freeze holds until Monday morning.' })
const dm = await post({ channel: 'dm/ada', text: 'A private ' + word + ' plan, for ada and the owners only.' })
const other = await post({ channel: 'eng', text: 'We never deploy at the end of the week; releases wait for the start of the next one.' })
// Filler, so the log has segments to seal (16 events at least) past these.
for (let i = 0; i < 20; i++) await post({ channel: 'eng', text: 'filler ' + i + ' ' + run })
const ours = { root: root.id, reply: reply.id, dm: dm.id, other: other.id }
console.log('board ' + url + ', run ' + run + ': ' + JSON.stringify(ours))

// The queries: words (a word, a phrase), meaning, and both, each as the owner and as the member.
const QUERIES = [
  ['words', word, 'words'],
  ['phrase', '"' + word + ' freeze holds"', 'words'],
  ['meaning', 'are deploys paused before the weekend?', 'meaning'],
  ['both', 'are deploys paused before the weekend? ' + word, 'both'],
]
const search = async (who, q, mode) => (await call(who, 'GET', '/search?limit=20&mode=' + mode + '&q=' + encodeURIComponent(q))).hits
const shape = (hits) => hits.map((hit) => ({ id: hit.id, kind: hit.kind, channel: hit.channel, thread: hit.thread, snippet: hit.snippet }))
const snapshot = async () => {
  const out = {}
  for (const who of ['owner', 'member']) for (const [name, q, mode] of QUERIES) out[who + ' ' + name] = shape(await search(who, q, mode))
  return out
}

// Until the index has the head and meaning has every entry, and a meaning query finds the paraphrase (Vectorize lags).
await until('the index and its vectors', async () => {
  const { index } = await call('owner', 'GET', '/search?q=')
  return Number(index.cursor) >= Number(index.head) && !index.backfill?.running && index.meaning?.on && (index.meaning.backfill.pending ?? 0) === 0
}, 120_000)
await until('meaning to find the paraphrase, and both the thread', async () => {
  const meaning = await search('owner', QUERIES[2][1], 'meaning')
  const both = await search('owner', QUERIES[3][1], 'both')
  return meaning.some((hit) => hit.id === other.id) && both.some((hit) => hit.id === root.id)
}, 300_000, 10_000)
const before = await snapshot()

// 2. Archival, sped up: every event sealed, every thread cold at once, then frozen into R2 pages.
const started = Date.now()
await call('owner', 'POST', '/archive', { enabled: true, sealAfterMs: 0, coldAfterMs: 0, freezeAfterMs: 0, segment: 16, keep: 1, everyMs: 50, pageThreads: 8, run: true, forget: true })
const settled = await until('archival to seal, chill, and freeze', async () => {
  const status = await call('owner', 'GET', '/archive')
  return status.last && status.last.at >= started && !status.last.more && status.sealed.segments > 0 && status.frozen.threads >= 3 ? status : null
}, 120_000, 500)
// Archival stops running while the searches read: nothing it does is mistaken for what they did.
await call('owner', 'POST', '/archive', { enabled: false, forget: true })
const held = await call('owner', 'GET', '/archive')
// No message is hot: each is in a cold thread or a frozen page (the hot threads left are summaries' rows).
check(held.sealed.segments > 0 && held.frozen.pages > 0 && held.frozen.threads >= 3 && held.hot.messages === 0, 'archival sealed the log, chilled every thread, and froze them into R2 pages: no message is hot', { sealed: held.sealed, cold: held.cold, frozen: held.frozen, hot: held.hot })
const loads = async () => (await call('owner', 'GET', '/archive')).loads
const fromR2 = (a, b) => b.segments + b.pages + b.read > a.segments + a.pages + a.read

// 3. The same hits and snippets after, by words and by meaning, as the owner (and as the member).
const searchBefore = await loads()
const after = await snapshot()
check(fromR2(searchBefore, await loads()), "the searches' read-through went to R2 for the hits (pages or segments loaded)", { before: searchBefore, after: await loads() })
for (const key of Object.keys(before)) check(JSON.stringify(after[key]) === JSON.stringify(before[key]) && before[key].length > 0, key + ': the same hits and snippets after archival as before', { before: before[key].map((hit) => hit.id), after: after[key].map((hit) => hit.id) })
const ownerSaw = (key, id) => after['owner ' + key].some((hit) => hit.id === id)
check(ownerSaw('words', root.id) && ownerSaw('words', reply.id) && ownerSaw('words', dm.id), 'the owner finds the thread, its reply, and the DM by words', after['owner words'].map((hit) => hit.id))
check(ownerSaw('phrase', reply.id), 'and the reply by its phrase')
check(ownerSaw('meaning', other.id), 'and the paraphrase by meaning (no word in common)', after['owner meaning'].map((hit) => hit.id))

// 4. A member: the eng thread, never the DM, in every mode.
for (const [name] of QUERIES) {
  const hits = after['member ' + name]
  check(!hits.some((hit) => hit.id === dm.id || hit.channel.startsWith('dm/')) && !JSON.stringify(hits).includes('private ' + word), 'a member, ' + name + ': never the DM, nor anything of it', hits.map((hit) => hit.id + ' ' + hit.channel))
}
check(['words', 'phrase', 'both'].every((name) => after['member ' + name].some((hit) => [root.id, reply.id].includes(hit.id))) && after['member meaning'].some((hit) => hit.id === other.id), 'a member finds the eng thread by words, its phrase, and both, and the paraphrase by meaning')

// 5. Each hit read by ID answers from cold, as the owner, and the member's as the member (from R2 again: memory dropped first).
await call('owner', 'POST', '/archive', { forget: true })
const readBefore = await loads()
for (const who of ['owner', 'member']) {
  const ids = [...new Set(Object.entries(after).filter(([key]) => key.startsWith(who)).flatMap(([, hits]) => hits.map((hit) => hit.id)))]
  const read = ids.length ? await call(who, 'GET', '/messages?ids=' + ids.join(',')) : { messages: [] }
  const byId = new Map(read.messages.map((message) => [message.id, message]))
  check(ids.length > 0 && ids.every((id) => byId.get(id) && !byId.get(id).deleted && typeof byId.get(id).text === 'string' && byId.get(id).text.length > 0), 'as the ' + who + ', every hit (' + ids.length + ') reads by ID', ids.filter((id) => !byId.get(id)))
  if (who === 'member') check(!byId.has(dm.id), "the member's reads never include the DM")
}
const ownerIds = await call('owner', 'GET', '/messages?ids=' + Object.values(ours).join(','))
check(JSON.stringify(ownerIds.messages.map((message) => message.id)) === JSON.stringify(Object.values(ours)) && ownerIds.messages.find((message) => message.id === dm.id)?.text.includes('private ' + word), 'the thread, its reply, the DM, and the paraphrase read by ID as the owner, from cold', ownerIds.messages.map((message) => message.id))
const memberIds = await call('member', 'GET', '/messages?ids=' + Object.values(ours).join(','))
check(!memberIds.messages.some((message) => message?.id === dm.id && message.text), 'the DM read by ID as the member: not given', memberIds.messages.map((message) => message && message.id))
const readAfter = await loads()
check(fromR2(readBefore, readAfter), 'the reads by ID went to R2 (pages or segments loaded)', { before: readBefore, after: readAfter })

// 6. Restoring nothing: the frozen threads stay frozen, none came back hot.
const end = await call('owner', 'GET', '/archive')
check(end.loads.restored === held.loads.restored && end.cold.warm === 0 && end.frozen.threads === held.frozen.threads && end.cold.threads === held.cold.threads && end.hot.threads === held.hot.threads, 'searching and reading restored nothing: as many cold and frozen threads as before, none warm, none hot again', { held: { cold: held.cold.threads, frozen: held.frozen.threads, hot: held.hot.threads, restored: held.loads.restored }, end: { cold: end.cold.threads, warm: end.cold.warm, frozen: end.frozen.threads, hot: end.hot.threads, restored: end.loads.restored } })
void settled

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
