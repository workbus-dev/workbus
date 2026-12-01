// The daily brief's text (design/workbus.md §5.8), from what the watchdog kept (watch.ts) and what
// it read: pure, so scripts/watch-check.ts checks it in node.
import { age } from './stalls.ts'

/** What the watchdog keeps for the brief: tasks done (completed) and failed, hires applied (applied), seats hired and let go, claims run out, syncs failed. */
export type Fact = { cursor: string; kind: string; at: number; task: string | null; seat: string | null; text: string }
export type BriefSeat = { key: string; state: string; runs: number; day: number; month: number; budget: number | null }

const DAY_MS = 24 * 60 * 60 * 1000

/** The brief's window: the 24 hours to until (since included, until not). */
export const windowOf = (until: number) => ({ since: until - DAY_MS, until })

export function briefText(input: { date: string; until: number; facts: Fact[]; raised: { kind: string; thread: string; text: string }[]; seats: BriefSeat[]; held: string[]; waiting: string[] | null; older: number }): string {
  const { date, until, raised, seats, held, waiting, older } = input
  const { since } = windowOf(until)
  const facts = input.facts.filter((fact) => fact.at >= since && fact.at < until)
  const of = (kind: string) => facts.filter((fact) => fact.kind === kind)
  const list = (rows: Fact[], empty: string) => (rows.length ? rows.map((row) => '- ' + row.text + (row.seat ? ' (' + row.seat + ')' : '')).join('\n') : empty)
  const completed = of('completed')
  // A hire proposal applied is the hire: said as one, not as a task done.
  const applied = of('applied')
  const lines = [
    '# Brief, ' + date,
    '',
    'The 24 hours to ' + new Date(until).toISOString().slice(0, 16).replace('T', ' ') + ' UTC.',
    '',
    '## Done',
    '',
    ...(applied.length ? [applied.map((row) => '- ' + row.text + '.').join('\n'), ''] : []),
    completed.length ? completed.length + (completed.length === 1 ? ' task' : ' tasks') + ' completed:\n\n' + list(completed, '') : 'No tasks completed.',
    '',
    '## Failed',
    '',
    list(of('failed'), 'No tasks failed.'),
    '',
    '## Seats',
    '',
    'Hired: ' + (of('hired').map((row) => row.text).join(', ') || 'none') + '. Let go: ' + (of('let_go').map((row) => row.seat).join(', ') || 'none') + '.',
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
  return lines.join('\n')
}
