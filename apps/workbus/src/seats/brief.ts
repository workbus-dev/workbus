// The daily brief's text (design/workbus.md §5.8), from what the watchdog kept (watch.ts) and what
// it read: pure, so scripts/watch-check.ts checks it in node.
import { age } from './stalls.ts'

/**
 * What the watchdog keeps for the brief: tasks done (completed) and failed, hires applied (applied),
 * seats hired and let go, claims run out, syncs failed. request: the principal's request the task
 * was for (org.request), when it carries one.
 */
export type Fact = { cursor: string; kind: string; at: number; task: string | null; seat: string | null; text: string; request?: string | null }
export type BriefSeat = { key: string; state: string; runs: number; day: number; month: number; budget: number | null }

/** A request the day's work was for (org.request), as the watchdog read it when it wrote the brief (watch.ts). */
export type RequestBrief = {
  id: string
  /** Who asked, and where: null when its message can't be read. */
  asker: string | null
  channel: string | null
  /** Its message's first line. */
  title: string
  /** Why its message has no first line to show: deleted (a clean-up's moderation), or nothing but attachments. */
  untitled?: 'deleted' | 'attachments' | 'empty' | null
  /** Its tasks done in the window: who did each, what it used (web, sandbox, code), and the approvals the principal answered for it. */
  done: { task: string; seat: string | null; what?: string | null; uses: string[]; approvals: { task: string; decision: string }[] }[]
  /** Its tasks held for the principal now, and those still open (waiting, ready, claimed). */
  held: string[]
  open: string[]
  /** Its runs, all told, by seat. */
  bySeat: { seat: string; runs: number; cost: number }[]
}

const DAY_MS = 24 * 60 * 60 * 1000
const MENTION = /@\[([^\]\s]{1,256})\]/g

/** The brief's window: the 24 hours to until (since included, until not). */
export const windowOf = (until: number) => ({ since: until - DAY_MS, until })

const usd = (cost: number) => '$' + cost.toFixed(4)

/**
 * What a done task was, in words: a proposal by what it changed ("the proposal to change apps/standup,
 * applied", "the proposal of the new doc org/seats/writer, applied"), anything else by its first line,
 * quoted and cut. Null when there's nothing to say.
 */
export function doneWhat(message: { text?: string | null; labels?: Record<string, string> | null } | null | undefined): string | null {
  if (!message) return null
  const text = String(message.text ?? '')
  const proposal = message.labels?.['board.doc.proposal']
  if (proposal) {
    if (proposal.startsWith('new:')) return 'the proposal of the new doc ' + proposal.slice(4) + ', applied'
    const path = /\[\[([^\]]+)\]\]/.exec(text)?.[1]
    return 'the proposal to change ' + (path ?? 'doc #' + proposal) + ', applied'
  }
  const first = (text.split('\n').find((line) => line.trim()) ?? '').replace(/^#+\s*/, '').trim()
  if (!first) return null
  return '"' + (first.length > 80 ? first.slice(0, 79) + '…' : first) + '"'
}

/** A task the request got done: '#1967, "Check the date libraries", by datecheck, with sandbox (you approved #1990)'. */
function doneText(done: RequestBrief['done'][number]): string {
  const approvals = done.approvals.map((one) => (one.decision === 'approved' || one.decision === 'declined' ? 'you ' + one.decision : 'you answered') + ' #' + one.task)
  return '#' + done.task + (done.what ? ', ' + done.what + (done.seat ? ',' : '') : '') + (done.seat ? ' by ' + done.seat : '') + (done.uses.length ? ', with ' + done.uses.join(' and ') : '') + (approvals.length ? ' (' + approvals.join(', ') + ')' : '')
}

/** One request: a link to its page, who asked and where, what it got done, what waits, and what it cost. */
function requestText(request: RequestBrief, applied: Fact[]): string {
  const runs = request.bySeat.reduce((sum, seat) => sum + seat.runs, 0)
  const cost = request.bySeat.reduce((sum, seat) => sum + seat.cost, 0)
  // A message with no first line says why: a clean-up deleted it, or it's only attachments.
  const untitled = request.untitled === 'deleted' ? 'Its message was deleted' : request.untitled === 'attachments' ? 'Its message is only attachments' : 'Its message has no text'
  const asked = (request.title ? '"' + request.title + '"' : untitled) + (request.asker ? ', asked by @[' + request.asker + ']' : '') + (request.channel ? ' in ' + request.channel : '') + '.'
  return [
    '### [Request #' + request.id + '](/requests/' + request.id + ')',
    '',
    asked,
    '',
    ...applied.map((fact) => '- ' + fact.text + '.'),
    ...(request.done.length ? ['- Done: ' + request.done.map(doneText).join('; ') + '.'] : []),
    ...(request.held.length ? ['- Held for you: ' + request.held.map((id) => '#' + id).join(', ') + '.'] : []),
    ...(request.open.length ? ['- Still open: ' + request.open.map((id) => '#' + id).join(', ') + '.'] : []),
    ...(runs ? ['- Spent ' + usd(cost) + ' over ' + runs + (runs === 1 ? ' run' : ' runs') + ': ' + [...request.bySeat].sort((a, b) => b.cost - a.cost).map((seat) => seat.seat + ' ' + usd(seat.cost) + ' (' + seat.runs + ')').join(', ') + '.'] : []),
  ].join('\n')
}

/**
 * The brief. names: actor → handle. A person's mention the brief only quotes (in a task's text) is
 * written as their handle, so the brief notifies no one by accident; who asked for a request is
 * mentioned, so the brief reaches them when it reports their work.
 */
export function briefText(input: { date: string; until: number; facts: Fact[]; raised: { kind: string; thread: string; text: string }[]; seats: BriefSeat[]; held: string[]; waiting: string[] | null; older: number; requests?: RequestBrief[]; names?: Map<string, string> }): string {
  const { date, until, raised, seats, held, waiting, older } = input
  const requests = input.requests ?? []
  const { since } = windowOf(until)
  const facts = input.facts.filter((fact) => fact.at >= since && fact.at < until)
  const listed = new Set(requests.map((request) => request.id))
  const forRequest = (fact: Fact) => !!fact.request && listed.has(fact.request)
  const of = (kind: string) => facts.filter((fact) => fact.kind === kind)
  const list = (rows: Fact[], empty: string) => (rows.length ? rows.map((row) => '- ' + row.text + (row.seat ? ' (' + row.seat + ')' : '')).join('\n') : empty)
  const completed = of('completed')
  const otherDone = completed.filter((fact) => !forRequest(fact))
  // A hire proposal applied is the hire: said as one, not as a task done; under its request when it has one.
  const applied = of('applied')
  const otherApplied = applied.filter((fact) => !forRequest(fact))
  const done =
    otherDone.length ? (otherDone.length === completed.length ? '' : 'Besides the requests above, ') + otherDone.length + (otherDone.length === 1 ? ' task' : ' tasks') + ' completed:\n\n' + list(otherDone, '')
    : completed.length ? 'Everything done was for the requests above.'
    : 'No tasks completed.'
  const lines = [
    '# Brief, ' + date,
    '',
    'The 24 hours to ' + new Date(until).toISOString().slice(0, 16).replace('T', ' ') + ' UTC.',
    '',
    ...(requests.length ? ['## Requests', '', requests.map((request) => requestText(request, applied.filter((fact) => fact.request === request.id))).join('\n\n'), ''] : []),
    '## Done',
    '',
    ...(otherApplied.length ? [otherApplied.map((row) => '- ' + row.text + '.').join('\n'), ''] : []),
    done,
    '',
    '## Failed',
    '',
    list(of('failed'), 'No tasks failed.'),
    '',
    '## Seats',
    '',
    // A let-go fact names the seat ("Wren (@writer)"); one kept before it did has its doc's path.
    'Hired: ' + (of('hired').map((row) => row.text).join(', ') || 'none') + '. Let go: ' + (of('let_go').map((row) => (row.text.startsWith('org/seats/') ? row.seat : row.text)).join(', ') || 'none') + '.',
    '',
    '| Seat | State | Runs | Spend, 24h | This month | Budget |',
    '| --- | --- | --- | --- | --- | --- |',
    ...seats.map((seat) => '| ' + seat.key + ' | ' + seat.state + ' | ' + seat.runs + ' | $' + seat.day.toFixed(4) + ' | $' + seat.month.toFixed(4) + ' | ' + (seat.budget === null ? 'none' : '$' + seat.budget) + ' |'),
    '',
    '## Held for you',
    '',
    held.length ? held.map((one) => '- ' + one).join('\n') : 'Nothing.',
    '',
    '## Waiting',
    '',
    waiting === null ? "The open tasks couldn't be read." : waiting.length ? 'Open tasks older than ' + age(older) + ', oldest first:\n\n' + waiting.join('\n') : 'Nothing has waited more than ' + age(older) + '.',
    '',
    '## Raised by the watchdog',
    '',
    raised.length ? raised.map((one) => '- ' + one.kind + ', #' + one.thread + ': ' + one.text).join('\n') : 'Nothing.',
    '',
  ]
  const askers = new Set(requests.flatMap((request) => (request.asker ? [request.asker] : [])))
  const names = input.names ?? new Map<string, string>()
  return lines.join('\n').replace(MENTION, (all, id: string) => (id.startsWith('worker:') || askers.has(id) ? all : (names.get(id) ?? 'a person')))
}
