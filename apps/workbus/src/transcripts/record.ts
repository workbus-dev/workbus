// A session's transcript as K2 records (design/workbus.md §8.1): what the model was given and did in
// each operation, produced by the Session when the operation ends to one K2 stream, by session. A
// record is one thing that happened, in order: the system prompt (when it changes), the wake-up, the
// model's text, each tool call with its arguments, each tool's answer, and how the operation ended.
// Long text is cut (CUT), so a record stays well inside K2's 1 MB. Pure, so it's checked in node
// (scripts/transcript-check.ts).

export const VERSION = 1 as const

export type Kind = 'prompt' | 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'end'

export type TranscriptRecord = {
  v: typeof VERSION
  /** The Session's name (<seat>:<thread>) and its order in it: one record once, whatever K2 delivers twice. */
  session: string
  seq: number
  seat: string
  thread: string
  /** The operation (the wake-up's cursor) and its run record's id (<seat>:<operation>), which joins to runs_v1. */
  operation: string
  run: string
  at: string
  kind: Kind
  text: string
  /** How long the text was before it was cut, when it was. */
  cut?: number
  tool?: { name: string; call: string; ok?: boolean }
  /** The end: how the operation ended, and what it cost. */
  end?: { status: string; reason?: string; model: string | null; steps: number; cost: number; task: string | null; request: string | null }
}

/** The most of a record's text kept, by kind. */
export const CUT: Record<Kind, number> = { prompt: 64_000, user: 32_000, assistant: 32_000, tool_call: 16_000, tool_result: 16_000, end: 2_000 }

/** A message of the session's transcript (seats/session.ts transcript()), with when it happened, when the harness says. */
export type Message = { id: string; role: 'user' | 'assistant' | 'tool'; text: string; tool?: { name: string; call: string; ok?: boolean }; at?: string }

/** A harness's time (Unix ms), plus a duration, as ISO; undefined when it isn't one. */
export function timeOf(ms: unknown, plus?: unknown): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined
  return new Date(ms + (typeof plus === 'number' && Number.isFinite(plus) && plus > 0 ? plus : 0)).toISOString()
}

const kindOf = (message: Message): Kind => (message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : message.tool?.ok === undefined ? 'tool_call' : 'tool_result')

/** Cuts a text to its kind's most, saying how long it was. */
export function cutText(kind: Kind, text: string): { text: string; cut?: number } {
  const most = CUT[kind]
  return text.length > most ? { text: text.slice(0, most), cut: text.length } : { text }
}

/**
 * The records one operation adds, numbered from next: the prompt first when it changed, then each
 * new message in order, then its end. Messages carry their own ids; the caller passes only those
 * not recorded before. Each record's at is its message's own time when the harness gave one (the
 * prompt's, the first message's); input.at (when they're recorded: the operation's end) is the time of
 * a message with none, of the prompt when no message has one, and of the end.
 */
export function recordsOf(input: {
  session: string
  seat: string
  thread: string
  operation: string
  next: number
  at: string
  prompt?: string | null
  messages: readonly Message[]
  end?: TranscriptRecord['end'] | null
}): TranscriptRecord[] {
  const base = { v: VERSION, session: input.session, seat: input.seat, thread: input.thread, operation: input.operation, run: input.seat + ':' + input.operation, at: input.at }
  const out: TranscriptRecord[] = []
  let seq = input.next
  const push = (kind: Kind, text: string, more: Partial<TranscriptRecord> = {}) => out.push({ ...base, seq: seq++, kind, ...cutText(kind, text), ...more })
  if (input.prompt) push('prompt', input.prompt, input.messages[0]?.at ? { at: input.messages[0].at } : {})
  for (const message of input.messages) push(kindOf(message), message.text, { ...(message.tool ? { tool: message.tool } : {}), ...(message.at ? { at: message.at } : {}) })
  if (input.end) push('end', input.end.reason ?? input.end.status, { end: input.end })
  return out
}

/** What K2 takes: the record as JSON bytes, with headers to route on without reading it. */
export function encode(record: TranscriptRecord): { content: Uint8Array; headers: Record<string, string> } {
  return { content: new TextEncoder().encode(JSON.stringify(record)), headers: { v: String(record.v), session: record.session, seat: record.seat, run: record.run, kind: record.kind } }
}

/** A consumed record's content (standard base64 over HTTP, or bytes) read back, or null when it isn't one of ours. */
export function decode(content: string | Uint8Array): TranscriptRecord | null {
  try {
    const bytes = typeof content === 'string' ? Uint8Array.from(atob(content), (char) => char.charCodeAt(0)) : content
    const record = JSON.parse(new TextDecoder().decode(bytes)) as TranscriptRecord
    return record && record.v === VERSION && typeof record.session === 'string' && Number.isInteger(record.seq) && typeof record.run === 'string' ? record : null
  } catch {
    return null
  }
}

/** Records in batches K2 takes in one send() (5 MB a request): by encoded size, under most. */
export function batches<T extends { content: Uint8Array; headers: Record<string, string> }>(records: readonly T[], most = 4_000_000): T[][] {
  const out: T[][] = []
  let batch: T[] = []
  let size = 0
  for (const record of records) {
    const bytes = record.content.byteLength + Object.entries(record.headers).reduce((sum, [key, value]) => sum + key.length + value.length, 0)
    if (batch.length && size + bytes > most) (out.push(batch), (batch = []), (size = 0))
    batch.push(record)
    size += bytes
  }
  if (batch.length) out.push(batch)
  return out
}

/** A session's records in order, each once (K2 delivers at least once). */
export function inOrder(records: readonly TranscriptRecord[]): TranscriptRecord[] {
  const seen = new Map<string, TranscriptRecord>()
  for (const record of records) seen.set(record.session + '#' + record.seq, record)
  return [...seen.values()].sort((a, b) => a.session.localeCompare(b.session) || a.seq - b.seq)
}
