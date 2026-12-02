// The code tier (src/harness/code.ts), in node: the script's module run against a stand-in board,
// what comes back and its limits, the runner's time limit and deadline, and the Board the script gets
// matching what the model is told and what CodeBoard answers, with no as() among it.
//   node scripts/code-check.ts
import { readFileSync } from 'node:fs'
import { ANSWER_MAX, BOARD_METHODS, CODE_DESCRIPTION, CODE_MAX, CODE_TYPES, codeAnswer, codeModule, LOG_LINES_MAX, runCode } from '../src/harness/code.ts'
import { TOOLS } from '../src/org/rules.ts'
import { REQUEST, stampedWrite, withRequest } from '../src/harness/stamp.ts'
import { ENGINEER, ENGINEER_TEMPLATE } from '../src/org/seed.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}
/** The script's module, run as the Dynamic Worker runs it, with a stand-in env.BOARD that records its calls. */
async function run(code: string, board: Record<string, (...args: unknown[]) => unknown> = {}) {
  const calls: unknown[] = []
  const BOARD = new Proxy({}, { get: (_, method) => (...args: unknown[]) => (calls.push([method, ...args]), (board[method as string] ?? (() => ({ ok: method })))(...args)) })
  const module = await import('data:text/javascript,' + encodeURIComponent(codeModule(code)))
  const response: Response = await module.default.fetch(new Request('https://code/run'), { BOARD })
  return { ...(await response.json()), calls }
}

// -- the script, run ---------------------------------------------------------------------------------------
const one = await run('async () => { const { messages } = await board.messages("eng/x", { limit: 3 }); console.log("read", messages.length); const posted = await board.post("eng/x", "summary"); return { n: messages.length, posted } }', {
  messages: () => ({ messages: [{ id: '1' }, { id: '2' }] }),
  post: (channel, text) => ({ message: { id: '9', channel, text } }),
})
check(JSON.stringify(one.result) === JSON.stringify({ n: 2, posted: { message: { id: '9', channel: 'eng/x', text: 'summary' } } }) && JSON.stringify(one.logs) === JSON.stringify(['read 2']), 'a script reads and posts through board, and its answer and logs come back', one)
check(JSON.stringify(one.calls) === JSON.stringify([['messages', 'eng/x', { limit: 3 }], ['post', 'eng/x', 'summary']]), 'each board call is one call on env.BOARD, its arguments as given', one.calls)
const nested = await run('async () => [await board.tasks.create({ channel: "eng", text: "t" }), await board.docs.at("docs/x")]')
check(JSON.stringify(nested.calls.map((call: unknown[]) => call[0])) === JSON.stringify(['tasksCreate', 'docsAt']), 'board.tasks and board.docs are tasksCreate, docsAt, …', nested.calls)
const shape = await run('async () => ({ as: typeof board.as, narrow: typeof board.narrow, channel: typeof board.channel, setWake: typeof board.setWake, frozen: Object.isFrozen(board) && Object.isFrozen(board.tasks) })')
check(JSON.stringify(shape.result) === JSON.stringify({ as: 'undefined', narrow: 'undefined', channel: 'undefined', setWake: 'undefined', frozen: true }), 'the board has no as(), narrow(), channel(), or wakes, and is frozen: a script writes as its seat alone', shape.result)
const failing = await run('async () => { console.log("before"); await board.post("ops", "x"); return 1 }', { post: () => Promise.reject(new Error("forbidden: this token can't post in ops")) })
check(failing.error === "forbidden: this token can't post in ops" && JSON.stringify(failing.logs) === JSON.stringify(['before']), "a refusal comes back as the script's error, with its logs", failing)
const thrown = await run('async () => { throw new Error("boom") }')
check(thrown.error === 'boom', 'a throw is an error, not a crash')
const body = await run('const x = 2\nreturn x * 3')
check(body.result === 6, 'a bare body is wrapped in an async function')
const chatty = await run('async () => { for (let i = 0; i < 1000; i++) console.log("line " + i + " " + "x".repeat(100)) }')
check(chatty.logs.length <= LOG_LINES_MAX && chatty.logs.join('').length <= 16_000, 'logs stop at ' + LOG_LINES_MAX + ' lines and 16 KB', { lines: chatty.logs.length })

// -- what the model reads back ---------------------------------------------------------------------------------
check(codeAnswer({ result: 'x'.repeat(40_000) }).text.length < ANSWER_MAX + 100 && /cut at/.test(codeAnswer({ result: 'x'.repeat(40_000) }).text), 'a long answer is cut, saying so')
const answered = codeAnswer({ error: 'boom', logs: ['a', 'b'] })
check(answered.isError === true && /^Error: boom/.test(answered.text) && /Logs:\na\nb/.test(answered.text), "an error is the tool's answer, marked as one, with the logs")
check(codeAnswer({ result: { a: 1 } }).isError === undefined, 'a result is not an error')

// -- the runner: its limits ---------------------------------------------------------------------------------------
const deadlines: number[] = []
const never = { load: () => ({ getEntrypoint: () => ({ fetch: () => new Promise<Response>(() => {}) }) }) }
const started = Date.now()
const slow = await runCode({ loader: never as never, board: (deadline) => (deadlines.push(deadline), {}), timeoutMs: 300 }, 'async () => { for (;;) {} }')
check(/ran longer than 0.3 seconds/.test(slow.error ?? '') && Date.now() - started < 2000, 'a script past its time is stopped, as its answer', slow)
check(deadlines.length === 1 && Math.abs(deadlines[0]! - (started + 300)) < 100, "its board is made with the run's deadline, after which it refuses", deadlines.map((d) => d - started))
let loaded: any = null
const capture = { load: (code: unknown) => ((loaded = code), { getEntrypoint: () => ({ fetch: async () => Response.json({ result: 1, logs: [] }) }) }) }
await runCode({ loader: capture as never, board: () => 'the board' }, 'async () => 1')
check(loaded?.globalOutbound === null && JSON.stringify(Object.keys(loaded.env)) === '["BOARD"]' && loaded.env.BOARD === 'the board' && loaded.limits?.cpuMs > 0, "the Dynamic Worker has no network, the seat's board as its only binding, and a CPU limit", { globalOutbound: loaded?.globalOutbound, env: Object.keys(loaded?.env ?? {}), limits: loaded?.limits })
check(/at most/.test((await runCode({ loader: capture as never, board: () => ({}) }, 'x'.repeat(CODE_MAX + 1))).error ?? '') && /pass an async/.test((await runCode({ loader: capture as never, board: () => ({}) }, '  ')).error ?? ''), 'a script too long, or empty, is refused before it loads')

// -- the Board: what the model is told, what the module calls, what CodeBoard answers --------------------------------
const source = readFileSync(new URL('../src/harness/code-board.ts', import.meta.url), 'utf8')
const served = [...source.matchAll(/^  ([a-z][A-Za-z]*)\(/gm)].map((match) => match[1])
check(JSON.stringify([...served].sort()) === JSON.stringify([...BOARD_METHODS].sort()), 'CodeBoard answers exactly the methods the script may call', { served, BOARD_METHODS })
const module = codeModule('async () => 1')
check(BOARD_METHODS.every((method) => module.includes('call("' + method + '")')), 'and the module calls each of them')
const told = ['me(', 'post(', 'reply(', 'read(', 'messages(', 'threads(', 'edit(', 'react(', 'label(', 'unread(', 'create(', 'list(', 'at(']
check(told.every((name) => CODE_TYPES.includes(name)) && !/\bas\(|narrow\(|claim\(/.test(CODE_TYPES) && CODE_DESCRIPTION.includes(CODE_TYPES), 'the model is told that Board, typed, and nothing it lacks (no as, narrow, or claim)')
check(!/\bfor\b/.test(source.slice(source.indexOf('tasksCreate'), source.indexOf('tasksList'))), "a script's task is never assigned or claimed: that's the board tools', by the seat's rules")

// -- the request a script's writes carry (org.request, as the board tools stamp it) ------------------------------------
check(JSON.stringify(withRequest({ team: 'eng', [REQUEST]: 'forged' }, '42')) === JSON.stringify({ team: 'eng', [REQUEST]: '42' }) && JSON.stringify(withRequest({ [REQUEST]: 'forged' }, null)) === '{}', "a write carries the operation's request, never one the script names")
const writes: unknown[] = []
const labelled = await stampedWrite('42', async (labels) => (writes.push(labels), { message: { id: '7', channel: 'eng' } }))
check(JSON.stringify(writes) === JSON.stringify([{ [REQUEST]: '42' }]) && (labelled as any).message.id === '7', 'where the seat may label, the write itself carries it')
const stamps: unknown[] = []
const tries: unknown[] = []
await stampedWrite('42', async (labels) => { tries.push(labels); if (labels[REQUEST]) throw new Error("forbidden: this token can't label in org/"); return { message: { id: '8', channel: 'org' } } }, async (id, request) => void stamps.push([id, request])).catch((error) => tries.push('threw: ' + error.message))
check(JSON.stringify(tries) === JSON.stringify([{ [REQUEST]: '42' }, {}]) && JSON.stringify(stamps) === JSON.stringify([['8', '42']]), 'where it may post but not label, it posts without, and its Seat stamps what it made, as the app')
const none: unknown[] = []
await stampedWrite(null, async (labels) => void none.push(labels))
check(JSON.stringify(none) === '[{}]', 'with no request, nothing is stamped')
const cbSource = readFileSync(new URL('../src/harness/code-board.ts', import.meta.url), 'utf8')
check(['post', 'reply', 'tasksCreate', 'docsCreate'].every((method) => new RegExp('  ' + method + '\\([^)]*\\) \\{\\n(.*\\n){0,2}.*#stamped').test(cbSource)), "CodeBoard's post, reply, tasksCreate, and docsCreate are stamped")

// -- the brief ------------------------------------------------------------------------------------------------------------
const watch = readFileSync(new URL('../src/seats/watch.ts', import.meta.url), 'utf8')
check(/const USES[^\n]*\bcode: 'code'/.test(watch), "the brief's USES says a run that used the code tool used code")

// -- the tier --------------------------------------------------------------------------------------------------------------
check(TOOLS.includes('code'), 'code is a tier a seat doc may name')
check(ENGINEER.tools.includes('code') && ENGINEER_TEMPLATE.tools.includes('code') && !('code' in ENGINEER.approve), "the engineer and its template have it, not behind an approval (its writes are the board tools' own)")

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
