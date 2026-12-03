// ⌘K (design/workbus.md §9.3), drawn by the system's CommandPalette: go to a screen, channel, doc,
// task, or thread; make a task or a post; and search (GET /search, by words and meaning), as you type:
// ranked hits with their snippets, a doc opening at its section, a reply in its thread at it. The
// search runs as the person signed in, from the page's own bus client (search/model.ts), never the app.
import { useEffect, useMemo, useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { useLiveQuery } from '@tanstack/react-db'
import { useHotkey } from '@tanstack/react-hotkeys'
import { CheckSquare, CornerDownRight, MessageCircleQuestion, FileText, Hash, Inbox, Keyboard, LayoutGrid, MessageSquare, PenSquare, Search, UserRound } from 'lucide-react'
import { CommandPalette, type CommandPaletteItem, type TaskStateName } from '@/components/system'
import { hitHref, hitTitle, searchAs, type Hit } from '@/search/model'
import { Snippet } from '@/search/Snippet'
import { AskPanel } from '@/assist/AskPanel'
import { useMe } from '@/task/me'
import { useDocsBus } from '@/docs/bus'
import { named, summaryOf } from '@/data/text'
import { useActorNames } from '@/task/actors'
import { isIssue } from '@/docs/tree'
import { Composer, type ComposerKind } from './Composer'
import { usePlaces } from './places'

const SCREENS = [
  { to: '/', label: 'Inbox', icon: Inbox },
  { to: '/my-work', label: 'My work', icon: UserRound },
  { to: '/tasks', label: 'Tasks', icon: LayoutGrid },
  { to: '/docs', label: 'Docs', icon: FileText },
  { to: '/search', label: 'Search', icon: Search },
]


/** The board's task states, as the design names them (blocked is held). */
const stateOf = (state: string | undefined): TaskStateName => (state === 'blocked' ? 'held' : state === 'claimed' || state === 'done' || state === 'failed' ? state : 'ready')

export function Palette({ onCheatSheet }: { onCheatSheet?: () => void }) {
  const bus = useDocsBus()
  const name = useActorNames()
  /** A result's label: its one-line summary, mentions as @handle (src/data/text.ts). */
  const firstLine = (text: string) => summaryOf(text, named(name)).slice(0, 120)
  const places = usePlaces()
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [composer, setComposer] = useState<ComposerKind | null>(null)
  const [found, setFound] = useState<{ query: string; hits: Hit[] } | null>(null)
  // Ask is the board's owner's (the server checks it too): "Ask: …" opens its answer.
  const me = useMe()
  const owner = me?.role === 'owner'
  const [asking, setAsking] = useState<string | null>(null)

  useHotkey('Mod+K', () => setOpen((was) => !was), { meta: { name: 'Command palette', group: 'Everywhere' } })
  // The sidebar's "Search or ask" opens it too.
  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener('workbus:command', show)
    return () => window.removeEventListener('workbus:command', show)
  }, [])

  const { data: threads } = useLiveQuery({ query: (q) => q.from({ thread: bus.threads }) })
  const { data: docs } = useLiveQuery({ query: (q) => q.from({ doc: bus.docs }) })
  const { data: tasks } = useLiveQuery({ query: (q) => q.from({ task: bus.tasks }) })
  // A deleted thread is in no list here; its channel still is, through the others.
  const channels = useMemo(() => [...new Set([...threads.filter((t) => !t.root.deleted).map((t) => t.channel), ...docs.map((d) => d.channel), ...tasks.map((t) => t.channel)])].filter(Boolean).sort(), [threads, docs, tasks])

  // Search, a moment after typing stops: by words and meaning, as the person. A newer query aborts the
  // one in flight, and an answer is shown only for the query it was asked for, so the newest wins.
  useEffect(() => {
    const q = query.trim()
    if (!open || q.length < 2) return setFound(null)
    const controller = new AbortController()
    const timer = setTimeout(() => {
      searchAs(bus.runtime, q, { limit: 8, signal: controller.signal })
        .then((answer) => controller.signal.aborted || setFound({ query: q, hits: answer.hits }))
        .catch(() => {})
    }, 200)
    return () => (clearTimeout(timer), controller.abort())
  }, [bus, open, query])

  const go = (href: string) => {
    setOpen(false)
    setQuery('')
    void router.navigate({ href })
  }
  const write = (kind: ComposerKind) => (setOpen(false), setQuery(''), setComposer(kind))

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    // cmdk's filter is off: each group is filtered here, and kept short until something is typed.
    const pick = (items: CommandPaletteItem[], cap: number) => (q ? items.filter((item) => (item.label + ' ' + (item.path ?? '')).toLowerCase().includes(q)) : items).slice(0, q ? 20 : cap)
    const docIds = new Set(docs.map((doc) => doc.id))
    const taskIds = new Set(tasks.map((task) => task.id))
    // Each hit by its kind: a doc's section, a task, a thread's root, or a reply in one.
    const icon = (hit: Hit) => (hit.kind === 'doc' ? FileText : hit.kind === 'task' ? CheckSquare : hit.kind === 'reply' ? CornerDownRight : MessageSquare)
    const results: CommandPaletteItem[] =
      found && found.query === query.trim()
        ? [
            ...found.hits.map((hit) => ({ id: 'hit:' + hit.kind + ':' + hit.id + ':' + (hit.section ?? ''), label: hitTitle(hit), path: hit.kind === 'doc' ? 'doc' : '#' + hit.id, icon: icon(hit), snippet: <Snippet snippet={hit.snippet} handle={name} />, testId: 'search-hit', onSelect: () => go(hitHref(hit, places)) })),
            { id: 'search:all', label: 'All results for “' + query.trim() + '”', path: 'search', icon: Search, testId: 'search-all', onSelect: () => go('/search?q=' + encodeURIComponent(query.trim())) },
          ]
        : []
    // Once this query's search is back, so the row never holds the selection while the hits arrive above it.
    const asks: CommandPaletteItem[] = owner && query.trim().length >= 3 && found?.query === query.trim() ? [{ id: 'ask', label: 'Ask: ' + query.trim(), path: 'ask', icon: MessageCircleQuestion, testId: 'ask-row', onSelect: () => (setOpen(false), setQuery(''), setAsking(query.trim())) }] : []
    const out = [
      { name: q ? 'Search: “' + query.trim() + '”' : '', items: results },
      {
        name: 'Actions',
        items: pick(
          [
            { id: 'action:task', label: 'Make a task', path: 'action', icon: CheckSquare, onSelect: () => write('task') },
            { id: 'action:post', label: 'New post', path: 'action', icon: PenSquare, onSelect: () => write('post') },
            ...(onCheatSheet ? [{ id: 'action:shortcuts', label: 'Keyboard shortcuts', kbd: '?', icon: Keyboard, onSelect: () => (setOpen(false), onCheatSheet()) }] : []),
          ],
          3,
        ),
      },
      { name: 'Screens', items: pick([...SCREENS.map((screen) => ({ id: 'screen:' + screen.to, label: screen.label, path: 'screen', icon: screen.icon, onSelect: () => go(screen.to) })), ...channels.map((path) => ({ id: 'channel:' + path, label: path, path: 'channel', icon: Hash, onSelect: () => go(places.channel(path)) }))], 8) },
      { name: 'Docs', items: pick(docs.filter((doc) => !isIssue(doc)).map((doc) => ({ id: 'doc:' + doc.id, label: doc.title, path: doc.path, icon: FileText, onSelect: () => go(places.doc(doc.id)) })), 5) },
      { name: 'Tasks', items: pick(tasks.filter((task) => !['done', 'canceled', 'failed'].includes(task.task?.state ?? '')).map((task) => ({ id: 'task:' + task.id, label: firstLine(task.text), path: '#' + task.id, task: stateOf(task.task?.state), onSelect: () => go(places.thread(task.id)) })), 5) },
      { name: 'Threads', items: pick(threads.filter((thread) => !thread.root.deleted && !docIds.has(thread.id) && !taskIds.has(thread.id)).map((thread) => ({ id: 'thread:' + thread.id, label: firstLine(thread.root.text), path: '#' + thread.id, icon: MessageSquare, onSelect: () => go(places.thread(thread.id)) })), 5) },
      // Ask is last (⌘K: seats, threads, docs, commands, then ask), so it's never what Enter opens while hits arrive.
      { name: q ? 'Ask' : '', items: asks },
    ]
    return out.filter((group) => group.items.length > 0)
  }, [query, found, docs, tasks, threads, channels, places, onCheatSheet, owner])

  return (
    <>
      <CommandPalette ask={false} open={open} onOpenChange={(next) => (setOpen(next), next || setQuery(''))} query={query} onQueryChange={setQuery} groups={groups} />
      <Composer kind={composer} onClose={() => setComposer(null)} channels={channels} />
      <AskPanel question={asking} onClose={() => setAsking(null)} />
    </>
  )
}
