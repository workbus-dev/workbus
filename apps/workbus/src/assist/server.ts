// Ask and Summarize, served (design/workbus.md §12 phase 6 step 6): POST /api/ask { q } and POST
// /api/summarize { thread }, for the board's owner alone (server.ts checks the role, as the bus has it,
// before either runs). Everything is read as the person asking, through env.BUS with their Access
// assertion (vite dev: the dev token, or x-dev-token), never as the app: search, each hit's thread or
// doc section, the thread to summarize. Haiku is asked through the org's gateway (as evals/judge.ts
// does), with { seat: 'ask' } or { seat: 'summarize' } in its metadata, and no tools. What each call
// cost goes to the Watch (Ops shows it); a thread's summary is kept there too, by its last message.
import { costOf } from '../apps/manifest.ts'
import { ASK_HITS, ASSIST_MODEL, NOTHING_FOUND, askPrompt, bound, boundThread, keepCitations, NOT_A_TASK, plainTitle, summarizePrompt, summaryKey, taskLine, type TaskFacts, type Answer, type Source } from './model.ts'

const GATEWAY = 'workbus'
const BYOK_ALIAS = 'workbus-anthropic'
const BOARD = 'bus'
/** Room for Haiku's thinking and its answer (thinking counts toward max_tokens): a few sentences of answer. */
const ASK_MAX_TOKENS = 3000
const SUMMARIZE_MAX_TOKENS = 2500

type Env = { BUS: { fetch(request: Request): Promise<Response> }; AI: unknown; WATCH: { getByName(name: string): unknown } }
type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
export type AssistKind = 'ask' | 'summarize'
type Watch = {
  assistRecord(kind: AssistKind, tokens: number, cost: number): Promise<void>
  summaryGet(thread: string, last: string): Promise<SummaryAnswer | null>
  summaryPut(thread: string, last: string, answer: SummaryAnswer): Promise<void>
}
export type SummaryAnswer = { thread: string; last: string; answer: Answer; omitted: number; at: string }
type Message = { id: string; text: string; re: string | null; deleted?: boolean; by: { actor: string }; author?: { handle?: string } | null; task?: TaskFacts | null }

const watchOf = (env: Env) => env.WATCH.getByName(BOARD) as unknown as Watch
const json = (value: unknown, status = 200) => Response.json(value, { status })

/** A read of the bus as the person asking: their Access assertion, or in vite dev the dev token (x-dev-token: someone else). */
async function asPerson<T>(env: Env, request: Request, path: string): Promise<{ ok: boolean; status: number; body: T | null }> {
  const headers = new Headers()
  const assertion = request.headers.get('cf-access-jwt-assertion')
  const token = import.meta.env?.DEV ? (request.headers.get('x-dev-token') ?? (env as { WORKBUS_DEV_TOKEN?: string }).WORKBUS_DEV_TOKEN) : undefined
  if (assertion) headers.set('cf-access-jwt-assertion', assertion)
  else if (token) headers.set('authorization', 'Bearer ' + token)
  else return { ok: false, status: 401, body: null }
  const response = await env.BUS.fetch(new Request('https://bus.internal/b/' + BOARD + path, { headers }))
  return { ok: response.ok, status: response.status, body: (await response.json().catch(() => null)) as T | null }
}

/** The gateway failed (or its fetch threw): ask and summarize answer 502 with what happened. */
class ModelError extends Error {}
const asked = async <T>(call: () => Promise<T>): Promise<T | Response> => {
  try {
    return await call()
  } catch (error) {
    return json({ error: error instanceof ModelError ? error.message : 'the model could not be asked: ' + String((error as Error)?.message ?? error) }, 502)
  }
}

/** One answer from Haiku through the gateway, no tools: its text and what it cost. */
async function haiku(env: Env, seat: AssistKind, prompt: { system: string; user: string }, maxTokens: number): Promise<{ text: string; tokens: number; cost: number }> {
  const binding = env.AI as { fetch(url: string, init: RequestInit): Promise<Response> }
  const response = await binding.fetch('https://workers-binding.ai/ai-gateway/gateways/' + GATEWAY + '/anthropic/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'cf-aig-metadata': JSON.stringify({ seat }), 'cf-aig-collect-log': 'true', 'cf-aig-byok-alias': BYOK_ALIAS },
    body: JSON.stringify({ model: ASSIST_MODEL.slice(ASSIST_MODEL.indexOf('/') + 1), max_tokens: maxTokens, system: prompt.system, messages: [{ role: 'user', content: prompt.user }] }),
  })
  const text = await response.text()
  if (!response.ok) throw new ModelError('the model could not be asked: the gateway answered ' + response.status)
  let body: { usage?: Usage; content?: { type: string; text?: string }[]; stop_reason?: string }
  try {
    body = JSON.parse(text) as typeof body
  } catch {
    throw new ModelError("the model could not be asked: the gateway's answer couldn't be read")
  }
  const usage = body.usage ?? {}
  const tokens = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
  const cost = costOf(ASSIST_MODEL, usage)
  await watchOf(env).assistRecord(seat, tokens, cost)
  // Haiku 5.5 thinks first (adaptive, on by default), and its thinking counts toward max_tokens: one
  // that thought to the end of it says nothing, which is a failed answer, not an empty one.
  const said = (body.content ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('').trim()
  if (!said) throw new ModelError('the model could not be asked: it gave no answer' + (body.stop_reason ? ' (it stopped at ' + body.stop_reason + ')' : ''))
  return { text: said, tokens, cost }
}

const who = (message: Message) => '@' + (message.author?.handle ?? message.by.actor)

/** The board's handles, read as the person (GET /actors): a task's owner, assignee, and who answered it are actor IDs. */
async function handlesOf(env: Env, request: Request): Promise<(actor: string) => string> {
  const read = await asPerson<{ actors?: { id: string; handle?: string | null }[] }>(env, request, '/actors').catch(() => null)
  const handles = new Map((read?.body?.actors ?? []).filter((one) => one.handle).map((one) => [one.id, one.handle!]))
  return (actor) => handles.get(actor) ?? actor.replace(/^.*[:+]/, '')
}
/** A thread root's record, kept apart from its text (the prompt renders it as a sealed, unquoted line): its task's, or that it's no task. */
const recordOf = (message: Message, handle: (actor: string) => string) => (message.task ? taskLine(message.task, handle) : NOT_A_TASK)
/** What one hit is in, read as the person: a message with its thread around it, or a doc's section. */
async function sourceOf(env: Env, request: Request, handles: () => Promise<(actor: string) => string>, hit: { id: string; kind: string; thread: string; path?: string | null; section?: string | null; sectionTitle?: string | null }): Promise<Source | null> {
  if (hit.kind === 'doc') {
    const read = await asPerson<{ doc?: { path: string; title: string }; section?: { text: string }; body?: string }>(env, request, '/docs/' + hit.id + (hit.section ? '?section=' + encodeURIComponent(hit.section) : ''))
    if (!read.ok || !read.body) return null
    const text = read.body.section?.text ?? read.body.body ?? ''
    const path = read.body.doc?.path ?? hit.path ?? ''
    return { cite: path + ' § ' + (plainTitle(hit.sectionTitle || hit.section || read.body.doc?.title || '') || 'top'), kind: 'doc', title: path, text, link: { kind: 'doc', id: hit.id, section: hit.section ?? null } }
  }
  const read = await asPerson<{ message: Message; replies: Message[] }>(env, request, '/messages/' + hit.thread + '?limit=500')
  if (!read.ok || !read.body) return null
  const all = [read.body.message, ...read.body.replies].filter((message) => !message.deleted)
  const at = all.findIndex((message) => message.id === hit.id)
  if (at < 0) return null
  // Handles only when the thread is a task's: a thread of plain messages, or a doc, asks GET /actors nothing.
  const handle = all[0]!.task ? await handles() : (actor: string) => actor
  // The message with a little of what came before and after it, and the thread's root for context.
  const shown = at === 0 ? all.slice(0, 3) : [all[0]!, ...all.slice(Math.max(1, at - 2), at + 3)]
  const text = shown.map((message) => (message.id === hit.id ? '[this one] ' : '') + who(message) + ': ' + message.text.replace(/\s+/g, ' ').trim()).join('\n')
  return { cite: '#' + hit.id, kind: 'message', title: 'in #' + hit.thread, text, link: { kind: 'message', thread: hit.thread, id: hit.id }, record: recordOf(all[0]!, handle) }
}

/** POST /api/ask { q }: search (both), read what each hit is in, and ask Haiku, citing; nothing found means no call. */
export async function ask(env: Env, request: Request): Promise<Response> {
  const input = (await request.json().catch(() => null)) as { q?: unknown } | null
  const q = typeof input?.q === 'string' ? input.q.trim() : ''
  if (!q || q.length > 500) return json({ error: 'q is the question: 1 to 500 characters' }, 400)
  const found = await asPerson<{ hits: { id: string; kind: string; thread: string; path?: string | null; section?: string | null; sectionTitle?: string | null }[] }>(env, request, '/search?mode=both&limit=' + ASK_HITS + '&q=' + encodeURIComponent(q))
  if (!found.ok) return json({ error: 'search answered ' + found.status }, 502)
  const hits = found.body?.hits ?? []
  let actors: Promise<(actor: string) => string> | null = null
  const handles = () => (actors ??= handlesOf(env, request))
  const sources = bound((await Promise.all(hits.map((hit) => sourceOf(env, request, handles, hit).catch(() => null)))).filter((one): one is Source => one !== null))
  if (sources.length === 0) return json({ q, answer: NOTHING_FOUND, sources: [], asked: false })
  const said = await asked(() => haiku(env, 'ask', askPrompt(q, sources), ASK_MAX_TOKENS))
  if (said instanceof Response) return said
  return json({ q, answer: keepCitations(said.text, sources), sources: sources.map((one) => ({ cite: one.cite, link: one.link })), asked: true, cost: said.cost })
}

/** POST /api/summarize { thread }: what a thread came to, read as the person; kept by its last message, so asking again costs nothing until it moves on. */
export async function summarize(env: Env, request: Request): Promise<Response> {
  const input = (await request.json().catch(() => null)) as { thread?: unknown } | null
  const thread = typeof input?.thread === 'string' && /^[1-9]\d{0,15}$/.test(input.thread) ? input.thread : null
  if (!thread) return json({ error: 'thread is a message ID' }, 400)
  const read = await asPerson<{ message: Message; replies: Message[] }>(env, request, '/messages/' + thread + '?limit=500')
  if (!read.ok || !read.body) return json({ error: read.status === 404 ? 'no such thread' : 'the thread answered ' + read.status }, read.status === 404 ? 404 : 502)
  const root = read.body.message
  const replies = read.body.replies.filter((message) => !message.deleted)
  const last = String(replies.at(-1)?.id ?? root.id)
  const record = recordOf(root, root.task ? await handlesOf(env, request) : (actor) => actor)
  // Kept by the last message and the task's record: an approval or a completion adds no reply.
  const key = summaryKey(last, record)
  const kept = await watchOf(env).summaryGet(root.id, key)
  if (kept) return json({ ...kept, cached: true })
  const bounded = boundThread({ id: root.id, text: root.text, by: who(root), record }, replies.map((message) => ({ id: message.id, text: message.text, by: who(message) })))
  const said = await asked(() => haiku(env, 'summarize', summarizePrompt(bounded), SUMMARIZE_MAX_TOKENS))
  if (said instanceof Response) return said
  const given = [bounded.root, ...bounded.replies].map((message) => ({ cite: '#' + message.id, link: { kind: 'message' as const, thread: root.id, id: message.id } }))
  const answer: SummaryAnswer = { thread: root.id, last, answer: keepCitations(said.text, given), omitted: bounded.omitted, at: new Date().toISOString() }
  await watchOf(env).summaryPut(root.id, key, answer)
  return json({ ...answer, cached: false, cost: said.cost })
}
