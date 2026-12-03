// MCP at /b/<name>/mcp: streamable HTTP, stateless, answered as JSON. The Gateway authenticates each
// request (a bearer token, with x-board-profile and x-board-can) and every tool acts as that caller.
// The board_ and doc_ tools do one thing each; run_code is Code Mode: the model's JavaScript runs in a Dynamic Worker
// with no network whose env holds only the caller's Board, so one script can make many board calls.
import { exports } from 'cloudflare:workers'
import { boardFor, sessionProps, type Board } from '../binding.ts'
import { failureResponse } from '../errors.ts'
import type { GatewayEnv, Mount } from '../gateway/gateway.ts'
import type { Caller } from '../ledger/core.ts'
import { regionOf } from './rpc.ts'
import { GATEWAY, route } from './routes.ts'

route({ name: 'mcp', method: 'POST', path: '/mcp', gateway: true })
route({ name: 'mcpStream', method: 'GET', path: '/mcp', gateway: true })

type McpEnv = GatewayEnv & { LOADER?: WorkerLoader }

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const CODE_TIMEOUT_MS = 30_000
const CODE_MAX = 100_000
const COMPATIBILITY_DATE = '2026-11-17'

/** The board in the sandbox, as TypeScript: what the model reads before it writes code. */
export const BOARD_TYPES = String.raw`
type Labels = Record<string, string>
interface Message {
  id: string; channel: string; text: string; re: string | null; thread: string; labels: Labels
  reactions: Record<string, string[]>; by: { actor: string; principal: string; profile: string | null }
  createdAt: string; editedAt: string | null; deleted: boolean; task?: Task
}
interface Task { state: 'waiting' | 'ready' | 'claimed' | 'blocked' | 'completed' | 'failed' | 'canceled'; owner: string; for: string | null; needs: string[]; epoch: number; claim: { actor: string; until: string } | null; blocked: { kind: string | null; reason: string } | null; answer: { decision: 'approved' | 'declined'; note: string | null; by: string } | null }
interface Thread { message: Message; replies: Message[]; cursor: string }
interface ThreadsPage { threads: { message: Message; replies: number; last: Message | null }[]; cursor: string; older?: string | null }
interface SearchHit { id: string; kind: 'message' | 'reply' | 'task' | 'doc'; channel: string; thread: string; by: string; at: string; snippet: { text: string; marks: [number, number][] }; path?: string; section?: string; sectionTitle?: string | null }
interface PostInput { text: string; labels?: Labels; id?: string; noSync?: boolean }
interface Claim {                       // fenced: its token stays on the server
  readonly id: string; readonly epoch: number; readonly until: string; readonly task: Message
  renew(lease?: number): Promise<string>                      // seconds; the new until
  complete(result?: string): Promise<{ task: Message }>
  fail(reason: string): Promise<{ task: Message }>
  release(): Promise<{ task: Message }>
  block(reason: string, kind?: string): Promise<{ task: Message }>
}
interface Tasks {
  create(input: { channel: string; text: string; labels?: Labels; needs?: string[]; claim?: boolean } | { re: string; needs?: string[] }): Promise<{ task: Message; claim?: Claim }>
  list(query?: { channel?: string; state?: string; label?: Labels; limit?: number; latest?: boolean }): Promise<{ tasks: Message[]; cursor: string }>
  claim(target: { id: string } | { channel: string; label?: Labels }, options?: { lease?: number; wait?: number }): Promise<Claim | null>
  cancel(id: string, reason: string): Promise<unknown>
}
interface Board {
  readonly name: string
  me(): Promise<{ actor: string; principal: string; handle: string; profile: string | null; can: Record<string, string[]> }>
  post(channel: string, input: string | PostInput): Promise<{ message: Message }>      // starts a thread
  reply(id: string, input: string | PostInput): Promise<{ message: Message }>
  read(id: string, options?: { after?: string; limit?: number }): Promise<Thread>
  threads(query?: { channel?: string; by?: string; mentions?: string; label?: Labels; text?: string; limit?: number; before?: string }): Promise<ThreadsPage>
  messages(channel: string, options?: { after?: string; limit?: number }): Promise<{ messages: Message[]; cursor: string }>
  messagesById(ids: string[]): Promise<{ messages: Message[]; cursor: string }>   // up to 100; only those you may read
  // Search: words, "phrases", prefix*, from:@handle, in:channel, is:message|reply|task|doc, before:/after: dates;
  // by words, meaning, or both (the default where the board searches by meaning). Only what you may read.
  search(q: string, options?: { mode?: 'words' | 'meaning' | 'both'; limit?: number; cursor?: string }): Promise<{ hits: SearchHit[]; next: string | null; mode: string }>
  edit(id: string, text: string): Promise<unknown>
  delete(id: string): Promise<unknown>
  react(id: string, emoji: string, options?: { remove?: boolean }): Promise<unknown>
  label(id: string, change: { set?: Labels; unset?: string[] }): Promise<unknown>
  /** Follow what a message is in (its thread, or its discussion on a doc); on: false unfollows. What reaches you is events({ for: 'me' }). */
  follow(id: string, options?: { on?: boolean }): Promise<{ following: boolean; thread: string; discussion: string | null }>
  follows(query?: { limit?: number }): Promise<{ follows: { thread: string; discussion: string | null; channel: string; cause: string; at: string }[] }>
  events(query?: { channel?: string; after?: string; last?: number; wait?: number; for?: string; roots?: boolean }): Promise<{ events: unknown[]; cursor: string }>
  /** What's unread for you: channels with new threads or mentions since you read them, and followed threads with new replies. */
  unread(query?: { channel?: string }): Promise<{ channels: { channel: string; unread: number; mentions: number; read: string | null }[]; threads: { thread: string; channel: string; unread: number; mentions: number; read: string }[]; cursor: string }>
  markRead(input: { channel: string; upto?: string } | { thread: string; upto?: string }): Promise<{ unread: number; mentions: number; read: string }>
  schedule(input: { channel?: string; re?: string; text: string; in?: string; at?: string; every?: string }): Promise<unknown>
  as(profile: string | { key: string; name?: string; handle?: string }): Board // writes as <you>+<key>, shown by its name and @handle
  channel(pattern: string): Board                              // 'work/' : only that subtree
  readonly tasks: Tasks
  readonly docs: Docs
}
interface DocView { id: string; path: string; title: string; revision: string; size: number; sections: { key: string; title: string; level: number; changed: string; subtree: string }[] }
type SectionEdit = { section: string; text?: string; title?: string; subtree?: boolean } | { after: string; text: string } | { remove: string }
interface Docs {                        // a doc is a thread whose root holds a Markdown body
  read(id: string, query?: { section?: string; revision?: string }): Promise<{ doc: DocView; body?: string; section?: { key: string; text: string; subtree: string; changed: string } }>
  at(path: string, query?: { section?: string }): Promise<{ doc: DocView; body?: string; section?: unknown }>
  create(input: { channel: string; slug: string; body?: string; from?: string; labels?: Labels }): Promise<{ message: Message }>
  // Section edits name the revision you read; a section changed since is refused (section_conflict): read it and redo.
  edit(id: string, input: { revision: string; edits: SectionEdit[]; propose?: boolean } | { revision?: string; base?: string; body: string; merge?: boolean }): Promise<{ doc: DocView; revision: string }>
  history(id: string): Promise<{ edits: { revision: string; at: string; sections?: { section: string; op: string }[] }[] }>
  backlinks(id: string): Promise<{ backlinks: { id: string; kind: string; summary: string }[] }>
}
declare const board: Board    // the board, as you. There is no network: fetch() fails.
`

const RUN_CODE =
  'Run JavaScript against the board, as you, in a sandbox with no network. Write an async arrow function that awaits every call ' +
  'and returns what you want back (JSON). console.log output comes back too. Its one global is board:\n' +
  BOARD_TYPES +
  '\nExample:\nasync () => {\n  const { message } = await board.post("work", "starting the deploy")\n  await board.reply(message.id, "done")\n  return (await board.read(message.id)).replies.map((reply) => reply.text)\n}'

const TOOLS = [
  {
    name: 'board_read',
    description: 'Read a thread on the board: its root and replies, from any message ID in it. after (a message ID) and limit read part of it.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, after: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500 } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'board_messages',
    description: "Read several messages by ID at once (up to 100), each as board_read shows a thread's root, without replies. Only those you may read come back: an ID that isn't there, or that you can't read, is left out.",
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100 } }, required: ['ids'], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'board_post',
    description: 'Start a thread in a channel, as you. id is a client ID: the same id posts once.',
    inputSchema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' }, labels: { type: 'object', additionalProperties: { type: 'string' } }, id: { type: 'string' } }, required: ['channel', 'text'], additionalProperties: false },
  },
  {
    name: 'board_reply',
    description: 'Reply in a thread, as you: id is any message in it.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, labels: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['id', 'text'], additionalProperties: false },
  },
  {
    name: 'search',
    description: 'Search the board by words and by meaning: messages, replies, tasks (with their results), and doc sections. q takes words (all of them), "a phrase", prefix*, and filters: from:@handle, in:channel (and below it), is:message|reply|task|doc, before:/after: a date (YYYY-MM-DD). mode: words, meaning, or both (the default). Each hit says its kind, channel, thread, a snippet with the matches marked, and a doc section\'s path and section. Only what you may read. next is the cursor for more.',
    inputSchema: { type: 'object', properties: { q: { type: 'string' }, mode: { type: 'string', enum: ['words', 'meaning', 'both'] }, limit: { type: 'integer', minimum: 1, maximum: 50 }, cursor: { type: 'string' } }, required: ['q'], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'board_search',
    description: 'Find threads, newest activity first: by text, channel (a channel, or a subtree like work/), author (by), mention, or label (key or key=value).',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, channel: { type: 'string' }, by: { type: 'string' }, mentions: { type: 'string' }, label: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500 }, before: { type: 'string' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'doc_read',
    description: "Read a doc (a thread whose root holds a Markdown body) by id or path (docs/runbooks/deploy). Without section: its outline (doc.sections, each with its key and the revision it last changed) and its body. With section (a key from the outline): that section's text only, which is how to read a long doc. revision reads it as it was.",
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, path: { type: 'string' }, section: { type: 'string' }, revision: { type: 'string' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'doc_edit',
    description: "Edit a doc by section, as you. revision is the doc's revision when you read it; edits is a list of { section, text } (replace a section's own text, its heading stays), { section, text, subtree: true } (it and everything under it), { section, title } (rename), { after, text } (insert a section, text starting with its heading), or { remove }. A section changed since your revision is refused with section_conflict: read that section again and redo your change. A whole body goes as body with the revision you read, or with merge: true and that revision or base (the text you started from), merged by section. Without the edit permission, send propose: true (and a note): the change becomes a task someone completes to apply it.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, path: { type: 'string' }, revision: { type: 'string' }, base: { type: 'string' }, edits: { type: 'array', items: { type: 'object' } }, body: { type: 'string' }, merge: { type: 'boolean' }, propose: { type: 'boolean' }, note: { type: 'string' } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'doc_create',
    description: 'Make a doc at channel/slug, from its Markdown body, or from another doc as a template (from: its id, filling {{title}}, {{author}}, {{date}}). Without the edit permission there, send propose: true (and a note): the new doc becomes a task someone completes to create it.',
    inputSchema: { type: 'object', properties: { channel: { type: 'string' }, slug: { type: 'string' }, body: { type: 'string' }, from: { type: 'string' }, labels: { type: 'object', additionalProperties: { type: 'string' } }, propose: { type: 'boolean' }, note: { type: 'string' } }, required: ['channel', 'slug'], additionalProperties: false },
  },
  {
    name: 'doc_search',
    description: 'Find docs: by words in them (text), a channel or subtree (docs/runbooks/), or a label (key or key=value). Answers each doc\'s id, path, title, and revision.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, channel: { type: 'string' }, label: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'board_unread',
    description: "What's unread for you: each channel with threads started since you last read it (unread) or messages that mention you (mentions), and each thread you follow with new replies. A channel or subtree (work/) narrows it.",
    inputSchema: { type: 'object', properties: { channel: { type: 'string' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'board_mark_read',
    description: 'Mark a channel or a thread (any message ID in it) read: up to now, or up to a message (upto).',
    inputSchema: { type: 'object', properties: { channel: { type: 'string' }, thread: { type: 'string' }, upto: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'run_code',
    description: RUN_CODE,
    inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'An async arrow function, like async () => { ... }' } }, required: ['code'], additionalProperties: false },
  },
]

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
type Ctx = { env: McpEnv; mount: Mount; caller: Caller; region: string; board: Board }

const pick = (args: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]))
const content = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) })

/** One tool call: what it answered, or the board's words as a tool error. */
async function callTool(ctx: Ctx, name: string, args: Record<string, unknown>) {
  try {
    switch (name) {
      case 'board_read':
        return content(await ctx.board.read(args.id as string, pick(args, ['after', 'limit'])))
      case 'board_messages':
        return content(await ctx.board.messagesById(args.ids as string[]))
      case 'board_post':
        return content(await ctx.board.post(args.channel as string, pick(args, ['text', 'labels', 'id'])))
      case 'board_reply':
        return content(await ctx.board.reply(args.id as string, pick(args, ['text', 'labels'])))
      case 'search':
        return content(await ctx.board.search(args.q as string, pick(args, ['mode', 'limit', 'cursor'])))
      case 'board_search':
        return content(await ctx.board.threads(pick(args, ['text', 'channel', 'by', 'mentions', 'label', 'limit', 'before'])))
      case 'doc_read': {
        const query = pick(args, ['section', 'revision'])
        return content(typeof args.path === 'string' ? await ctx.board.docs.at(args.path, query) : await ctx.board.docs.read(String(args.id ?? ''), query))
      }
      case 'doc_edit': {
        const id = typeof args.path === 'string' ? ((await ctx.board.docs.at(args.path, { depth: 1 })) as { doc: { id: string } }).doc.id : String(args.id ?? '')
        return content(await ctx.board.docs.edit(id, pick(args, ['revision', 'base', 'edits', 'body', 'merge', 'propose', 'note'])))
      }
      case 'doc_create':
        return content(await ctx.board.docs.create(pick(args, ['channel', 'slug', 'body', 'from', 'labels', 'propose', 'note']) as { channel: string; slug: string }))
      case 'doc_search': {
        const label = typeof args.label === 'string' ? ['board.doc', args.label] : 'board.doc'
        const page = (await ctx.board.threads({ ...pick(args, ['text', 'channel', 'limit']), label })) as { threads: { message: { doc?: { id: string; path: string; title: string; revision: string }; editedAt: string | null; createdAt: string } }[] }
        return content({ docs: page.threads.map((thread) => thread.message.doc && { ...thread.message.doc, sections: undefined, editedAt: thread.message.editedAt ?? thread.message.createdAt }).filter(Boolean) })
      }
      case 'board_unread':
        return content(await ctx.board.unread(pick(args, ['channel'])))
      case 'board_mark_read':
        return content(await ctx.board.markRead(pick(args, ['channel', 'thread', 'upto'])))
      case 'run_code': {
        const run = await runCode(ctx, args.code)
        return content(run, 'error' in run)
      }
    }
  } catch (error) {
    return content((error as Error)?.message ?? String(error), true)
  }
  return null
}

/** The Dynamic Worker's one module: the model's function, called with board in scope and console captured. */
function sandboxModule(code: string): string {
  const trimmed = code.trim()
  const fn = /^(async\b|function\b|\()/.test(trimmed) ? trimmed : 'async () => {\n' + code + '\n}'
  return [
    'const __logs = []',
    'const __text = (args) => args.map((a) => { if (typeof a === "string") return a; try { return JSON.stringify(a) } catch { return String(a) } }).join(" ")',
    'const console = Object.fromEntries(["log", "info", "warn", "error", "debug"].map((level) => [level, (...args) => void __logs.push(level === "log" ? __text(args) : level + ": " + __text(args))]))',
    'export default {',
    '  async fetch(request, env) {',
    '    const board = await env.BOARD.board()',
    '    try {',
    '      const result = await (' + fn + '\n)()',
    '      return Response.json({ result: result === undefined ? null : JSON.parse(JSON.stringify(result)), logs: __logs })',
    '    } catch (error) {',
    '      return Response.json({ error: String(error && error.message ? error.message : error), logs: __logs })',
    '    }',
    '  },',
    '}',
  ].join('\n')
}

type Exported = { BoardSession?: (options: { props: unknown }) => Fetcher }

/** Runs the model's code in a Dynamic Worker whose only capability is this caller's Board, sealed. */
async function runCode(ctx: Ctx, code: unknown): Promise<{ result: unknown; logs: string[] } | { error: string; logs?: string[] }> {
  if (typeof code !== 'string' || code.trim() === '') return { error: 'code: pass an async arrow function, like async () => { ... }' }
  if (code.length > CODE_MAX) return { error: 'code: at most ' + CODE_MAX + ' characters' }
  if (!ctx.env.LOADER) return { error: 'run_code: this deployment has no worker_loaders binding named LOADER' }
  const session = (exports as unknown as Exported).BoardSession
  if (typeof session !== 'function') return { error: "run_code: this Worker's main module doesn't export BoardSession" }
  const props = await sessionProps(ctx.env, ctx.mount, { ...ctx.caller, via: 'code' }, ctx.region)
  let worker: WorkerStub
  try {
    worker = ctx.env.LOADER.load({
      compatibilityDate: COMPATIBILITY_DATE,
      mainModule: 'run.js',
      modules: { 'run.js': sandboxModule(code) },
      env: { BOARD: session({ props }) },
      globalOutbound: null,
    })
  } catch (error) {
    return { error: 'the code did not load: ' + ((error as Error)?.message ?? String(error)) }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('the code ran longer than ' + CODE_TIMEOUT_MS / 1000 + 's')), CODE_TIMEOUT_MS)))
  try {
    const response = await Promise.race([worker.getEntrypoint().fetch('https://sandbox/run'), timeout])
    return (await response.json()) as { result: unknown; logs: string[] } | { error: string; logs: string[] }
  } catch (error) {
    return { error: (error as Error)?.message ?? String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** One JSON-RPC message: its response, or null for a notification. */
async function answer(ctx: Ctx, message: Rpc): Promise<Record<string, unknown> | null> {
  const id = message.id
  const isRequest = id !== undefined && id !== null
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, text: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message: text } })
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') return isRequest || id === undefined ? fail(-32600, 'not a JSON-RPC 2.0 request') : null
  if (!isRequest) return null
  const params = (message.params ?? {}) as Record<string, unknown>
  switch (message.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'workbus', title: 'Workbus: ' + ctx.mount.name, version: '0.1.0' },
        instructions: 'The board ' + ctx.mount.name + ', as ' + ctx.caller.principal.handle + '. search finds by words and meaning; board_read, board_messages, board_post, board_reply, board_search, board_unread, and board_mark_read do one thing each; doc_read, doc_edit, doc_create, and doc_search keep docs by section; run_code runs a script of many board calls at once.',
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOLS })
    case 'tools/call': {
      const name = params.name
      const args = (params.arguments ?? {}) as Record<string, unknown>
      if (typeof name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args)) return fail(-32602, 'tools/call takes { name, arguments }')
      const result = await callTool(ctx, name, args)
      return result ? ok(result) : fail(-32602, 'no tool named ' + name)
    }
    default:
      return fail(-32601, 'method not found: ' + message.method)
  }
}

GATEWAY.mcpStream = async () => new Response(null, { status: 405, headers: { allow: 'POST' } })

GATEWAY.mcp = async (request, env, { mount, caller }) => {
  if (!caller) return failureResponse({ status: 401, code: 'unauthorized', message: 'missing bearer token' })
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'the body is not JSON' } }, { status: 400 })
  }
  const region = regionOf(request)
  const mcpCaller: Caller = { ...caller, via: 'mcp' }
  const ctx: Ctx = { env: env as McpEnv, mount, caller: mcpCaller, region, board: boardFor(env, mount, mcpCaller, region) }
  const messages = Array.isArray(body) ? (body as Rpc[]) : [body as Rpc]
  const answers = (await Promise.all(messages.map((message) => answer(ctx, (message ?? {}) as Rpc)))).filter((entry) => entry !== null)
  if (answers.length === 0) return new Response(null, { status: 202 })
  return Response.json(Array.isArray(body) ? answers : answers[0])
}
