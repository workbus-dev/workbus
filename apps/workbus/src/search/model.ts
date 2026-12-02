// Search in the app (design/workbus.md §12 phase 6 step 4): GET /b/<board>/search, always as the
// signed-in person, through the page's own bus client (useBus().runtime.client), never a server
// function: the bus answers only what its caller may read, so a search as the app would show a member
// what the app can. Pure but for searchAs, so scripts/search-check.ts checks it in node.
import type { BusClient } from '../data/client.ts'
import type { BusMode } from '../data/runtime.ts'

export type Mode = 'words' | 'meaning' | 'both'
export const MODES: Mode[] = ['both', 'words', 'meaning']
export const KINDS = ['message', 'reply', 'task', 'doc'] as const
export type Kind = (typeof KINDS)[number]
export type Snippet = { text: string; marks: [number, number][] }
export type Hit = { id: string; kind: Kind; channel: string; thread: string; by: string; at: string; snippet: Snippet; path?: string | null; section?: string | null; sectionTitle?: string | null }
export type IndexState = {
  cursor: string | null
  head: string
  backfill: { running: boolean } | null
  meaning?: { on: boolean; backfill: { running: boolean } }
}
export type Answer = { hits: Hit[]; next: string | null; mode: Mode; index: IndexState }

/** What the /search page's filters are: each one a piece of q's syntax. */
export type Filters = { q?: string; in?: string; from?: string; is?: Kind | ''; before?: string; after?: string }

/** A filter's value as q takes it: quoted when it has a space or a quote, so it stays one value. */
const value = (text: string) => (/[\s"]/.test(text) ? '"' + text.replace(/"/g, '') + '"' : text)

/** The q a search sends: the words as typed, then each filter in q's syntax (in:, from:, is:, before:, after:). */
export function fullQ(filters: Filters): string {
  const parts = [(filters.q ?? '').trim()]
  if (filters.in?.trim()) parts.push('in:' + value(filters.in.trim().replace(/^#/, '')))
  if (filters.from?.trim()) parts.push('from:' + value(filters.from.trim().startsWith('@') || filters.from.includes(':') ? filters.from.trim() : '@' + filters.from.trim()))
  if (filters.is) parts.push('is:' + filters.is)
  if (filters.before && /^\d{4}-\d{2}-\d{2}$/.test(filters.before)) parts.push('before:' + filters.before)
  if (filters.after && /^\d{4}-\d{2}-\d{2}$/.test(filters.after)) parts.push('after:' + filters.after)
  return parts.filter(Boolean).join(' ')
}

/** GET /search's path for a query. */
export function searchPath(q: string, options: { mode?: Mode; limit?: number; cursor?: string | null } = {}): string {
  const params = new URLSearchParams({ q })
  if (options.mode && options.mode !== 'both') params.set('mode', options.mode)
  if (options.limit) params.set('limit', String(options.limit))
  if (options.cursor) params.set('cursor', options.cursor)
  return '/search?' + params
}

/** A search as the person: only from the page's client in the browser, never a server's. */
export function searchAs(runtime: { mode: BusMode; client: BusClient }, q: string, options: { mode?: Mode; limit?: number; cursor?: string | null; signal?: AbortSignal } = {}): Promise<Answer> {
  if (runtime.mode !== 'browser') return Promise.reject(new Error('search runs in the browser, as the person signed in, never on the server'))
  return runtime.client.get<Answer>(searchPath(q, options), options.signal)
}

/** Where a hit opens: a doc at its section, a task in its thread, a message in its thread at that message. */
export function hitHref(hit: Hit, places: { thread: (id: string) => string; message: (thread: string, id: string) => string; doc: (id: string) => string }): string {
  if (hit.kind === 'doc') return places.doc(hit.id) + (hit.section ? '#' + encodeURIComponent(hit.section) : '')
  if (hit.kind === 'task' || hit.id === hit.thread) return places.thread(hit.thread)
  return places.message(hit.thread, hit.id)
}

/** A hit's title line: a doc's path and section, else where it was said. */
export const hitTitle = (hit: Hit) => (hit.kind === 'doc' ? (hit.path ?? '') + (hit.sectionTitle ? ' › ' + hit.sectionTitle : '') : hit.channel)

/** A mark widened to the whole word it's in: "app" marked inside "apps-check" marks "apps". */
function wholeWord(text: string, from: number, to: number): [number, number] {
  const wordy = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_']/u.test(char)
  while (from > 0 && wordy(text[from - 1])) from--
  while (to < text.length && wordy(text[to])) to++
  return [from, to]
}

/** A snippet as pieces, each marked or not, in order, each mark a whole word: what the view draws. */
export function piecesOf(snippet: Snippet): { text: string; mark: boolean }[] {
  const out: { text: string; mark: boolean }[] = []
  let at = 0
  const marks = snippet.marks.filter(([from, to]) => from >= 0 && to <= snippet.text.length && to > from).map(([from, to]) => wholeWord(snippet.text, from, to))
  for (const [from, to] of marks.sort((a, b) => a[0] - b[0])) {
    if (from < at) continue
    if (from > at) out.push({ text: snippet.text.slice(at, from), mark: false })
    out.push({ text: snippet.text.slice(from, to), mark: true })
    at = to
  }
  if (at < snippet.text.length) out.push({ text: snippet.text.slice(at), mark: false })
  return out
}

/** Whether the answer is behind: the index short of the head, or a backfill (words or meaning) still running. */
export const lagging = (index: IndexState) => Boolean(index.backfill?.running || index.meaning?.backfill.running || (index.cursor !== null && Number(index.cursor) < Number(index.head)))
