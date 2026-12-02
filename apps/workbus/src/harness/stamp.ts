// The principal's request on what a seat writes (seats/request.ts, org.request): the board tools
// (board.ts) and a script's board (code-board.ts) stamp their writes the same way. Pure, so
// scripts/code-check.ts runs it in node.

/** The label of the principal's request a seat's writes belong to (seats/seat.ts requestOf). */
export const REQUEST = 'org.request'

/** Every message or task ID in a write's answer: what it made, to label. */
export function madeIds(value: unknown): string[] {
  const out = new Set<string>()
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 3) return
    if (Array.isArray(node)) return node.forEach((one) => visit(one, depth + 1))
    const record = node as Record<string, unknown>
    if (typeof record.id === 'string' && /^\d+$/.test(record.id) && ('channel' in record || 'task' in record || 'state' in record)) out.add(record.id)
    for (const key of ['message', 'task', 'tasks', 'proposal', 'doc']) if (key in record) visit(record[key], depth + 1)
  }
  visit(value, 0)
  return [...out]
}

/** A write's labels with the request on them: the caller's own org.request never stands (it isn't theirs to set). */
export function withRequest(labels: Record<string, string> | undefined, request: string | null): Record<string, string> {
  const { [REQUEST]: _given, ...rest } = labels ?? {}
  return request ? { ...rest, [REQUEST]: request } : rest
}

/**
 * A write that carries the request's label. Where the seat may post but not label (org/), the board
 * refuses the label: it's made without, then each thing it made is labeled by stamp (the seat's Seat,
 * as the app).
 */
export async function stampedWrite<T>(request: string | null, write: (request: Record<string, string>) => Promise<T>, stamp?: (id: string, request: string) => Promise<unknown>): Promise<T> {
  if (!request) return write({})
  try {
    return await write({ [REQUEST]: request })
  } catch (error) {
    if (!/label/i.test(String(error)) || !stamp) throw error
    const made = await write({})
    for (const id of madeIds(made)) await stamp(id, request)
    return made
  }
}
