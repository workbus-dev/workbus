// A request (the principal's message that started some work) and everything it caused, across
// channels, from the org.request label the seats stamp on what they make (the plan doc, the handoff,
// tasks, proposals, hires, holds, replies): the board's events carrying it, in time order, each in
// plain words with its state now and a link; and the runs the seats made in its threads, with cost.
import type { Message } from '@/data'
// Relative imports, so scripts/timeline-check.ts loads this in node.
import { describe, withdrawn } from '../task/proposal.ts'
import { holdLabel, proposalOf } from '../task/model.ts'
import { untitledOf, untitledWords } from './ask.ts'

export const REQUEST_LABEL = 'org.request'
/** The request a message belongs to, or is: its org.request label. */
export const requestOf = (message: Pick<Message, 'labels'> | null | undefined) => message?.labels?.[REQUEST_LABEL] ?? null

export type BoardEvent = { cursor: string; type: string; createdAt: string; payload: Record<string, any>; message?: Message & { doc?: { path: string; title?: string } }; actor?: { id: string; handle: string; name: string; kind: string } }

export type EntryKind = 'asked' | 'post' | 'reply' | 'task' | 'proposal' | 'doc' | 'claimed' | 'completed' | 'failed' | 'held' | 'answered' | 'canceled' | 'lapsed' | 'assigned' | 'applied'
/** id: the message a post or reply entry is (one message shows once, however often it was stamped). */
export type Entry = { cursor: string; at: string; kind: EntryKind; actor: string | null; text: string; thread: string; channel: string; id?: string }

const firstLine = (text: string) => (text.split('\n').find((line) => line.trim()) ?? '').replace(/^#+\s*/, '').trim()
const short = (text: string, n = 120) => (text.length > n ? text.slice(0, n - 1) + '…' : text)
/** What a message says, as a line: its first line, or "(deleted)" for one deleted since (a clean-up's moderation leaves no text). */
const said = (message: Pick<Message, 'text' | 'deleted'>) => (message.deleted ? '(deleted)' : short(firstLine(message.text)))

/** One event as a line of the timeline, or null for what doesn't say anything to the principal (labels, renewals). */
export function entryOf(event: BoardEvent, name: (actor: string) => string): Entry | null {
  const message = event.message
  const who = event.actor?.id ?? event.payload?.by?.actor ?? message?.by.actor ?? null
  const id = String(event.payload?.id ?? message?.id ?? '')
  const thread = message ? (message.re ?? message.id) : id
  const channel = message?.channel ?? ''
  const at = { cursor: event.cursor, at: event.createdAt, actor: who, thread, channel }
  const whoName = who ? name(who) : 'The board'
  const ref = '#' + id
  switch (event.type) {
    case 'message.posted': {
      if (!message) return null
      // A task's or a doc's root says itself through task.created and doc.created (the timeline drops this then).
      if (message.re === null) return { ...at, id: message.id, kind: 'post', text: whoName + ' posted in ' + channel + ': ' + said(message) }
      return { ...at, id: message.id, kind: 'reply', text: whoName + ' replied in ' + channel + ': ' + said(message) }
    }
    case 'labels.changed': {
      // Stamped after it was made (a proposal's task is made, then labeled): say it was made, here.
      // Said as its maker's, as the text says: the label is often the app's (worker:workbus-app), stamping a seat's proposal after.
      if (!message || event.payload?.set?.[REQUEST_LABEL] === undefined) return null
      const maker = name(message.by.actor)
      // A reply stamped after it was made: an app's, written during a seat's call and stamped by its AppHost (apps/request.ts).
      if (message.re !== null) return message.task ? null : { ...at, id: message.id, actor: message.by.actor, kind: 'reply', text: maker + ' replied in ' + channel + ': ' + said(message) }
      if (message.task && proposalOf(message)) return { ...at, actor: message.by.actor, kind: 'proposal', text: name(message.by.actor) + ' proposed: ' + (describe(message)?.title ?? firstLine(message.text)) }
      if (message.task) return { ...at, actor: message.by.actor, kind: 'task', text: name(message.by.actor) + ' made a task in ' + channel + (message.task.for ? ' for ' + name(message.task.for) : '') + ': ' + said(message) }
      // A doc's root says itself through doc.created.
      if (message.doc) return null
      // A plain post stamped after it was made: an app's during a seat's call, or a seat's post in org/ its Seat stamps.
      return { ...at, id: message.id, actor: message.by.actor, kind: 'post', text: maker + ' posted in ' + channel + ': ' + said(message) }
    }
    case 'task.created': {
      if (message && proposalOf(message)) {
        const proposal = describe(message)
        return { ...at, kind: 'proposal', text: whoName + ' proposed: ' + (proposal?.title ?? firstLine(message.text)) }
      }
      const asks = /asks to run (\S+) in #(\d+)/.exec(message?.text ?? '')
      if (asks) return { ...at, kind: 'task', text: whoName + ' asked to run ' + asks[1] + ' (for #' + asks[2] + '), which waits for your approval' }
      const assignee = event.payload?.for ? ' for ' + name(String(event.payload.for)) : ''
      return { ...at, kind: 'task', text: whoName + ' made a task in ' + channel + assignee + ': ' + short(firstLine(message?.text ?? '')) }
    }
    case 'task.claimed':
      return { ...at, kind: 'claimed', text: whoName + ' took ' + ref }
    case 'task.completed':
      if (message && proposalOf(message)) return { ...at, kind: 'applied', text: whoName + ' applied ' + ref + ': ' + (describe(message)?.title ?? 'the proposal') }
      return { ...at, kind: 'completed', text: whoName + ' completed ' + ref + (event.payload?.result ? ': ' + short(String(event.payload.result)) : '') }
    case 'task.failed':
      return { ...at, kind: 'failed', text: whoName + ' failed ' + ref + (event.payload?.reason ? ': ' + short(String(event.payload.reason)) : '') }
    case 'task.blocked':
      return { ...at, kind: 'held', text: 'Held for you (' + holdLabel(event.payload?.kind ?? null).toLowerCase() + ') ' + ref + ': ' + short(String(event.payload?.reason ?? '')) }
    case 'task.unblocked':
      return { ...at, kind: 'answered', text: whoName + ' ' + (event.payload?.decision ?? 'unblocked') + ' ' + ref + (event.payload?.note ? ': ' + short(String(event.payload.note)) : '') }
    case 'task.canceled':
      // A proposal a seat canceled was withdrawn by its proposer; only a person's cancel is a decline.
      return { ...at, kind: 'canceled', text: ref + (message && proposalOf(message) ? (withdrawn(event.payload?.reason) || (who ?? '').startsWith('worker:') ? ' withdrawn' : ' declined') : ' canceled') + (event.payload?.reason ? ': ' + short(String(event.payload.reason)) : '') }
    case 'task.expired':
      return { ...at, kind: 'lapsed', text: ref + "'s claim lapsed; it's ready again" }
    case 'task.assigned':
      return { ...at, kind: 'assigned', text: whoName + ' assigned ' + ref + ' to ' + (event.payload?.for ? name(String(event.payload.for)) : 'anyone') }
    case 'doc.created':
      return { ...at, kind: 'doc', text: whoName + ' wrote ' + (message?.doc?.path ?? event.payload?.path ?? 'a doc') }
    case 'doc.edited':
      return { ...at, kind: 'doc', text: whoName + ' edited ' + (message?.doc?.path ?? event.payload?.path ?? 'a doc') }
    default:
      return null
  }
}

/**
 * The request's timeline: what was asked (or, when its message has no words, why: deleted by a
 * clean-up, only attachments, or no text), then each event as a line, in time order. A root that
 * became a task, a proposal, or a doc says only that; a task or proposal made once shows once; and a
 * post or reply shows once, however it got its label (posted with it, stamped after, or both).
 */
export function timelineOf(root: Message | null, events: BoardEvent[], at: (actor: string) => string, say: (text: string) => string = (text) => text): Entry[] {
  const out: Entry[] = []
  if (root) out.push({ cursor: root.id, at: root.createdAt, kind: 'asked', actor: root.by.actor, text: at(root.by.actor) + ' asked in ' + root.channel + ': ' + (untitledOf(root) ? '(' + untitledWords(untitledOf(root)) + ')' : say(root.text)), thread: root.re ?? root.id, channel: root.channel, id: root.id })
  for (const event of events) {
    const entry = entryOf(event, at)
    if (entry) out.push({ ...entry, text: say(entry.text) || entry.text })
  }
  out.sort((a, b) => Number(a.cursor) - Number(b.cursor))
  // A root that became a task, a proposal, or a doc says so itself: its plain post drops.
  const became = new Set(out.filter((entry) => entry.kind === 'task' || entry.kind === 'proposal' || entry.kind === 'doc').map((entry) => entry.thread))
  // A task or proposal is made once: a later stamp (labels.changed) of one already shown says nothing new.
  const made = new Set<string>()
  // A message shows once: the ask, its post or reply, and any later stamp of it.
  const shown = new Set<string>()
  return out.filter((entry) => {
    if (entry.kind === 'post' && became.has(entry.thread)) return false
    if (entry.kind === 'asked' || entry.kind === 'post' || entry.kind === 'reply') {
      if (entry.id === undefined) return true
      if (shown.has(entry.id)) return false
      shown.add(entry.id)
      return true
    }
    if (entry.kind !== 'task' && entry.kind !== 'proposal') return true
    if (made.has(entry.thread)) return false
    made.add(entry.thread)
    return true
  })
}

/** What a request came to, now: its threads' tasks by state, its docs, its proposals, its open holds. */
export function summaryOf(threads: Message[]) {
  const tasks = threads.filter((one) => one.task && !proposalOf(one))
  const proposals = threads.filter((one) => one.task && proposalOf(one))
  const state = (one: Message) => String(one.task?.state ?? '')
  return {
    tasks: { all: tasks.length, done: tasks.filter((one) => state(one) === 'completed').length, open: tasks.filter((one) => ['ready', 'waiting', 'claimed'].includes(state(one))).length, held: tasks.filter((one) => state(one) === 'blocked').length },
    proposals: { all: proposals.length, applied: proposals.filter((one) => state(one) === 'completed').length, open: proposals.filter((one) => ['ready', 'waiting', 'claimed', 'blocked'].includes(state(one))).length },
    docs: threads.filter((one) => (one as Message & { doc?: unknown }).doc).length,
  }
}
