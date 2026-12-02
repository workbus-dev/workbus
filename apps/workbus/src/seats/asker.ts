// Who asked for some work: the principal behind a request (org.request, seats/request.ts), from
// their message. A request made in a seat's DM (dm/<seat>) is private to that seat and the owners,
// so the app reads it there as that seat; anywhere else, as itself.
import type { Board } from '../bus.ts'

/** A request's message: where it is, the thread to answer it in, and the person who wrote it. */
export type Asked = { id: string; root: string; channel: string; principal: string | null; text?: string; deleted?: boolean; attachments?: number }

/** A person's actor, or null for a seat or the app (worker:…). */
export const personOf = (actor: unknown): string | null => (typeof actor === 'string' && actor !== '' && !actor.startsWith('worker:') ? actor : null)

/** The request's message, read as the app, then as each seat (its DM is its own), or null if none can. */
export async function askedOf(app: Board, id: string, seats: string[]): Promise<Asked | null> {
  // As a seat by its key alone (an RPC stub's method, called as it is): its name and handle stay whatever they are.
  const as = (key: string) => (app as unknown as { as(key: string): Board }).as(key)
  for (const reader of [app, ...seats.map(as)]) {
    const read = (await Promise.resolve(reader.message(id, { limit: 1 })).catch(() => null)) as { message?: { id: string; re: string | null; channel: string; text?: string; by?: { actor?: string }; deleted?: boolean; attachments?: unknown[] } } | null
    const message = read?.message
    if (message) return { id: String(message.id), root: String(message.re ?? message.id), channel: message.channel, principal: personOf(message.by?.actor), text: String(message.text ?? ''), deleted: message.deleted === true, attachments: Array.isArray(message.attachments) ? message.attachments.length : 0 }
  }
  return null
}
