// What waits, and what stalls (design/workbus.md §8.6, §5.8): the watchdog's rules for a ready task
// nobody claims, and the brief's Waiting section. Pure: the watchdog (watch.ts) keeps the rows in
// its SQLite and reads the board; scripts/watch-check.ts runs all of this in node.
import { atPattern, expand, type Can } from '../org/rules.ts'

/** How long a ready task for a seat, or ready in a queue a seat serves, may go unclaimed before the operator hears of it. WATCHDOG_UNCLAIMED_MS overrides it. */
export const UNCLAIMED_MS = 15 * 60 * 1000
/** How old an open task is before the brief lists it under Waiting. WATCHDOG_WAITING_MS overrides it. */
export const WAITING_MS = 60 * 60 * 1000
/** The brief lists at most this many waiting tasks, oldest first. */
export const WAITING_MAX = 30

const SEAT_ACTOR = 'worker:workbus-app+'
export const seatOfActor = (actor: string | null | undefined) => (actor && actor.startsWith(SEAT_ACTOR) ? actor.slice(SEAT_ACTOR.length) : null)
export const cut = (text: string, max = 200) => (text.length > max ? text.slice(0, max - 1) + '…' : text)
const firstLine = (text: unknown, max: number) => cut(String(text ?? '').split('\n')[0]!, max)
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

/** A task's root as the board's views give it (GET /messages/:id, GET /tasks, a delivered event). */
export type TaskMessage = {
  id: string
  channel: string
  text?: string
  createdAt?: string
  version?: number | string
  re?: string | null
  labels?: Record<string, string>
  blocks?: { schema: string; data: any }[]
  task: { state: string; for: string | null; needs?: string[]; claim: { actor: string; until: string } | null; blocked?: { kind: string | null; reason: string } | null }
}

/** A seat as the watchdog needs it: its key and handle, its state, what it may read (its can), and the queues it serves (its ready rules). */
export type SeatView = { key: string; handle: string; state: string; can: Can; queues: string[] }

/** A channel pattern as wakes read it: x/ is x and its subtree, x is x alone. */
export const within = (pattern: string, channel: string) => (pattern.endsWith('/') ? channel === pattern.slice(0, -1) || channel.startsWith(pattern) : channel === pattern)

/** Whether a seat's can lets it read a channel, as the board reads a can: the most specific pattern that covers it decides. */
export function canRead(can: Can, channel: string): boolean {
  const expanded = Object.fromEntries(Object.entries(can).map(([pattern, grant]) => [pattern, expand(grant)]))
  return atPattern(expanded, channel).includes('read')
}

/** The queues a seat serves: the channels of its ready rules. */
export const queuesOf = (rules: Record<string, unknown> | null | undefined) =>
  Object.values(rules ?? {}).flatMap((rule) => (rule && typeof rule === 'object' && typeof (rule as { ready?: unknown }).ready === 'string' ? [(rule as { ready: string }).ready] : []))

/** Ready and unclaimed: what the stall clock runs on. */
export const unclaimed = (message: Pick<TaskMessage, 'task'>) => message.task.state === 'ready' && !message.task.claim

/** A proposal (a doc, a hire, a change) waits for the principal to apply it: never a seat's stall. */
const proposalOf = (message: Pick<TaskMessage, 'labels'>) => message.labels?.['board.doc.proposal'] ?? null

/** held: the seat is paused or over budget, which the principal did or holds already (its budget task): not raised to the operator. */
export type Stall = { seat: string | null; serving: string[]; why: string; held?: true }

/**
 * Whether a ready task nobody has claimed is a seat's stall, and why it may be one: a task for a
 * seat (whatever its state, and whether it can read the channel at all), or a task for no one in a
 * queue a seat serves. A task for a person or the app, a proposal, and one in no seat's queue are
 * no seat's to claim: null.
 */
export function stallOf(message: TaskMessage, seats: SeatView[]): Stall | null {
  if (!unclaimed(message) || proposalOf(message)) return null
  const key = seatOfActor(message.task.for)
  if (message.task.for) {
    if (!key) return null
    const seat = seats.find((one) => one.key === key)
    if (!seat) return { seat: key, serving: [], why: 'There is no seat ' + key + ' (it was let go, or never hired), so no one will claim it: reassign it, or cancel it.' }
    if (!canRead(seat.can, message.channel)) return { seat: key, serving: [], why: '@' + seat.handle + " can't read " + message.channel + ', where it is, so it can\'t claim it: reassign it, or make it again where @' + seat.handle + ' can read.' }
    if (seat.state === 'paused' || seat.state === 'over_budget') return { seat: key, serving: [], why: '@' + seat.handle + ' is ' + seat.state.replace('_', ' ') + ', so it starts nothing.', held: true }
    if (seat.state === 'retired') return { seat: key, serving: [], why: '@' + seat.handle + ' is retired, so it starts nothing.' }
    return { seat: key, serving: [], why: '@' + seat.handle + ' (' + seat.state + ') has not claimed it.' }
  }
  const serving = seats.filter((seat) => seat.queues.some((queue) => within(queue, message.channel)))
  if (!serving.length) return null
  const handles = serving.map((seat) => '@' + seat.handle).join(', ')
  const reading = serving.filter((seat) => canRead(seat.can, message.channel))
  if (!reading.length) return { seat: null, serving: serving.map((seat) => seat.key), why: 'It is in ' + message.channel + ', the queue of ' + handles + ', but none of them can read it.' }
  return { seat: null, serving: serving.map((seat) => seat.key), why: 'It is in ' + message.channel + ', the queue of ' + handles + ' (' + serving.map((seat) => seat.state).join(', ') + '), and none of them has claimed it.' }
}

/** The operator's notice for a stall: the task, how long it has waited, and why it may be stuck. */
export function stallText(message: TaskMessage, stall: Stall, since: number, now: number): string {
  const whose = stall.seat ? ' for @' + stall.seat : ''
  return 'Task #' + message.id + ' in ' + message.channel + ' ("' + firstLine(message.text, 80) + '") has been ready' + whose + ' since ' + utc(since) + ' (' + age(now - since) + ') and nobody has claimed it. ' + stall.why
}

/** A duration the way the brief says it: 45m, 3h 5m, 6d 2h. */
export function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return minutes + 'm'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '')
  return Math.floor(hours / 24) + 'd' + (hours % 24 ? ' ' + (hours % 24) + 'h' : '')
}

/** A completed hire proposal (new:org/seats/<key>) is the hire: "Wren (@writer)", from its seat block. */
export function hireOf(message: Pick<TaskMessage, 'labels' | 'blocks'>): { key: string; name: string; handle: string } | null {
  const proposal = proposalOf(message)
  if (!proposal?.startsWith('new:org/seats/')) return null
  const key = proposal.slice('new:org/seats/'.length)
  const data = message.blocks?.find((block) => block.schema === 'seat')?.data ?? {}
  return { key, name: typeof data.name === 'string' ? data.name : key, handle: typeof data.handle === 'string' ? data.handle : key }
}

// -- the stall clock: one row per ready task nobody has claimed ---------------------------------------

/** SqlStorage, or node:sqlite behind the same shape (scripts/watch-check.ts). */
export type Sql = { exec(query: string, ...bindings: any[]): { toArray(): any[]; rowsWritten: number } }
type Row = { task: string; since: number; assignee: string | null; channel: string; raised: number }

/** raised: 0 not yet looked at, 1 raised, 2 looked at and not a stall (a proposal, a person's task). */
export const READY_DDL = 'create table if not exists ready (task text primary key, since integer not null, assignee text, channel text not null, raised integer not null default 0)'

/**
 * A task event as it left the task (a delivered event's view is the task as of that event): ready
 * and unclaimed starts its clock, unless it's already running for the same assignee; anything else
 * stops it. So each spell of waiting is its own, and is raised at most once.
 */
export function track(sql: Sql, message: TaskMessage, at: number): void {
  if (message.re) return
  if (!unclaimed(message)) {
    sql.exec('delete from ready where task = ?', message.id)
    return
  }
  const row = (sql.exec('select * from ready where task = ?', message.id).toArray() as Row[])[0]
  if (row && row.assignee === (message.task.for ?? null)) return
  sql.exec('insert or replace into ready (task, since, assignee, channel, raised) values (?, ?, ?, ?, 0)', message.id, at, message.task.for ?? null, message.channel)
}

/**
 * The board's ready tasks now (GET /tasks?state=ready): each one not on the clock yet starts at
 * since(it) (a task made ready before the watchdog watched, or by the app itself, whose events the
 * watchdog's wake doesn't bring). With the whole list, a row whose task is no longer ready and
 * unclaimed stops.
 */
export function reconcileReady(sql: Sql, ready: TaskMessage[], whole: boolean, since: Map<string, number>): void {
  const open = new Map(ready.filter(unclaimed).map((message) => [message.id, message]))
  for (const message of open.values()) {
    const row = (sql.exec('select * from ready where task = ?', message.id).toArray() as Row[])[0]
    if (row && row.assignee === (message.task.for ?? null)) continue
    const made = Date.parse(message.createdAt ?? '')
    sql.exec('insert or replace into ready (task, since, assignee, channel, raised) values (?, ?, ?, ?, 0)', message.id, since.get(message.id) ?? (Number.isFinite(made) ? made : Date.now()), message.task.for ?? null, message.channel)
  }
  if (!whole) return
  for (const row of (sql.exec('select task from ready').toArray() as Row[])) if (!open.has(row.task)) sql.exec('delete from ready where task = ?', row.task)
}

/** The tasks a sweep has to place on the clock (not there, or there for someone else). */
export const untracked = (sql: Sql, ready: TaskMessage[]) =>
  ready.filter(unclaimed).filter((message) => {
    const row = (sql.exec('select assignee from ready where task = ?', message.id).toArray() as Row[])[0]
    return !row || row.assignee !== (message.task.for ?? null)
  })

/** Rows not yet looked at whose time is up. */
export const dueRows = (sql: Sql, now: number, limit: number) => (sql.exec('select * from ready where raised = 0 and since <= ? order by since', now - limit).toArray() as Row[])

/** When the next row's time is up, or null. */
export function nextDue(sql: Sql, limit: number): number | null {
  const row = (sql.exec('select min(since) as since from ready where raised = 0').toArray() as { since: number | null }[])[0]
  return row?.since === null || row?.since === undefined ? null : row.since + limit
}

/** raised: 1, raised to the operator; 2, no seat's stall; 3, held for the principal (Stall.held), looked at again each sweep. */
export const mark = (sql: Sql, task: string, raised: 1 | 2 | 3) => sql.exec('update ready set raised = ? where task = ?', raised, task)

/** A sweep looks again at what it found held: the seat may run again since (a budget raised, a pause lifted), and still not claim it. */
export const reopenHeld = (sql: Sql) => sql.exec('update ready set raised = 0 where raised = 3')

/** When each ready task started waiting, if the clock has it. */
export const sinceOf = (sql: Sql) => new Map((sql.exec('select task, since from ready').toArray() as Row[]).map((row) => [row.task, row.since]))

// -- the brief's Waiting ----------------------------------------------------------------------------

/**
 * Open tasks older than an hour (ready and unclaimed, held, or waiting on needs), oldest first, with
 * their age, who they're for, and why they wait. A claimed task isn't waiting: someone has it.
 * names: actor → handle (people's and seats'); open: every open task, so a need's state is known;
 * needState: the state of a need that isn't open (completed, canceled, failed), when known.
 */
export function waitingLines(input: { open: TaskMessage[]; seats: SeatView[]; names: Map<string, string>; since: Map<string, number>; needState: Map<string, string>; now: number; older: number }): string[] {
  const { open, seats, names, since, needState, now, older } = input
  const byId = new Map(open.map((message) => [message.id, message]))
  const who = (actor: string | null) => (actor ? '@' + (names.get(actor) ?? seats.find((seat) => seat.key === seatOfActor(actor))?.handle ?? seatOfActor(actor) ?? actor) : 'anyone')
  const rows = open
    .filter((message) => message.task.state !== 'claimed' && !(message.task.state === 'ready' && message.task.claim))
    .map((message) => ({ message, made: Date.parse(message.createdAt ?? '') }))
    .filter(({ made }) => Number.isFinite(made) && now - made >= older)
    .sort((a, b) => a.made - b.made || Number(a.message.id) - Number(b.message.id))
  const lines = rows.slice(0, WAITING_MAX).map(({ message, made }) => {
    const task = message.task
    let why: string
    if (task.state === 'blocked') why = 'blocked for the principal' + (task.blocked?.kind ? ' (' + task.blocked.kind + ')' : '') + (task.blocked?.reason ? ': ' + firstLine(task.blocked.reason, 100) : '')
    else if (task.state === 'waiting') {
      const needs = (task.needs ?? []).filter((need) => byId.has(need) || (needState.get(need) ?? 'completed') !== 'completed')
      why = needs.length ? 'needs ' + needs.map((need) => '#' + need + ' (' + (byId.get(need)?.task.state ?? needState.get(need) ?? 'unknown') + ')').join(', ') : 'waiting'
    } else if (proposalOf(message)) why = 'a proposal for the principal to apply'
    else {
      const stall = stallOf(message, seats)
      const start = since.get(message.id)
      why = 'unclaimed' + (start !== undefined ? ' since ' + utc(start) : '') + (stall ? '. ' + stall.why : task.for && !seatOfActor(task.for) ? '' : '; no seat serves ' + message.channel)
    }
    return '- #' + message.id + ' in ' + message.channel + ', ' + age(now - made) + ' old, for ' + who(task.for) + ': ' + why + ' ("' + firstLine(message.text, 60) + '")'
  })
  if (rows.length > WAITING_MAX) lines.push('- …and ' + (rows.length - WAITING_MAX) + ' more.')
  return lines
}
