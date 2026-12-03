// GET /search (design/workbus.md §11, §12 phase 6 step 2): words, "phrases", prefix*, and filters
// (from:, in:, is:, before:, after:) over the board's messages, tasks, and doc sections, from its
// SearchIndex (search/index.ts). Optional: a deployment opts in (WorkbusConfig.search) and binds SEARCH;
// a board it doesn't index answers 404 search_off.
//
// Nothing the caller can't read comes back, nor any sign of it. The index is asked only for the
// channels the caller reads (GET /channels, as the caller), so neither a hit, its snippet, nor whether
// more follow says anything about a DM or a private channel. Then every candidate is read as the caller
// by ID (GET /messages?ids=, step 1), and only those it answers are hits: what was deleted since, or
// isn't the caller's to read after all, drops out there. Candidates are read in batches until the page
// is full, at most MAX_SCAN of them a request; the cursor is where the next page starts.
import { z } from 'zod'
import { WorkbusError, failureResponse, type Failure } from '../errors.ts'
import type { GatewayEnv, LedgerStub, Mount } from '../gateway/gateway.ts'
import { actorOf, type Caller } from '../ledger/core.ts'
import { MAX_Q, QueryError, asksSomething, parseQuery } from '../search/query.ts'
import type { Candidate, IndexStatus, Mode, SearchInput } from '../search/index.ts'
import { QueryInt } from './fields.ts'
import { GATEWAY, route } from './routes.ts'

/** Candidates read as the caller in one request, at most. */
export const MAX_SCAN = 500
const PAGES_OF_CHANNELS = 40

route({
  name: 'search',
  method: 'GET',
  path: '/search',
  query: z.strictObject({ q: z.string().max(MAX_Q), mode: z.enum(['words', 'meaning', 'both']).optional(), limit: QueryInt(1, 50).optional(), cursor: z.string().regex(/^(0|[1-9]\d{0,8})$/, 'a cursor is what a page answered as next').optional() }),
  gateway: true,
})

type Index = { search(input: SearchInput): Promise<{ candidates: Candidate[]; more: boolean; mode: Mode }>; status(): Promise<IndexStatus> }
type Read = { ok: true; value: any } | { ok: false; failure: Failure }

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const refused = (failure: Failure): never => {
  throw new WorkbusError(failure.status, failure.code, failure.message)
}
const valueOf = (answer: Read) => (answer.ok ? answer.value : refused(answer.failure))

/**
 * How fresh the index is: the last event it has, the board's head, and its backfill; and whether it
 * searches by meaning, and whether that's still catching up. Nothing about how much it holds, but to
 * an owner: what it's embedded, and what that cost (Ops reads it).
 */
const indexView = (status: IndexStatus, head: string, owner: boolean) => ({
  cursor: status.cursor,
  head,
  backfill: status.backfill,
  meaning: owner ? status.meaning : { on: status.meaning.on, backfill: { running: status.meaning.backfill.running } },
})

/** Every channel the caller reads, as GET /channels answers it. */
async function readable(ledger: LedgerStub, caller: Caller, mount: Mount | undefined): Promise<{ channels: string[]; head: string }> {
  const channels: string[] = []
  let after: string | undefined
  let head = '0'
  for (let page = 0; page < PAGES_OF_CHANNELS; page++) {
    const answer = valueOf(await ledger.call(caller, 'channels', { limit: 500, ...(after ? { after } : {}) }, mount)) as { channels: { path: string }[]; cursor: string; next: string | null }
    channels.push(...answer.channels.map((channel) => channel.path))
    head = answer.cursor
    if (!answer.next) break
    after = answer.next
  }
  return { channels, head }
}

/** A search's answer, as GET /search gives it. */
export type SearchAnswer = { hits: Record<string, unknown>[]; next: string | null; mode: Mode; index: ReturnType<typeof indexView> }
export type SearchQuery = { q: string; mode?: Mode; limit?: number; cursor?: string }

/**
 * A search on board as caller (GET /search, and the binding's search()): every read in it is the
 * caller's (its channels, its hits by ID), so a narrowed caller finds only what its narrowing reads.
 * A refusal throws a WorkbusError. mount: undefined where the board's known one serves (a binding).
 */
export async function searchBoard(env: GatewayEnv, ledger: LedgerStub, caller: Caller, mount: Mount | undefined, board: string, query: SearchQuery): Promise<SearchAnswer> {
  const owner = Boolean(caller.principal.own || caller.principal.role === 'owner')
  if (!env.SEARCH || !(await ledger.searchOn())) throw new WorkbusError(404, 'search_off', "this board isn't indexed: its deployment doesn't search it")
  let parsed
  try {
    parsed = parseQuery(query.q)
  } catch (error) {
    if (error instanceof QueryError) throw new WorkbusError(400, 'invalid_request', 'q: ' + error.message)
    throw error
  }
  const { channels, head } = await readable(ledger, caller, mount)
  const index = env.SEARCH.getByName(board) as unknown as Index
  // Nothing to look for (no word, no filter: only punctuation, say): nothing found.
  if (!asksSomething(parsed)) return { hits: [], next: null, mode: 'words', index: indexView(await index.status(), head, owner) }
  if (query.mode === 'meaning' && !(await index.status()).meaning.on) throw new WorkbusError(404, 'meaning_off', "this board isn't searched by meaning: its deployment embeds nothing")
  let mode: Mode = 'words'
  const limit = query.limit ?? 20
  const me = actorOf(caller).id
  const hits: Record<string, unknown>[] = []
  let offset = Number(query.cursor ?? 0)
  let scanned = 0
  let more = true
  while (hits.length < limit && more && scanned < MAX_SCAN && channels.length > 0) {
    const batch = Math.min(100, Math.max(limit * 2, 20), MAX_SCAN - scanned)
    const found = await index.search({ parsed, channels, me, offset, limit: batch, now: Date.now(), ...(query.mode ? { mode: query.mode } : {}) })
    mode = found.mode
    more = found.more
    const ids = [...new Set(found.candidates.map((candidate) => candidate.id))]
    const read = ids.length ? (valueOf(await ledger.call(caller, 'channelMessages', { ids }, mount)) as { messages: { id: string; deleted: boolean }[] }) : { messages: [] }
    const live = new Set(read.messages.filter((message) => !message.deleted).map((message) => message.id))
    let used = 0
    for (const candidate of found.candidates) {
      if (hits.length === limit) break
      used++
      if (!live.has(candidate.id)) continue
      const { actor, path, section, sectionTitle, ...rest } = candidate
      hits.push({ ...rest, by: actor, ...(candidate.kind === 'doc' ? { path, section, sectionTitle } : {}) })
    }
    offset += used
    scanned += used
    if (used < found.candidates.length) more = true
  }
  const status = await index.status()
  return { hits, next: more && channels.length > 0 ? String(offset) : null, mode, index: indexView(status, head, owner) }
}

GATEWAY.search = async (_request: Request, env: GatewayEnv, { mount, caller, input, ledger }: { mount: Mount; caller: Caller | null; input: unknown; ledger: LedgerStub }) => {
  try {
    return json(await searchBoard(env, ledger, caller!, mount, mount.name, input as SearchQuery))
  } catch (error) {
    if (error instanceof WorkbusError) return failureResponse(error.toFailure())
    throw error
  }
}
