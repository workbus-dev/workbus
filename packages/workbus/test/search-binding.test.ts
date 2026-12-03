// Search through the binding, Cap'n Web, and MCP (design/workbus.md §12 phase 6 step 5): the same
// GET /search, as the binding's own caller. A binding narrowed to one channel finds only there, by
// words and by meaning; a seat's binding never finds another seat's DM; MCP's search answers as GET
// /search does for the same caller. (Boards named searchm… search by meaning, with the fake embedder.)
import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { Board } from '../src/binding.ts'
import type { Caller } from '../src/ledger/core.ts'
import { api, freshBoard, mountOf, tokenFor, until } from './helpers.ts'

type Headers = Record<string, string>
type Answer = { hits: { id: string; channel: string; kind: string; snippet: { text: string } }[]; next: string | null; mode: string; index: { cursor: string | null; head: string; backfill: { running: boolean } | null; meaning: { on: boolean; backfill: { running: boolean } } } }
const bearer = async (name: string, sub: string, role = 'owner'): Promise<Headers> => ({ authorization: 'Bearer ' + (await tokenFor(name, sub, { claims: { role } })) })
const post = async (name: string, headers: Headers, body: Record<string, unknown>) => {
  const made = await api(name, 'POST', '/messages', body, headers)
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  return made.body.message as { id: string }
}
const worker = (profile: string | null): Caller => ({
  principal: { id: 'worker:workbus-app', kind: 'deployment', handle: 'workbus-app', name: 'workbus-app', facts: null, expiresAt: null },
  profile: profile ? { key: profile, name: profile, avatar: null } : null,
  narrow: null,
  via: 'binding',
})
const boardOf = (name: string, caller: Caller) => new Board({ env: env as never, name, caller, mount: mountOf(name), region: 'xx' } as never)
const ids = (answer: { hits: { id: string }[] }) => answer.hits.map((hit) => hit.id).sort()
/** Until the board's index has its head and its vectors. */
const settled = (name: string, owner: Headers) =>
  until(async () => {
    const { body } = await api(name, 'GET', '/search?q=anything', undefined, owner)
    const index = (body as Answer).index
    return Number(index.cursor) >= Number(index.head) && !index.backfill?.running && !index.meaning.backfill.running ? true : null
  }, 'the index and its vectors', 10_000)

describe('search through the binding', () => {
  it('a binding narrowed to one channel finds only there, by words and by meaning', async () => {
    const name = freshBoard('searchm-narrow')
    const owner = await bearer(name, 'jared')
    // ops first, so eng ranks first (newer): a page of one would then say more follow, were ops a candidate.
    const inOps = await post(name, owner, { channel: 'ops', text: 'the zebra crossing plan for the rollout' })
    const inEng = await post(name, owner, { channel: 'eng/apps-check', text: 'the zebra crossing plan for the release' })
    await post(name, owner, { channel: 'dm/ada', text: 'the zebra crossing plan, a secret' })
    await settled(name, owner)
    const app = boardOf(name, worker('app-check'))
    expect(ids((await app.search('zebra crossing', { mode: 'words' })) as Answer)).toEqual([inEng.id, inOps.id].sort())
    const narrowed = app.narrow({ 'eng/apps-check': ['read'] })
    for (const mode of ['words', 'meaning', 'both'] as const) {
      const found = (await narrowed.search(mode === 'words' ? 'zebra crossing' : 'striped animal plans', { mode, limit: 1 })) as Answer
      expect({ mode, ids: ids(found), next: found.next }).toEqual({ mode, ids: [inEng.id], next: null })
    }
    // q's filters can't widen it: in:ops still finds nothing.
    expect(((await narrowed.search('zebra in:ops', { mode: 'words' })) as Answer).hits).toEqual([])
  })

  it("a seat's binding finds its own DM and never another seat's", async () => {
    const name = freshBoard('searchm-seats')
    const owner = await bearer(name, 'jared')
    const open = await post(name, owner, { channel: 'general', text: 'an okapi in the park' })
    const adas = await post(name, owner, { channel: 'dm/ada', text: 'an okapi only ada should hear about' })
    await settled(name, owner)
    expect(ids((await boardOf(name, worker('ada')).search('okapi', { mode: 'words' })) as Answer)).toEqual([open.id, adas.id].sort())
    for (const mode of ['words', 'meaning', 'both'] as const) {
      const bob = (await boardOf(name, worker('bob')).search('okapi', { mode })) as Answer
      expect({ mode, ids: ids(bob), leaked: JSON.stringify(bob).includes('only ada') }).toEqual({ mode, ids: mode === 'meaning' ? ids(bob) : [open.id], leaked: false })
      expect(ids(bob)).not.toContain(adas.id)
    }
  })

  it('answers through MCP as GET /search does, for the same caller', async () => {
    const name = freshBoard('searchm-mcp')
    const owner = await bearer(name, 'jared')
    const member = await bearer(name, 'mallory', 'member')
    await post(name, owner, { channel: 'general', text: 'the canary threshold is two percent' })
    await post(name, owner, { channel: 'eng', text: 'the canary rollout starts monday' })
    await post(name, owner, { channel: 'dm/ada', text: 'the canary secret' })
    await settled(name, owner)
    const mcp = async (headers: Headers, method: string, params: Record<string, unknown>) =>
      (await api(name, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params }, { ...headers, accept: 'application/json, text/event-stream' })).body.result
    const tool = ((await mcp(owner, 'tools/list', {})).tools as { name: string; annotations?: { readOnlyHint?: boolean } }[]).find((one) => one.name === 'search')
    expect(tool?.annotations?.readOnlyHint).toBe(true)
    for (const [who, headers] of [['owner', owner], ['member', member]] as const) {
      const viaMcp = JSON.parse((await mcp(headers, 'tools/call', { name: 'search', arguments: { q: 'canary', mode: 'words', limit: 5 } })).content[0].text) as Answer
      const viaHttp = (await api(name, 'GET', '/search?q=canary&mode=words&limit=5', undefined, headers)).body as Answer
      expect({ who, mcp: viaMcp.hits, next: viaMcp.next }).toEqual({ who, mcp: viaHttp.hits, next: viaHttp.next })
    }
    // And run_code's board.search.
    const ran = JSON.parse((await mcp(member, 'tools/call', { name: 'run_code', arguments: { code: 'async () => (await board.search("canary", { mode: "words" })).hits.map((hit) => hit.channel).sort()' } })).content[0].text)
    expect(ran.result ?? ran).toEqual(['eng', 'general'])
  })
})
