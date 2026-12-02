// Search (design/workbus.md §11, §12 phase 6 step 2): each board's SearchIndex, fed after commit from
// the Ledger's log, answers GET /search. A post is found once its dispatch lands; an edit by its new
// text; a delete not at all. What the caller can't read never shows, nor any sign of it. A doc's hit
// names its section. The backfill covers sealed and cold history, restoring nothing. q is parsed, never
// passed to FTS5 as syntax. Newer ranks first among equals. And a post costs the Ledger no more rows
// written than the search outbox's cursor. (test/worker.ts searches boards named search…, and those a
// test adds to searchLater.)
import { env, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { parseQuery, matchOf } from '../src/search/query.ts'
import { entriesOf } from '../src/search/entries.ts'
import { searchLater } from './worker.ts'
import { api, freshBoard, ledgerOf, rows, tokenFor, until } from './helpers.ts'

type Headers = Record<string, string>
type Hit = { id: string; kind: string; channel: string; thread: string; by: string; at: string; path?: string; section?: string; sectionTitle?: string | null; snippet: { text: string; marks: [number, number][] } }
type Answer = { hits: Hit[]; next: string | null; index: { cursor: string | null; head: string; backfill: { running: boolean; events: number } | null } }
const bearer = async (name: string, sub: string, role = 'owner'): Promise<Headers> => ({ authorization: 'Bearer ' + (await tokenFor(name, sub, { claims: { role } })) })
const post = async (name: string, headers: Headers, body: Record<string, unknown>) => {
  const made = await api(name, 'POST', '/messages', body, headers)
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  return made.body.message as { id: string; revision: number }
}
const search = async (name: string, headers: Headers, q: string, more = '') => {
  const answer = await api(name, 'GET', '/search?q=' + encodeURIComponent(q) + more, undefined, headers)
  expect(answer.status, q + ': ' + JSON.stringify(answer.body)).toBe(200)
  return answer.body as Answer
}
const ids = (answer: Answer) => answer.hits.map((hit) => hit.id)
/** Until the index has every event up to the board's head. */
const caughtUp = (name: string, headers: Headers) =>
  until(async () => {
    const { index } = await search(name, headers, 'anything')
    return index.cursor !== null && Number(index.cursor) >= Number(index.head) && !index.backfill?.running ? index : null
  }, 'the index to catch up', 10_000)
const highlighted = (hit: Hit) => hit.snippet.marks.map(([from, to]) => hit.snippet.text.slice(from, to).toLowerCase())

describe('search', () => {
  it('finds a post within its dispatch, with a snippet that marks the words', async () => {
    const name = freshBoard('search-post')
    const owner = await bearer(name, 'jared')
    const message = await post(name, owner, { channel: 'eng', text: 'The canary threshold is two percent for the deploy' })
    const found = await until(async () => {
      const answer = await search(name, owner, 'canary threshold')
      return answer.hits.length ? answer : null
    }, 'the post to be found', 5_000)
    expect(ids(found)).toEqual([message.id])
    expect(found.hits[0]).toMatchObject({ kind: 'message', channel: 'eng', thread: message.id, by: 'workbus:user:jared' })
    expect(highlighted(found.hits[0]!)).toEqual(['canary', 'threshold'])
    expect(Number(found.index.cursor)).toBeGreaterThanOrEqual(Number(message.id))
    // A reply, a prefix, a phrase, and filters.
    const reply = await post(name, owner, { re: message.id, text: 'Agreed: canaries first' })
    await caughtUp(name, owner)
    expect(ids(await search(name, owner, 'canar*'))).toEqual([reply.id, message.id])
    expect(ids(await search(name, owner, '"two percent"'))).toEqual([message.id])
    expect(ids(await search(name, owner, '"percent two"'))).toEqual([])
    expect(ids(await search(name, owner, 'canar* is:reply'))).toEqual([reply.id])
    expect(ids(await search(name, owner, 'canar* in:ops'))).toEqual([])
    expect(ids(await search(name, owner, 'canar* from:@jared'))).toHaveLength(2)
    expect(ids(await search(name, owner, 'canar* from:me'))).toHaveLength(2)
    expect(ids(await search(name, owner, 'canar* from:someone-else'))).toEqual([])
    expect(ids(await search(name, owner, 'canar* before:2000-01-01'))).toEqual([])
    expect(ids(await search(name, owner, 'canar* after:2000-01-01'))).toHaveLength(2)
    // in: takes a channel and what's below it.
    const queued = await post(name, owner, { channel: 'eng/queue', text: 'canary rollback plan' })
    await caughtUp(name, owner)
    expect(ids(await search(name, owner, 'canary in:eng'))).toEqual(expect.arrayContaining([message.id, queued.id]))
    expect(ids(await search(name, owner, 'canary in:eng/queue'))).toEqual([queued.id])
    // Paging: one at a time, through all of them, each once.
    const first = await search(name, owner, 'canar*', '&limit=1')
    const second = await search(name, owner, 'canar*', '&limit=1&cursor=' + first.next)
    const third = await search(name, owner, 'canar*', '&limit=1&cursor=' + second.next)
    expect([...ids(first), ...ids(second), ...ids(third)].sort()).toEqual([message.id, reply.id, queued.id].sort())
    expect(third.next).toBeNull()
  })

  it('takes a task as a task from its first event (its view shows the task only from the second, at the same version)', async () => {
    const name = freshBoard('search-task')
    const owner = await bearer(name, 'jared')
    await post(name, owner, { channel: 'eng', text: 'warm up' })
    await caughtUp(name, owner)
    const task = (await api(name, 'POST', '/tasks', { channel: 'eng', text: 'reconcile the ledger totals' }, owner)).body.task as { id: string }
    await until(async () => (ids(await search(name, owner, 'reconcile is:task')).length ? true : null), 'the task, as a task', 5_000)
    expect(ids(await search(name, owner, 'reconcile is:task'))).toEqual([task.id])
    expect(ids(await search(name, owner, 'reconcile is:message'))).toEqual([])
  })

  it('finds an edit by its new text, not its old; a delete not at all', async () => {
    const name = freshBoard('search-edit')
    const owner = await bearer(name, 'jared')
    const message = await post(name, owner, { channel: 'eng', text: 'the threshold is two percent' })
    const gone = await post(name, owner, { channel: 'eng', text: 'a zucchini note to delete' })
    await caughtUp(name, owner)
    expect(ids(await search(name, owner, 'two'))).toEqual([message.id])
    expect((await api(name, 'POST', '/messages/' + message.id + '/edit', { text: 'the threshold is three percent' }, owner)).status).toBe(200)
    expect((await api(name, 'POST', '/messages/' + gone.id + '/delete', {}, owner)).status).toBe(200)
    await until(async () => (ids(await search(name, owner, 'three')).length ? true : null), 'the edit to be found', 5_000)
    expect(ids(await search(name, owner, 'two'))).toEqual([])
    expect(ids(await search(name, owner, 'zucchini'))).toEqual([])
    // Not in the index at all: asked directly, as no caller.
    const index = env.SEARCH.getByName(name) as unknown as { search(input: unknown): Promise<{ candidates: { id: string }[] }> }
    const direct = async (q: string) => (await index.search({ parsed: parseQuery(q), channels: ['eng'], me: null, offset: 0, limit: 10, now: Date.now() })).candidates.map((one) => one.id)
    expect(await direct('zucchini')).toEqual([])
    expect(await direct('two')).toEqual([])
    expect(await direct('three')).toEqual([message.id])
  })

  it("keeps a hit the index still has out once it's deleted: the read as the caller drops it", async () => {
    const name = freshBoard('search-lagging')
    const owner = await bearer(name, 'jared')
    const kept = await post(name, owner, { channel: 'eng', text: 'the okapi plan, kept' })
    const gone = await post(name, owner, { channel: 'eng', text: 'the okapi plan, deleted' })
    await caughtUp(name, owner)
    expect(ids(await search(name, owner, 'okapi')).sort()).toEqual([kept.id, gone.id].sort())
    // The index stops hearing the log (its cursor moved far past the head), so it never learns of the delete.
    await runInDurableObject(ledgerOf(name) as unknown as DurableObjectStub, (_instance, state) => state.storage.sql.exec("update outbox set seq = 1000000000 where destination = 'search'"))
    expect((await api(name, 'POST', '/messages/' + gone.id + '/delete', {}, owner)).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 500))
    // The index still has it as a candidate…
    const index = env.SEARCH.getByName(name) as unknown as { search(input: unknown): Promise<{ candidates: { id: string }[] }> }
    expect((await index.search({ parsed: parseQuery('okapi'), channels: ['eng'], me: null, offset: 0, limit: 10, now: Date.now() })).candidates.map((one) => one.id)).toContain(gone.id)
    // …and the answer doesn't: read as the caller, it's deleted.
    const answer = await search(name, owner, 'okapi')
    expect(ids(answer)).toEqual([kept.id])
    expect(JSON.stringify(answer)).not.toContain('deleted')
  })

  it('shows a DM to its owner, and to a member nothing: no hit, no snippet, no next page', async () => {
    const name = freshBoard('search-dm')
    const owner = await bearer(name, 'jared')
    const member = await bearer(name, 'mallory', 'member')
    const open = await post(name, owner, { channel: 'general', text: 'zebra crossing, for everyone' })
    const secrets: string[] = []
    for (let i = 0; i < 30; i++) secrets.push((await post(name, owner, { channel: 'dm/ada', text: 'zebra secret ' + i + ' stripes only ada knows' })).id)
    await caughtUp(name, owner)
    const forOwner = await search(name, owner, 'zebra', '&limit=50')
    expect(ids(forOwner)).toEqual(expect.arrayContaining([open.id, ...secrets]))
    expect(forOwner.hits.filter((hit) => hit.channel === 'dm/ada')).toHaveLength(30)
    for (const q of ['zebra', 'stripes', 'secret', 'zebra in:dm', 'zebra in:dm/ada', 'zeb*']) {
      const forMember = await search(name, member, q, '&limit=1')
      expect({ q, ids: ids(forMember), next: forMember.next }).toEqual({ q, ids: q.startsWith('zebra') && !q.includes('in:') || q === 'zeb*' ? [open.id] : [], next: null })
      expect(JSON.stringify(forMember)).not.toMatch(/dm\/ada|stripes|secret/)
    }
  })

  it("names a doc hit's section, and opens it there", async () => {
    const name = freshBoard('search-doc')
    const owner = await bearer(name, 'jared')
    const body = '# Shipping\n\nHow we ship.\n\n## Rollback\n\nRevert the canary within five minutes.\n\n## Monitoring\n\nWatch the error rate.\n'
    const doc = (await api(name, 'POST', '/docs', { channel: 'docs/ops', slug: 'shipping', body }, owner)).body.message as { id: string }
    await caughtUp(name, owner)
    const found = await search(name, owner, 'revert canary')
    expect(found.hits).toHaveLength(1)
    expect(found.hits[0]).toMatchObject({ id: doc.id, kind: 'doc', path: 'docs/ops/shipping', section: 'shipping/rollback', sectionTitle: 'Rollback', channel: 'docs/ops' })
    expect((await search(name, owner, 'error rate is:doc')).hits[0]).toMatchObject({ section: 'shipping/monitoring' })
    // An edit to one section: found by its new words in that section.
    const revision = (await api(name, 'GET', '/docs/' + doc.id, undefined, owner)).body.doc.revision
    expect((await api(name, 'POST', '/docs/' + doc.id + '/edit', { revision, edits: [{ section: 'shipping/monitoring', text: '\nWatch p95 latency.\n' }] }, owner)).status).toBe(200)
    await until(async () => ((await search(name, owner, 'latency')).hits[0]?.section === 'shipping/monitoring' ? true : null), 'the section edit to be found', 5_000)
    expect((await search(name, owner, '"error rate"')).hits).toEqual([])
  })

  it("drops an archived channel's entries, and brings them back when it's unarchived", async () => {
    const name = freshBoard('search-archived')
    const owner = await bearer(name, 'jared')
    const old = await post(name, owner, { channel: 'ops/old', text: 'the walrus plan, archived soon' })
    const kept = await post(name, owner, { channel: 'ops/live', text: 'the walrus plan, still live' })
    await caughtUp(name, owner)
    expect(ids(await search(name, owner, 'walrus')).sort()).toEqual([old.id, kept.id].sort())
    expect((await api(name, 'POST', '/channels/archive', { path: 'ops/old' }, owner)).status).toBe(200)
    // Archiving writes an event, so the next page brings the archived list: the channel's entries go.
    const index = env.SEARCH.getByName(name) as unknown as { search(input: unknown): Promise<{ candidates: { id: string }[] }> }
    const direct = async () => (await index.search({ parsed: parseQuery('walrus'), channels: ['ops/old', 'ops/live'], me: null, offset: 0, limit: 10, now: Date.now() })).candidates.map((one) => one.id)
    await until(async () => ((await direct()).join() === kept.id ? true : null), 'the archived channel to leave the index', 5_000)
    expect((await api(name, 'POST', '/channels/unarchive', { path: 'ops/old' }, owner)).status).toBe(200)
    await until(async () => ((await direct()).sort().join() === [old.id, kept.id].sort().join() ? true : null), 'the unarchived channel to come back', 10_000)
    expect(ids(await search(name, owner, 'walrus')).sort()).toEqual([old.id, kept.id].sort())
  })

  it('backfills a board with sealed and cold history when search comes on, restoring nothing', async () => {
    const name = freshBoard('late-search')
    const owner = await bearer(name, 'jared')
    const member = await bearer(name, 'mallory', 'member')
    const root = await post(name, owner, { channel: 'general', text: 'an old thread about the aardvark migration' })
    const middle = await post(name, owner, { re: root.id, text: 'the aardvark middle reply' })
    await post(name, owner, { re: root.id, text: 'its last reply' })
    const dm = await post(name, owner, { channel: 'dm/ada', text: 'an aardvark only ada sees' })
    for (let i = 0; i < 20; i++) await post(name, owner, { channel: 'general', text: 'filler ' + i })
    const started = Date.now()
    expect((await api(name, 'POST', '/archive', { enabled: true, sealAfterMs: 0, coldAfterMs: 0, freezeAfterMs: 60 * 60 * 1000, segment: 16, keep: 1, everyMs: 50, run: true, forget: true }, owner)).status).toBe(200)
    await until(async () => {
      const { body } = await api(name, 'GET', '/archive', undefined, owner)
      return body.last && body.last.at >= started && !body.last.more && body.cold.threads >= 2 && body.sealed.segments > 0 ? body : null
    }, 'archival to settle', 25_000)
    const cold = async () => (await rows<{ root: number }>(name, "select root from cold_threads where state = 'cold'")).map((row) => String(row.root))
    expect(await cold()).toEqual(expect.arrayContaining([root.id, dm.id]))
    await api(name, 'POST', '/archive', { forget: true }, owner)
    const loads = async () => (await api(name, 'GET', '/archive', undefined, owner)).body.loads as { restored: number; read: number; segments: number }
    const before = await loads()
    // Search was off here: GET /search says so, until the deployment indexes the board.
    expect((await api(name, 'GET', '/search?q=aardvark', undefined, owner)).body.error.code).toBe('search_off')
    searchLater.add(name)
    const done = await until(async () => {
      const { index } = await search(name, owner, 'aardvark')
      return index.backfill && !index.backfill.running ? index : null
    }, 'the backfill', 20_000)
    expect(done.backfill!.events).toBeGreaterThan(20)
    expect(ids(await search(name, owner, 'aardvark'))).toEqual(expect.arrayContaining([root.id, middle.id, dm.id]))
    expect(ids(await search(name, member, 'aardvark')).sort()).toEqual([root.id, middle.id].sort())
    const after = await loads()
    expect({ restored: after.restored - before.restored, fromR2: after.segments + after.read > before.segments + before.read }).toEqual({ restored: 0, fromR2: true })
    expect(await cold()).toEqual(expect.arrayContaining([root.id, dm.id]))
    // And it's live from there: a new post is found.
    const fresh = await post(name, owner, { channel: 'general', text: 'a new aardvark' })
    await until(async () => (ids(await search(name, owner, 'aardvark')).includes(fresh.id) ? true : null), 'a new post after the backfill', 5_000)
  })

  it('takes hostile q as words: nothing errors, nothing is FTS5 syntax', async () => {
    const name = freshBoard('search-hostile')
    const owner = await bearer(name, 'jared')
    const target = await post(name, owner, { channel: 'eng', text: 'canary threshold near the release' })
    await post(name, owner, { channel: 'eng', text: 'unrelated words entirely' })
    await caughtUp(name, owner)
    const hostile = ['"', '""', '"canary', 'canary"', '(', ')', '(canary', 'canary)', 'NEAR(canary threshold)', 'NEAR', 'canary NEAR/2 threshold', '*', '**', 'canary*', '*canary', 'body:canary', 'fts:canary', '{body}:canary', 'canary OR unrelated', 'canary AND', 'NOT canary', '-canary', '^canary', 'canary:', ':', "'", '\\', 'canary;drop table entries', '\u0000', '"a" "b" "c"', 'in:', 'from:', 'is:', 'before:', 'a'.repeat(400), '🦆', '%_%']
    const answers: Record<string, string[]> = {}
    for (const q of hostile) answers[q] = ids(await search(name, owner, q))
    // Words only: an operator is a word to find, never logic.
    expect(answers['canary OR unrelated']).toEqual([])
    expect(answers['NOT canary']).toEqual([])
    expect(answers['body:canary']).toEqual([])
    expect(answers['NEAR(canary threshold)']).toEqual([target.id])
    expect(answers['"canary']).toEqual([target.id])
    expect(answers['canary*']).toEqual([target.id])
    expect(answers['('].concat(answers['*'], answers['"'])).toEqual([])
    // A filter with a value it doesn't take is refused, saying so; anything else is words.
    const bad = await api(name, 'GET', '/search?q=' + encodeURIComponent('is:banana'), undefined, owner)
    expect([bad.status, bad.body.error.message]).toEqual([400, 'q: is: banana is not one of message, reply, task, doc'])
    expect((await api(name, 'GET', '/search?q=' + encodeURIComponent('before:2026-13-45'), undefined, owner)).status).toBe(400)
    expect((await api(name, 'GET', '/search?q=' + 'x'.repeat(501), undefined, owner)).status).toBe(400)
    // The MATCH is only quoted strings.
    for (const q of hostile) {
      const match = matchOf(parseQuery(q).terms)
      if (match !== null) expect({ q, match: /^("([^"]|"")*"\*? ?)+$/.test(match) }).toEqual({ q, match: true })
    }
  })

  it('ranks newer first among equals, and a recent hit over an old one', async () => {
    const name = freshBoard('search-recency')
    const index = env.SEARCH.getByName(name) as unknown as { start(mount: unknown, until: string): Promise<void>; apply(page: unknown): Promise<unknown>; search(input: unknown): Promise<{ candidates: { id: string }[] }> }
    const now = Date.parse('2026-12-02T12:00:00Z')
    const day = 24 * 60 * 60 * 1000
    const view = (id: number, ago: number, text: string) => ({ id: String(id), channel: 'eng', text, re: null, by: { actor: 'workbus:user:jared' }, author: { handle: 'jared' }, createdAt: new Date(now - ago).toISOString(), editedAt: null, deleted: false, version: id })
    const events = [view(1, 365 * day, 'release notes ready'), view(2, 2 * day, 'release notes ready'), view(3, 30 * day, 'release notes ready'), view(4, 400 * day, 'release notes ready, release notes, release notes')].map((message) => ({ cursor: message.id, type: 'message.posted', createdAt: message.createdAt, payload: {}, message }))
    await index.apply({ events, cursor: '4', head: '4', archived: [] })
    const order = (await index.search({ parsed: parseQuery('release notes'), channels: ['eng'], me: null, offset: 0, limit: 10, now })).candidates.map((one) => one.id)
    // Equal text: newest first. The 400-day-old one that says it three times still ranks under the two-day-old one.
    expect(order.indexOf('2')).toBeLessThan(order.indexOf('3'))
    expect(order.indexOf('3')).toBeLessThan(order.indexOf('1'))
    expect(order.indexOf('2')).toBeLessThan(order.indexOf('4'))
  })

  it("costs the Ledger no more rows written per post than the search outbox's cursor", async () => {
    const written = (name: string) => runInDurableObject(ledgerOf(name) as unknown as DurableObjectStub, (instance) => (instance as unknown as { sql: { written: number } }).sql.written)
    const measure = async (name: string, searched: boolean) => {
      const owner = await bearer(name, 'jared')
      await post(name, owner, { channel: 'general', text: 'warm up' })
      if (searched) await caughtUp(name, owner)
      else await new Promise((resolve) => setTimeout(resolve, 300))
      const start = await written(name)
      for (let i = 0; i < 5; i++) {
        await post(name, owner, { channel: 'general', text: 'post number ' + i })
        if (searched) await caughtUp(name, owner)
        else await new Promise((resolve) => setTimeout(resolve, 300))
      }
      return (await written(name)) - start
    }
    const off = await measure(freshBoard('rows-off'), false)
    const on = await measure(freshBoard('search-rows'), true)
    // The only difference: the search outbox's cursor, moved once a post.
    expect({ off, on, extra: on - off }).toEqual({ off, on, extra: 5 })
    expect(entriesOf({ id: '1', channel: 'eng', text: '', re: null, by: { actor: 'a' }, createdAt: new Date().toISOString(), editedAt: null, deleted: false, version: 1 })).toEqual([])
  })
})
