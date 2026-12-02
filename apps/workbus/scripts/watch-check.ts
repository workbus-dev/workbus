// The watchdog's rules for stalls nobody claims and the brief's text (src/seats/stalls.ts,
// src/seats/brief.ts), in node with node:sqlite for the stall clock. No board, no model.
//   node scripts/watch-check.ts
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { briefText, windowOf, type Fact, type RequestBrief } from '../src/seats/brief.ts'
import { READY_DDL, WAITING_MAX, age, canRead, dueRows, hireOf, mark, nextDue, queuesOf, reconcileReady, reopenHeld, sinceOf, stallOf, stallText, track, untracked, waitingLines, type SeatView, type Sql, type TaskMessage } from '../src/seats/stalls.ts'

let checks = 0
const check = (name: string, fn: () => void) => {
  try {
    fn()
    checks++
  } catch (error) {
    console.error('FAIL ' + name)
    throw error
  }
}

const MIN = 60_000
const HOUR = 60 * MIN
const APP = 'worker:workbus-app+'
// The seats as the live board has them (2026-11-24): Wren's doc grants docs/, eng/, and org/ only.
const seats: SeatView[] = [
  { key: 'ada', handle: 'ada', state: 'active', can: { 'eng/': 'all', 'docs/': ['read', 'post', 'edit'], 'dm/ada': ['read', 'post'] }, queues: queuesOf({ assigned: 'assigned', ready: { ready: 'eng/queue' }, mention: 'mention' }) },
  { key: 'op', handle: 'op', state: 'active', can: { '*': ['read'], 'ops/': 'all' }, queues: [] },
  { key: 'writer', handle: 'writer', state: 'active', can: { 'docs/': ['read', 'post', 'react', 'label', 'edit'], 'eng/': ['read', 'post', 'react', 'label'], 'org/': ['read', 'post'], 'dm/writer': ['read', 'post'] }, queues: [] },
  { key: 'qa', handle: 'qa', state: 'paused', can: { 'eng/': 'all' }, queues: [] },
]
const task = (id: string, channel: string, state: string, more: Partial<TaskMessage['task']> = {}, extra: Partial<TaskMessage> = {}): TaskMessage => ({
  id, channel, text: 'Task ' + id, createdAt: new Date(Date.parse('2026-11-24T08:39:20Z')).toISOString(), labels: { 'board.task': state }, ...extra,
  task: { state, for: null, needs: [], claim: null, blocked: null, ...more },
})
// #1880 on the live board, as GET /messages/1880 answers it.
const t1880 = task('1880', 'ops/plans', 'ready', { for: APP + 'writer', needs: ['1876'] }, { text: '@writer Write a short doc in docs/ comparing the weekly npm downloads of moment, date-fns, dayjs and luxon over the last 4 weeks.', version: 1893 })

// -- which ready tasks are a seat's stall ----------------------------------------------------------

check('canRead: the most specific pattern decides, post alone reads nothing', () => {
  assert.equal(canRead(seats[2]!.can, 'ops/plans'), false, "the writer can't read ops/plans")
  assert.equal(canRead(seats[2]!.can, 'docs/notes'), true)
  assert.equal(canRead({ '*': ['read'], 'ops/': ['post'] }, 'ops/plans'), false, 'ops/ post overrides * read there')
  assert.equal(canRead({ 'eng/': 'all' }, 'eng'), true, 'x/ covers x itself')
})

check('#1880: ready for @writer, which cannot read ops/plans: a stall, and why', () => {
  const stall = stallOf(t1880, seats)
  assert.ok(stall)
  assert.equal(stall.seat, 'writer')
  assert.match(stall.why, /^@writer can't read ops\/plans, where it is, so it can't claim it/)
  const text = stallText(t1880, stall, Date.parse('2026-11-24T08:40:36.904Z'), Date.parse('2026-11-30T10:00:00Z'))
  assert.match(text, /^Task #1880 in ops\/plans \("@writer Write a short doc.*"\) has been ready for @writer since 2026-11-24 08:40 UTC \(6d 1h\) and nobody has claimed it\. @writer can't read/)
})

check('a task for a seat that can read it: a stall, its state said; paused said so', () => {
  assert.match(stallOf(task('2', 'eng/queue', 'ready', { for: APP + 'ada' }), seats)!.why, /^@ada \(active\) has not claimed it\.$/)
  assert.match(stallOf(task('3', 'eng/queue', 'ready', { for: APP + 'qa' }), seats)!.why, /^@qa is paused/)
})

check('a task for a seat paused or over budget: held for the principal, not raised; retired is no hold', () => {
  const dana: SeatView = { key: 'datecheck', handle: 'datecheck', state: 'over_budget', can: { 'eng/': ['read', 'post'] }, queues: [] }
  // #1971 on 2026-12-01: ready for Dana, who was over her $0.01 budget, so she started nothing.
  const over = stallOf(task('1971', 'eng/queue', 'ready', { for: APP + 'datecheck' }), [...seats, dana])!
  assert.equal(over.held, true, 'over budget: the principal holds its budget task')
  assert.match(over.why, /^@datecheck is over budget, so it starts nothing.$/)
  assert.equal(stallOf(task('3', 'eng/queue', 'ready', { for: APP + 'qa' }), seats)!.held, true, 'paused: the principal paused it')
  assert.equal(stallOf(task('2', 'eng/queue', 'ready', { for: APP + 'ada' }), seats)!.held, undefined, 'active and not claiming: raised')
  const gone = stallOf(task('3', 'eng/queue', 'ready', { for: APP + 'old' }), [...seats, { ...dana, key: 'old', handle: 'old', state: 'retired' }])!
  assert.equal(gone.held, undefined, 'retired: no one holds it, so it is raised')
})

check('a task for a seat that is gone: a stall', () => {
  assert.match(stallOf(task('4', 'eng/queue', 'ready', { for: APP + 'rel' }), seats)!.why, /^There is no seat rel/)
})

check('a task for no one in a queue a seat serves: a stall, naming who serves it', () => {
  const stall = stallOf(task('5', 'eng/queue', 'ready'), seats)!
  assert.deepEqual(stall.serving, ['ada'])
  assert.match(stall.why, /the queue of @ada \(active\)/)
})

check("not a seat's stall: for no one where no seat serves, for a person, claimed, waiting, held, a proposal", () => {
  assert.equal(stallOf(task('6', 'ops/plans', 'ready'), seats), null, 'no seat serves ops/plans')
  assert.equal(stallOf(task('7', 'eng/queue', 'ready', { for: 'access:user:abc' }), seats), null, "a person's task")
  assert.equal(stallOf(task('8', 'eng/queue', 'claimed', { for: APP + 'ada', claim: { actor: APP + 'ada', until: '2026-11-24T09:00:00Z' } }), seats), null, 'claimed')
  assert.equal(stallOf(task('9', 'eng/queue', 'waiting', { for: APP + 'ada', needs: ['1'] }), seats), null, 'waiting on a need')
  assert.equal(stallOf(task('10', 'eng/queue', 'blocked', { for: APP + 'ada', blocked: { kind: 'approval', reason: 'r' } }), seats), null, 'held')
  assert.equal(stallOf(task('11', 'eng/queue', 'ready', {}, { labels: { 'board.doc.proposal': 'new:org/seats/x' } }), seats), null, 'a proposal is the principal’s')
})

// -- the stall clock ---------------------------------------------------------------------------------

function clock(): Sql {
  const db = new DatabaseSync(':memory:')
  db.exec(READY_DDL)
  return {
    exec(query: string, ...bindings: any[]) {
      const statement = db.prepare(query)
      if (/^\s*select/i.test(query)) {
        const rows = statement.all(...bindings)
        return { toArray: () => rows, rowsWritten: 0 }
      }
      const result = statement.run(...bindings)
      return { toArray: () => [], rowsWritten: Number(result.changes) }
    },
  }
}
const LIMIT = 15 * MIN
const T0 = Date.parse('2026-11-24T08:40:00Z')

check('a task made ready starts its clock; due once, at the limit, and not again after it is raised', () => {
  const sql = clock()
  track(sql, task('20', 'eng/queue', 'waiting', { for: APP + 'ada', needs: ['19'] }), T0 - HOUR)
  assert.equal(dueRows(sql, T0 + 10 * HOUR, LIMIT).length, 0, 'waiting is no stall clock')
  track(sql, task('20', 'eng/queue', 'ready', { for: APP + 'ada' }), T0)
  assert.equal(nextDue(sql, LIMIT), T0 + LIMIT)
  assert.equal(dueRows(sql, T0 + LIMIT - 1, LIMIT).length, 0, 'not before the limit')
  assert.deepEqual(dueRows(sql, T0 + LIMIT, LIMIT).map((row) => row.task), ['20'], 'due at the limit')
  mark(sql, '20', 1)
  assert.equal(dueRows(sql, T0 + 10 * LIMIT, LIMIT).length, 0, 'raised once: not due again')
  assert.equal(nextDue(sql, LIMIT), null)
  // The same spell, seen again (needs changed, the same assignee): the clock keeps its start and its raise.
  track(sql, task('20', 'eng/queue', 'ready', { for: APP + 'ada' }), T0 + 5 * LIMIT)
  assert.equal(dueRows(sql, T0 + 10 * LIMIT, LIMIT).length, 0, 'the same spell is not raised twice')
})

check('held (3): not due, not armed, and looked at again at the next sweep', () => {
  const sql = clock()
  track(sql, task('22', 'eng/queue', 'ready', { for: APP + 'datecheck' }), T0)
  assert.deepEqual(dueRows(sql, T0 + LIMIT, LIMIT).map((row) => row.task), ['22'])
  mark(sql, '22', 3)
  assert.equal(dueRows(sql, T0 + 10 * LIMIT, LIMIT).length, 0, 'held: not due')
  assert.equal(nextDue(sql, LIMIT), null, 'held: no alarm for it')
  reopenHeld(sql)
  assert.deepEqual(dueRows(sql, T0 + 10 * LIMIT, LIMIT).map((row) => [row.task, row.since]), [['22', T0]], 'reopened, from when it began to wait')
  mark(sql, '22', 1)
  reopenHeld(sql)
  assert.equal(dueRows(sql, T0 + 10 * LIMIT, LIMIT).length, 0, 'a raised one stays raised')
})

check('claimed stops the clock; released starts a new spell; reassigned starts again', () => {
  const sql = clock()
  track(sql, task('21', 'eng/queue', 'ready', { for: APP + 'ada' }), T0)
  mark(sql, '21', 1)
  track(sql, task('21', 'eng/queue', 'claimed', { for: APP + 'ada', claim: { actor: APP + 'ada', until: '' } }), T0 + LIMIT)
  assert.equal(sinceOf(sql).has('21'), false, 'claimed: off the clock')
  track(sql, task('21', 'eng/queue', 'ready', { for: APP + 'ada' }), T0 + 2 * LIMIT)
  assert.deepEqual(dueRows(sql, T0 + 3 * LIMIT, LIMIT).map((row) => [row.task, row.since]), [['21', T0 + 2 * LIMIT]], 'a new spell, due again')
  track(sql, task('21', 'eng/queue', 'ready', { for: APP + 'writer' }), T0 + 3 * LIMIT - 1)
  assert.equal(sinceOf(sql).get('21'), T0 + 3 * LIMIT - 1, 'reassigned: its clock starts again')
  track(sql, task('21', 'eng/queue', 'completed', { for: APP + 'writer' }), T0 + 4 * LIMIT)
  assert.equal(sinceOf(sql).size, 0, 'completed: off the clock')
})

check('a sweep puts what the events never brought on the clock, from its last change, and drops what is gone', () => {
  const sql = clock()
  track(sql, task('30', 'eng/queue', 'ready'), T0)
  const ready = [t1880, task('30', 'eng/queue', 'ready')]
  assert.deepEqual(untracked(sql, ready).map((one) => one.id), ['1880'], 'only #1880 needs placing')
  reconcileReady(sql, ready, true, new Map([['1880', Date.parse('2026-11-24T08:40:36.904Z')]]))
  assert.equal(sinceOf(sql).get('1880'), Date.parse('2026-11-24T08:40:36.904Z'), 'since its last change (task.ready, 1893)')
  assert.equal(sinceOf(sql).get('30'), T0, 'a tracked one keeps its start')
  reconcileReady(sql, [t1880], false, new Map())
  assert.equal(sinceOf(sql).has('30'), true, 'a partial list drops nothing')
  reconcileReady(sql, [t1880], true, new Map())
  assert.equal(sinceOf(sql).has('30'), false, 'the whole list drops what is no longer ready')
  reconcileReady(sql, [task('31', 'eng/queue', 'ready')], true, new Map())
  assert.equal(sinceOf(sql).get('31'), Date.parse('2026-11-24T08:39:20Z'), 'no last change known: when it was made')
})

// -- the brief's Waiting ------------------------------------------------------------------------------

const NOW = Date.parse('2026-11-30T10:00:00Z')
check('Waiting: open tasks older than an hour, oldest first, with age, who, and why', () => {
  const open = [
    { ...t1880, createdAt: '2026-11-24T08:39:20.617Z' },
    task('40', 'eng/queue', 'waiting', { for: APP + 'ada', needs: ['41', '9'] }, { createdAt: '2026-11-30T08:00:00Z' }),
    task('41', 'eng/queue', 'blocked', { for: APP + 'ada', blocked: { kind: 'approval', reason: 'Approve or deny sandbox_exec for @ada' } }, { createdAt: '2026-11-30T07:00:00Z' }),
    task('42', 'eng/queue', 'claimed', { for: APP + 'ada', claim: { actor: APP + 'ada', until: '' } }, { createdAt: '2026-11-29T07:00:00Z' }),
    task('43', 'eng/queue', 'ready', {}, { createdAt: '2026-11-30T09:30:00Z' }),
    task('44', 'ops/plans', 'ready', { for: 'access:user:abc' }, { createdAt: '2026-11-30T06:00:00Z' }),
    task('45', 'org/seats', 'ready', {}, { createdAt: '2026-11-30T05:00:00Z', labels: { 'board.doc.proposal': 'new:org/seats/qa' } }),
    task('46', 'ops/notes', 'ready', {}, { createdAt: '2026-11-30T04:00:00Z' }),
  ]
  const lines = waitingLines({ open, seats, names: new Map([['access:user:abc', 'jared']]), since: new Map([['1880', Date.parse('2026-11-24T08:40:36.904Z')]]), needState: new Map([['9', 'canceled']]), now: NOW, older: HOUR })
  assert.deepEqual(lines.map((line) => line.split(',')[0]), ['- #1880 in ops/plans', '- #46 in ops/notes', '- #45 in org/seats', '- #44 in ops/plans', '- #41 in eng/queue', '- #40 in eng/queue'], 'oldest first; the claimed one and the half-hour-old one left out')
  assert.match(lines[0]!, /^- #1880 in ops\/plans, 6d 1h old, for @writer: unclaimed since 2026-11-24 08:40 UTC\. @writer can't read ops\/plans/)
  assert.match(lines[1]!, /for anyone: unclaimed; no seat serves ops\/notes/)
  assert.match(lines[2]!, /for anyone: a proposal for the principal to apply/)
  assert.match(lines[3]!, /, 4h old, for @jared: unclaimed \("/)
  assert.match(lines[4]!, /for @ada: blocked for the principal \(approval\): Approve or deny sandbox_exec for @ada/)
  assert.match(lines[5]!, /, 2h old, for @ada: needs #41 \(blocked\), #9 \(canceled\)/)
})

check('Waiting: at most WAITING_MAX, then how many more', () => {
  const open = Array.from({ length: WAITING_MAX + 3 }, (_, i) => task(String(100 + i), 'eng/queue', 'ready', {}, { createdAt: new Date(NOW - 2 * HOUR - i * MIN).toISOString() }))
  const lines = waitingLines({ open, seats, names: new Map(), since: new Map(), needState: new Map(), now: NOW, older: HOUR })
  assert.equal(lines.length, WAITING_MAX + 1)
  assert.equal(lines.at(-1), '- …and 3 more.')
})

check('age: 45m, 3h 5m, 6d 2h', () => {
  assert.deepEqual([age(45 * MIN), age(3 * HOUR + 5 * MIN), age(2 * HOUR), age(6 * 24 * HOUR + 2 * HOUR + 30 * MIN), age(24 * HOUR)], ['45m', '3h 5m', '2h', '6d 2h', '1d'])
})

// -- Done and Hired ---------------------------------------------------------------------------------

check('a completed hire proposal is the hire: Wren (@writer), from its seat block', () => {
  const p1876 = { labels: { 'board.doc.proposal': 'new:org/seats/writer', 'board.task': 'completed' }, blocks: [{ schema: 'seat', data: { role: 'writer', name: 'Wren', handle: 'writer' } }] }
  assert.deepEqual(hireOf(p1876), { key: 'writer', name: 'Wren', handle: 'writer' })
  assert.equal(hireOf({ labels: { 'board.doc.proposal': 'org/seats/op' }, blocks: [] }), null, 'a change to a seat is no hire')
  assert.equal(hireOf({ labels: { 'board.doc.proposal': 'new:docs/notes/x' }, blocks: [] }), null, 'a new doc elsewhere is no hire')
  assert.equal(hireOf({ labels: {}, blocks: [] }), null)
})

check('the 2026-11-25 brief: the hire applied and Wren hired at 08:40 on 11-24 are in its window', () => {
  const until = Date.parse('2026-11-25T07:00:00.551Z')
  const at = Date.parse('2026-11-24T08:40:36.904Z')
  const { since } = windowOf(until)
  assert.ok(at >= since && at < until)
  const facts: Fact[] = [
    { cursor: '1890', kind: 'hired', at, task: null, seat: 'writer', text: 'Wren (@writer)' },
    { cursor: '1892', kind: 'applied', at, task: '1876', seat: 'writer', text: 'Applied the hire Wren (@writer), #1876' },
    { cursor: '1', kind: 'hired', at: since - 1, task: null, seat: 'old', text: 'Old (@old)' },
  ]
  const body = briefText({ date: '2026-11-25', until, facts, raised: [], seats: [], held: [], waiting: ['- #1880 in ops/plans, 1h old, for @writer: unclaimed'], older: HOUR })
  assert.match(body, /## Done\n\n- Applied the hire Wren \(@writer\), #1876\.\n\nNo tasks completed\.\n/)
  assert.ok(!body.includes('Proposed new doc'), 'not the raw proposal title')
  assert.match(body, /Hired: Wren \(@writer\)\. Let go: none\./)
  assert.ok(!body.includes('Old (@old)'), 'a fact before the window stays out')
  assert.match(body, /## Waiting\n\nOpen tasks older than 1h, oldest first:\n\n- #1880/)
  assert.match(briefText({ date: 'd', until, facts: [], raised: [], seats: [], held: [], waiting: [], older: HOUR }), /## Waiting\n\nNothing has waited more than 1h\./)
})

check('the brief by request (the 2026-12-01 rerun, #1952): what each did, with what, your approvals, holds, cost; no stray mention', () => {
  const until = Date.parse('2026-12-01T07:00:04Z')
  const at = Date.parse('2026-12-01T01:40:00Z')
  const facts: Fact[] = [
    { cursor: '1979', kind: 'applied', at, task: '1961', seat: 'datecheck', text: 'Applied the hire Dana (@datecheck), #1961', request: '1952' },
    { cursor: '1981', kind: 'completed', at, task: '1958', seat: 'op', text: '#1958 in ops/plans ("Plan approved by @[access:user:pat]. Plan doc:…")', request: '1952' },
    { cursor: '1987', kind: 'completed', at, task: '1965', seat: 'datecheck', text: '#1965 in eng/queue ("Re-check the latest npm version…")', request: '1952' },
    { cursor: '1996', kind: 'completed', at, task: '1967', seat: 'datecheck', text: '#1967 in eng/queue ("In an isolated sandbox directory…")', request: '1952' },
    { cursor: '1999', kind: 'completed', at, task: '1700', seat: 'ada', text: '#1700 in eng ("Tidy the notes @[access:user:pat] left, @[worker:workbus-app+op] asked")' },
    { cursor: '2001', kind: 'let_go', at, task: null, seat: 'writer', text: 'Wren (@writer)' },
    { cursor: '2002', kind: 'let_go', at, task: null, seat: 'old', text: 'org/seats/old' },
  ]
  const requests: RequestBrief[] = [{
    id: '1952', asker: 'access:user:jared', channel: 'dm/advisor', title: 'Plan a small check for me: look up the latest versions of date-fns, dayjs and luxon',
    done: [
      { task: '1958', seat: 'op', uses: [], approvals: [] },
      { task: '1965', seat: 'datecheck', uses: ['web'], approvals: [] },
      { task: '1967', seat: 'datecheck', uses: ['sandbox'], approvals: [{ task: '1990', decision: 'approved' }] },
    ],
    held: ['2009'], open: ['1971'],
    bySeat: [{ seat: 'advisor', runs: 2, cost: 0.0051 }, { seat: 'datecheck', runs: 5, cost: 0.0116 }, { seat: 'op', runs: 14, cost: 0.0101 }],
  }]
  const names = new Map([['access:user:pat', 'pat'], ['access:user:jared', 'jared']])
  const body = briefText({ date: '2026-12-01', until, facts, raised: [], seats: [], held: ['#2009, budget: datecheck\'s limit'], waiting: [], older: HOUR, requests, names })
  assert.match(body, /## Requests\n\n### \[Request #1952\]\(\/requests\/1952\)\n\n"Plan a small check for me: look up the latest versions of date-fns, dayjs and luxon", asked by @\[access:user:jared\] in dm\/advisor\.\n\n- Applied the hire Dana \(@datecheck\), #1961\.\n/)
  assert.match(body, /- Done: #1958 by op; #1965 by datecheck, with web; #1967 by datecheck, with sandbox \(you approved #1990\)\.\n- Held for you: #2009\.\n- Still open: #1971\.\n- Spent \$0\.0268 over 21 runs: datecheck \$0\.0116 \(5\), op \$0\.0101 \(14\), advisor \$0\.0051 \(2\)\.\n/)
  // The rest of the day is still said, once: the request's hire and tasks aren't listed again.
  assert.match(body, /## Done\n\nBesides the requests above, 1 task completed:\n\n- #1700 in eng \("Tidy the notes pat left, op asked"\) \(ada\)\n/, 'a quoted person by handle, a seat by its key: a quote mentions no one')
  assert.equal(body.split('Applied the hire Dana').length, 2, 'the hire, once')
  assert.ok(!body.includes('#1965 in eng/queue'), "a request's task isn't listed again under Done")
  // Only who asked is mentioned: a person quoted in a task's text is written as their handle.
  assert.deepEqual([...body.matchAll(/@\[(access:[^\]]+)\]/g)].map((match) => match[1]), ['access:user:jared'])
  assert.match(body, /Let go: Wren \(@writer\), old\./)
  // Everything done for a request: Done says so.
  const all = briefText({ date: 'd', until, facts: facts.filter((fact) => fact.task !== '1700'), raised: [], seats: [], held: [], waiting: [], older: HOUR, requests, names })
  assert.match(all, /## Done\n\nEverything done was for the requests above\.\n/)
})

console.log('watch-check: ' + checks + ' passed')
