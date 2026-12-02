// The weekly loop (design/workbus.md §8.5): once a week (Mondays 08:00 UTC, the operator's schedule in
// ops/weekly, set by the reconciler as the daily brief's is), or when the principal starts it, the
// operator is woken in a thread of ops/weekly with the week's work per seat (counted by code from the
// board and the watchdog) and asked to read outcomes and runs with telemetry_sql, find the seat that
// struggles most, if any, and propose one change with its queries and numbers, or say there's none.
// A charter proposal it makes is evaluated by the app before the principal decides (evals/proposal.ts).
// Pure, so it's checked in node (scripts/weekly-check.ts).

import type { ByCharter } from '../ops/model.ts'

/** The weekly review's channel, and when it runs: Mondays at 08:00 UTC. */
export const WEEKLY = 'ops/weekly'
export const nextWeekly = (now: number) => {
  const at = new Date(now)
  const monday = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + ((8 - at.getUTCDay()) % 7), 8)
  return new Date(monday > now ? monday : monday + 7 * 24 * 60 * 60 * 1000).toISOString()
}

/** A seat's week, as code counts it: tasks for it, done, failed, reopened, still open (and how long), lapsed claims, stalls raised. */
export type SeatWeek = { seat: string; given: number; completed: number; failed: number; reopened: number; canceled: number; open: number; stuck: number; oldestOpenHours: number | null; lapsed: number; stalled: number }

type OutcomeLike = { kind: string; result: string; seat: string | null; task: string | null }
/** answered: the seat replied in the task's thread (and yet it's open: answered, not finished). */
type OpenTask = { id: string; for: string | null; claim: string | null; createdAt: string; answered?: boolean }
type Fact = { kind: string; seat: string | null; task: string | null }

const SEAT_ACTOR = 'worker:workbus-app+'
const seatOf = (actor: string | null | undefined) => (actor && actor.startsWith(SEAT_ACTOR) ? actor.slice(SEAT_ACTOR.length) : null)

/** The week per seat, from its outcomes (tasks only), the open tasks for it, and the watchdog's facts (lapses) and stalls. */
export function weekOf(input: { seats: string[]; now: number; outcomes: readonly OutcomeLike[]; open: readonly OpenTask[]; facts: readonly Fact[]; stalls: readonly { seat: string | null }[] }): SeatWeek[] {
  return input.seats.map((seat) => {
    const mine = input.outcomes.filter((one) => one.kind === 'task' && one.seat === seat)
    const count = (result: string) => mine.filter((one) => one.result === result).length
    const open = input.open.filter((task) => seatOf(task.claim) === seat || (!task.claim && seatOf(task.for) === seat))
    const oldest = open.length ? Math.min(...open.map((task) => Date.parse(task.createdAt))) : null
    const completed = count('completed')
    const failed = count('failed')
    const canceled = count('canceled')
    return {
      seat,
      given: completed + failed + canceled + open.length,
      completed,
      failed,
      reopened: count('reopened'),
      canceled,
      open: open.length,
      stuck: open.filter((task) => task.answered).length,
      oldestOpenHours: oldest === null ? null : Math.round(((input.now - oldest) / 3_600_000) * 10) / 10,
      lapsed: input.facts.filter((fact) => fact.kind === 'expired' && fact.seat === seat).length,
      stalled: input.stalls.filter((stall) => stall.seat === seat).length,
    }
  })
}

/** Runs and tasks per seat by charter (its doc's revision) this week, from the app's own records, current to the minute (Ops' by charter). */
export function charterTable(rows: readonly ByCharter[]): string {
  if (!rows.length) return 'No runs this week.'
  const usd = (amount: number) => '$' + amount.toFixed(4)
  return [
    '| seat | charter (rev) | from | runs | tasks completed | tasks failed | cost | per completed task |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => '| @' + r.seat + ' | ' + (r.charter ?? '—') + ' | ' + r.first.slice(0, 16).replace('T', ' ') + ' | ' + r.runs + ' | ' + r.completed + ' | ' + r.failedTasks + ' | ' + usd(r.cost) + ' | ' + (r.perTask === null ? '—' : usd(r.perTask)) + ' |'),
  ].join('\n')
}

/** The week as a table the operator reads first. */
export function weekTable(weeks: readonly SeatWeek[]): string {
  const rows = weeks.map((w) => '| @' + w.seat + ' | ' + w.given + ' | ' + w.completed + ' | ' + w.failed + ' | ' + w.reopened + ' | ' + w.open + (w.oldestOpenHours !== null ? ' (oldest ' + w.oldestOpenHours + ' h)' : '') + ' | ' + w.stuck + ' | ' + w.lapsed + ' | ' + w.stalled + ' |')
  return ['| seat | tasks for it | completed | failed | reopened | still open | answered but left open | lapsed claims | stalls raised |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |', ...rows].join('\n')
}

/** The wake-up the operator gets for the weekly review, in its thread. */
export function weeklyPrompt(input: { thread: string; since: string; until: string; weeks: readonly SeatWeek[]; started: 'schedule' | 'principal'; charters?: readonly ByCharter[]; unread?: readonly string[] }): string {
  return [
    'The weekly review (design §8.5), ' + (input.started === 'principal' ? 'started by the principal' : 'on its schedule') + ', for ' + input.since.slice(0, 10) + ' to ' + input.until.slice(0, 10) + '. You are in thread #' + input.thread + ' of ' + WEEKLY + '.',
    'The week per seat, counted by code from the board and the watchdog (tasks for each seat in that time):',
    weekTable(input.weeks),
    ...(input.charters ? ["Runs and tasks by charter (the seat doc's revision each ran on), from the app's own records, current to the minute:", charterTable(input.charters), ...(input.unread?.length ? ["Couldn't read the runs of " + input.unread.map((seat) => '@' + seat).join(', ') + ' just now: their rows are missing above, not empty. Read them with telemetry_sql.'] : [])] : []),
    '"Answered but left open" counts tasks the seat replied in and then didn\'t finish: work it took and didn\'t do. Any of those, or failed and reopened tasks, is a seat struggling, whatever the totals say.',
    'Your job: find the seat that struggles most this week, if any, and propose ONE change that would fix it, with the evidence.',
    '1. Read the numbers with telemetry_sql (scope "all"): per seat, completed against failed, reopened, and canceled outcomes, and cost per completed task, in telemetry.outcomes_v1 (kind = \'task\', at >= TIMESTAMP \'' + input.since + '\'); and runs, their outcome, and cost in telemetry.runs_v1, grouped by seat and charter (the seat doc\'s revision), to see what changed since its last charter revision. telemetry_sql reads Basin, which trails the board by a few minutes: runs and outcomes from the last minutes may not be there yet. Where its numbers and the tables above disagree, the tables are current: go by them, and say so in your note. A seat whose tasks stay open (given but not completed) struggles even when nothing failed: read its open tasks and their threads with your board tools to see what it did.',
    '2. If a seat struggles, read its seat doc (doc_read on org/seats/<seat>) and find the cause: often a line in its charter. Propose one change with doc_edit and propose: true on that doc: a charter revision (fix or remove the lines that cause it; keep the json block as it is), or a model, or a budget, in its block. Change only the lines that cause it: to drop a rule, leave it out, rather than writing another in its place. The principal sees your change line by line beside your note, so the note says exactly which lines you removed or added. Its note says what you found, then has a section "Queries" listing each telemetry_sql query you ran, copied verbatim (the SQL itself), each with the numbers it gave. The principal reads the evidence there.',
    '3. Then reply in this thread: which seat, why, and the proposal (#id). The app runs the proposed charter against the seat\'s eval set and replies with the result in the proposal\'s thread before the principal decides.',
    'If no seat struggles, reply in this thread saying so, with the numbers, and propose nothing. Propose at most one change.',
  ].join('\n\n')
}
