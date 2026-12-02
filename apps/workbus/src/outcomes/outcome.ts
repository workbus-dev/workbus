// Outcomes (design/workbus.md §8.3): what happened to the work, read from the board's log. A task
// completed, failed, reopened, or canceled; a proposal (a hire, a new doc, a change) applied,
// declined, or withdrawn; an app's release applied or declined; a review passed or sent back; and a
// person's reactions on a seat's message. Each joins to the runs behind it by task and thread (the
// run record has both): their cost up to the outcome, and the charter and model of the last one.
// Pure, so it's checked in node (scripts/outcome-check.ts); the Watch keeps them (seats/watch.ts)
// and sends them to Basin as outcomes_v1 (src/outcomes/outcomes_v1.schema.json).
import { z } from 'zod'

export const APP = 'worker:workbus-app'
const SEAT_ACTOR = APP + '+'

export const Kind = z.enum(['task', 'proposal', 'release', 'review', 'reaction'])
export const Result = z.enum(['completed', 'failed', 'reopened', 'canceled', 'applied', 'declined', 'withdrawn', 'passed', 'sent_back', 'reacted', 'unreacted'])

/** An outcome as the board's event makes it, before its runs are read. */
export const Draft = z.object({
  id: z.string().min(1), // the event's cursor: one outcome per event
  at: z.iso.datetime(),
  kind: Kind,
  result: Result,
  seat: z.string().min(1).nullable(), // whose work it was (a seat's key), when a seat's
  actor: z.string().min(1).nullable(), // who did it: completed, applied, reacted
  task: z.string().min(1).nullable(), // the task (or proposal, card, review) it's about
  thread: z.string().min(1),
  channel: z.string(),
  request: z.string().min(1).nullable(), // org.request
  made: z.iso.datetime().nullable(), // when the task was made
  subject: z.string().min(1).nullable(), // a proposal's path, a release's version, the task a review was of
  app: z.string().min(1).nullable(), // a release's app
  emoji: z.string().min(1).nullable(), // a reaction's
})
export type Draft = z.infer<typeof Draft>

/** An outcome with its runs read: time to done, and the cost, count, charter, and model of the runs behind it. */
export const Outcome = Draft.extend({
  msToDone: z.number().int().nonnegative().nullable(), // made → done, for what got done (completed, applied, passed)
  cost: z.number().nonnegative().nullable(), // USD, the runs up to the outcome; null for what has no runs behind it (a reaction, a release)
  runs: z.number().int().nonnegative().nullable(),
  charter: z.string().min(1).nullable(), // the seat doc's revision its last run ran on
  model: z.string().min(1).nullable(),
})
export type Outcome = z.infer<typeof Outcome>

/** What the board's event gives, as the Watch's wake delivers it and GET /events reads it. */
export type BoardEvent = { cursor: string; type: string; createdAt?: string; payload?: any; message?: any; actor?: unknown }
/** What a run record (telemetry/run.ts) gives the join. */
export type RunLike = { id: string; seat: string; thread: string; task: string | null; started: string; cost: number; charter: string | null; model: string }

/** A seat's key from its actor (worker:workbus-app+<key>), never an app's profile (app-<name>). */
export const seatOf = (actor: unknown): string | null => {
  if (typeof actor !== 'string' || !actor.startsWith(SEAT_ACTOR)) return null
  const key = actor.slice(SEAT_ACTOR.length)
  return key && !key.startsWith('app-') ? key : null
}
/** A person: anyone who isn't a Worker or a profile of one. */
export const isPerson = (actor: unknown): actor is string => typeof actor === 'string' && actor !== '' && !actor.startsWith('worker:')

const REVIEW = /^Review #(\d+), which @\S+ finished/
const RELEASE = /^Release (\S+) of /
const APPROVAL = /asks to run \S+ in #\d+/
const DONE = new Set(['completed', 'applied', 'passed'])

/** Who did it: the event's actor, as the feed gives it (its view or its ID), else its payload's by. */
const actorOf = (event: BoardEvent): string | null => {
  const actor = typeof event.actor === 'string' ? event.actor : ((event.actor as { id?: string } | undefined)?.id ?? null)
  return actor ?? (typeof event.payload?.by?.actor === 'string' ? event.payload.by.actor : null)
}

/**
 * The outcome one event makes, or null. The app's own writes make none (its wake never brings
 * them, so a backfill from the log skips them too); nor does moderation, a deleted message, or a
 * seat's holds (approvals, budget, can't-work: the tasks the app or a seat makes in a seat's DM),
 * or an app's capability cards. A release card counts once its result says how it was answered.
 */
export function outcomeOf(event: BoardEvent): Draft | null {
  if (event.payload?.moderation === true) return null
  const message = event.message
  if (!message || message.deleted) return null
  const by = actorOf(event)
  if (by === APP) return null
  const root = String(message.re ?? message.id)
  const channel = String(message.channel ?? '')
  const base = {
    id: String(event.cursor),
    at: new Date(event.createdAt ? Date.parse(event.createdAt) : Date.now()).toISOString(),
    actor: by,
    thread: root,
    channel,
    request: message.labels?.['org.request'] ? String(message.labels['org.request']) : null,
    made: null as string | null,
    subject: null as string | null,
    app: null as string | null,
    emoji: null as string | null,
  }
  if (event.type === 'reaction.added' || event.type === 'reaction.removed') {
    const seat = seatOf(message.by?.actor)
    if (!seat || !isPerson(by) || typeof event.payload?.emoji !== 'string') return null
    return Draft.parse({ ...base, kind: 'reaction', result: event.type === 'reaction.added' ? 'reacted' : 'unreacted', seat, task: String(message.id), emoji: event.payload.emoji })
  }
  if (!event.type.startsWith('task.') || message.re || !message.task) return null
  const text = String(message.text ?? '')
  const task = String(message.id)
  const made = message.createdAt ? new Date(Date.parse(message.createdAt)).toISOString() : null
  const worker = seatOf(message.task.claim?.actor) ?? seatOf(message.task.for) ?? null
  const author = message.by?.actor ?? null
  // An app's cards: its release, once answered (the AppHost completes the card with how).
  if (channel.startsWith('dm/app-')) {
    const release = RELEASE.exec(text)
    if (!release || event.type !== 'task.completed') return null
    const note = String(message.task.result ?? event.payload?.result ?? '')
    const result = note.startsWith('Applied') ? 'applied' : note.startsWith('Declined') ? 'declined' : null
    if (!result) return null
    const answeredBy = message.task.answer?.by ?? null
    return Draft.parse({ ...base, kind: 'release', result, seat: null, actor: answeredBy ?? by, task, made, subject: release[1], app: channel.slice('dm/app-'.length) })
  }
  // A seat's holds: made by the app or the seat in its DM, or an approval wherever it is.
  if (APPROVAL.test(text)) return null
  if (channel.startsWith('dm/') && (author === APP || (seatOf(author) !== null && channel === 'dm/' + seatOf(author)))) return null
  // A proposal: a hire (a new seat doc), a new doc, or a change to one.
  const proposal = message.labels?.['board.doc.proposal'] ? String(message.labels['board.doc.proposal']) : null
  if (proposal) {
    const subject = proposal.startsWith('new:') ? proposal.slice(4) : proposal
    const proposer = seatOf(author)
    if (event.type === 'task.completed') return Draft.parse({ ...base, kind: 'proposal', result: 'applied', seat: proposer, task, made, subject })
    if (event.type === 'task.canceled' || event.type === 'task.failed') {
      // A person ending it declined it; its proposer (a seat) withdrew it. A failed apply is a failure.
      const result = isPerson(by) ? 'declined' : event.type === 'task.failed' ? 'failed' : 'withdrawn'
      return Draft.parse({ ...base, kind: 'proposal', result, seat: proposer, task, made, subject })
    }
    return null
  }
  // A review (a reviews edge, seats/seat.ts review()): passed when completed; sent back when its
  // reviewer declines it (the principal's, held for them), fails it, or cancels it.
  const review = REVIEW.exec(text)
  if (review) {
    const result =
      event.type === 'task.completed' ? 'passed'
      : event.type === 'task.failed' || event.type === 'task.canceled' || (event.type === 'task.unblocked' && event.payload?.decision === 'declined') ? 'sent_back'
      : null
    if (!result) return null
    // Whose work it reviewed is read when it settles (the reviewed task's worker).
    return Draft.parse({ ...base, kind: 'review', result, seat: null, task, made, subject: review[1] })
  }
  const results: Record<string, Draft['result']> = { 'task.completed': 'completed', 'task.failed': 'failed', 'task.reopened': 'reopened', 'task.canceled': 'canceled' }
  const result = results[event.type]
  if (!result) return null
  return Draft.parse({ ...base, kind: 'task', result, seat: worker ?? seatOf(by), task, made })
}

/** The apps on the board, from their spec docs (apps/<name>): whose cards the Watch reads as each app's profile. */
export function appNamesOf(messages: readonly { doc?: { path?: string } | null; deleted?: boolean }[]): string[] {
  const names = messages.flatMap((message) => {
    const name = message.deleted ? null : /^apps\/([a-z][a-z0-9-]{0,27})$/.exec(message.doc?.path ?? '')?.[1]
    return name ? [name] : []
  })
  return [...new Set(names)].sort()
}

/** Whether an outcome has runs behind it to read: work on a task (not a reaction, not a release card). */
export const joins = (draft: Draft) => draft.kind === 'task' || draft.kind === 'proposal' || draft.kind === 'review'

/**
 * The outcome with its runs: those in its task's thread, or recorded for its task, that started by
 * the time of the outcome (each once). Time to done is made → the outcome, for what got done.
 */
export function settle(draft: Draft, runs: readonly RunLike[], seat: string | null = draft.seat): Outcome {
  const at = Date.parse(draft.at)
  const done = DONE.has(draft.result) && draft.made ? Math.max(0, at - Date.parse(draft.made)) : null
  if (!joins(draft) || !draft.task) return Outcome.parse({ ...draft, seat, msToDone: done, cost: null, runs: null, charter: null, model: null })
  const seen = new Set<string>()
  const behind = runs
    .filter((run) => (run.thread === draft.task || run.task === draft.task) && Date.parse(run.started) <= at)
    .filter((run) => (seen.has(run.id) ? false : (seen.add(run.id), true)))
    .sort((a, b) => Date.parse(a.started) - Date.parse(b.started))
  const last = behind.at(-1)
  const cost = behind.reduce((sum, run) => sum + (Number.isFinite(run.cost) ? run.cost : 0), 0)
  return Outcome.parse({ ...draft, seat, msToDone: done, cost, runs: behind.length, charter: last?.charter ?? null, model: last?.model ?? null })
}

/** The row the stream outcomes_v1 takes (src/outcomes/outcomes_v1.schema.json): flat, snake_case, no nulls. */
export function toRow(outcome: Outcome) {
  const row = {
    id: outcome.id,
    at: outcome.at,
    kind: outcome.kind,
    result: outcome.result,
    seat: outcome.seat ?? undefined,
    actor: outcome.actor ?? undefined,
    task: outcome.task ?? undefined,
    thread: outcome.thread,
    channel: outcome.channel,
    request: outcome.request ?? undefined,
    made: outcome.made ?? undefined,
    ms_to_done: outcome.msToDone ?? undefined,
    cost: outcome.cost ?? undefined,
    runs: outcome.runs ?? undefined,
    charter: outcome.charter ?? undefined,
    model: outcome.model ?? undefined,
    subject: outcome.subject ?? undefined,
    app: outcome.app ?? undefined,
    emoji: outcome.emoji ?? undefined,
  }
  // As runs_v1: the stream reads a missing optional field as null, and rejects an explicit null on some types.
  for (const key of Object.keys(row) as (keyof typeof row)[]) if (row[key] === undefined) delete row[key]
  return row
}
export type OutcomeRow = ReturnType<typeof toRow>
