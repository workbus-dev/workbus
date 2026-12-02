// The Ops views' numbers (src/ops/model.ts), in node: the days, the series filled for every seat and
// day, outcomes by day and result, cost per completed task, failures newest first, and the totals.
//   node scripts/ops-check.ts
import { daysFrom, opsOf } from '../src/ops/model.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}
const since = Date.parse('2026-11-30T00:00:00Z')
const now = Date.parse('2026-12-02T15:00:00Z')
check(daysFrom(since, now).join() === '2026-11-30,2026-12-01,2026-12-02', 'the days, UTC, through today')
const ops = opsOf({
  since,
  now,
  seats: ['ada', 'op'],
  runs: [
    { day: '2026-11-30', seat: 'ada', runs: 2, cost: 0.01, failed: 0 },
    { day: '2026-12-02', seat: 'ada', runs: 3, cost: 0.03, failed: 1 },
    { day: '2026-12-01', seat: 'op', runs: 1, cost: 0.002, failed: 0 },
  ],
  outcomes: [
    { at: '2026-12-02T10:00:00Z', kind: 'task', result: 'completed', seat: 'ada', task: '1', thread: '1', cost: 0.02, msToDone: 60_000 },
    { at: '2026-12-02T11:00:00Z', kind: 'task', result: 'completed', seat: 'ada', task: '2', thread: '2', cost: 0.01, msToDone: 120_000 },
    { at: '2026-12-02T12:00:00Z', kind: 'review', result: 'passed', seat: 'ada', task: '3', thread: '3', cost: 0.5, msToDone: 1 },
    { at: '2026-12-02T12:30:00Z', kind: 'task', result: 'failed', seat: 'ada', task: '4', thread: '4', cost: 0.004, msToDone: null },
    { at: '2026-12-01T12:30:00Z', kind: 'proposal', result: 'applied', seat: null, task: '5', thread: '5', cost: 0, msToDone: 5 },
    { at: '2026-11-01T12:30:00Z', kind: 'task', result: 'completed', seat: 'op', task: '6', thread: '6', cost: 9, msToDone: 5 },
  ],
  lapses: [
    { at: Date.parse('2026-12-01T09:00:00Z'), kind: 'expired', seat: 'ada', task: '7', text: '#7' },
    { at: Date.parse('2026-12-02T12:30:00Z'), kind: 'failed', seat: null, task: '4', text: '#4 failed' },
  ],
  failedRuns: [{ at: Date.parse('2026-12-02T13:00:00Z'), seat: 'ada', text: 'failed: model error' }],
  apps: [{ name: 'standup', title: 'Standup', period: '2026-12', spent: 0.12, calls: 4, month: 1 }],
})
check(ops.runs.length === 6 && ops.runs.filter((row) => row.seat === 'op' && row.runs === 0).length === 2, 'runs: every seat on every day, zeros where none (so the bars line up)', ops.runs)
check(ops.totals.runs === 6 && Math.abs(ops.totals.cost - 0.042) < 1e-9, 'totals: runs and spend', ops.totals)
const ada = ops.completed.find((row) => row.seat === 'ada')
check(ada?.tasks === 2 && Math.abs(ada.perTask! - 0.015) < 1e-9 && ada.meanMsToDone === 90_000, "cost per completed task: Ada's two tasks (not the review, not the failure), $0.015 each, 1.5 min to done", ada)
check(!ops.completed.some((row) => row.seat === 'op'), 'an outcome before the window: not counted')
check(ops.outcomes.some((row) => row.day === '2026-12-01' && row.seat === 'people' && row.result === 'applied') && ops.outcomes.find((row) => row.day === '2026-12-02' && row.seat === 'ada' && row.result === 'completed')?.count === 2, 'outcomes by day, seat, and result (a person\'s as people)', ops.outcomes)
check(ops.failures.map((row) => row.kind).join() === 'run_failed,failed,expired', 'failures, lapses, and failed runs, newest first', ops.failures.map((row) => row.kind))
check(ops.failures.find((row) => row.kind === 'failed')?.seat === 'ada', "a task the principal failed is still Ada's (from its outcome)")
check(ops.totals.completed === 2 && ops.totals.failed === 1 && ops.totals.lapsed === 1, 'totals: done, failed, lapsed')
check(ops.apps[0]?.spent === 0.12, "the apps' AI spend")
console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
