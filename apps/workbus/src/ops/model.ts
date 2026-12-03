// The Ops views' numbers (design/workbus.md §8.7, §9.3), from the app's own data: each Seat's runs
// by day, the Watch's outcomes and its failures and lapses, and each app's AI spend. Pure, so it's
// checked in node (scripts/ops-check.ts). Basin SQL is for analysis and the telemetry tool; the
// app reads its own (a Basin query takes about 2 s).

export type RunDay = { day: string; seat: string; runs: number; cost: number; failed: number }
export type OutcomeRow = { at: string; kind: string; result: string; seat: string | null; task: string | null; thread: string; cost: number | null; msToDone: number | null; charter?: string | null }
export type CharterRuns = { seat: string; charter: string | null; runs: number; cost: number; failed: number; first: string; last: string }
/** A seat under one charter (its doc's revision): before and after a change. */
export type ByCharter = CharterRuns & { completed: number; failedTasks: number; perTask: number | null }
export type Lapse = { at: number; kind: 'failed' | 'expired'; seat: string | null; task: string | null; text: string }
export type AppSpend = { name: string; title: string; period: string; spent: number; calls: number; month: number | null }

/**
 * What search's embedding cost on one board (its SearchIndex's status, read from GET /search as the
 * owner): indexing and queries, tokens and dollars, and how far its meaning backfill is. error when it
 * couldn't be read (another board's token in dev, say); on false where the board isn't searched by meaning.
 */
export type SearchCost = {
  board: string
  on: boolean
  model: string | null
  embedded: number
  pending: number
  index: { tokens: number; usd: number; calls: number }
  query: { tokens: number; usd: number; calls: number }
  estimated: boolean
  error?: string
}

export type Ops = {
  since: string
  days: string[]
  seats: string[]
  runs: RunDay[]
  outcomes: { day: string; seat: string; result: string; count: number }[]
  completed: { seat: string; tasks: number; cost: number; perTask: number | null; meanMsToDone: number | null }[]
  failures: (Lapse | { at: number; kind: 'run_failed'; seat: string; task: null; text: string })[]
  apps: AppSpend[]
  charters: ByCharter[]
  totals: { runs: number; cost: number; completed: number; failed: number; lapsed: number }
  /** Search's embedding cost, per board searched. */
  search?: SearchCost[]
  /** Ask's and Summarize's spend (Haiku), today and this month, each apart; null when it couldn't be read. */
  assist?: { day: string; month: string; today: AssistPair; thisMonth: AssistPair } | null
}
export type AssistUse = { calls: number; tokens: number; cost: number }
export type AssistPair = { ask: AssistUse; summarize: AssistUse }

const DAY = 24 * 60 * 60 * 1000
/** Each UTC day from since to now, oldest first. */
export const daysFrom = (since: number, now: number) => {
  const out: string[] = []
  for (let at = Date.UTC(new Date(since).getUTCFullYear(), new Date(since).getUTCMonth(), new Date(since).getUTCDate()); at <= now; at += DAY) out.push(new Date(at).toISOString().slice(0, 10))
  return out
}

/** The Ops numbers for days since since: the series filled with zeros for each seat and day, so a chart's bars line up. */
/** Each seat's runs by charter, with the tasks completed and failed under it (their outcomes carry the charter of the run behind them) and cost per completed task. */
export function chartersOf(runs: readonly CharterRuns[], outcomes: readonly OutcomeRow[]): ByCharter[] {
  return runs.map((row) => {
    const mine = outcomes.filter((one) => one.kind === 'task' && one.seat === row.seat && (one.charter ?? null) === row.charter)
    const completed = mine.filter((one) => one.result === 'completed')
    const cost = completed.reduce((sum, one) => sum + (one.cost ?? 0), 0)
    return { ...row, completed: completed.length, failedTasks: mine.filter((one) => one.result === 'failed').length, perTask: completed.length ? cost / completed.length : null }
  })
}

export function opsOf(input: { since: number; now: number; seats: string[]; runs: RunDay[]; outcomes: OutcomeRow[]; lapses: Lapse[]; failedRuns?: { at: number; seat: string; text: string }[]; apps: AppSpend[]; charters?: CharterRuns[] }): Ops {
  const days = daysFrom(input.since, input.now)
  const seats = [...new Set([...input.seats, ...input.runs.map((row) => row.seat)])].sort()
  const key = (day: string, seat: string) => day + ' ' + seat
  const byDay = new Map(input.runs.map((row) => [key(row.day, row.seat), row]))
  const runs = days.flatMap((day) => seats.map((seat) => byDay.get(key(day, seat)) ?? { day, seat, runs: 0, cost: 0, failed: 0 }))
  // Only what happened in these days.
  const outcomes = input.outcomes.filter((outcome) => days.includes(outcome.at.slice(0, 10)))
  const counted = new Map<string, { day: string; seat: string; result: string; count: number }>()
  for (const outcome of outcomes) {
    const day = outcome.at.slice(0, 10)
    const seat = outcome.seat ?? 'people'
    const id = day + ' ' + seat + ' ' + outcome.result
    const row = counted.get(id) ?? { day, seat, result: outcome.result, count: 0 }
    row.count++
    counted.set(id, row)
  }
  // Cost per completed task: a task's completion (not a review, not a proposal), with the runs behind it.
  const done = outcomes.filter((outcome) => outcome.kind === 'task' && outcome.result === 'completed' && outcome.seat)
  const completed = [...new Set(done.map((outcome) => outcome.seat!))].sort().map((seat) => {
    const mine = done.filter((outcome) => outcome.seat === seat)
    const cost = mine.reduce((sum, outcome) => sum + (outcome.cost ?? 0), 0)
    const timed = mine.filter((outcome) => outcome.msToDone !== null)
    return { seat, tasks: mine.length, cost, perTask: mine.length ? cost / mine.length : null, meanMsToDone: timed.length ? Math.round(timed.reduce((sum, outcome) => sum + outcome.msToDone!, 0) / timed.length) : null }
  })
  // A task the principal failed is still its seat's: the outcome says whose (the fact names who failed it).
  const whose = new Map(input.outcomes.flatMap((outcome) => (outcome.task && outcome.seat ? [[outcome.task, outcome.seat] as const] : [])))
  const lapses = input.lapses.filter((lapse) => lapse.at >= input.since).map((lapse) => (lapse.seat || !lapse.task ? lapse : { ...lapse, seat: whose.get(lapse.task) ?? null }))
  const failures = [...lapses, ...(input.failedRuns ?? []).map((run) => ({ ...run, kind: 'run_failed' as const, task: null }))].sort((a, b) => b.at - a.at)
  return {
    since: new Date(input.since).toISOString(),
    days,
    seats,
    runs,
    outcomes: [...counted.values()].sort((a, b) => a.day.localeCompare(b.day) || a.seat.localeCompare(b.seat) || a.result.localeCompare(b.result)),
    completed,
    failures,
    apps: input.apps,
    charters: chartersOf(input.charters ?? [], input.outcomes),
    totals: {
      runs: runs.reduce((sum, row) => sum + row.runs, 0),
      cost: runs.reduce((sum, row) => sum + row.cost, 0),
      completed: done.length,
      failed: lapses.filter((lapse) => lapse.kind === 'failed').length,
      lapsed: lapses.filter((lapse) => lapse.kind === 'expired').length,
    },
  }
}
