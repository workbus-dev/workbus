// Search by meaning (design/workbus.md §12 phase 6 step 3): what the keyword index holds (each
// message, task, and doc section) embedded with Workers AI into one Vectorize index, a namespace per
// board, so a query that shares no words with its answer still finds it. The pieces here are pure but
// the Workers AI one: chunking, vector IDs, the fusion of two rankings, and the doc boost.
import type { Kind } from './query.ts'

/** The embedding model: EmbeddingGemma 2, 768 dimensions, 8,192 input tokens, and it says what each call used. */
export const EMBEDDING_MODEL = '@cf/google/embeddinggemma-2'
/**
 * A chunk's size in characters: about 750 tokens. The model takes 8,192, but a vector stands for all
 * of its text, so a smaller chunk ranks for what it's about rather than being near everything a long
 * section says. A doc is already one entry per section; this splits only a long section or message.
 */
export const CHUNK_CHARS = 3000
/** Texts a Workers AI call embeds at once. */
export const EMBED_BATCH = 50
/** Reciprocal rank fusion's k. */
export const RRF_K = 60

/** Workers AI's price for a model, per million input tokens (its pricing page), and for a thousand neurons. */
const PRICE_PER_M_TOKENS: Record<string, number> = { '@cf/google/embeddinggemma-2': 0.0017, '@cf/google/embeddinggemma-300m': 0.012, '@cf/baai/bge-m3': 0.012 }
const USD_PER_1000_NEURONS = 0.011

/**
 * What embedding cost: the tokens (as the model said, or estimated at four characters each) and
 * dollars; usd is null when the model's price isn't known (it gave no neurons and isn't priced here),
 * never a silent $0.
 */
export type Usage = { tokens: number; usd: number | null; estimated: boolean }

/** Texts as vectors, for a document (what's indexed) or a query. */
export type Embedder = { model: string; embed(texts: string[], as: 'document' | 'query'): Promise<{ vectors: number[][]; usage: Usage }> }

/** The part of a Vectorize index the search uses (its binding has it). */
export type VectorStore = {
  upsert(vectors: { id: string; values: number[]; namespace: string; metadata: Record<string, string> }[]): Promise<unknown>
  deleteByIds(ids: string[]): Promise<unknown>
  query(vector: number[], options: { topK: number; namespace: string; filter?: Record<string, unknown>; returnMetadata?: 'none' | 'indexed' | 'all' }): Promise<{ matches: { id: string; score: number }[] }>
}

/**
 * Search by meaning for a deployment: what embeds, where the vectors go, and the least similarity a
 * hit needs (below it, a vector is only the nearest of what's unrelated).
 */
export type Meaning = { embedder: Embedder; vectors: VectorStore; minScore?: number; band?: number }

/**
 * What a hit needs, for EmbeddingGemma 2, measured on a dev board (nine queries over 245 entries):
 * its cosines run high and close together, the answer 0.70 to 0.85 and the unrelated 0.58 to 0.70,
 * so no one number divides them. A hit needs at least MIN_SCORE (a query about nothing on the board
 * topped out at 0.62), and to be within BAND of the best match: what's about the query stands out,
 * and the rest sit together below it.
 */
export const MIN_SCORE = 0.65
export const BAND = 0.06

type Ai = { run(model: string, input: unknown): Promise<unknown> }

/**
 * Search by meaning on Workers AI and Vectorize: the AI binding embeds (EmbeddingGemma's prompts: a
 * query as a search query, a document with its title), the Vectorize binding keeps the vectors.
 */
export function workersAiMeaning(ai: Ai, vectors: VectorStore, model = EMBEDDING_MODEL, minScore = MIN_SCORE, band = BAND): Meaning {
  return {
    vectors,
    minScore,
    band,
    embedder: {
      model,
      async embed(texts, as) {
        const prompts = texts.map((text) => (as === 'query' ? 'task: search result | query: ' + text : 'title: none | text: ' + text))
        // EmbeddingGemma 300m takes { text } and answers { data }; EmbeddingGemma 2 takes { input } and answers OpenAI's shape, with its usage.
        const answer = (await ai.run(model, model.endsWith('embeddinggemma-2') ? { input: prompts } : { text: prompts })) as { data: number[][] | { embedding: number[] }[]; usage?: { prompt_tokens?: number; neurons?: number } }
        const out = answer.data.map((one) => (Array.isArray(one) ? one : one.embedding))
        if (out.length !== texts.length) throw new Error('the embedding model answered ' + out.length + ' vectors for ' + texts.length + ' texts')
        return { vectors: out, usage: usageOf(model, prompts, answer.usage) }
      },
    },
  }
}

/** Tokens at a model's listed price, or null for a model whose price isn't known. */
const priced = (model: string, tokens: number): number | null => (Object.hasOwn(PRICE_PER_M_TOKENS, model) ? (tokens / 1e6) * PRICE_PER_M_TOKENS[model]! : null)

/** What a call cost: the model's own count when it gives one, else four characters a token at its listed price. */
export function usageOf(model: string, prompts: string[], given?: { prompt_tokens?: number; neurons?: number }): Usage {
  if (given?.prompt_tokens !== undefined) {
    const usd = given.neurons !== undefined ? (given.neurons / 1000) * USD_PER_1000_NEURONS : priced(model, given.prompt_tokens)
    return { tokens: given.prompt_tokens, usd, estimated: false }
  }
  const tokens = prompts.reduce((sum, prompt) => sum + Math.ceil(prompt.length / 4), 0)
  return { tokens, usd: priced(model, tokens), estimated: true }
}

/**
 * A text in chunks of at most max characters, each one's own vector: split at paragraphs, then
 * sentences, then spaces, so a chunk ends where the text pauses. A title goes on each chunk, so each
 * one says what it's part of.
 */
export function chunksOf(body: string, max = CHUNK_CHARS, title: string | null = null): string[] {
  const text = body.replace(/\s+$/g, '').replace(/^\s+/, '')
  const head = title ? title + '\n' : ''
  const room = Math.max(200, max - head.length)
  if (!text) return []
  if (text.length <= room) return [head + text]
  const out: string[] = []
  let rest = text
  while (rest.length > room) {
    const window = rest.slice(0, room)
    const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf('\n'))
    const at = cut > room * 0.5 ? cut + 1 : window.lastIndexOf(' ') > room * 0.5 ? window.lastIndexOf(' ') : room
    out.push(head + rest.slice(0, at).trim())
    rest = rest.slice(at).trim()
  }
  if (rest) out.push(head + rest)
  return out
}

/** A vector's ID, from the board, its entry, and its chunk: under Vectorize's 64 bytes, and the same each time, so an edit replaces it. */
export async function vectorId(board: string, key: string, chunk: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(board + '\n' + key)))
  return [...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, '0')).join('') + ':' + chunk
}

/** Reciprocal rank fusion: each list's rank r gives 1 / (k + r); keys in both get both. Best first, ties by first seen. */
export function fuse(lists: string[][], k = RRF_K): { key: string; score: number }[] {
  const scores = new Map<string, number>()
  for (const list of lists) list.forEach((key, rank) => scores.set(key, (scores.get(key) ?? 0) + 1 / (k + rank + 1)))
  return [...scores].map(([key, score]) => ({ key, score })).sort((a, b) => b.score - a.score)
}

/**
 * Whether a doc's path or section title says what was asked: the boost a spec gets over messages that
 * only mention it. It names at least half the query's words (the common ones aren't counted): one of
 * one, one of two ("standup spec": apps/standup), two of four. A long question with one word that
 * happens to be in a path ("… in the morning brief?" and ops/briefs/…) doesn't lift every doc there
 * over what answers it.
 */
export function namesIt(entry: { kind: Kind; path: string | null; sectionTitle: string | null }, words: string[]): boolean {
  if (entry.kind !== 'doc' || words.length === 0) return false
  const named = ((entry.path ?? '') + ' ' + (entry.sectionTitle ?? '')).toLowerCase()
  return words.filter((word) => named.includes(word.toLowerCase())).length >= namedNeeds(words.length)
}

/** How many of a query's words a doc's path or section title has to have to be lifted: half, rounded up. */
export const namedNeeds = (words: number) => Math.ceil(words / 2)

/**
 * Vectorize's filter for a query: within the caller's channels when the list fits in its 2 KiB, and
 * the kinds asked for. channels says whether the channels are in it: when they aren't, the query reads
 * more, and the index and the read as the caller decide.
 */
export function vectorFilter(channels: string[], kinds: Kind[]): { filter?: Record<string, unknown>; channels: boolean } {
  const kind = kinds.length ? { kind: { $in: kinds } } : {}
  const whole = { channel: { $in: channels }, ...kind }
  if (JSON.stringify(whole).length < 1900) return { filter: whole, channels: true }
  return kinds.length ? { filter: kind, channels: false } : { channels: false }
}
