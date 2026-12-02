// Search by meaning in the suite (search-meaning.test.ts): an embedder that knows a few concepts (app,
// list, recent, posts, …), so a query that shares no words with its answer is still near it, and a
// vector store in memory that filters as Vectorize does ($in, $eq on metadata). It records each call,
// so a test sees what was upserted, deleted, and asked.
import type { Meaning } from '../src/search/meaning.ts'
import { EMBEDDING_MODEL, usageOf } from '../src/search/meaning.ts'

const CONCEPTS: string[][] = [
  ['app', 'apps', 'application', 'tool'],
  ['list', 'lists', 'listing', 'show', 'shows', 'showing'],
  ['recent', 'newest', 'latest', 'new', 'five', 'ten'],
  ['post', 'posts', 'message', 'messages', 'note', 'notes'],
  ['standup', 'daily'],
  ['deploy', 'release', 'ship', 'rollout'],
  ['canary', 'threshold'],
  ['zebra', 'stripes', 'stripe', 'striped', 'animal', 'animals'],
  ['weather', 'rain', 'sunny', 'forecast'],
  ['budget', 'spend', 'cost', 'money'],
]
const STOP = new Set(['the', 'a', 'an', 'that', 'of', 'in', 'is', 'it', 'to', 'and', 'for', 'with', 'on', 'this', 'title', 'none', 'text', 'task', 'search', 'result', 'query'])
const DIMS = 64

export function fakeVector(text: string): number[] {
  const values = new Array<number>(DIMS).fill(0)
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/).filter((one) => one && !STOP.has(one))) {
    const concept = CONCEPTS.findIndex((words) => words.includes(word))
    let dim = concept
    if (concept < 0) {
      let hash = 0
      for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
      dim = CONCEPTS.length + (hash % (DIMS - CONCEPTS.length))
    }
    values[dim]! += 1
  }
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0)) || 1
  return values.map((value) => value / norm)
}

type Stored = { values: number[]; metadata: Record<string, string>; namespace: string }
export const fake = {
  vectors: new Map<string, Stored>(),
  calls: [] as { op: 'upsert' | 'delete' | 'query' | 'embed'; ids?: string[]; namespace?: string; filter?: Record<string, unknown>; texts?: string[] }[],
  /** The next embed throws, as a model that's down would. */
  failNext: false,
  /** The next embed answers one vector short, as a model that drops an input would. */
  shortNext: false,
  /** Texts the model never gives a vector for (with this in them), as one that always rejects a text would. */
  rejects: '',
  /** The model the embedder says it is: a test changes it to see everything embedded again. */
  model: 'fake-embedder',
}

const passes = (metadata: Record<string, string>, filter: Record<string, unknown> | undefined) => {
  for (const [key, rule] of Object.entries(filter ?? {})) {
    const value = metadata[key]
    if (rule && typeof rule === 'object' && '$in' in rule) {
      if (!(rule as { $in: unknown[] }).$in.includes(value)) return false
    } else if (rule && typeof rule === 'object' && '$eq' in rule) {
      if ((rule as { $eq: unknown }).$eq !== value) return false
    } else if (rule !== value) return false
  }
  return true
}

export const fakeMeaning: Meaning = {
  // Orthogonal (nothing in common) scores 0: anything with a concept in common is near enough.
  minScore: 0.1,
  embedder: {
    get model() {
      return fake.model
    },
    async embed(texts, as) {
      fake.calls.push({ op: 'embed', texts })
      if (fake.failNext) {
        fake.failNext = false
        throw new Error('the fake model is down')
      }
      // Usage as EmbeddingGemma 2 reports it: its token count, and neurons at its 154 a million tokens.
      const prompts = texts.map((text) => (as === 'query' ? 'task: search result | query: ' : 'title: none | text: ') + text)
      const tokens = prompts.reduce((sum, prompt) => sum + prompt.split(/\s+/).length, 0)
      // A rejected text gets an empty vector: no vector, to the index.
      const vectors: number[][] = texts.map((text) => (fake.rejects && text.includes(fake.rejects) ? [] : fakeVector(text)))
      if (fake.shortNext) {
        fake.shortNext = false
        vectors.pop()
      }
      return { vectors, usage: usageOf(EMBEDDING_MODEL, prompts, { prompt_tokens: tokens, neurons: (tokens * 154) / 1e6 }) }
    },
  },
  vectors: {
    async upsert(vectors) {
      fake.calls.push({ op: 'upsert', ids: vectors.map((one) => one.id), namespace: vectors[0]?.namespace })
      for (const one of vectors) fake.vectors.set(one.id, { values: one.values, metadata: one.metadata, namespace: one.namespace })
    },
    async deleteByIds(ids) {
      fake.calls.push({ op: 'delete', ids })
      for (const id of ids) fake.vectors.delete(id)
    },
    async query(vector, options) {
      fake.calls.push({ op: 'query', namespace: options.namespace, filter: options.filter })
      const scored = [...fake.vectors]
        .filter(([, one]) => one.namespace === options.namespace && passes(one.metadata, options.filter))
        .map(([id, one]) => ({ id, score: one.values.reduce((sum, value, i) => sum + value * (vector[i] ?? 0), 0) }))
        .sort((a, b) => b.score - a.score)
      return { matches: scored.slice(0, options.topK) }
    },
  },
}

/** The vectors one board holds, by id. */
export const vectorsOf = (namespace: string) => new Map([...fake.vectors].filter(([, one]) => one.namespace === namespace))
