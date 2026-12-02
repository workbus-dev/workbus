// The Seat's queue statements (src/seats/queue.ts), run in node:sqlite: a thread parked on a hold
// is waiting, even with a wake running behind it; a thread running with no hold is working.
//   node scripts/seat-check.ts
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { RUNNING_UNHELD, WAKES_DDL, takesNoTurn } from '../src/seats/queue.ts'
import { budgetStep, budgetText, nextPeriod } from '../src/seats/budget.ts'

const db = new DatabaseSync(':memory:')
db.exec(WAKES_DDL)
const add = (id: string, thread: string, state: string) => db.prepare('insert into wakes (id, thread, input, state, at) values (?, ?, ?, ?, ?)').run(id, thread, '{}', state, Date.now())
const working = () => db.prepare(RUNNING_UNHELD).all().map((row) => String(row.thread)).sort()

add('a:1', '984', 'held') // the operation parked on approval #988
add('a:2', '984', 'running') // a follow-up wake that started at once, behind it in the session
assert.deepEqual(working(), [], 'a parked thread with a wake behind it is waiting, not working')
add('a:3', '990', 'running')
assert.deepEqual(working(), ['990'], 'a thread running with no hold is working, and holds a slot')
add('a:4', '990', 'done')
assert.deepEqual(working(), ['990'])
// The budget's steps (src/seats/budget.ts): the alert once at alert × month, the limit at month, a
// raised budget or a new period closing the limit, and nothing held twice in a period.
const budget = { month: 0.01, alert: 0.8 }
const none = { period: '2026-11' }
assert.equal(budgetStep(0.007, budget, none, '2026-11'), null, 'under the alert: nothing')
assert.deepEqual(budgetStep(0.008, budget, none, '2026-11'), { hold: 'alert' }, 'at 80%: the alert')
assert.equal(budgetStep(0.009, budget, { period: '2026-11', alert: { task: '1', open: true } }, '2026-11'), null, 'the alert once a period')
assert.equal(budgetStep(0.009, budget, { period: '2026-11', alert: { task: '1', open: false } }, '2026-11'), null, 'an answered alert stays answered')
assert.deepEqual(budgetStep(0.01, budget, { period: '2026-11', alert: { task: '1', open: true } }, '2026-11'), { hold: 'limit' }, 'at the limit: the limit task')
assert.deepEqual(budgetStep(0.02, budget, none, '2026-11'), { hold: 'limit' }, 'past the limit at once: only the limit, no alert')
const limited = { period: '2026-11', limit: { task: '2', open: true } }
assert.equal(budgetStep(0.012, budget, limited, '2026-11'), null, 'the limit once a period')
assert.deepEqual(budgetStep(0.012, { month: 0.05, alert: 0.8 }, limited, '2026-11'), { close: 'limit', why: 'raised' }, 'a raised budget closes it')
assert.deepEqual(budgetStep(0, budget, limited, '2026-12'), { close: 'limit', why: 'period' }, 'a new period closes it')
assert.equal(budgetStep(5, { month: null, alert: 0.8 }, none, '2026-11'), null, 'no budget, no tasks')
// After a raise closed the limit (2026-12-01: Dana's #1998 alert at t1, #2009 limit at t2, raised to
// $0.05): the alert from before closes, and the new budget holds its own alert and limit, once each.
const raised = { month: 0.05, alert: 0.8 }
const t1 = 1, t2 = 2, t3 = 3
const afterRaise = { period: '2026-12', alert: { task: '1998', open: true, at: t1 }, limit: { task: '2009', open: false, at: t2 } }
assert.deepEqual(budgetStep(0.0174, raised, afterRaise, '2026-12'), { close: 'alert', why: 'changed' }, 'the alert from before the raise closes')
const closed = { ...afterRaise, alert: { ...afterRaise.alert, open: false } }
assert.equal(budgetStep(0.0174, raised, closed, '2026-12'), null, 'under the new alert: nothing')
assert.deepEqual(budgetStep(0.041, raised, closed, '2026-12'), { hold: 'alert' }, "past 80% of the raised budget: a new alert")
assert.deepEqual(budgetStep(0.05, raised, closed, '2026-12'), { hold: 'limit' }, 'at the raised limit: the limit again (the bug: nothing was held)')
const again = { ...closed, limit: { task: '2050', open: true, at: t3 } }
assert.equal(budgetStep(0.06, raised, again, '2026-12'), null, 'the new limit once')
assert.equal(budgetStep(0.045, raised, { ...closed, alert: { task: '2045', open: true, at: t3 } }, '2026-12'), null, 'the new alert once')
assert.equal(budgetStep(0.045, raised, { ...closed, alert: { task: '2045', open: false, at: t3 } }, '2026-12'), null, 'the new alert, answered, stays answered')
// Lowered below the spend after a raise (the live check): the old alert closes, then the limit is held.
assert.deepEqual(budgetStep(0.0174, { month: 0.012, alert: 0.8 }, closed, '2026-12'), { hold: 'limit' }, 'lowered under the spend: the limit is held')
// Past the limit at once, then raised: no alert came before, so the raised budget may have one.
assert.deepEqual(budgetStep(0.045, raised, { period: '2026-12', limit: { task: '9', open: false, at: t2 } }, '2026-12'), { hold: 'alert' })
// An alert answered after the raise is the new budget's: no other.
assert.equal(budgetStep(0.045, raised, { period: '2026-12', alert: { task: '8', open: false, at: t3 }, limit: { task: '9', open: false, at: t2 } }, '2026-12'), null)
assert.equal(nextPeriod(Date.parse('2026-12-31T23:59:59Z')), Date.parse('2027-01-01T00:00:00Z'))
assert.match(budgetText('limit', { key: 'ada', name: 'Ada' }, 0.0123, 0.01, '2026-11', 2).text, /^Ada has spent \$0\.0123 of its \$0\.01 budget for November 2026, its limit, and has stopped starting runs \(2 wake-ups wait\)\.$/)
// What the Seat acks without a turn (takesNoTurn): a deleted message from any rule, moderated or
// not; a doc's change but to a docs rule. A post, a cancel, and a doc to a docs rule still take one.
assert.equal(takesNoTurn({ type: 'message.deleted' }, ['answered']), true, "a deleted message through a tail: no turn")
assert.equal(takesNoTurn({ type: 'message.deleted' }, ['docs']), true, 'a deleted doc root through docs: no turn either')
assert.equal(takesNoTurn({ type: 'doc.edited' }, ['mention']), true, "a doc's edit to a mention: no turn")
assert.equal(takesNoTurn({ type: 'doc.edited' }, ['docs']), false, 'a doc edited, to a docs rule: a turn')
assert.equal(takesNoTurn({ type: 'message.posted' }, ['dm']), false, 'a post: a turn')
assert.equal(takesNoTurn({ type: 'task.canceled' }, ['owned']), false, 'a cancel of a task it made: a turn (it plans again)')
// A task canceled, to a seat that didn't make it and isn't mentioned: nothing left to do, no turn (phase 5's run).
assert.equal(takesNoTurn({ type: 'task.canceled' }, ['assigned', 'follow']), true, 'a cancel of a task for it, which it follows: no turn')
assert.equal(takesNoTurn({ type: 'task.canceled' }, ['ready-0']), true, 'a cancel in its queue: no turn')
assert.equal(takesNoTurn({ type: 'task.canceled' }, ['assigned', 'owned-2']), false, 'for it and made by it: a turn')
assert.equal(takesNoTurn({ type: 'task.canceled' }, ['assigned', 'mention']), false, 'canceled with a mention of it: a turn')
assert.equal(takesNoTurn({ type: 'task.canceled' }, []), false, 'a cancel, no rule named: not this rule')
// A task it made becoming ready or claimed, through owned alone: its plan going as planned, no turn
// (the operator's ten idle runs in the 2026-12-01 rerun). Its end, a hold, a reopen: a turn. Assigned
// to it too, or mentioning it: a turn, since that's the seat's own work.
assert.equal(takesNoTurn({ type: 'task.ready' }, ['owned']), true, 'a task it made, ready: no turn')
assert.equal(takesNoTurn({ type: 'task.claimed' }, ['owned']), true, 'a task it made, claimed: no turn')
assert.equal(takesNoTurn({ type: 'task.claimed' }, ['owned-2']), true, 'through a second owned rule: no turn either')
for (const type of ['task.completed', 'task.failed', 'task.blocked', 'task.reopened', 'task.released'])
  assert.equal(takesNoTurn({ type }, ['owned']), false, type + ' of a task it made: a turn')
assert.equal(takesNoTurn({ type: 'task.ready' }, ['owned', 'assigned']), false, 'ready, and assigned to it: a turn')
assert.equal(takesNoTurn({ type: 'task.ready' }, ['assigned']), false, 'ready for it: a turn')
assert.equal(takesNoTurn({ type: 'task.ready' }, []), false, 'no rule named: not this rule')
console.log('ok: 48 checks passed')
