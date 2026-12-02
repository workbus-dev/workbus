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
    /** A K2 API token with K2 Consume on the transcripts stream: the store reads its subscription with it (a Worker secret). */
    K2_CONSUME_TOKEN?: string
  }
}
