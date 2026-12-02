// The daily brief's requests (src/seats/request-runs.ts, telemetry/run.ts), in node with node:sqlite
// as a Seat's SQLite: a request's runs are every run it caused, whatever thread it ran in. A run
// stamped with it (its session's org.request), a run recorded before that whose wake-up carried it,
// and a run in one of its threads count; another request's runs, and a hint that isn't one, don't.
//   node scripts/brief-check.ts
import { DatabaseSync } from 'node:sqlite'
import { WAKES_DDL } from '../src/seats/queue.ts'
import { requestRunsInput, requestRunsSql, runsOfRequest } from '../src/seats/request-runs.ts'
import { Totals, runOf, type Run, type Sql } from '../src/telemetry/index.ts'
import { appWorkByRequest, briefText, doneWhat, plainOf, type AppBrief, type RequestBrief } from '../src/seats/brief.ts'
import { requestOfCalls } from '../src/apps/request.ts'
import { untitledOf } from '../src/requests/ask.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}
const db = new DatabaseSync(':memory:')
const sql: Sql = { exec: (query, ...bindings) => {
  const statement = db.prepare(query)
  const rows = /^\s*(SELECT|WITH)/i.test(query) ? statement.all(...bindings) : (statement.run(...bindings), [])
  return { toArray: () => rows as Record<string, unknown>[] }
} }
const totals = new Totals(sql)
db.exec(WAKES_DDL)

const usage = (cost: number) => ({ model: 'm', steps: 1, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost, tools: [], logs: [], started: '2026-12-02T05:00:00.000Z', ended: '2026-12-02T05:00:05.000Z' })
const add = (op: string, thread: string, cost: number, request: string | null | undefined, wake?: string | null) => {
  const run = runOf({ operationId: op, status: 'done', usage: usage(cost), ...(request !== undefined ? { request } : {}) }, { seat: 'builder', team: 'core', thread, task: null, charter: '1', ...(request !== undefined ? { request } : {}) })!
  // A run recorded before requests were kept: no request field at all.
  if (request === undefined) delete (run as Partial<Run>).request
  totals.add(run as Run)
  if (wake !== undefined) db.prepare('insert into wakes (id, thread, input, state, at, request) values (?, ?, ?, ?, ?, ?)').run(op, thread, '{}', 'done', 0, wake)
}
// Request #2160's work, as on workbus.dev, and others.
add('seat.builder:2167', '2166', 0.0045, '2160') // stamped by its session, in the spec's thread
add('seat.builder:2187', 'dm-builder', 0.0026, undefined, JSON.stringify({ id: '2160', via: 'label', reply: false })) // recorded before, its wake-up carried 2160, in its DM
add('seat.builder:2162', '2162', 0.0021, undefined) // the request's own task thread, before stamping
add('seat.builder:3000', '3000', 0.5, '3001') // another request's
add('seat.builder:3002', 'dm-builder', 0.7, undefined, JSON.stringify({ id: '3003', via: 'person', reply: false })) // another request's, by its wake-up
add('seat.builder:3004', 'dm-builder', 0.9, undefined, 'not json') // a hint that isn't one
add('seat.builder:3005', 'dm-builder', 0.9, null, JSON.stringify({ id: '2160', via: 'label', reply: false })) // stamped with none: its session said none, whatever its wake carried

const read = (id: string, threads: string[]) => (sql.exec(requestRunsSql(threads.length), id, id, ...threads).toArray() as { record: string }[]).map((row) => JSON.parse(row.record) as Run)
const runs = read('2160', ['2160', '2162'])
check(runs.map((run) => run.operation).join() === 'seat.builder:2167,seat.builder:2187,seat.builder:2162', "request #2160's runs: stamped with it, started by a wake-up that carried it, and in its threads", runs.map((run) => run.operation))
check(Math.abs(runs.reduce((sum, run) => sum + run.cost, 0) - 0.0092) < 1e-12, 'its cost, all told: $0.0092', runs.reduce((sum, run) => sum + run.cost, 0))
check(read('3001', []).length === 1 && read('3003', []).length === 1 && read('9999', []).length === 0, "another request's runs are its own; a request with none has none")
check(runOf({ operationId: 'x', status: 'done', usage: usage(0), request: '42' }, { seat: 's', team: null, thread: 't', task: null, charter: null, request: '42' })!.request === '42', 'a run record keeps its request')
// The request page reads the same runs (seats/views.ts requestRuns): the request's, when it names one.
check(JSON.stringify(requestRunsInput({ threads: ['2160', 'x', 7], request: '2160' })) === '{"threads":["2160"],"request":"2160"}' && requestRunsInput({ threads: [], request: '21; drop' }).request === null && requestRunsInput(null).threads.length === 0, "the request page's input: its threads, and the request when it's an ID")
const calls: string[] = []
const fake = { runsIn: async (threads: string[]) => (calls.push('in ' + threads.join(',')), []), runsForRequest: async (id: string, threads: string[]) => (calls.push('for ' + id + ' ' + threads.join(',')), []) }
await runsOfRequest(fake, { threads: ['2160', '2162'], request: '2160' })
await runsOfRequest(fake, { threads: ['5'], request: null })
check(calls.join('|') === 'for 2160 2160,2162|in 5', 'the request page reads every run the request caused (runsForRequest), as the brief does; with no request, by threads', calls)
// -- what was done, and what was asked (the brief's requests) ------------------------------------------
check(doneWhat({ text: 'Proposed change to [[apps/standup]]: the spec.\n\nComplete this task to apply it', labels: { 'board.doc.proposal': '2166' } }) === 'the proposal to change apps/standup, applied', 'a proposal to change a doc: what it changed, applied')
check(doneWhat({ text: 'Proposed new doc [[org/seats/writer]]', labels: { 'board.doc.proposal': 'new:org/seats/writer' } }) === 'the proposal of the new doc org/seats/writer, applied', 'a proposal of a new doc: its path')
check(doneWhat({ text: '\n## Fix the parser\nmore', labels: {} }) === '"Fix the parser"' && doneWhat({ text: 'x'.repeat(200) })!.length === 82 && doneWhat({ text: '   ' }) === null && doneWhat(null) === null, "a task: its first line, quoted and cut; nothing when there's none")
const request = (over: Partial<RequestBrief>): RequestBrief => ({ id: '2160', asker: 'access:user:jared', channel: 'dm/builder', title: 'Build me a standup app', done: [], held: [], open: [], bySeat: [], ...over })
const text = (one: RequestBrief) => briefText({ date: '2026-12-02', until: Date.parse('2026-12-02T07:00:00Z'), facts: [], raised: [], seats: [], held: [], waiting: [], older: 3_600_000, requests: [one] })
const doneLine = text(request({ done: [{ task: '2162', seat: null, what: 'the proposal to change apps/standup, applied', uses: [], approvals: [] }, { task: '2135', seat: 'ada', what: '"Fix the parser"', uses: ['sandbox'], approvals: [] }] }))
check(doneLine.includes('- Done: #2162, the proposal to change apps/standup, applied; #2135, "Fix the parser", by ada, with sandbox.'), 'Done names what each item was', doneLine.split('\n').find((line) => line.startsWith('- Done')))
check(text(request({ title: '', untitled: 'deleted' })).includes('Its message was deleted, asked by @[access:user:jared] in dm/builder.'), 'an ask deleted (a clean-up): says so, with who asked')
check(text(request({ title: '', untitled: 'attachments' })).includes('Its message is only attachments,') && text(request({ title: '', untitled: 'empty' })).includes('Its message has no text,'), 'an ask with only attachments, or no text: says which')
check(text(request({})).includes('"Build me a standup app", asked by'), 'an ask with text: its first line')
check(untitledOf({ text: '', deleted: true }) === 'deleted' && untitledOf({ text: '', deleted: false, attachments: [{}] }) === 'attachments' && untitledOf({ text: '  ' }) === 'empty' && untitledOf({ text: 'hi', deleted: false }) === null, 'why an ask has no words: deleted, only attachments, no text; none when it has words')
// -- app work: what apps did in the 24 hours, and what they did for each request ---------------------------
const standup: AppBrief = { name: 'standup', releases: [{ version: 'v3', result: 'applied', by: 'access:user:jared' }, { version: 'v4', result: 'declined', by: 'access:user:jared' }], posts: 4, forRequests: [{ request: '2160', posts: 2 }], ai: { cost: 0.004, calls: 2, month: 0.4, budget: 5 } }
const notes: AppBrief = { name: 'notes', releases: [], posts: null, forRequests: [], ai: null }
const withApps = (apps: AppBrief[] | null | undefined, requests: RequestBrief[] = []) => briefText({ date: '2026-12-02', until: Date.parse('2026-12-02T07:00:00Z'), facts: [], raised: [], seats: [], held: [], waiting: [], older: 3_600_000, requests, apps, names: new Map([['access:user:jared', 'jared']]) })
const appsPart = withApps([standup, notes]).split('## Apps\n\n')[1]?.split('\n\n')[0] ?? ''
check(appsPart.includes('| standup | v3 applied by jared, v4 declined by jared | 4 (2 for [#2160](/requests/2160)) | $0.0040 (2) | $0.4000 | $5 |'), "an app's row: releases (version, by whom), posts (and the request each served), AI in the 24 hours and this month, budget", appsPart)
check(appsPart.includes("| notes | none | couldn't be read | couldn't be read | – | none |"), "an app whose posts or AI couldn't be read says so", appsPart)
check(withApps([]).includes('## Apps\n\nNo apps.') && withApps(null).includes("## Apps\n\nThe apps couldn't be read."), "no apps, or apps that couldn't be read: said so")
check(withApps([standup]).indexOf('## Seats') < withApps([standup]).indexOf('## Apps') && withApps([standup]).indexOf('## Apps') < withApps([standup]).indexOf('## Held for you'), 'the Apps section comes after Seats, before Held for you')
const work = appWorkByRequest([{ brief: standup, ai: [{ request: '2160', cost: 0.003, calls: 1 }, { request: '2190', cost: 0.001, calls: 1 }] }, { brief: notes, ai: [] }])
check(JSON.stringify(work.get('2160')) === '[{"app":"standup","posts":2,"cost":0.003,"calls":1}]' && JSON.stringify(work.get('2190')) === '[{"app":"standup","posts":0,"cost":0.001,"calls":1}]' && !work.has('notes'), "an app's work counts toward each request: its posts stamped with it, its AI in that request's calls", [...work])
const forRequest = withApps([standup], [request({ bySeat: [{ seat: 'builder', runs: 3, cost: 0.0092 }], apps: work.get('2160') })])
check(forRequest.includes('- Apps posted for it: standup 2.') && forRequest.includes("- Spent $0.0122 over 3 runs and 1 AI call: builder $0.0092 (3), standup's AI $0.0030 (1 call)."), "a request's block: the apps' posts for it, and their AI in its Spent", forRequest.split('\n').filter((line) => line.startsWith('- ')))
check(withApps([], [request({ apps: [{ app: 'standup', posts: 0, cost: 0.001, calls: 1 }] })]).includes("- Spent $0.0010 over 1 AI call: standup's AI $0.0010 (1 call).") && !withApps([], [request({})]).includes('- Spent'), 'a request with only app AI: spent on that; with nothing, no Spent line')
check(withApps([{ ...standup, ai: { cost: 0.0000038, calls: 1, month: 0.0000038, budget: 1 } }]).includes('| <$0.0001 (1) | <$0.0001 | $1 |'), 'an AI cost too small for a hundredth of a cent: "<$0.0001", not "$0.0000"')
check(requestOfCalls(['2160']) === '2160' && requestOfCalls(['2160', '2160']) === '2160' && requestOfCalls([]) === null && requestOfCalls([null]) === null && requestOfCalls(['2160', '2190']) === null && requestOfCalls(['2160', null]) === null, "an app's AI call serves a request only when the calls running then were all for it")
// -- 2b: deleted done tasks, proposals by their quote, quotes without mentions, asks no one could read ---------
const doneOf = (done: RequestBrief['done']) => text(request({ done })).split('\n').find((line) => line.startsWith('- Done')) ?? ''
check(doneOf([{ task: '2038', seat: 'datecheck', what: '"Check the dates"', deleted: true, uses: [], approvals: [] }]) === '- Done: #2038 (deleted) by datecheck.', 'a done task deleted since: "(deleted)", and not quoted', doneOf([{ task: '2038', seat: 'datecheck', what: '"Check the dates"', deleted: true, uses: [], approvals: [] }]))
check(doneWhat({ text: 'Proposed new doc [[apps/standup]]: Standup…' }) === 'the proposal of the new doc apps/standup, applied' && doneWhat({ text: 'Proposed change to [[org/seats/ada]]: the charter…' }) === 'the proposal to change org/seats/ada, applied', "a proposal known only by its quote: named as the proposal")
const quoted = briefText({ date: '2026-12-02', until: Date.parse('2026-12-02T07:00:00Z'), facts: [], raised: [], seats: [], held: [], waiting: [], older: 3_600_000, names: new Map([['access:user:pat', 'pat']]), requests: [request({ done: [{ task: '2140', seat: 'op', what: '"@[worker:workbus-app+op] Write the plan for @[access:user:pat] and @[access:user:jared]"', uses: [], approvals: [] }] })] })
check(quoted.includes('- Done: #2140, "op Write the plan for pat and a person", by op.'), "a done task's quote carries no mention markup: a seat by its key, a person by handle (the asker too)", quoted.split('\n').find((line) => line.startsWith('- Done')))
check(plainOf(new Map())('ping @ada and @[worker:other]') === 'ping ada and worker:other', 'a written @handle is its handle; another Worker its ID')
check(text(request({ title: '', asker: null, channel: null, untitled: 'unreadable' })).includes("Its message couldn't be read."), "an ask no reader could read: says so, not \"has no text\"")
console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
