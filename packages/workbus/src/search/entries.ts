// What the index keeps of a message (search/index.ts), from its view as the board shows it: one entry
// for a message, a reply, or a task (its text and result), and one per section for a doc, by heading,
// so a hit opens at its section. Pure, so the suite checks it directly.
import { parseDoc } from '../ledger/doctext.ts'
import type { Kind } from './query.ts'

/** A message as the feed's view gives it: what the index reads of one. */
export type MessageView = {
  id: string
  channel: string
  text: string
  re: string | null
  by: { actor: string }
  author?: { handle?: string } | null
  createdAt: string
  editedAt: string | null
  deleted: boolean
  version: number
  task?: { result?: unknown } | null
  doc?: { path: string; title?: string } | null
}

export type Entry = {
  key: string
  id: number
  kind: Kind
  channel: string
  thread: number
  actor: string
  handle: string | null
  at: number
  path: string | null
  section: string | null
  sectionTitle: string | null
  body: string
}

const resultText = (result: unknown) => (result === null || result === undefined ? '' : typeof result === 'string' ? result : JSON.stringify(result))

/** The entries a message is, now: none when it's deleted or says nothing. */
export function entriesOf(message: MessageView): Entry[] {
  if (message.deleted) return []
  const id = Number(message.id)
  const thread = message.re === null ? id : Number(message.re)
  const base = { id, channel: message.channel, thread, actor: message.by.actor, handle: message.author?.handle ?? null, at: Date.parse(message.editedAt ?? message.createdAt) }
  if (message.doc && message.re === null) {
    const out: Entry[] = []
    for (const section of parseDoc(message.text)) {
      const body = (section.title ? section.title + '\n' : '') + section.own.trim()
      if (!body.trim()) continue
      out.push({ ...base, key: 'd:' + id + ':' + section.key, kind: 'doc', path: message.doc.path, section: section.key, sectionTitle: section.title || null, body })
    }
    return out
  }
  const kind: Kind = message.task ? 'task' : message.re === null ? 'message' : 'reply'
  const body = [message.text, message.task ? resultText(message.task.result) : ''].filter((part) => part.trim()).join('\n')
  if (!body.trim()) return []
  return [{ ...base, key: 'm:' + id, kind, path: null, section: null, sectionTitle: null, body }]
}
