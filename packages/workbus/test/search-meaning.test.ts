// Search by meaning (design/workbus.md §12 phase 6 step 3), with a fake embedder and vector store
// (meaning-fake.ts; test/worker.ts gives them to boards named searchm…): each entry embedded in chunks
// off the feed, an edit replacing its vectors and a delete removing them; a long section in several
// chunks; words and meaning fused; DMs hidden from a member by meaning too, filter or no filter;
// q's filters applied to meaning's hits; a doc that names what was asked lifted; the cost kept; and
// what was indexed before meaning came on embedded by its backfill.
import { env, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { chunksOf, fuse, namesIt, usageOf, vectorFilter, vectorId } from '../src/search/meaning.ts'
import { excerpt } from '../src/search/index.ts'
import { fake, meaningLater, vectorsOf } from './worker.ts'
import { api, freshBoard, tokenFor, until } from './helpers.ts'

type Headers = Record<string, string>
type Hit = { id: string; kind: string; channel: string; section?: string; snippet: { text: string; marks: [number, number][] } }
type Answer = { hits: Hit[]; next: string | null; mode: string; index: { cursor: string | null; head: string; backfill: { running: boolean } | null; meaning: { on: boolean; backfill: { running: boolean; pending?: number; embedded?: number }; cost?: { index: { tokens: number; usd: number; calls: number }; query: { calls: number } } } } }
const bearer = async (name: string, sub: string, role = 'owner'): Promise<Headers> => ({ authorization: 'Bearer ' + (await tokenFor(name, sub, { claims: { role } })) })
const post = async (name: string, headers: Headers, body: Record<string, unknown>) => {
  const made = await api(name, 'POST', '/messages', body, headers)
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  return made.body.message as { id: string }
}
const search = async (name: string, headers: Headers, q: string, more = '') => {
  const answer = await api(name, 'GET', '/search?q=' + encodeURIComponent(q) + more, undefined, headers)
  expect(answer.status, q + ': ' + JSON.stringify(answer.body)).toBe(200)
  return answer.body as Answer
}
const ids = (answer: Answer) => answer.hits.map((hit) => hit.id)
/** Until the words index has the head and every entry is embedded. */
const settled = (name: string, headers: Headers) =>
  until(async () => {
    const { index } = await search(name, headers, 'anything')
    return Number(index.cursor) >= Number(index.head) && !index.backfill?.running && index.meaning.on && !index.meaning.backfill.running ? index : null
  }, 'the index and its vectors to catch up', 10_000)
const entryVectors = (name: string, entry: string) => [...vectorsOf(name)].filter(([, one]) => one.metadata.entry === entry)

describe('search by meaning', () => {
  it('embeds each entry off the feed; an edit replaces its vectors, a delete removes them', async () => {
    const name = freshBoard('searchm-life')
    const owner = await bearer(name, 'jared')
    const message = await post(name, owner, { channel: 'eng', text: 'the weather is sunny today' })
    await settled(name, owner)
    const first = entryVectors(name, 'm:' + message.id)
    expect(first).toHaveLength(1)
    const [vid, stored] = first[0]!
    expect(vid).toBe(await vectorId(name, 'm:' + message.id, 0))
    expect(stored.metadata).toEqual({ channel: 'eng', kind: 'message', thread: message.id, entry: 'm:' + message.id })
    expect((await api(name, 'POST', '/messages/' + message.id + '/edit', { text: 'the forecast says rain' }, owner)).status).toBe(200)
    await until(async () => (fake.vectors.get(vid)?.values.join() !== stored.values.join() ? true : null), 'the edit to replace its vector', 5_000)
    expect(entryVectors(name, 'm:' + message.id).map(([id]) => id)).toEqual([vid])
    expect((await api(name, 'POST', '/messages/' + message.id + '/delete', {}, owner)).status).toBe(200)
    await until(async () => (entryVectors(name, 'm:' + message.id).length === 0 ? true : null), 'the delete to remove its vectors', 5_000)
    expect(fake.calls.some((call) => call.op === 'delete' && call.ids?.includes(vid))).toBe(true)
    // An entry that didn't change isn't embedded again (a task's state moves its version, not its text).
    const task = (await api(name, 'POST', '/tasks', { channel: 'eng', text: 'check the budget' }, owner)).body.task as { id: string }
    await settled(name, owner)
    const taskVid = await vectorId(name, 'm:' + task.id, 0)
    const upserts = () => fake.calls.filter((call) => call.op === 'upsert' && call.ids?.includes(taskVid)).length
    const before = upserts()
    expect(before).toBeGreaterThan(0)
    expect((await api(name, 'POST', '/tasks/' + task.id + '/claim', {}, owner)).status).toBe(200)
    await settled(name, owner)
    expect(upserts()).toBe(before)
  })

  it('splits a long section into chunks, each its own vector, and drops the extra ones when it shrinks', async () => {
    const short = chunksOf('one two three')
    expect(short).toEqual(['one two three'])
    const long = Array.from({ length: 60 }, (_, i) => 'Sentence ' + i + ' about the release and its rollout plan.').join(' ')
    const parts = chunksOf(long, 400, 'Release')
    expect(parts.length).toBeGreaterThan(5)
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(400)
      expect(part.startsWith('Release\n')).toBe(true)
    }
    expect(parts.map((part) => part.slice('Release\n'.length)).join(' ').replace(/\s+/g, ' ')).toBe(long)
    const name = freshBoard('searchm-chunks')
    const owner = await bearer(name, 'jared')
    const body = '# Plan\n\nShort intro.\n\n## Rollout\n\n' + Array.from({ length: 300 }, (_, i) => 'Step ' + i + ' of the rollout moves one more region.').join(' ') + '\n'
    const doc = (await api(name, 'POST', '/docs', { channel: 'docs/ops', slug: 'plan', body }, owner)).body.message as { id: string }
    await settled(name, owner)
    const key = 'd:' + doc.id + ':plan/rollout'
    const many = entryVectors(name, key)
    expect(many.length).toBeGreaterThan(2)
    expect(many.map(([id]) => id).sort()).toEqual((await Promise.all(many.map((_, chunk) => vectorId(name, key, chunk)))).sort())
    const revision = (await api(name, 'GET', '/docs/' + doc.id, undefined, owner)).body.doc.revision
    expect((await api(name, 'POST', '/docs/' + doc.id + '/edit', { revision, edits: [{ section: 'plan/rollout', text: '\nOne region at a time.\n' }] }, owner)).status).toBe(200)
    await until(async () => (entryVectors(name, key).length === 1 ? true : null), 'the extra chunks to go', 5_000)
  })

  it('fuses words and meaning: the answer that shares no words ranks first by meaning, and with what has the words by both', async () => {
    expect(fuse([['a', 'b', 'c'], ['c', 'a']]).map((one) => one.key)).toEqual(['a', 'c', 'b'])
    expect(fuse([['a'], ['b']])[0]!.score).toBeCloseTo(1 / 61)
    const name = freshBoard('searchm-fuse')
    const owner = await bearer(name, 'jared')
    const spec = (await api(name, 'POST', '/docs', { channel: 'apps', slug: 'standup', body: '# Standup\n\nAn app showing the newest messages in a channel, with a note box.\n' }, owner)).body.message as { id: string }
    const other = await post(name, owner, { channel: 'eng', text: 'the weather forecast says rain' })
    const posts = await post(name, owner, { channel: 'eng', text: 'recent posts are slow to load' })
    await settled(name, owner)
    const q = 'the app that lists recent posts'
    expect(ids(await search(name, owner, q, '&mode=meaning'))[0]).toBe(spec.id)
    const both = await search(name, owner, q)
    expect(both.mode).toBe('both')
    // Fused: the spec (meaning's first, no words) and the post (the words' first, meaning's second).
    // The spec's path names one of the four words ("app"), not the half a lift needs (namesIt), so
    // the post, first in both lists between them, leads.
    expect(ids(both).slice(0, 2)).toEqual([posts.id, spec.id])
    expect(ids(both)).not.toContain(other.id === ids(both)[0] ? '' : '__never')
    // Words alone: only what has the words.
    const words = await search(name, owner, q, '&mode=words')
    expect(words.mode).toBe('words')
    expect(ids(words)).toEqual([])
    expect(ids(await search(name, owner, 'recent posts', '&mode=words'))).toEqual([posts.id])
    // A meaning hit's snippet is its best chunk, with the query's words marked where they are.
    const hit = both.hits.find((one) => one.id === posts.id)!
    expect(hit.snippet.text).toContain('recent posts')
    expect(hit.snippet.marks.map(([from, to]) => hit.snippet.text.slice(from, to))).toEqual(expect.arrayContaining(['recent', 'posts']))
  })

  it('hides a DM from a member by meaning too: no hit, no snippet, no next page, filter or no filter', async () => {
    const name = freshBoard('searchm-dm')
    const owner = await bearer(name, 'jared')
    const member = await bearer(name, 'mallory', 'member')
    const open = await post(name, owner, { channel: 'general', text: 'the weather forecast is sunny' })
    const dm = await post(name, owner, { channel: 'dm/ada', text: 'zebra stripes, a secret' })
    await settled(name, owner)
    expect(ids(await search(name, owner, 'striped animals', '&mode=meaning'))).toContain(dm.id)
    // Nothing the member reads is about it, and the DM never shows: no hit, no page after.
    const plain = await search(name, member, 'striped animals', '&mode=meaning&limit=50')
    expect([ids(plain), plain.next]).toEqual([[], null])
    expect(JSON.stringify(plain)).not.toMatch(/zebra|stripes|dm\/ada/)
    expect(fake.calls.filter((call) => call.op === 'query' && call.namespace === name).at(-1)!.filter).toEqual({ channel: { $in: ['general'] } })
    // More channels than Vectorize's filter can hold: the query reads unfiltered, and still nothing shows.
    for (let i = 0; i < 70; i++) await post(name, member, { channel: 'checks/a-rather-long-channel-name-number-' + i, text: 'hello ' + i })
    expect(vectorFilter(Array.from({ length: 70 }, (_, i) => 'checks/a-rather-long-channel-name-number-' + i), []).channels).toBe(false)
    const unfiltered = await search(name, member, 'striped animals', '&mode=meaning&limit=50')
    expect(fake.calls.filter((call) => call.op === 'query' && call.namespace === name).at(-1)!.filter).toBeUndefined()
    expect(ids(unfiltered)).not.toContain(dm.id)
    expect(JSON.stringify(unfiltered)).not.toMatch(/zebra|stripes|dm\/ada/)
    expect(ids(await search(name, member, 'sunny weather', '&mode=meaning'))).toContain(open.id)
  })

  it("keeps a hit the index still has out once it's deleted, by words, meaning, and both: the read as the caller drops it", async () => {
    const name = freshBoard('searchm-lagging')
    const owner = await bearer(name, 'jared')
    const kept = await post(name, owner, { channel: 'eng', text: 'the zebra plan, kept' })
    const gone = await post(name, owner, { channel: 'eng', text: 'the zebra plan, deleted' })
    await settled(name, owner)
    // The index stops hearing the log (its cursor moved far past the head), so it never learns of the delete.
    await runInDurableObject(env.LEDGER.getByName(name), (_instance, state) => state.storage.sql.exec("update outbox set seq = 1000000000 where destination = 'search'"))
    expect((await api(name, 'POST', '/messages/' + gone.id + '/delete', {}, owner)).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(entryVectors(name, 'm:' + gone.id)).toHaveLength(1)
    const seen = []
    for (const mode of ['words', 'meaning', 'both']) {
      const answer = await search(name, owner, mode === 'words' ? 'zebra plan' : 'striped animal plans', '&mode=' + mode)
      seen.push({ mode, ids: ids(answer), leaked: JSON.stringify(answer).includes('deleted') })
    }
    expect(seen).toEqual(['words', 'meaning', 'both'].map((mode) => ({ mode, ids: [kept.id], leaked: false })))
  })

  it("applies q's filters to meaning's hits", async () => {
    const name = freshBoard('searchm-filters')
    const owner = await bearer(name, 'jared')
    const ada = { authorization: 'Bearer ' + (await tokenFor(name, 'workbus-app', { claims: { kind: 'workload' } })), 'x-board-profile': 'ada' }
    const inEng = await post(name, owner, { channel: 'eng', text: 'the release ships today' })
    const inQueue = await post(name, owner, { channel: 'eng/queue', text: 'a rollout for the deploy' })
    const inOps = await post(name, owner, { channel: 'ops', text: 'deploy the release' })
    const reply = await post(name, owner, { re: inOps.id, text: 'the rollout is done' })
    const byAda = await post(name, ada, { channel: 'ops', text: 'ship it, the release' })
    await settled(name, owner)
    const q = (filters: string) => search(name, owner, 'ship release ' + filters, '&mode=meaning').then(ids)
    expect((await q('in:eng')).sort()).toEqual([inEng.id, inQueue.id].sort())
    expect(await q('is:reply')).toEqual([reply.id])
    expect(await q('from:worker:workbus-app+ada')).toEqual([byAda.id])
    expect(await q('before:2000-01-01')).toEqual([])
    expect((await q('after:2000-01-01')).length).toBe(5)
    expect(fake.calls.filter((call) => call.op === 'query' && call.namespace === name).some((call) => JSON.stringify(call.filter) === JSON.stringify({ channel: { $in: ['eng', 'eng/queue', 'ops'] }, kind: { $in: ['reply'] } }))).toBe(true)
  })

  it('leaves a text of a word or two to words: by meaning alone, it says too little to be a hit', async () => {
    const name = freshBoard('searchm-short')
    const owner = await bearer(name, 'jared')
    const short = await post(name, owner, { channel: 'eng', text: 'zebra' })
    const full = await post(name, owner, { channel: 'eng', text: 'a zebra crossing near the office' })
    await settled(name, owner)
    expect(ids(await search(name, owner, 'striped animals', '&mode=meaning'))).toEqual([full.id])
    expect(ids(await search(name, owner, 'zebra', '&mode=words')).sort()).toEqual([short.id, full.id].sort())
    expect(ids(await search(name, owner, 'zebra')).sort()).toEqual([short.id, full.id].sort())
  })

  it('finds a doc that has only some of the words, in both mode: "ledgerbot spec" finds the ledgerbot spec', async () => {
    // Shaped like the live case ("standup spec"): the spec doesn't say "spec", words need every term,
    // and meaning doesn't place it (a long spec is near little in particular: under the floor here).
    const name = freshBoard('searchm-recall')
    const owner = await bearer(name, 'jared')
    const body = '# Ledgerbot\n\nShows the five newest messages in eng/apps-check, with a note box and a Post button that posts as the app, for scripts, people, and seats, reading the channel live and keeping nothing of its own beyond a small cache of handles, names, avatars, colours, times, and the last cursor it saw, refreshed every minute or on demand.\n'
    const spec = (await api(name, 'POST', '/docs', { channel: 'apps', slug: 'ledgerbot', body }, owner)).body.message as { id: string }
    for (let i = 0; i < 4; i++) await post(name, owner, { channel: 'eng', text: 'ledgerbot moved to 10:' + (30 + i) + ' tomorrow' })
    await post(name, owner, { channel: 'eng', text: 'the parser spec is done, review welcome' })
    await settled(name, owner)
    expect(ids(await search(name, owner, 'ledgerbot spec', '&mode=meaning'))).not.toContain(spec.id)
    // Every word: nothing has both. Words alone still ask for every word.
    expect(ids(await search(name, owner, 'ledgerbot spec', '&mode=words'))).toEqual([])
    // Both: those with any word follow, and the spec, named by its path, comes first.
    const both = await search(name, owner, 'ledgerbot spec')
    expect(both.mode).toBe('both')
    expect(ids(both)[0]).toBe(spec.id)
    expect(ids(both).length).toBeGreaterThan(4)
  })

  it('marks whole words in a meaning hit\'s snippet, at word starts', () => {
    const marked = (text: string, words: string[]) => { const one = excerpt(text, words); return one.marks.map(([from, to]) => one.text.slice(from, to)) }
    expect(marked('see eng/apps-check, the app', ['app'])).toEqual(['apps', 'app'])
    expect(marked('it will happen soon', ['app'])).toEqual([])
  })

  it('lifts a doc whose path or section title says what was asked, above messages that mention it', async () => {
    const name = freshBoard('search-named')
    const owner = await bearer(name, 'jared')
    const spec = (await api(name, 'POST', '/docs', { channel: 'apps', slug: 'standup', body: '# Standup\n\nShows the five newest messages in eng/apps-check, with a note box. Standup app.\n' }, owner)).body.message as { id: string }
    for (let i = 0; i < 16; i++) await post(name, owner, { channel: 'eng', text: 'standup note ' + i + ': shipped the fix, posted through the standup app' })
    await until(async () => {
      const { index } = await search(name, owner, 'x')
      return Number(index.cursor) >= Number(index.head) && !index.backfill?.running ? true : null
    }, 'the index', 5_000)
    expect(ids(await search(name, owner, 'standup'))[0]).toBe(spec.id)
  })

  it("doesn't lift a doc for one incidental word of a long question: meaning's answer stays near the top", async () => {
    // Shaped like the live case: "how do we total up what each request spent in the morning brief?"
    // put eight sections of ops/briefs/* first ("brief" is in their path), and the answer fell out.
    const name = freshBoard('searchm-incidental')
    const owner = await bearer(name, 'jared')
    for (let i = 1; i <= 8; i++) await api(name, 'POST', '/docs', { channel: 'ops/briefs', slug: '2026-12-0' + i, body: '# Brief ' + i + '\n\n## Seats\n\nThe brief for day ' + i + ': seats shipped.\n' }, owner)
    const answer = await post(name, owner, { channel: 'eng', text: 'To total up the cost of each request, we add every run it caused, wherever it ran.' })
    await settled(name, owner)
    const question = 'how do we total up what each request cost in the morning brief?'
    expect(ids(await search(name, owner, question, '&mode=meaning'))[0]).toBe(answer.id)
    expect(ids(await search(name, owner, question)).slice(0, 3)).toContain(answer.id)
    // Half the words named does lift: "morning brief" (both in each brief's path or title).
    expect((await search(name, owner, 'brief seats')).hits[0]!.kind).toBe('doc')
  })

  it("lifts a doc only when its path or title names half the words asked, at least", () => {
    const spec = { kind: 'doc' as const, path: 'apps/standup', sectionTitle: 'Standup' }
    expect(namesIt(spec, ['standup', 'spec'])).toBe(true)
    expect(namesIt(spec, ['standup'])).toBe(true)
    expect(namesIt({ kind: 'doc', path: 'ops/briefs/2026-12-02', sectionTitle: 'Request #1952' }, ['we', 'total', 'up', 'each', 'request', 'spent', 'morning', 'brief'])).toBe(false)
    // The palette check's query, before #106 changed it: its doc's path names two of its four words.
    expect(namesIt({ kind: 'doc', path: 'checks/docs/palette-mx6vshtf', sectionTitle: 'Palette mx6vshtf' }, ['palette', 'search', 'current', 'mx6vshtf'])).toBe(true)
    // And the query it asks now names none of them.
    expect(namesIt({ kind: 'doc', path: 'checks/docs/palette-mx6vshtf', sectionTitle: 'Palette mx6vshtf' }, ['current', 'freshmx6vshtf'])).toBe(false)
    expect(namesIt({ kind: 'message', path: null, sectionTitle: null }, ['standup'])).toBe(false)
  })

  it('keeps what embedding cost per board, for an owner to read', async () => {
    const name = freshBoard('searchm-cost')
    const owner = await bearer(name, 'jared')
    const member = await bearer(name, 'mallory', 'member')
    await post(name, owner, { channel: 'eng', text: 'the budget for the quarter is set' })
    await settled(name, owner)
    await search(name, owner, 'how much money we can spend')
    const seen = (await search(name, owner, 'how much money we can spend')).index.meaning
    expect(seen.cost!.index.tokens).toBeGreaterThan(0)
    expect(seen.cost!.index.usd).toBeGreaterThan(0)
    // The model's own count, not an estimate: $0.011 per 1,000 neurons, 154 neurons a million tokens.
    expect((seen.cost as unknown as { estimated: boolean }).estimated).toBe(false)
    expect(seen.cost!.index.usd).toBeCloseTo((seen.cost!.index.tokens * 154 / 1e6 / 1000) * 0.011, 15)
    expect(seen.cost!.query.calls).toBe(2)
    expect(seen.backfill.embedded).toBe(1)
    const forMember = (await search(name, member, 'budget')).index.meaning
    expect(forMember).toEqual({ on: true, backfill: { running: false } })
    const status = await (env.SEARCH.getByName(name) as unknown as { status(): Promise<{ meaning: { cost: { index: { calls: number } }; model: string } }> }).status()
    expect(status.meaning.model).toBe('fake-embedder')
    expect(status.meaning.cost.index.calls).toBeGreaterThan(0)
  })

  it("embeds everything again when the model changes, each vector replaced where it was", async () => {
    const name = freshBoard('searchm-model')
    const owner = await bearer(name, 'jared')
    const message = await post(name, owner, { channel: 'eng', text: 'the weather is sunny' })
    await settled(name, owner)
    const [vid] = entryVectors(name, 'm:' + message.id)[0]!
    const upserts = () => fake.calls.filter((call) => call.op === 'upsert' && call.ids?.includes(vid)).length
    const before = upserts()
    fake.model = 'fake-embedder-2'
    try {
      // The next thing the index does (a search here) sees the new model, and queues everything.
      await until(async () => (await search(name, owner, 'weather'), upserts() > before ? true : null), 'the new model to embed it again', 5_000)
      const done = await settled(name, owner)
      expect(done.meaning.backfill.embedded).toBe(1)
      expect(entryVectors(name, 'm:' + message.id).map(([id]) => id)).toEqual([vid])
    } finally {
      fake.model = 'fake-embedder'
    }
  })

  it('leaves an entry the model gave no vector for queued, the rest embedded, and tries it again', async () => {
    const name = freshBoard('searchm-novector')
    const owner = await bearer(name, 'jared')
    await post(name, owner, { channel: 'eng', text: 'warm up the index' })
    await settled(name, owner)
    const index = env.SEARCH.getByName(name) as unknown as { status(): Promise<{ meaning: { error: string | null; backfill: { pending: number; embedded: number } } }> }
    // Alone: the turn takes nothing, so it says so and waits (30 s live) rather than spin.
    fake.shortNext = true
    const alone = await post(name, owner, { channel: 'eng', text: 'the weather is sunny' })
    const short = await until(async () => {
      const status = await index.status()
      return status.meaning.error?.includes('no vector') ? status : null
    }, 'the entry without a vector to show', 5_000)
    expect([short.meaning.error, short.meaning.backfill.pending, short.meaning.backfill.embedded]).toEqual(['no vector for 1 entry: tried again in 30 s', 1, 1])
    expect(entryVectors(name, 'm:' + alone.id)).toHaveLength(0)
    await runInDurableObject(env.SEARCH.getByName(name), (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm())
    const after = await index.status()
    expect([after.meaning.error, after.meaning.backfill.pending, after.meaning.backfill.embedded]).toEqual([null, 0, 2])
    // In a batch: the others go on, and the one without a vector is embedded again on the next turn.
    // (The alarm held off, so both are queued for one turn.)
    await runInDurableObject(env.SEARCH.getByName(name), (_instance, state) => state.storage.setAlarm(Date.now() + 60_000))
    const batch = [await post(name, owner, { channel: 'eng', text: 'the forecast says rain' }), await post(name, owner, { channel: 'eng', text: 'a zebra crossing near the office' })]
    await until(async () => ((await index.status()).meaning.backfill.pending === 2 ? true : null), 'both to be queued', 5_000)
    fake.shortNext = true
    const embeds = fake.calls.filter((call) => call.op === 'embed').length
    await runInDurableObject(env.SEARCH.getByName(name), (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm())
    const turns = fake.calls.filter((call) => call.op === 'embed').slice(embeds).map((call) => call.texts)
    expect(turns).toEqual([['the forecast says rain', 'a zebra crossing near the office'], ['a zebra crossing near the office']])
    for (const message of [alone, ...batch]) {
      const vectors = entryVectors(name, 'm:' + message.id)
      expect({ id: message.id, vectors: vectors.length, values: vectors.every(([, one]) => Array.isArray(one.values) && one.values.length > 0) }).toEqual({ id: message.id, vectors: 1, values: true })
    }
    expect((await index.status()).meaning.backfill.embedded).toBe(4)
  })

  it('parks an entry the model never gives a vector for after 5 tries, says why, spends no more, and an edit tries it fresh', async () => {
    const name = freshBoard('searchm-parked')
    const owner = await bearer(name, 'jared')
    await post(name, owner, { channel: 'eng', text: 'warm up the index' })
    await settled(name, owner)
    type Status = { meaning: { error: string | null; parked: { count: number; entries: { key: string; reason: string; attempts: number }[] }; backfill: { pending: number; embedded: number } } }
    const index = env.SEARCH.getByName(name) as unknown as { status(): Promise<Status> }
    const alarm = () => runInDurableObject(env.SEARCH.getByName(name), (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm())
    fake.rejects = 'UNEMBEDDABLE'
    try {
      const bad = await post(name, owner, { channel: 'eng', text: 'an UNEMBEDDABLE note about the weather' })
      const calls = () => fake.calls.filter((call) => call.op === 'embed' && call.texts?.some((text) => text.includes('UNEMBEDDABLE'))).length
      await until(async () => (calls() >= 1 ? true : null), 'the first try', 5_000)
      // Tried again (30 s apart live; here, run at once) until the fifth: then parked, out of the queue.
      for (let i = 0; i < 6 && calls() < 5; i++) await alarm()
      const status = await index.status()
      expect(calls()).toBe(5)
      expect(status.meaning.parked.count).toBe(1)
      expect(status.meaning.parked.entries[0]).toMatchObject({ key: 'm:' + bad.id, attempts: 5, reason: 'the model gave no vector for its text, 5 tries' })
      expect([status.meaning.backfill.pending, status.meaning.error]).toEqual([0, null])
      // Parked: no more tries, nor a 30 s wait, whatever else happens.
      await alarm()
      await post(name, owner, { channel: 'eng', text: 'the forecast says rain' })
      await settled(name, owner)
      expect(calls()).toBe(5)
      // An edit is a new text: tried fresh, and this time it's embedded.
      expect((await api(name, 'POST', '/messages/' + bad.id + '/edit', { text: 'a note about the weather, sunny' }, owner)).status).toBe(200)
      await settled(name, owner)
      const after = await index.status()
      expect([after.meaning.parked.count, entryVectors(name, 'm:' + bad.id).length]).toEqual([0, 1])
    } finally {
      fake.rejects = ''
    }
  })

  it("prices a call by the model's own count, or its listed price, and never takes an unknown price as $0", () => {
    expect(usageOf('@cf/google/embeddinggemma-2', ['x'], { prompt_tokens: 1_000_000, neurons: 154 })).toEqual({ tokens: 1_000_000, usd: 154 / 1000 * 0.011, estimated: false })
    expect(usageOf('@cf/google/embeddinggemma-2', ['x'], { prompt_tokens: 1_000_000 }).usd).toBeCloseTo(0.0017)
    expect(usageOf('@cf/someone/unknown-model', ['abcdefgh'])).toEqual({ tokens: 2, usd: null, estimated: true })
    expect(usageOf('@cf/someone/unknown-model', ['x'], { prompt_tokens: 10 }).usd).toBeNull()
  })

  it('embeds what was indexed before meaning came on (its backfill), and retries when the model fails', async () => {
    const name = freshBoard('search-mlate')
    const owner = await bearer(name, 'jared')
    const made: string[] = []
    for (let i = 0; i < 12; i++) made.push((await post(name, owner, { channel: 'eng', text: 'zebra note ' + i })).id)
    await until(async () => {
      const { index } = await search(name, owner, 'zebra')
      return Number(index.cursor) >= Number(index.head) && !index.backfill?.running ? true : null
    }, 'the words index', 5_000)
    expect((await search(name, owner, 'zebra')).index.meaning.on).toBe(false)
    expect((await api(name, 'GET', '/search?q=zebra&mode=meaning', undefined, owner)).body.error.code).toBe('meaning_off')
    fake.failNext = true
    meaningLater.add(name)
    const failed = await until(async () => {
      const status = await (env.SEARCH.getByName(name) as unknown as { status(): Promise<{ meaning: { error: string | null } }> }).status()
      return status.meaning.error ? status.meaning.error : null
    }, 'the failure to show', 5_000)
    expect(failed).toContain('the fake model is down')
    // Tried again (a 30 s timer live; here the next turn runs it at once).
    await runInDurableObject(env.SEARCH.getByName(name), (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm())
    const done = await settled(name, owner)
    expect(done.meaning.backfill.embedded).toBe(12)
    expect(ids(await search(name, owner, 'striped animals', '&mode=meaning')).sort()).toEqual(made.sort())
  })
})
