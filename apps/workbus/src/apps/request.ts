// What an app writes during a seat's call carries that seat's request (org.request, seats/request.ts),
// so a seat's work through an app shows on its request's page and in the brief, as its own writes do.
// No forgery: the request is the seat's session's, passed by CodeApps, never the app's to name; and it
// goes only on messages the answer names that the app itself wrote after the call began (by.actor is
// the app's actor, its id past the board's head as the call started). Stamped as the app Worker, as a
// Seat stamps what its seat may post but not label. Pure but for the reads, so scripts/apptool-check.ts
// runs it in node.
import { madeIds, REQUEST } from '../harness/stamp.ts'

type Query = Record<string, unknown>

/** The message ids an answer names: what a write answered ({ message }, { task }, …), a message's id field, or a bare id. */
export function answerIds(value: unknown): string[] {
  const out = new Set(madeIds(value))
  if (typeof value === 'string' && /^\d{1,15}$/.test(value)) out.add(value)
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 3) return
    if (Array.isArray(node)) return node.slice(0, 100).forEach((one) => visit(one, depth + 1))
    const record = node as Record<string, unknown>
    if (typeof record.id === 'string' && /^\d{1,15}$/.test(record.id)) out.add(record.id)
    for (const value of Object.values(record)) visit(value, depth + 1)
  }
  visit(value, 0)
  return [...out].slice(0, 50)
}

/** Whether a message the answer names gets the request: the app's own, made after the call began. */
export function stampable(id: string, view: { id?: string; by?: { actor?: string } } | null | undefined, appActor: string, before: number): boolean {
  return Boolean(view) && view!.id === id && view!.by?.actor === appActor && Number(id) > before
}

/**
 * A write's input without org.request: an app never names a request. What it writes during a seat's
 * call gets that seat's request from its AppHost (apps/request.ts), and nothing else gets one.
 */
export function unrequested(input: string | Query): string | Query {
  if (typeof input === 'string' || !input || typeof input !== 'object') return input
  const labels = (input as { labels?: unknown }).labels
  if (!labels || typeof labels !== 'object') return input
  const { [REQUEST]: _given, ...rest } = labels as Record<string, string>
  return { ...input, labels: rest }
}


/**
 * The request an app's AI call served: the one request of the calls running when it was made. None
 * when no call was running (the app's own HTTP, a schedule), a call had none (a person's), or calls
 * for different requests overlapped, since then which one it served can't be told.
 */
export function requestOfCalls(running: Iterable<string | null>): string | null {
  const requests = new Set(running)
  if (requests.size !== 1) return null
  return [...requests][0] ?? null
}
