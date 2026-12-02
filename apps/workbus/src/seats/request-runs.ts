// Which runs a request caused (the brief's "Spent", design/workbus.md §5.8): every run that worked
// for it, whatever thread it ran in (a DM, a doc's thread, the spec's thread, a call through an app).
// A run is the request's when its record says so (its session's org.request, kept since this was
// added; a run stamped with none, null, is none's); for a run recorded before (no request field), when the wake-up that started it carried the request (the
// Seat's wakes keep each one's hint: a label, or the person's message that started it); and, as
// before, when it ran in one of the request's threads. The SQL is the Seat's (telemetry_runs and
// wakes) and is checked in node:sqlite (scripts/brief-check.ts).

/** The SQL a Seat reads a request's runs with: bind the request's id twice, then each of its threads. */
export function requestRunsSql(threads: number): string {
  const inThreads = threads ? " OR json_extract(r.record, '$.thread') IN (" + Array.from({ length: threads }, () => '?').join(', ') + ')' : ''
  return (
    'SELECT r.record AS record FROM telemetry_runs r LEFT JOIN wakes w ON w.id = json_extract(r.record, \'$.operation\') ' +
    "WHERE json_extract(r.record, '$.request') = ? " +
    "OR (json_type(r.record, '$.request') IS NULL AND w.request IS NOT NULL AND json_valid(w.request) AND json_extract(w.request, '$.id') = ?)" +
    inThreads +
    ' ORDER BY r.rowid'
  )
}

/** The request page's read of a request's runs (seats/views.ts requestRuns): its threads, and the request itself when it's one. */
export function requestRunsInput(input: { threads?: unknown; request?: unknown } | null | undefined): { threads: string[]; request: string | null } {
  const threads = Array.isArray(input?.threads) ? input.threads.filter((one): one is string => typeof one === 'string' && /^\d{1,16}$/.test(one)).slice(0, 200) : []
  const request = typeof input?.request === 'string' && /^\d{1,16}$/.test(input.request) ? input.request : null
  return { threads, request }
}

/** A Seat's runs for the request page: every run the request caused (as the brief counts them), or, with no request, those in the threads. */
export function runsOfRequest<R>(seat: { runsIn(threads: string[]): Promise<R[]>; runsForRequest(id: string, threads: string[]): Promise<R[]> }, input: { threads: string[]; request: string | null }): Promise<R[]> {
  return input.request ? seat.runsForRequest(input.request, input.threads) : seat.runsIn(input.threads)
}
