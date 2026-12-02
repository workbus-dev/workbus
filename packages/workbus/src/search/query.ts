// A search's q, parsed (design/workbus.md §11, §12 phase 6): words, "phrases", prefix*, and filters
// (from:, in:, is:, before:, after:). Pure, so the suite checks it directly. User text never reaches
// FTS5 as syntax: each word or phrase becomes one quoted FTS5 string (its quotes doubled), with * after
// it for a prefix, so NEAR, AND, OR, NOT, parentheses, ^, column filters, and stray quotes are only
// ever words. A term with no letter or digit in it is dropped, so a quoted string never comes out empty.

export const KINDS = ['message', 'reply', 'task', 'doc'] as const
export type Kind = (typeof KINDS)[number]
export type Term = { text: string; phrase: boolean; prefix: boolean }
export type Parsed = {
  terms: Term[]
  /** Who wrote it: an actor ID, a handle (without @), or 'me'. Any of them. */
  from: string[]
  /** A channel and everything below it: in:eng matches eng and eng/queue. Any of them. */
  in: string[]
  is: Kind[]
  /** Written before this time (ms), and after this time (ms). */
  before: number | null
  after: number | null
}

export const MAX_Q = 500
const MAX_TERMS = 32
const DAY = 24 * 60 * 60 * 1000
const WORDY = /[\p{L}\p{N}]/u

export class QueryError extends Error {}

/** A date filter's time: YYYY-MM-DD is that day in UTC (before: its start; after: its end), or a full ISO time as it is. */
function timeOf(value: string, edge: 'before' | 'after'): number {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (day) {
    const start = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    if (Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== value) throw new QueryError(edge + ': ' + value + " isn't a date (YYYY-MM-DD)")
    return edge === 'before' ? start : start + DAY
  }
  const at = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN
  if (Number.isNaN(at)) throw new QueryError(edge + ': ' + value + " isn't a date (YYYY-MM-DD) or an ISO time")
  return at
}

/** q as words, phrases, prefixes, and filters. A filter with no value, or a key it doesn't know, is words. */
export function parseQuery(q: string): Parsed {
  if (q.length > MAX_Q) throw new QueryError('q is at most ' + MAX_Q + ' characters')
  const out: Parsed = { terms: [], from: [], in: [], is: [], before: null, after: null }
  const term = (text: string, phrase: boolean, prefix: boolean) => {
    const clean = text.replace(/\s+/g, ' ').trim()
    if (WORDY.test(clean) && out.terms.length < MAX_TERMS) out.terms.push({ text: clean, phrase, prefix })
  }
  // A filter (key:value or key:"value"), a phrase ("…", or " to the end), or a word.
  const token = /([a-z]+):("([^"]*)"?|[^\s"]+)|"([^"]*)"?|([^\s"]+)/gi
  for (const found of q.matchAll(token)) {
    const [, key, raw, quoted, phrase, word] = found
    if (key !== undefined) {
      const value = (quoted ?? raw!).trim()
      const name = key.toLowerCase()
      if (name === 'from' && value) out.from.push(value.replace(/^@/, '').toLowerCase() === 'me' ? 'me' : value.replace(/^@/, ''))
      else if (name === 'in' && value) out.in.push(value.replace(/^#/, '').replace(/\/+$/, '').toLowerCase())
      else if (name === 'is' && value) {
        const kind = value.toLowerCase()
        if (!(KINDS as readonly string[]).includes(kind)) throw new QueryError('is: ' + value + ' is not one of ' + KINDS.join(', '))
        out.is.push(kind as Kind)
      } else if ((name === 'before' || name === 'after') && value) out[name] = timeOf(value, name)
      else term(key + ' ' + value, quoted !== undefined, false)
      continue
    }
    if (phrase !== undefined) {
      term(phrase, true, false)
      continue
    }
    // A bare word's punctuation splits it (NEAR(canary is NEAR and canary); a * at its end makes its last part a prefix.
    const prefix = /\*+$/.test(word!)
    const parts = word!.replace(/\*+$/, '').split(/[^\p{L}\p{N}'._-]+/u).filter(Boolean)
    parts.forEach((part, i) => term(part, false, prefix && i === parts.length - 1))
  }
  return out
}

/** The FTS5 MATCH for the terms: each one a quoted string (a prefix with * after it), all of them required, or (any) one of them. Null when there are none. */
export function matchOf(terms: Term[], any = false): string | null {
  if (terms.length === 0) return null
  return terms.map((one) => '"' + one.text.replace(/"/g, '""') + '"' + (one.prefix ? '*' : '')).join(any ? ' OR ' : ' ')
}

/** Whether q asks anything at all: a word or a filter. */
export const asksSomething = (parsed: Parsed) => parsed.terms.length > 0 || parsed.from.length > 0 || parsed.in.length > 0 || parsed.is.length > 0 || parsed.before !== null || parsed.after !== null
