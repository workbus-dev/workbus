// The Seat's wake queue, as SQL (seat.ts): its table, and which wakes hold a session slot. Kept apart
// from the Durable Object so a check can run the same statements in node (scripts/seat-check.ts).

export const WAKES_DDL = 'create table if not exists wakes (id text primary key, thread text not null, task text, input text not null, state text not null, attempts integer not null default 0, error text, at integer not null, started integer, ended integer, request text)'

/**
 * Threads with a wake running and no session parked on a hold. A wake that runs in a parked thread
 * waits behind the parked operation in its session: that thread is waiting, not working, and holds
 * no slot.
 */
/**
 * Deliveries the Seat acks without queuing a turn. A deleted message, moderated or not, from any
 * rule (a tail's, say): there's nothing to do about one vanishing, and each turn is a model call. A
 * deleted task's root still comes as its task.canceled. And a doc made, edited, or moved, unless a
 * docs rule matched it: a mention or a follow in a doc's body isn't a message to the seat. And a task
 * canceled, to a seat that didn't make it and isn't mentioned (assigned to it, followed, in its queue):
 * there's nothing left to do on it (phase 5's run: Ada woke once for each of three canceled tasks,
 * and stopped). The seat that made it still hears, to plan again.
 */
export const takesNoTurn = (event: { type: string }, rules: readonly string[]) =>
  event.type === 'message.deleted' || (event.type.startsWith('doc.') && !rules.includes('docs')) || (PROGRESS.has(event.type) && rules.length > 0 && rules.every((rule) => /^owned(-\d+)?$/.test(rule))) ||
  (event.type === 'task.canceled' && rules.length > 0 && !rules.some((rule) => /^(owned|mention)(-\d+)?$/.test(rule)))

/**
 * A task the seat made becoming ready or claimed is its plan going as planned: through 'owned'
 * alone, no turn (seven of the operator's fourteen runs in the 2026-12-01 rerun were those, and
 * did nothing). It still hears when one ends (completed, failed, canceled), is held, or comes back.
 */
const PROGRESS = new Set(['task.ready', 'task.claimed'])

export const RUNNING_UNHELD = "select distinct thread from wakes where state = 'running' and thread not in (select thread from wakes where state = 'held')"
