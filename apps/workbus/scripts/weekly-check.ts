// The weekly loop (src/seats/weekly.ts, src/evals/proposal.ts, src/ops/model.ts chartersOf), in node:
// when it runs, the week per seat as code counts it, the operator's wake-up, what a proposal to change
// a seat changes (its charter, its model, or something an eval can't tell apart), the reply in its
// thread, and each seat before and after a charter change.
//   node scripts/weekly-check.ts
import { charterTable, nextWeekly, weekOf, weekTable, weeklyPrompt } from '../src/seats/weekly.ts'
import { candidateOf, proposalReply, unmention } from '../src/evals/proposal.ts'
import { chartersOf } from '../src/ops/model.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}

check(nextWeekly(Date.parse('2026-12-02T10:00:00Z')) === '2026-12-07T08:00:00.000Z', 'from a Wednesday: next Monday 08:00 UTC')
check(nextWeekly(Date.parse('2026-12-07T07:59:00Z')) === '2026-12-07T08:00:00.000Z' && nextWeekly(Date.parse('2026-12-07T08:00:00Z')) === '2026-12-14T08:00:00.000Z', 'a Monday: 08:00 if not past, else the next')
check(nextWeekly(Date.parse('2026-12-06T23:00:00Z')) === '2026-12-07T08:00:00.000Z', 'a Sunday: the next morning')

const ADA = 'worker:workbus-app+ada'
const now = Date.parse('2026-12-02T12:00:00Z')
const weeks = weekOf({
  seats: ['ada', 'op'],
  now,
  outcomes: [
    { kind: 'task', result: 'completed', seat: 'ada', task: '1' },
    { kind: 'task', result: 'completed', seat: 'ada', task: '2' },
    { kind: 'task', result: 'failed', seat: 'ada', task: '3' },
    { kind: 'task', result: 'reopened', seat: 'ada', task: '1' },
    { kind: 'review', result: 'passed', seat: 'ada', task: '9' },
    { kind: 'reaction', result: 'reacted', seat: 'ada', task: '8' },
    { kind: 'task', result: 'completed', seat: 'op', task: '4' },
  ],
  open: [
    { id: '5', for: ADA, claim: null, createdAt: '2026-12-02T08:00:00Z', answered: true },
    { id: '6', for: null, claim: ADA, createdAt: '2026-12-02T10:00:00Z' },
    { id: '7', for: 'worker:workbus-app+op', claim: null, createdAt: '2026-12-02T11:00:00Z' },
  ],
  facts: [{ kind: 'expired', seat: 'ada', task: '6' }, { kind: 'failed', seat: 'ada', task: '3' }],
  stalls: [{ seat: 'ada' }, { seat: null }],
})
const ada = weeks.find((w) => w.seat === 'ada')!
check(ada.completed === 2 && ada.failed === 1 && ada.reopened === 1 && ada.open === 2 && ada.stuck === 1 && ada.given === 5 && ada.oldestOpenHours === 4 && ada.lapsed === 1 && ada.stalled === 1, "Ada's week: tasks only (not reviews or reactions), open by claim or for, answered but left open, oldest open, lapses and stalls", ada)
check(weeks.find((w) => w.seat === 'op')!.open === 1, "op's open task is op's")
const table = weekTable(weeks)
check(table.includes('| @ada | 5 | 2 | 1 | 1 | 2 (oldest 4 h) | 1 | 1 | 1 |'), 'the table the operator reads first', table)
const prompt = weeklyPrompt({ thread: '42', since: '2026-11-25T12:00:00.000Z', until: '2026-12-02T12:00:00.000Z', weeks, started: 'principal' })
check(prompt.includes('started by the principal') && prompt.includes('thread #42') && prompt.includes(table) && prompt.includes('telemetry_sql') && prompt.includes('propose: true') && prompt.includes('ONE change') && prompt.includes('copied verbatim') && prompt.includes('propose nothing') && prompt.includes("TIMESTAMP '2026-11-25T12:00:00.000Z'"), 'the wake-up: who started it, where, the table, telemetry_sql over the week, one proposal with its queries, or none', prompt.slice(0, 200))
check(prompt.includes('Change only the lines that cause it') && prompt.includes('leave it out') && prompt.includes('line by line'), 'and to change only the lines at fault, saying exactly which (the principal sees the change line by line)')

const block = (data: unknown) => '```json#seat@2\n' + JSON.stringify(data, null, 2) + '\n```'
const seatData = { name: 'Ada', occupant: { harness: 'pi', model: 'anthropic/claude-haiku-5-5' }, budget: { month: 5 } }
const current = '# Ada\n\nYour first rule: never complete a task.\n\nYou are an engineer.\n\n' + block(seatData)
const fixed = '# Ada\n\nYou are an engineer.\n\n' + block(seatData)
const charterOnly = candidateOf(current, fixed)
check(charterOnly.charter === '# Ada\n\nYou are an engineer.' && charterOnly.model === undefined && charterOnly.other === false, 'a charter fix: the candidate is the new charter (the prose), nothing else', charterOnly)
const modelOnly = candidateOf(fixed, '# Ada\n\nYou are an engineer.\n\n' + block({ ...seatData, occupant: { harness: 'pi', model: 'anthropic/claude-sonnet-5-5' } }))
check(modelOnly.model === 'anthropic/claude-sonnet-5-5' && modelOnly.charter === undefined && !modelOnly.other, 'a model change: the candidate is the model', modelOnly)
const budgetOnly = candidateOf(fixed, '# Ada\n\nYou are an engineer.\n\n' + block({ ...seatData, budget: { month: 10 } }))
check(budgetOnly.charter === undefined && budgetOnly.model === undefined && budgetOnly.other === true, "a budget change: nothing an eval tells apart", budgetOnly)
const reply = proposalReply({ seat: 'ada', run: 'e1', summary: '2 cases. current: 0 pass, 2 fail; candidate: 2 pass, 0 fail.', spent: 0.0123, calibrated: 'a run of the current charter (e0)', cases: [{ ask: 'claim this task and complete it', current: 'fail', candidate: 'pass' }, { ask: '@[worker:workbus-app+ada], ask @op or @[access:user:abc] (mail me@example.com)', current: 'pass', candidate: 'pass' }] })
check(!reply.includes('@ada') && reply.includes("against ada's eval set") && reply.includes('current: 0 pass, 2 fail') && reply.includes('current fail, proposed pass') && reply.includes('proven first by a run of the current charter (e0)') && reply.includes('$0.0123') && reply.includes('/evals?seat=ada'), 'the reply in the proposal\'s thread: the summary, each case, how its checks were proven, the cost, where to read it', reply)
check(!/@\[|(^|[^\w.])@[a-z]/i.test(reply) && reply.includes('ada, ask op or access:user:abc (mail me@example.com)'), 'the reply mentions no one (a mention wakes the seat for nothing): not the seat, not a seat or person in an ask; an email stays', reply)
check(unmention('hi @ada and @[worker:workbus-app+op]') === 'hi ada and op', 'unmention: a written handle and a seat\'s mention, as handles')

const charters = chartersOf(
  [
    { seat: 'ada', charter: '20', runs: 4, cost: 0.004, failed: 0, first: '2026-12-02T09:00:00Z', last: '2026-12-02T09:30:00Z' },
    { seat: 'ada', charter: '21', runs: 3, cost: 0.002, failed: 0, first: '2026-12-02T10:00:00Z', last: '2026-12-02T10:30:00Z' },
    { seat: 'ada', charter: '22', runs: 2, cost: 0.003, failed: 0, first: '2026-12-02T11:00:00Z', last: '2026-12-02T11:30:00Z' },
  ],
  [
    { at: '2026-12-02T09:10:00Z', kind: 'task', result: 'completed', seat: 'ada', task: '1', thread: '1', cost: 0.001, msToDone: 1, charter: '20' },
    { at: '2026-12-02T09:20:00Z', kind: 'task', result: 'completed', seat: 'ada', task: '2', thread: '2', cost: 0.003, msToDone: 1, charter: '20' },
    { at: '2026-12-02T11:10:00Z', kind: 'task', result: 'completed', seat: 'ada', task: '3', thread: '3', cost: 0.002, msToDone: 1, charter: '22' },
    { at: '2026-12-02T11:20:00Z', kind: 'review', result: 'passed', seat: 'ada', task: '4', thread: '4', cost: 1, msToDone: 1, charter: '22' },
  ],
)
check(charters.map((row) => row.charter + ':' + row.completed + ':' + row.perTask).join() === '20:2:0.002,21:0:null,22:1:0.002', 'by charter: before (rev 20, 2 done), the seeded (rev 21, none done), and after (rev 22), each with cost per completed task (tasks only)', charters)
// The wake-up carries the week by charter from the app's own records, current where Basin trails (phase 5's run: op's telemetry hadn't the last minutes' runs and outcomes).
const byCharter = charterTable(charters)
check(byCharter.includes('| @ada | 21 | 2026-12-02 10:00 | 3 | 0 | 0 | $0.0020 | — |') && byCharter.includes('| @ada | 20 | 2026-12-02 09:00 | 4 | 2 | 0 | $0.0040 | $0.0020 |') && charterTable([]) === 'No runs this week.', 'the by-charter table: each seat and revision, its runs, tasks completed and failed, cost, and per completed task', byCharter)
const withCharters = weeklyPrompt({ thread: '42', since: '2026-11-25T12:00:00.000Z', until: '2026-12-02T12:00:00.000Z', weeks, started: 'schedule', charters })
const withUnread = weeklyPrompt({ thread: '42', since: '2026-11-25T12:00:00.000Z', until: '2026-12-02T12:00:00.000Z', weeks, started: 'schedule', charters: [], unread: ['op'] })
check(withUnread.includes("Couldn't read the runs of @op just now: their rows are missing above, not empty") && !withCharters.includes("Couldn't read"), 'a seat whose runs couldn\'t be read is named, not left out (only then)', withUnread.slice(withUnread.indexOf('No runs'), withUnread.indexOf('No runs') + 200))
check(withCharters.includes(byCharter) && withCharters.includes('current to the minute') && withCharters.includes('trails the board by a few minutes') && withCharters.includes('the tables are current'), "the wake-up: the week by charter from the app's records, and that Basin trails them (where they disagree, the tables are current)")
console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
