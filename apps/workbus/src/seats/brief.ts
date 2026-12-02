// The daily brief's text (design/workbus.md §5.8), from what the watchdog kept (watch.ts) and what
// it read: pure, so scripts/watch-check.ts checks it in node.
import { age } from './stalls.ts'
import { untitledWords, type Untitled } from '../requests/ask.ts'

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
  untitled?: Untitled | null
  /** Its tasks done in the window: who did each, what it used (web, sandbox, code), and the approvals the principal answered for it. */
  /** deleted: the task's message was deleted (a clean-up's moderation), so what it was isn't quoted. */
  done: { task: string; seat: string | null; what?: string | null; deleted?: boolean; uses: string[]; approvals: { task: string; decision: string }[] }[]
  /** Its tasks held for the principal now, and those still open (waiting, ready, claimed). */
  held: string[]
  open: string[]
  /** Its runs, all told, by seat. */
  bySeat: { seat: string; runs: number; cost: number }[]
  /** What apps did for it in the window: their posts stamped with it, and their AI spent in its seats' calls. */
  apps?: { app: string; posts: number; cost: number; calls: number }[]
}

/**
 * What an app did in the brief's window: its releases applied or declined (the version, and who
 * answered), its posts (and those stamped with a request), and its AI: the window's, and the month's
 * with its budget (its AppHost's status, as Ops reads it). ai is null when it couldn't be read.
 */
export type AppBrief = {
  name: string
  releases: { version: string; result: string; by: string | null }[]
  /** null when they couldn't be read. */
  posts: number | null
  /** Its posts in the window stamped with a request (org.request), by request. */
  forRequests: { request: string; posts: number }[]
  ai: { cost: number; calls: number; month: number; budget: number | null } | null
}

const DAY_MS = 24 * 60 * 60 * 1000
const MENTION = /@\[([^\]\s]{1,256})\]/g
const SEAT_PREFIX = 'worker:workbus-app+'

/** The brief's window: the 24 hours to until (since included, until not). */
export const windowOf = (until: number) => ({ since: until - DAY_MS, until })

/** Dollars to a hundredth of a cent; a cost too small to show so (an app's one short AI call) is "<$0.0001", not "$0.0000". */
const usd = (cost: number) => (cost > 0 && cost < 0.00005 ? '<$0.0001' : '$' + cost.toFixed(4))

/**
 * What a done task was, in words: a proposal by what it changed ("the proposal to change apps/standup,
 * applied", "the proposal of the new doc org/seats/writer, applied"), by its label or, for a quote of
 * its first line, by the words the board writes for one; anything else by its first line, quoted and
 * cut (the brief takes its mentions out: plainOf). Null when there's nothing to say.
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
  // A proposal known only by its first line (the board's words: ledger/docs.ts).
  const created = /^Proposed new doc \[\[([^\]]+)\]\]/.exec(text.trim())
  if (created) return 'the proposal of the new doc ' + created[1] + ', applied'
  const changed = /^Proposed change to \[\[([^\]]+)\]\]/.exec(text.trim())
  if (changed) return 'the proposal to change ' + changed[1] + ', applied'
  const first = (text.split('\n').find((line) => line.trim()) ?? '').replace(/^#+\s*/, '').trim()
  if (!first) return null
  return '"' + (first.length > 80 ? first.slice(0, 79) + '…' : first) + '"'
}

/**
 * A quote with no mention markup, so quoting notifies no one: a seat's mention is its key ("op"), a
 * person's their handle (or "a person"), another Worker's its ID, and a written @handle the handle.
 */
export const plainOf = (names: Map<string, string>) => (text: string) =>
  text
    .replace(MENTION, (_all, id: string) => (id.startsWith(SEAT_PREFIX) ? id.slice(SEAT_PREFIX.length) : id.startsWith('worker:') ? id : (names.get(id) ?? 'a person')))
    .replace(/(^|[^\w.@])@([a-z][a-z0-9-]*)/gi, '$1$2')

/** A fact's text with each quote in it ("…") plain: '#12 ("@[worker:workbus-app+op] Write it")' → '#12 ("op Write it")'. */
const unquote = (text: string, plain: (text: string) => string) => text.replace(/\("([^"]*)"\)/g, (_all, quote: string) => '("' + plain(quote) + '")')

/** A task the request got done: '#1967, "Check the date libraries", by datecheck, with sandbox (you approved #1990)'. */
function doneText(done: RequestBrief['done'][number], plain: (text: string) => string): string {
  const approvals = done.approvals.map((one) => (one.decision === 'approved' || one.decision === 'declined' ? 'you ' + one.decision : 'you answered') + ' #' + one.task)
  const what = done.deleted || !done.what ? null : plain(done.what)
  return '#' + done.task + (done.deleted ? ' (deleted)' : '') + (what ? ', ' + what + (done.seat ? ',' : '') : '') + (done.seat ? ' by ' + done.seat : '') + (done.uses.length ? ', with ' + done.uses.join(' and ') : '') + (approvals.length ? ' (' + approvals.join(', ') + ')' : '')
}

/** One request: a link to its page, who asked and where, what it got done, what waits, and what it cost. */
function requestText(request: RequestBrief, applied: Fact[], plain: (text: string) => string): string {
  const runs = request.bySeat.reduce((sum, seat) => sum + seat.runs, 0)
  const apps = request.apps ?? []
  const calls = apps.reduce((sum, app) => sum + app.calls, 0)
  const cost = request.bySeat.reduce((sum, seat) => sum + seat.cost, 0) + apps.reduce((sum, app) => sum + app.cost, 0)
  const posted = apps.filter((app) => app.posts > 0)
  // Its spend, all told: the seats' runs, then each app's AI spent in its seats' calls.
  const spent = [
    ...[...request.bySeat].sort((a, b) => b.cost - a.cost).map((seat) => seat.seat + ' ' + usd(seat.cost) + ' (' + seat.runs + ')'),
    ...apps.filter((app) => app.calls > 0).map((app) => app.app + "'s AI " + usd(app.cost) + ' (' + app.calls + (app.calls === 1 ? ' call' : ' calls') + ')'),
  ]
  const over = [...(runs ? [runs + (runs === 1 ? ' run' : ' runs')] : []), ...(calls ? [calls + (calls === 1 ? ' AI call' : ' AI calls')] : [])].join(' and ')
  // A message with no first line says why: a clean-up deleted it, or it's only attachments.
  const words = untitledWords(request.untitled)
  const untitled = words[0].toUpperCase() + words.slice(1)
  const asked = (request.title ? '"' + request.title + '"' : untitled) + (request.asker ? ', asked by @[' + request.asker + ']' : '') + (request.channel ? ' in ' + request.channel : '') + '.'
  return [
    '### [Request #' + request.id + '](/requests/' + request.id + ')',
    '',
    asked,
    '',
    ...applied.map((fact) => '- ' + unquote(fact.text, plain) + '.'),
    ...(request.done.length ? ['- Done: ' + request.done.map((one) => doneText(one, plain)).join('; ') + '.'] : []),
    ...(request.held.length ? ['- Held for you: ' + request.held.map((id) => '#' + id).join(', ') + '.'] : []),
    ...(request.open.length ? ['- Still open: ' + request.open.map((id) => '#' + id).join(', ') + '.'] : []),
    ...(posted.length ? ['- Apps posted for it: ' + posted.map((app) => app.app + ' ' + app.posts).join(', ') + '.'] : []),
    ...(runs || calls ? ['- Spent ' + usd(cost) + ' over ' + over + ': ' + spent.join(', ') + '.'] : []),
  ].join('\n')
}

/**
 * The brief. names: actor → handle. A person's mention the brief only quotes (in a task's text) is
 * written as their handle, so the brief notifies no one by accident; who asked for a request is
 * mentioned, so the brief reaches them when it reports their work.
 */
/** Each value and how many times it came, most first (then by value). */
export function countBy(values: readonly string[]): [string, number][] {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

/** What apps did for each request: each app's posts stamped with it, and its AI spent in that request's calls. */
export function appWorkByRequest(apps: readonly { brief: AppBrief; ai: { request: string; cost: number; calls: number }[] }[]): Map<string, NonNullable<RequestBrief['apps']>> {
  const out = new Map<string, NonNullable<RequestBrief['apps']>>()
  const row = (request: string, app: string) => {
    const rows = out.get(request) ?? []
    out.set(request, rows)
    let one = rows.find((r) => r.app === app)
    if (!one) rows.push((one = { app, posts: 0, cost: 0, calls: 0 }))
    return one
  }
  for (const { brief, ai } of apps) {
    for (const { request, posts } of brief.forRequests) row(request, brief.name).posts += posts
    for (const { request, cost, calls } of ai) Object.assign(row(request, brief.name), { cost: row(request, brief.name).cost + cost, calls: row(request, brief.name).calls + calls })
  }
  return out
}

/** One app's row: its releases, its posts (with the requests they served), and its AI. */
function appRow(app: AppBrief): string {
  const releases = app.releases.map((one) => one.version + ' ' + one.result + (one.by ? ' by @[' + one.by + ']' : '')).join(', ') || 'none'
  const posts = app.posts === null ? "couldn't be read" : app.posts + (app.forRequests.length ? ' (' + app.forRequests.map((one) => one.posts + ' for [#' + one.request + '](/requests/' + one.request + ')').join(', ') + ')' : '')
  const ai = app.ai ? usd(app.ai.cost) + ' (' + app.ai.calls + ')' : "couldn't be read"
  return '| ' + app.name + ' | ' + releases + ' | ' + posts + ' | ' + ai + ' | ' + (app.ai ? usd(app.ai.month) : '–') + ' | ' + (app.ai?.budget == null ? 'none' : '$' + app.ai.budget) + ' |'
}

export function briefText(input: { date: string; until: number; facts: Fact[]; raised: { kind: string; thread: string; text: string }[]; seats: BriefSeat[]; held: string[]; waiting: string[] | null; older: number; requests?: RequestBrief[]; names?: Map<string, string>; apps?: AppBrief[] | null }): string {
  const { date, until, raised, seats, held, waiting, older } = input
  const requests = input.requests ?? []
  const names = input.names ?? new Map<string, string>()
  // What the brief quotes (a task's first line) mentions no one: seats by key, people by handle.
  const plain = plainOf(names)
  const { since } = windowOf(until)
  const facts = input.facts.filter((fact) => fact.at >= since && fact.at < until)
  const listed = new Set(requests.map((request) => request.id))
  const forRequest = (fact: Fact) => !!fact.request && listed.has(fact.request)
  const of = (kind: string) => facts.filter((fact) => fact.kind === kind)
  const list = (rows: Fact[], empty: string) => (rows.length ? rows.map((row) => '- ' + unquote(row.text, plain) + (row.seat ? ' (' + row.seat + ')' : '')).join('\n') : empty)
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
    ...(requests.length ? ['## Requests', '', requests.map((request) => requestText(request, applied.filter((fact) => fact.request === request.id), plain)).join('\n\n'), ''] : []),
    '## Done',
    '',
    ...(otherApplied.length ? [otherApplied.map((row) => '- ' + unquote(row.text, plain) + '.').join('\n'), ''] : []),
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
    // What the apps did: releases (version, who answered), posts (and the requests they served), AI (calls in parentheses).
    '## Apps',
    '',
    ...(input.apps === null ? ["The apps couldn't be read."] : !input.apps?.length ? ['No apps.'] : ['| App | Releases | Posts | AI, 24h | AI this month | Budget |', '| --- | --- | --- | --- | --- | --- |', ...input.apps.map(appRow)]),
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
  return lines.join('\n').replace(MENTION, (all, id: string) => (id.startsWith('worker:') || askers.has(id) ? all : (names.get(id) ?? 'a person')))
}
