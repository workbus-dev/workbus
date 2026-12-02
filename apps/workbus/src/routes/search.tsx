// Search (design/workbus.md §12 phase 6 step 4): /search?q=, the board's hits for q, ranked, with their
// snippets, by words and meaning (or one of them), narrowed by channel, person or seat, kind, and
// dates, each a piece of q's syntax (in:, from:, is:, before:, after:: search/model.ts fullQ). It pages
// through next. It reads as the person signed in, from the page's own bus client, never the app.
import { useEffect, useMemo, useState } from 'react'
import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { useLiveQuery } from '@tanstack/react-db'
import { CheckSquare, CornerDownRight, FileText, MessageSquare } from 'lucide-react'
import { useBus } from '@/data'
import { ListPane } from '@/shell/list-pane'
import { usePlaces } from '@/command/places'
import { useActorNames } from '@/task/actors'
import { KINDS, MODES, fullQ, hitHref, hitTitle, lagging, searchAs, type Answer, type Hit, type Kind, type Mode } from '@/search/model'
import { Snippet } from '@/search/Snippet'

type Search = { q?: string; mode?: Mode; in?: string; from?: string; is?: Kind; before?: string; after?: string }
const DATE = /^\d{4}-\d{2}-\d{2}$/
const text = (value: unknown, max = 500) => (typeof value === 'string' && value.length <= max ? value : undefined)

export const Route = createFileRoute('/search')({
  validateSearch: (search: Record<string, unknown>): Search => {
    const out: Search = {}
    const q = text(search.q)
    if (q) out.q = q
    if (MODES.includes(search.mode as Mode) && search.mode !== 'both') out.mode = search.mode as Mode
    const channel = text(search.in, 200)
    if (channel) out.in = channel
    const from = text(search.from, 200)
    if (from) out.from = from
    if ((KINDS as readonly string[]).includes(String(search.is))) out.is = search.is as Kind
    if (DATE.test(String(search.before ?? ''))) out.before = String(search.before)
    if (DATE.test(String(search.after ?? ''))) out.after = String(search.after)
    return out
  },
  component: SearchPage,
})

const KIND_LABEL: Record<Kind, string> = { message: 'Threads', reply: 'Replies', task: 'Tasks', doc: 'Doc sections' }
const kindIcon = (kind: Kind) => (kind === 'doc' ? FileText : kind === 'task' ? CheckSquare : kind === 'reply' ? CornerDownRight : MessageSquare)

function SearchPage() {
  const search = Route.useSearch()
  const navigate = useNavigate()
  const router = useRouter()
  const bus = useBus()
  const places = usePlaces()
  const name = useActorNames()
  const { data: channelRows } = useLiveQuery({ query: (q) => q.from({ channel: bus.channels }) })
  const { data: actorRows } = useLiveQuery({ query: (q) => q.from({ actor: bus.actors }) })
  const channels = useMemo(() => channelRows.map((channel) => channel.path).sort(), [channelRows])
  const people = useMemo(() => actorRows.filter((actor) => actor.handle).map((actor) => ({ handle: actor.handle, name: actor.name || actor.handle })).sort((a, b) => a.handle.localeCompare(b.handle)), [actorRows])
  const q = fullQ({ q: search.q, in: search.in, from: search.from, is: search.is, before: search.before, after: search.after })
  const mode = search.mode ?? 'both'
  const [typed, setTyped] = useState(search.q ?? '')
  useEffect(() => setTyped(search.q ?? ''), [search.q])
  const [pages, setPages] = useState<{ q: string; mode: Mode; answers: Answer[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  // The first page, again whenever q or the mode changes; the newest asked wins.
  useEffect(() => {
    if (!q.trim()) return void (setPages(null), setError(null))
    const controller = new AbortController()
    setLoading(true)
    searchAs(bus.runtime, q, { mode, limit: 20, signal: controller.signal })
      .then((answer) => controller.signal.aborted || (setPages({ q, mode, answers: [answer] }), setError(null)))
      .catch((failed: Error) => controller.signal.aborted || (setPages(null), setError(failed.message)))
      .finally(() => controller.signal.aborted || setLoading(false))
    return () => controller.abort()
  }, [bus, q, mode])

  const set = (change: Partial<Search>) => void navigate({ to: '/search', search: (previous: Search) => {
    const next: Record<string, unknown> = { ...previous, ...change }
    for (const key of Object.keys(next)) if (next[key] === '' || next[key] === undefined || (key === 'mode' && next[key] === 'both')) delete next[key]
    return next as Search
  } })
  const more = async () => {
    const last = pages?.answers.at(-1)
    if (!pages || !last?.next) return
    setLoading(true)
    try {
      const answer = await searchAs(bus.runtime, pages.q, { mode: pages.mode, limit: 20, cursor: last.next })
      setPages((had) => (had && had.q === pages.q && had.mode === pages.mode ? { ...had, answers: [...had.answers, answer] } : had))
    } catch (failed) {
      setError((failed as Error).message)
    } finally {
      setLoading(false)
    }
  }
  const hits: Hit[] = pages?.answers.flatMap((answer) => answer.hits) ?? []
  const index = pages?.answers.at(-1)?.index ?? null
  const control = 'h-7 rounded-md border border-line-control bg-surface px-2 text-[13px]'

  return (
    <ListPane title="Search" label="Search">
      <div className="flex flex-col gap-3 px-4 pb-6" data-testid="search-page">
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            set({ q: typed.trim() })
          }}
        >
          <input value={typed} onChange={(event) => setTyped(event.target.value)} placeholder='Words, "a phrase", prefix*, or a question' aria-label="Search" data-testid="search-input" className={control + ' flex-1'} />
          <div role="group" aria-label="Mode" className="flex rounded-md border border-line-control" data-testid="search-mode">
            {MODES.map((one) => (
              <button key={one} type="button" aria-pressed={mode === one} onClick={() => set({ mode: one })} className={'px-2 text-[12px] ' + (mode === one ? 'bg-raised text-text' : 'text-muted-foreground')}>
                {one === 'both' ? 'Both' : one === 'words' ? 'Words' : 'Meaning'}
              </button>
            ))}
          </div>
        </form>
        <div className="flex flex-wrap items-center gap-2 text-[13px]" role="group" aria-label="Filters" data-testid="search-filters">
          <select aria-label="Channel" data-testid="filter-in" className={control} value={search.in ?? ''} onChange={(event) => set({ in: event.target.value })}>
            <option value="">Any channel</option>
            {channels.map((path) => (
              <option key={path} value={path}>{path}</option>
            ))}
          </select>
          <select aria-label="Person or seat" data-testid="filter-from" className={control} value={search.from ?? ''} onChange={(event) => set({ from: event.target.value })}>
            <option value="">Anyone</option>
            {people.map((person) => (
              <option key={person.handle} value={person.handle}>{person.name === person.handle ? '@' + person.handle : person.name + ' (@' + person.handle + ')'}</option>
            ))}
          </select>
          <select aria-label="Kind" data-testid="filter-is" className={control} value={search.is ?? ''} onChange={(event) => set({ is: (event.target.value || undefined) as Kind | undefined })}>
            <option value="">Any kind</option>
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>
            ))}
          </select>
          <label className="flex items-center gap-1 text-muted-foreground">
            After
            <input type="date" aria-label="After" data-testid="filter-after" className={control} value={search.after ?? ''} onChange={(event) => set({ after: event.target.value })} />
          </label>
          <label className="flex items-center gap-1 text-muted-foreground">
            Before
            <input type="date" aria-label="Before" data-testid="filter-before" className={control} value={search.before ?? ''} onChange={(event) => set({ before: event.target.value })} />
          </label>
          {q !== (search.q ?? '') ? <code className="font-mono text-mono-ui text-muted-foreground" data-testid="search-q">{q}</code> : null}
        </div>
        {index && lagging(index) ? (
          <p className="text-[12px] text-muted-foreground" data-testid="search-fresh">
            {index.meaning?.backfill.running ? 'Search by meaning is still catching up: some answers may be missing.' : 'The index is catching up with the latest posts.'}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-[13px] text-danger" data-testid="search-error">Search didn't answer: {error}</p>
        ) : !q.trim() ? (
          <p className="text-[13px] text-muted-foreground" data-testid="search-empty">Search threads, tasks, and docs by their words or what they mean.</p>
        ) : pages && hits.length === 0 && !loading ? (
          <p className="text-[13px] text-muted-foreground" data-testid="search-none">Nothing found for “{q}”.</p>
        ) : (
          <ol className="flex flex-col" data-testid="search-results">
            {hits.map((hit) => {
              const Icon = kindIcon(hit.kind)
              return (
                <li key={hit.kind + ':' + hit.id + ':' + (hit.section ?? '')} className="border-t border-line" data-testid="search-result" data-kind={hit.kind} data-id={hit.id} data-channel={hit.channel}>
                  <button type="button" className="flex w-full gap-2 py-2 text-left hover:bg-raised" onClick={() => void router.navigate({ href: hitHref(hit, places) })}>
                    <Icon size={14} className="mt-0.5 shrink-0 text-muted-foreground" aria-label={hit.kind} />
                    <span className="flex min-w-0 flex-col">
                      <span className="text-[13px]">
                        {hitTitle(hit)} <span className="text-muted-foreground">· {name(hit.by)} · {hit.at.slice(0, 10)}</span>
                      </span>
                      <Snippet snippet={hit.snippet} handle={name} className="line-clamp-2 text-[13px] text-muted-foreground" />
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        )}
        {pages?.answers.at(-1)?.next ? (
          <button type="button" onClick={() => void more()} disabled={loading} className="self-start rounded-md border px-2 py-0.5 text-xs" data-testid="search-more">
            {loading ? 'Loading…' : 'More'}
          </button>
        ) : null}
      </div>
    </ListPane>
  )
}
