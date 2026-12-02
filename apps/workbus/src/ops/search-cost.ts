// What search's embedding costs, per board, for Ops (owner-only): read as the person asking, never as
// the app. Its own module, so scripts/search-check.ts sees that nothing that reads as the app searches.
import type { SearchCost } from './model.ts'

type Env = { BUS: { fetch(request: Request): Promise<Response> } }

/** The boards search runs on, whose embedding cost Ops shows. */
const SEARCH_BOARDS = ['bus', 'evals']

/**
 * What search's embedding cost per board: each board's SearchIndex status, as GET /search (an empty q:
 * nothing searched, nothing embedded) answers it to the owner. Read as the person asking (their Access
 * assertion; in vite dev the dev token), never as the app, which isn't the owner and would see none of it.
 */
export async function searchCosts(env: Env, request: Request): Promise<SearchCost[]> {
  return Promise.all(
    SEARCH_BOARDS.map(async (board): Promise<SearchCost> => {
      const none = { board, on: false, model: null, embedded: 0, pending: 0, index: { tokens: 0, usd: 0, calls: 0 }, query: { tokens: 0, usd: 0, calls: 0 }, estimated: false }
      const headers = new Headers()
      const assertion = request.headers.get('cf-access-jwt-assertion')
      const token = import.meta.env.DEV ? (request.headers.get('x-dev-token') ?? (env as { WORKBUS_DEV_TOKEN?: string }).WORKBUS_DEV_TOKEN) : undefined
      if (assertion) headers.set('cf-access-jwt-assertion', assertion)
      else if (token) headers.set('authorization', 'Bearer ' + token)
      else return { ...none, error: 'no credentials to read it with' }
      try {
        const response = await env.BUS.fetch(new Request('https://bus.internal/b/' + board + '/search?q=', { headers }))
        const body = (await response.json().catch(() => null)) as { error?: { message?: string }; index?: { meaning?: { on: boolean; model?: string | null; backfill: { embedded?: number; pending?: number }; cost?: { index: SearchCost['index']; query: SearchCost['query']; estimated: boolean } } } } | null
        if (!response.ok) return { ...none, error: body?.error?.message ?? 'GET /search answered ' + response.status }
        const meaning = body?.index?.meaning
        if (!meaning?.cost) return { ...none, on: Boolean(meaning?.on) }
        return { board, on: meaning.on, model: meaning.model ?? null, embedded: meaning.backfill.embedded ?? 0, pending: meaning.backfill.pending ?? 0, index: meaning.cost.index, query: meaning.cost.query, estimated: meaning.cost.estimated }
      } catch (error) {
        return { ...none, error: String((error as Error)?.message ?? error) }
      }
    }),
  )
}
