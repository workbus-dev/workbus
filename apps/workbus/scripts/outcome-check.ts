// Outcomes (src/outcomes/), in node: which board events make which outcomes, time to done, the join
// to runs (cost up to the outcome), the row outcomes_v1 takes (checked against its schema file), and
// the Watch's store (node:sqlite for its SQLite): kept once, settled, sent, a failed send kept.
//   node scripts/outcome-check.ts
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { appNamesOf, outcomeOf, settle, toRow, type BoardEvent, type RunLike } from '../src/outcomes/outcome.ts'
import { Outcomes, daysOf, type OutcomeStream } from '../src/outcomes/store.ts'
import type { Sql } from '../src/telemetry/totals.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))))
}
const sqlite = (): Sql => {
  const db = new DatabaseSync(':memory:')
  return { exec: (query, ...bindings) => {
    const statement = db.prepare(query)
    const rows = /^\s*(SELECT|WITH)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), [])
    return { toArray: () => rows as Record<string, unknown>[] }
  } }
}

const ADA = 'worker:workbus-app+ada'
const OP = 'worker:workbus-app+op'
const JARED = 'access:user:jared'
const APP = 'worker:workbus-app'
const T0 = '2026-12-02T10:00:00.000Z'
let cursor = 100
const task = (over: Record<string, any> = {}) => ({ id: '50', re: null, channel: 'eng', text: 'Fix the parser', by: { actor: OP }, createdAt: T0, labels: { 'org.request': '40' }, task: { state: 'completed', for: ADA, claim: { actor: ADA }, result: 'done' }, ...over })
const ev = (type: string, message: any, by: string | null, payload: Record<string, unknown> = {}, at = '2026-12-02T10:30:00.000Z'): BoardEvent =>
  ({ cursor: String(cursor++), type, createdAt: at, payload: { id: message?.id, ...(by ? { by: { actor: by } } : {}), ...payload }, message, ...(by ? { actor: { id: by } } : {}) })

// -- which events make which outcomes -----------------------------------------------------------------
const done = outcomeOf(ev('task.completed', task(), ADA))
check(done?.kind === 'task' && done.result === 'completed' && done.seat === 'ada' && done.task === '50' && done.request === '40' && done.made === T0, 'a seat completing a task: a task completed, the seat\'s, with its request and when it was made', done)
const failed = outcomeOf(ev('task.failed', task({ task: { state: 'failed', for: ADA, claim: { actor: ADA } } }), ADA, { reason: 'no tests' }))
check(failed?.result === 'failed' && failed.seat === 'ada', 'a task failed', failed?.result)
check(outcomeOf(ev('task.reopened', task({ task: { state: 'ready', for: ADA, claim: null } }), JARED))?.result === 'reopened', 'a task reopened (the worker it was for)')
const canceled = outcomeOf(ev('task.canceled', task({ task: { state: 'canceled', for: ADA } }), JARED, { reason: 'not needed' }))
check(canceled?.result === 'canceled' && canceled.seat === 'ada' && canceled.actor === JARED, 'a task canceled by the principal: the seat\'s, done by the principal', canceled)
const personTask = outcomeOf(ev('task.completed', task({ by: { actor: JARED }, task: { state: 'completed', for: null, claim: { actor: JARED } } }), JARED))
check(personTask?.kind === 'task' && personTask.seat === null, "a person's own task: an outcome with no seat")
check(['task.claimed', 'task.created', 'task.ready', 'task.blocked', 'task.renewed', 'task.expired', 'message.posted', 'labels.changed'].every((type) => outcomeOf(ev(type, task(), ADA)) === null), 'claims, creates, holds, renewals, posts, labels: none')

const hire = (state: string) => task({ id: '60', channel: 'org/seats', text: 'Hire a writer', by: { actor: OP }, labels: { 'board.doc.proposal': 'new:org/seats/writer' }, task: { state, for: null, claim: null } })
const applied = outcomeOf(ev('task.completed', hire('completed'), JARED))
check(applied?.kind === 'proposal' && applied.result === 'applied' && applied.seat === 'op' && applied.subject === 'org/seats/writer' && applied.actor === JARED, 'a hire applied: a proposal applied, its proposer\'s, the principal its actor', applied)
check(outcomeOf(ev('task.canceled', hire('canceled'), JARED, { reason: 'not now' }))?.result === 'declined', 'a proposal a person cancels: declined')
check(outcomeOf(ev('task.canceled', hire('canceled'), OP, { reason: 'Withdrawn: no work' }))?.result === 'withdrawn', 'a proposal its seat cancels: withdrawn')
const change = outcomeOf(ev('task.completed', task({ id: '61', labels: { 'board.doc.proposal': '77' }, by: { actor: ADA } }), JARED))
check(change?.kind === 'proposal' && change.subject === '77' && change.seat === 'ada', 'a change to a doc applied: its doc as subject', change?.subject)

const card = (result: string) => task({ id: '70', channel: 'dm/app-tally', text: 'Release v3 of Tally (apps/tally, abc): notes', by: { actor: 'worker:workbus-app+app-tally' }, labels: {}, task: { state: 'completed', for: null, claim: null, result, answer: { decision: result.startsWith('Applied') ? 'approved' : 'declined', by: JARED } } })
const rel = outcomeOf(ev('task.completed', card('Applied by the principal: v3 of tally is live.'), 'worker:workbus-app+app-tally'))
check(rel?.kind === 'release' && rel.result === 'applied' && rel.app === 'tally' && rel.subject === 'v3' && rel.actor === JARED && rel.seat === null, 'a release applied: the app, its version, and who answered', rel)
check(outcomeOf(ev('task.completed', card('Declined by the principal: v3 of tally isn\'t released.'), 'worker:workbus-app+app-tally'))?.result === 'declined', 'a release declined')
// Read as the app's profile (the Watch's appCards: dm/app-<name> is private to the owners and the profile), the
// card's completion is the profile's; the release is the person's who answered, at the completion's cursor.
const asProfile = ev('task.completed', card('Applied by the principal: v2 of tally is live.'), 'worker:workbus-app+app-tally')
const read = outcomeOf(asProfile)
check(read?.id === asProfile.cursor && read.actor === JARED && read.made === T0 && read.at === asProfile.createdAt, 'a release read as the profile: its id the event\'s cursor, its actor who answered, made and done', read)
check(outcomeOf(ev('task.blocked', card(''), 'worker:workbus-app+app-tally', { kind: 'release' })) === null && outcomeOf(ev('task.unblocked', card(''), JARED, { decision: 'approved' })) === null, 'the card held or answered, before the AppHost completes it: none')
const apps = appNamesOf([{ doc: { path: 'apps/tally' } }, { doc: { path: 'apps/standup' } }, { doc: { path: 'apps/standup' } }, { doc: { path: 'apps/tally/notes' } }, { doc: { path: 'apps/gone' }, deleted: true }, { doc: null }, { doc: { path: 'docs/apps' } }])
check(apps.join() === 'standup,tally', "the apps whose cards are read: apps/<name>'s spec docs, once each, not deleted", apps)
check(outcomeOf(ev('task.completed', task({ id: '71', channel: 'dm/app-tally', text: 'Lets the app tally read eng/', by: { actor: 'worker:workbus-app+app-tally' } }), JARED)) === null, "an app's capability card: none")

const review = (state: string) => task({ id: '80', text: 'Review #50, which @ada finished: Fix the parser', by: { actor: APP }, task: { state, for: 'worker:workbus-app+advisor', claim: { actor: 'worker:workbus-app+advisor' } } })
const passed = outcomeOf(ev('task.completed', review('completed'), 'worker:workbus-app+advisor'))
check(passed?.kind === 'review' && passed.result === 'passed' && passed.subject === '50' && passed.seat === null, 'a review completed: passed, of #50 (its worker read when it settles)', passed)
check(outcomeOf(ev('task.unblocked', review('ready'), JARED, { decision: 'declined', note: 'redo' }))?.result === 'sent_back', "the principal's review declined: sent back")
check(outcomeOf(ev('task.failed', review('failed'), 'worker:workbus-app+advisor'))?.result === 'sent_back', 'a review its reviewer fails: sent back')
check(outcomeOf(ev('task.unblocked', review('ready'), JARED, { decision: 'approved' })) === null, 'a review approved from its hold: not yet an outcome (its completion is)')

const said = { id: '90', re: '50', channel: 'eng', text: 'Done: fixed it', by: { actor: ADA }, createdAt: T0, labels: {} }
const thumbs = outcomeOf(ev('reaction.added', said, JARED, { emoji: '👍' }))
check(thumbs?.kind === 'reaction' && thumbs.result === 'reacted' && thumbs.emoji === '👍' && thumbs.seat === 'ada' && thumbs.thread === '50' && thumbs.task === '90', "the principal's 👍 on Ada's reply: a reaction, Ada's, with the emoji", thumbs)
check(outcomeOf(ev('reaction.removed', said, JARED, { emoji: '🎉' }))?.result === 'unreacted', 'a reaction taken back: unreacted')
check(outcomeOf(ev('reaction.added', said, OP, { emoji: '👍' })) === null, "a seat's reaction: none")
check(outcomeOf(ev('reaction.added', { ...said, by: { actor: JARED } }, JARED, { emoji: '👍' })) === null, "a reaction on a person's message: none")
check(outcomeOf(ev('reaction.added', { ...said, by: { actor: 'worker:workbus-app+app-tally' } }, JARED, { emoji: '👍' })) === null, "a reaction on an app's message: none (an app isn't a seat)")

check(outcomeOf(ev('task.completed', task(), APP)) === null, "the app's own write: none (its wake never brings it; the backfill skips it too)")
check(outcomeOf(ev('task.canceled', task(), JARED, { moderation: true })) === null, 'moderation: none')
check(outcomeOf(ev('task.completed', task({ deleted: true }), ADA)) === null, 'a deleted message: none')
check(outcomeOf(ev('task.completed', task({ channel: 'dm/ada', text: 'Ada asks to run sandbox_exec in #50', by: { actor: ADA } }), JARED)) === null, "a seat's approval: none")
check(outcomeOf(ev('task.completed', task({ channel: 'dm/ada', text: 'Ada is at 80% of her budget', by: { actor: APP } }), JARED)) === null, "a seat's budget task (the app's, in its DM): none")
check(outcomeOf(ev('task.completed', task({ channel: 'dm/ada', by: { actor: JARED } }), ADA))?.kind === 'task', "a task a person made in a seat's DM: a task")
check(outcomeOf(ev('task.completed', task({ re: '49' }), ADA)) === null, 'an event on a reply: none')

// -- the join, and time to done -------------------------------------------------------------------------
const run = (id: string, started: string, cost: number, over: Partial<RunLike> = {}): RunLike => ({ id, seat: 'ada', thread: '50', task: '50', started, cost, charter: 'rev-' + id, model: 'haiku', ...over })
const runs = [
  run('r1', '2026-12-02T10:05:00.000Z', 0.01),
  run('r2', '2026-12-02T10:29:00.000Z', 0.02),
  run('r2', '2026-12-02T10:29:00.000Z', 0.02), // the same run twice (two seats' reads, a retry)
  run('r3', '2026-12-02T10:40:00.000Z', 0.5), // after it was done: not behind it
  run('r4', '2026-12-02T10:10:00.000Z', 0.04, { thread: 'dm-ada', task: '50' }), // for the task, in another thread
  run('r5', '2026-12-02T10:10:00.000Z', 0.08, { thread: '51', task: '51' }), // another task's
]
const settled = settle(done!, runs)
check(Math.abs(settled.cost! - 0.07) < 1e-9 && settled.runs === 3, "cost: the runs in its thread or for its task, started by when it was done, each once (0.01 + 0.02 + 0.04)", { cost: settled.cost, runs: settled.runs })
check(settled.charter === 'rev-r2' && settled.model === 'haiku', 'the charter and model of its last run', settled.charter)
check(settled.msToDone === 30 * 60 * 1000, 'time to done: made → completed (30 minutes)', settled.msToDone)
check(settle(failed!, runs).msToDone === null && settle(failed!, runs).cost! > 0, "a failure: its cost, but no time to done")
check(settle(thumbs!, runs).cost === null && settle(thumbs!, runs).runs === null, 'a reaction: no runs behind it')
check(settle(done!, []).cost === 0 && settle(done!, []).charter === null, 'no runs: cost 0')

// -- the row, against outcomes_v1's schema ------------------------------------------------------------
const schema = JSON.parse(readFileSync(new URL('../src/outcomes/outcomes_v1.schema.json', import.meta.url), 'utf8')) as { fields: { name: string; type: string; required: boolean }[] }
const row = toRow(settled) as Record<string, unknown>
const names = schema.fields.map((field) => field.name)
check(Object.keys(row).every((key) => names.includes(key)), 'every field of the row is in the schema', Object.keys(row).filter((key) => !names.includes(key)))
check(schema.fields.filter((field) => field.required).every((field) => row[field.name] !== undefined), 'every required field is there')
check(Object.values(row).every((value) => value !== null), 'no explicit nulls')
const typeOk = (type: string, value: unknown) => (type === 'string' ? typeof value === 'string' : type === 'timestamp' ? typeof value === 'string' && Number.isFinite(Date.parse(value as string)) : type === 'float64' ? typeof value === 'number' : type === 'int64' || type === 'int32' ? Number.isInteger(value) : false)
check(schema.fields.every((field) => row[field.name] === undefined || typeOk(field.type, row[field.name])), 'each value fits its type', schema.fields.filter((field) => row[field.name] !== undefined && !typeOk(field.type, row[field.name])).map((field) => field.name))
const reactionRow = toRow(settle(thumbs!, [])) as Record<string, unknown>
check(reactionRow.cost === undefined && reactionRow.emoji === '👍' && reactionRow.ms_to_done === undefined, "a reaction's row: no cost, its emoji")

// -- the store ---------------------------------------------------------------------------------------
const store = new Outcomes(sqlite())
const once = (() => {
  try {
    return store.add(done!, 1000) && !store.add(done!, 1000)
  } catch (error) {
    return String(error)
  }
})()
check(once === true, 'an outcome is kept once (by its event\'s cursor), as live and backfill both bring it', once === true ? '' : once)
store.add(thumbs!, 1000)
store.add(failed!, 5000)
check(store.due(2000).map((draft) => draft.id).sort().join() === [done!.id, thumbs!.id].sort().join(), 'due: those whose time came (a reaction at once, since nothing joins)', store.due(2000).map((d) => d.kind))
check(store.nextDue() === 0, 'the next due: the reaction, now')
for (const draft of store.due(10_000)) store.settle(draft, runs)
check(store.due(10_000).length === 0 && store.nextDue() === null, 'settled: none due')
const sent: unknown[][] = []
let refuse = true
const stream: OutcomeStream = { send: async (rows) => { if (refuse) throw new Error('stream down'); sent.push(rows) } }
await store.flush(stream).catch(() => undefined)
check(store.unsent() === 3 && sent.length === 0, 'a failed send: all stay unsent')
refuse = false
check((await store.flush(stream)) === 3 && store.unsent() === 0, 'the next flush sends them')
check(store.resend('2026-12-02T10:00:00Z') === 3 && (await store.flush(stream)) === 3, 'resend: marked again and sent')
check(store.list({ seat: 'ada', since: 0 }).length === 3 && store.list({ seat: 'op', since: 0 }).length === 0, "a seat's outcomes")
check(store.list({ since: Date.parse('2026-12-03T00:00:00Z') }).length === 0, 'since a time')
const days = daysOf(store.list({ since: 0 }))
check(days.length === 1 && days[0]!.day === '2026-12-02' && days[0]!.seat === 'ada' && days[0]!.results.completed === 1 && days[0]!.results.failed === 1 && days[0]!.results.reacted === 1 && days[0]!.meanMsToDone === 1_800_000, 'by day and seat: each result counted, time to done averaged', days)

console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
