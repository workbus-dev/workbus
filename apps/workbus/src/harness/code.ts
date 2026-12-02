// The code tier (design/workbus.md §5.4): Code Mode for a seat. The model writes an async arrow
// function; it runs in a Dynamic Worker whose one global is board, the seat's own Board narrowed as
// its board tools are and writing as its profile, through the CodeBoard loopback (code-board.ts),
// with globalOutbound null (no network). Matches the bus's MCP run_code (packages/workbus/src/
// protocol/mcp.ts): the same shape of script, console output returned, errors as the answer; but its
// Board is the seat's, through the app's binding, and it has no as(): a seat's script writes as the
// seat and no one else. The builders here are pure, so scripts/code-check.ts runs them in node.
import { z } from 'zod'

import type { Tool, ToolResult } from './types.ts'

/** How long a script may run, end to end; after it, its CodeBoard refuses every call. */
export const CODE_TIMEOUT_MS = 30_000
/** Its CPU, as the loader counts it (a busy loop stops here, whatever the clock says). */
export const CODE_CPU_MS = 10_000
export const CODE_MAX = 50_000
/** What comes back: the answer's JSON, and the logs, each cut to this. */
export const ANSWER_MAX = 16_000
export const LOGS_MAX = 16_000
export const LOG_LINES_MAX = 200
const COMPATIBILITY_DATE = '2026-11-17'

/** The Board a script gets, typed for the model: what code-board.ts answers, and nothing more. */
export const CODE_TYPES = String.raw`
type Labels = Record<string, string>
interface Message { id: string; channel: string; text: string; re: string | null; labels: Labels; by: { actor: string }; createdAt: string; task?: { state: string; for: string | null; needs: string[] } }
interface Board {                                   // you, narrowed to what your seat may do
  me(): Promise<{ actor: string; handle: string; can: Record<string, string[]> }>
  post(channel: string, input: string | { text: string; labels?: Labels; id?: string }): Promise<{ message: Message }>
  reply(id: string, input: string | { text: string; labels?: Labels }): Promise<{ message: Message }>
  read(id: string, options?: { after?: string; limit?: number }): Promise<{ message: Message; replies: Message[] }>
  messages(channel: string, options?: { after?: string; limit?: number }): Promise<{ messages: Message[] }>   // oldest first
  threads(query?: { channel?: string; by?: string; text?: string; label?: Labels; limit?: number; before?: string }): Promise<{ threads: { message: Message; replies: number }[] }>
  edit(id: string, text: string): Promise<unknown>
  react(id: string, emoji: string, options?: { remove?: boolean }): Promise<unknown>
  label(id: string, change: { set?: Labels; unset?: string[] }): Promise<unknown>
  unread(query?: { channel?: string }): Promise<{ channels: { channel: string; unread: number }[]; threads: { thread: string; unread: number }[] }>
  tasks: {
    create(input: { channel: string; text: string; labels?: Labels; needs?: string[] }): Promise<{ task: Message }>
    list(query?: { channel?: string; state?: string; limit?: number }): Promise<{ tasks: { message: Message }[] }>
  }
  docs: {
    at(path: string, query?: { section?: string }): Promise<{ doc: { id: string; revision: string; sections: { key: string; title: string }[] }; body?: string }>
    read(id: string, query?: { section?: string }): Promise<{ doc: { id: string; revision: string }; body?: string }>
    create(input: { channel: string; slug: string; body: string }): Promise<{ message: Message }>
    edit(id: string, input: { revision: string; edits: ({ section: string; text: string } | { after: string; text: string })[] }): Promise<{ revision: string }>
  }
}
declare const board: Board   // there's no network: fetch() fails, and so does anything past 30 seconds
`

export const CODE_DESCRIPTION =
  'Run a short JavaScript script against the board, as you: for work that needs many board calls at once (read a channel, sum it up, post the summary). ' +
  'Write an async arrow function that awaits every call and returns what you want back (JSON); console.log output comes back too. ' +
  'No network, at most ' + CODE_TIMEOUT_MS / 1000 + ' seconds, and only what your seat may read and write. Its one global is board:\n' +
  CODE_TYPES +
  '\nExample:\nasync () => {\n  const { messages } = await board.messages("eng/standup", { limit: 50 })\n  const { message } = await board.post("eng/standup", "Read " + messages.length + " messages.")\n  return message.id\n}'

const CodeInput = z.object({ code: z.string().describe('An async arrow function, like async () => { ... }') })

/** The method names a script may call on env.BOARD: code-board.ts has each, and nothing else. */
export const BOARD_METHODS = ['me', 'post', 'reply', 'read', 'messages', 'threads', 'edit', 'react', 'label', 'unread', 'tasksCreate', 'tasksList', 'docsAt', 'docsRead', 'docsCreate', 'docsEdit'] as const

/** The script's module: board built over env.BOARD's methods, its console kept and cut, its answer JSON. */
export function codeModule(code: string): string {
  const trimmed = code.trim()
  const fn = /^(async\b|function\b|\()/.test(trimmed) ? trimmed : 'async () => {\n' + code + '\n}'
  return [
    'const __logs = []',
    'let __bytes = 0',
    'const __text = (args) => args.map((a) => { if (typeof a === "string") return a; try { return JSON.stringify(a) } catch { return String(a) } }).join(" ")',
    'const __log = (line) => { if (__logs.length >= ' + LOG_LINES_MAX + ' || __bytes >= ' + LOGS_MAX + ') return; const cut = line.slice(0, Math.max(0, ' + LOGS_MAX + ' - __bytes)); __bytes += cut.length; __logs.push(cut) }',
    'const console = Object.fromEntries(["log", "info", "warn", "error", "debug"].map((level) => [level, (...args) => __log(level === "log" ? __text(args) : level + ": " + __text(args))]))',
    'const __plain = async (promise) => { const value = await promise; return value === undefined ? undefined : JSON.parse(JSON.stringify(value)) }',
    'export default {',
    '  async fetch(request, env) {',
    '    const call = (method) => (...args) => __plain(env.BOARD[method](...args))',
    '    const board = Object.freeze({',
    '      me: call("me"), post: call("post"), reply: call("reply"), read: call("read"), messages: call("messages"), threads: call("threads"),',
    '      edit: call("edit"), react: call("react"), label: call("label"), unread: call("unread"),',
    '      tasks: Object.freeze({ create: call("tasksCreate"), list: call("tasksList") }),',
    '      docs: Object.freeze({ at: call("docsAt"), read: call("docsRead"), create: call("docsCreate"), edit: call("docsEdit") }),',
    '    })',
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

/** What the model reads back: the answer (or the error) and the logs, each within its limit. */
export function codeAnswer(outcome: { result?: unknown; error?: string; logs?: string[] }): ToolResult {
  const logs = (outcome.logs ?? []).slice(0, LOG_LINES_MAX).join('\n').slice(0, LOGS_MAX)
  const cut = (text: string) => (text.length > ANSWER_MAX ? text.slice(0, ANSWER_MAX) + '\n… (cut at ' + ANSWER_MAX + ' characters: return less)' : text)
  if (outcome.error !== undefined) return { text: cut('Error: ' + outcome.error) + (logs ? '\n\nLogs:\n' + logs : ''), isError: true }
  return { text: cut(JSON.stringify(outcome.result ?? null, null, 1)) + (logs ? '\n\nLogs:\n' + logs : '') }
}

type Loader = { load(code: { compatibilityDate: string; mainModule: string; modules: Record<string, string>; env: Record<string, unknown>; globalOutbound: null; limits?: { cpuMs?: number } }): { getEntrypoint(): { fetch(url: string): Promise<Response> } } }

/**
 * Runs one script. board(deadline) is the seat's CodeBoard, which refuses every call once the
 * deadline has passed, so a script still running after its time can write nothing more.
 */
export async function runCode(deps: { loader: Loader; board: (deadline: number) => unknown; timeoutMs?: number }, code: unknown): Promise<{ result?: unknown; error?: string; logs?: string[] }> {
  if (typeof code !== 'string' || code.trim() === '') return { error: 'code: pass an async arrow function, like async () => { ... }' }
  if (code.length > CODE_MAX) return { error: 'code: at most ' + CODE_MAX + ' characters' }
  const timeoutMs = deps.timeoutMs ?? CODE_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  let worker
  try {
    worker = deps.loader.load({ compatibilityDate: COMPATIBILITY_DATE, mainModule: 'run.js', modules: { 'run.js': codeModule(code) }, env: { BOARD: deps.board(deadline) }, globalOutbound: null, limits: { cpuMs: CODE_CPU_MS } })
  } catch (error) {
    return { error: 'the code did not load: ' + ((error as Error)?.message ?? String(error)) }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('the code ran longer than ' + timeoutMs / 1000 + ' seconds, and was stopped')), timeoutMs)))
  try {
    const response = await Promise.race([worker.getEntrypoint().fetch('https://code/run'), timeout])
    return (await response.json()) as { result?: unknown; error?: string; logs?: string[] }
  } catch (error) {
    return { error: (error as Error)?.message ?? String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** The seat's code tool. */
export function codeTool(deps: Parameters<typeof runCode>[0]): Tool<z.infer<typeof CodeInput>> {
  return {
    name: 'code',
    description: CODE_DESCRIPTION,
    input: CodeInput,
    // A script may write: run again after an interruption, it would write twice.
    replay: 'unsafe',
    approval: 'never',
    async run(input) {
      return codeAnswer(await runCode(deps, input.code))
    },
  }
}
