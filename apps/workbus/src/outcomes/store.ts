// The Watch's record of outcomes (seats/watch.ts): each kept once by its event's cursor, settled once
// its runs are in (cost up to the outcome), and sent to Basin (outcomes_v1) once settled, as the
// Seat's Totals keeps runs (telemetry/totals.ts): a send that fails stays unsent until the next flush.
import { Draft, Outcome, joins, settle, toRow, type OutcomeRow, type RunLike } from './outcome.ts'
import type { Sql } from '../telemetry/totals.ts'

/** The Pipelines binding for outcomes_v1, or anything with its send(). */
export type OutcomeStream = { send(rows: OutcomeRow[]): Promise<void> }

const DAY_MS = 24 * 60 * 60 * 1000

export class Outcomes {
  readonly sql: Sql
  constructor(sql: Sql) {
    this.sql = sql
    // draft: the event's outcome; outcome: settled (null until its runs are read); due: when to settle it.
    sql.exec(`CREATE TABLE IF NOT EXISTS outcomes (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, seat TEXT, kind TEXT NOT NULL, result TEXT NOT NULL,
      draft TEXT NOT NULL, outcome TEXT, due INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0)`)
    sql.exec('CREATE INDEX IF NOT EXISTS outcomes_at ON outcomes (at)')
    sql.exec('CREATE INDEX IF NOT EXISTS outcomes_seat ON outcomes (seat, at)')
    sql.exec('CREATE INDEX IF NOT EXISTS outcomes_due ON outcomes (due) WHERE outcome IS NULL')
  }

  /** Keep an outcome (once, by its event's cursor), to settle at due. Returns whether it was new. */
  add(input: Draft, due: number): boolean {
    const draft = Draft.parse(input)
    if (this.sql.exec('SELECT 1 FROM outcomes WHERE id = ?', draft.id).toArray().length) return false
    this.sql.exec('INSERT INTO outcomes (id, at, seat, kind, result, draft, due) VALUES (?, ?, ?, ?, ?, ?, ?)', draft.id, Date.parse(draft.at), draft.seat, draft.kind, draft.result, JSON.stringify(draft), joins(draft) ? due : 0)
    return true
  }

  /** The outcomes due to settle by now, oldest first. */
  due(now: number, limit = 50): Draft[] {
    return this.sql.exec('SELECT draft FROM outcomes WHERE outcome IS NULL AND due <= ? ORDER BY at LIMIT ?', now, limit).toArray().map((row) => JSON.parse(String(row.draft)) as Draft)
  }

  /** When the next outcome is due to settle, or null. */
  nextDue(): number | null {
    const [row] = this.sql.exec('SELECT min(due) AS due FROM outcomes WHERE outcome IS NULL').toArray()
    return row?.due === null || row?.due === undefined ? null : Number(row.due)
  }

  /** Settle one with its runs (and, for a review, whose work it reviewed). */
  settle(draft: Draft, runs: readonly RunLike[], seat: string | null = draft.seat): Outcome {
    const outcome = settle(draft, runs, seat)
    this.sql.exec('UPDATE outcomes SET outcome = ?, seat = ? WHERE id = ?', JSON.stringify(outcome), outcome.seat, outcome.id)
    return outcome
  }

  /** Send every settled, unsent outcome to the stream, oldest first, in batches. Returns how many were sent. */
  async flush(stream: OutcomeStream, batch = 100): Promise<number> {
    let sent = 0
    for (;;) {
      const rows = this.sql.exec('SELECT id, outcome FROM outcomes WHERE sent = 0 AND outcome IS NOT NULL ORDER BY at LIMIT ?', batch).toArray()
      if (!rows.length) return sent
      await stream.send(rows.map((row) => toRow(JSON.parse(String(row.outcome)) as Outcome)))
      for (const row of rows) this.sql.exec('UPDATE outcomes SET sent = 1 WHERE id = ?', String(row.id))
      sent += rows.length
    }
  }

  /** Mark outcomes since an ISO time unsent again, for a backfill to Basin (it counts each id once). */
  resend(sinceIso = '0000'): number {
    const since = sinceIso === '0000' ? 0 : Date.parse(sinceIso)
    if (!Number.isFinite(since)) throw new Error('since is an ISO time')
    this.sql.exec('UPDATE outcomes SET sent = 0 WHERE at >= ?', since)
    return this.unsent()
  }

  unsent(): number {
    return Number(this.sql.exec('SELECT count(*) AS n FROM outcomes WHERE sent = 0').toArray()[0]!.n)
  }

  /** Settled outcomes since a time, a seat's or everyone's, newest first. */
  list(query: { seat?: string | null; since?: number; until?: number; limit?: number } = {}): Outcome[] {
    const since = query.since ?? Date.now() - 7 * DAY_MS
    const until = query.until ?? Number.MAX_SAFE_INTEGER
    const limit = Math.min(Math.max(query.limit ?? 500, 1), 2000)
    const rows = query.seat
      ? this.sql.exec('SELECT outcome FROM outcomes WHERE outcome IS NOT NULL AND seat = ? AND at >= ? AND at < ? ORDER BY at DESC LIMIT ?', query.seat, since, until, limit).toArray()
      : this.sql.exec('SELECT outcome FROM outcomes WHERE outcome IS NOT NULL AND at >= ? AND at < ? ORDER BY at DESC LIMIT ?', since, until, limit).toArray()
    return rows.map((row) => JSON.parse(String(row.outcome)) as Outcome)
  }

  /** Per seat and UTC day: how many of each result, the cost behind them, and the mean time to done. */
  days(query: { seat?: string | null; since?: number; until?: number } = {}) {
    return daysOf(this.list({ ...query, limit: 2000 }))
  }
}

export type Day = { day: string; seat: string | null; results: Partial<Record<Outcome['result'], number>>; cost: number; runs: number; done: number; meanMsToDone: number | null }

/** Outcomes by UTC day and seat, oldest first: the Ops views' series (§8.7). */
export function daysOf(outcomes: readonly Outcome[]): Day[] {
  const by = new Map<string, Day & { msSum: number }>()
  for (const outcome of outcomes) {
    const day = outcome.at.slice(0, 10)
    const key = day + ' ' + (outcome.seat ?? '')
    const row = by.get(key) ?? { day, seat: outcome.seat, results: {}, cost: 0, runs: 0, done: 0, meanMsToDone: null, msSum: 0 }
    row.results[outcome.result] = (row.results[outcome.result] ?? 0) + 1
    row.cost += outcome.cost ?? 0
    row.runs += outcome.runs ?? 0
    if (outcome.msToDone !== null) (row.done++, (row.msSum += outcome.msToDone))
    by.set(key, row)
  }
  return [...by.values()]
    .map(({ msSum, ...row }) => ({ ...row, meanMsToDone: row.done ? Math.round(msSum / row.done) : null }))
    .sort((a, b) => a.day.localeCompare(b.day) || String(a.seat).localeCompare(String(b.seat)))
}
