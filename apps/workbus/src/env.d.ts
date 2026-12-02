// Bindings wrangler types can't see: a development secret from .dev.vars, which CI doesn't have.
declare namespace Cloudflare {
  interface Env {
    /** wrangler dev only: a board token the server reads with (there's no Access locally). */
    WORKBUS_DEV_TOKEN?: string
    /** How long a seat's running operation may go before its Seat stops it (ms; 15 minutes when unset). */
    WATCHDOG_STALL_MS?: string
    /** How long a ready task for a seat, or in a queue a seat serves, may go unclaimed before the watchdog raises it (ms; 15 minutes when unset). */
    WATCHDOG_UNCLAIMED_MS?: string
    /** How old an open task is before the brief lists it under Waiting (ms; an hour when unset). */
    WATCHDOG_WAITING_MS?: string
    /** How long after an outcome the Watch reads its runs (ms; 5 minutes when unset). */
    OUTCOMES_SETTLE_MS?: string
    /** A Basin SQL token (Basin SQL Read, Catalog Read, R2 Read) the telemetry tool runs its queries with (a Worker secret). */
    BASIN_SQL_TOKEN?: string
    /** vite dev only: a stand-in for Basin SQL's endpoint, for the telemetry tool. */
    BASIN_SQL_URL?: string
    /** What the eval of a proposal to change a seat may spend in all (USD; 0.5 when unset). */
    EVALS_PROPOSAL_CAP?: string
    /** A K2 API token with K2 Consume on the transcripts stream: the store reads its subscription with it (a Worker secret). */
    K2_CONSUME_TOKEN?: string
  }
}
