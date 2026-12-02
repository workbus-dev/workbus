// What reached the principal (design/workbus.md §6.1): mentions, and what's new in threads and doc
// discussions it follows, read from GET /events?for=me in one request. Each event's message is
// merged into messages, as an opened channel's are, so an inbox item has its newest reply. The roots
// of items whose thread isn't in memory are read together, by ID (GET /messages?ids=, up to 100 a
// request), so every item is titled by its root. The messages trim lets loose messages go past
// MESSAGES_KEPT, so the inbox reads again on mount.
import type { BusCollections } from './index.ts'
import type { BusRuntime } from './runtime.ts'
import type { BoardEvent, Message } from './types.ts'

/** How many of the newest events that reached me the inbox reads. */
export const INBOX_EVENTS = 100
/** How many messages one read by ID takes (the board's cap). */
export const IDS_PER_READ = 100

/** The IDs to read, in reads of at most per: each once, and none already asked for. */
export function idReads(ids: Iterable<string>, asked: Set<string>, per = IDS_PER_READ): string[][] {
  const fresh = [...new Set(ids)].filter((id) => /^[1-9]\d{0,15}$/.test(id) && !asked.has(id))
  const out: string[][] = []
  for (let i = 0; i < fresh.length; i += per) out.push(fresh.slice(i, i + per))
  return out
}

export function inboxReads(runtime: BusRuntime, c: BusCollections) {
  let reading: Promise<Message[]> | null = null
  /** The messages that reached me, newest last, merged into messages. A read in flight is shared: a view mounted twice reads once. */
  const openInbox = (): Promise<Message[]> => (reading ??= read().finally(() => (reading = null)))
  const read = async (): Promise<Message[]> => {
    const page = await runtime.client.get<{ events: BoardEvent[]; cursor: string }>('/events?for=me&last=' + INBOX_EVENTS)
    const reached = new Map<string, Message>()
    for (const event of page.events) if (event.message && event.type === 'message.posted') reached.set(event.message.id, event.message)
    const list = [...reached.values()].sort((a, b) => Number(a.id) - Number(b.id))
    c.messages.utils.rows.merge(list, (row) => row.version)
    return list
  }
  // Each root is asked for once a session: one the principal can't read (or that's gone) isn't asked again.
  const asked = new Set<string>()
  /** The roots of these threads, those not in memory, read by ID in as few requests as can be and merged into messages. */
  const readRoots = async (threads: Iterable<string>): Promise<number> => {
    const reads = idReads([...threads].filter((id) => !c.messages.has(id)), asked)
    let found = 0
    for (const ids of reads) {
      for (const id of ids) asked.add(id)
      const page = await runtime.client.get<{ messages: Message[] }>('/messages?ids=' + ids.join(','))
      c.messages.utils.rows.merge(page.messages, (row) => row.version)
      found += page.messages.length
    }
    return found
  }
  return { openInbox, readRoots }
}
