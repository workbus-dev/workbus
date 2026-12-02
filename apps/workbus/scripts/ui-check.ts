// An app's UI frame (src/apps/frame.ts) and its API (src/apps/manifest.ts), in node: the frame's
// document, sandbox, and CSP; the bootstrap, run as a frame runs it, with a real MessageChannel and Cap'n Web, so
// a call from the frame reaches the shell's end; which methods are callable; and what counts as data.
//   node scripts/ui-check.ts
import { readFileSync } from 'node:fs'
import { newMessagePortRpcSession, RpcTarget } from 'capnweb'
import { BASE_CSS, bootstrap, FRAME_CSP, FRAME_SANDBOX, isData, libraryBody, SHELL_CSP, srcdoc } from '../src/apps/frame.ts'
import { callable, codeProblem, RESERVED_METHODS } from '../src/apps/manifest.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}
const library = readFileSync(new URL('../node_modules/capnweb/dist/index.js', import.meta.url), 'utf8')
const tokens = readFileSync(new URL('../../../design/system/tokens.css', import.meta.url), 'utf8')

// -- the frame -------------------------------------------------------------------------------------------
check(FRAME_SANDBOX === 'allow-scripts', 'the frame is sandboxed with scripts alone: no same-origin, forms, popups, or top navigation', FRAME_SANDBOX)
const directives = Object.fromEntries(FRAME_CSP.split(';').map((one) => one.trim().split(/\s+/)).map(([name, ...values]) => [name, values]))
check(directives['default-src']?.join(' ') === "'none'" && directives['connect-src']?.join(' ') === "'none'", "its CSP: default-src 'none', connect-src 'none'", directives)
check(directives['script-src']?.join(' ') === "'unsafe-inline'" && directives['style-src']?.join(' ') === "'unsafe-inline'", 'inline scripts and styles only (no eval, no URLs)')
check(directives['img-src']?.join(' ') === 'data: blob:' && directives['form-action']?.join(' ') === "'none'" && directives['frame-src']?.join(' ') === "'none'" && directives['base-uri']?.join(' ') === "'none'", 'images from data: and blob:, no forms, frames, or base')
check(!/https?:|\*|'self'|unsafe-eval/.test(FRAME_CSP), 'no host, wildcard, self, or eval anywhere in it', FRAME_CSP)
check(SHELL_CSP === "frame-src 'none'", "the shell's documents carry frame-src 'none', so a frame can't navigate itself out")

const hostile = '<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=https://example.com/"><script>fetch("https://example.com")</script></head><body><h1>Hi</h1></body></html>'
const doc = srcdoc(hostile, { tokens, theme: 'dark', library })
const csp = doc.indexOf('http-equiv="Content-Security-Policy"')
check(csp > 0 && csp < doc.indexOf('<script') && csp < doc.indexOf('http-equiv="refresh"') && csp < doc.indexOf('<style'), "the CSP meta comes before anything else in the frame's document: every script, style, and the app's own head", { csp, script: doc.indexOf('<script'), refresh: doc.indexOf('http-equiv="refresh"') })
check(doc.startsWith('<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="') && (doc.match(/<!doctype/gi) ?? []).length === 1, "it opens the document; the app's doctype is dropped")
check(doc.includes(FRAME_CSP.replace(/'/g, "'")) && doc.includes('--bg:') && doc.includes(BASE_CSS), "it carries the CSP, the design system's tokens, and the base")
check(srcdoc('<p>x</p>', { tokens, theme: 'light', library }).includes('data-theme="light"'), 'the theme is the shell’s')
check(!/<\/script/i.test(bootstrap(library)) && !/<\/script/i.test(library), "Cap'n Web and the bootstrap have no </script> to end the frame's script early")
check(!/^export |\nexport \{/m.test(libraryBody(library)) && /newMessagePortRpcSession/.test(libraryBody(library)), "Cap'n Web runs as a classic script: its exports dropped, its functions kept")
let threw = false
try {
  libraryBody(library + '\nimport x from "y"\n')
} catch {
  threw = true
}
check(threw, 'a build with imports is refused, not inlined broken')

// -- the bootstrap, run: a call from the frame reaches the shell's end ----------------------------------------
const listeners: ((event: unknown) => void)[] = []
const parent = { name: 'the shell' }
const frame: Record<string, unknown> = {}
// Run as a frame would: window, parent, and its message listeners are the frame's; the language and
// the web APIs (MessageChannel among them) are this realm's, as they'd be one realm in a browser.
new Function('window', 'parent', 'addEventListener', 'removeEventListener', bootstrap(library))(
  frame,
  parent,
  (type: string, fn: (event: unknown) => void) => type === 'message' && listeners.push(fn),
  (_: string, fn: (event: unknown) => void) => listeners.splice(listeners.indexOf(fn), 1),
)
const workbus = frame.workbus as { call(method: string, ...args: unknown[]): Promise<unknown>; app: Record<string, (...args: unknown[]) => Promise<unknown>> }
check(Boolean(workbus) && typeof workbus.call === 'function' && Object.isFrozen(workbus), 'the frame has window.workbus, frozen')
const calls: unknown[] = []
class Port extends RpcTarget {
  async call(method: string, args: unknown[]) {
    calls.push([method, args])
    return { method, sum: (args as number[]).reduce((a, b) => a + b, 0) }
  }
}
const stranger = new MessageChannel()
for (const fn of [...listeners]) fn({ source: { name: 'someone else' }, data: 'workbus:port', ports: [stranger.port2] })
check(listeners.length === 1, 'a port from anyone but the parent is ignored')
const channel = new MessageChannel()
newMessagePortRpcSession(channel.port1, new Port())
for (const fn of [...listeners]) fn({ source: parent, data: 'workbus:port', ports: [channel.port2] })
const answer = await Promise.race([workbus.call('add', 2, 3), new Promise((resolve) => setTimeout(() => resolve('timed out'), 3000))])
check(JSON.stringify(answer) === JSON.stringify({ method: 'add', sum: 5 }) && JSON.stringify(calls) === JSON.stringify([['add', [2, 3]]]), "a call from the frame reaches the shell's end over Cap'n Web, and its answer comes back", { answer, calls })
const viaApp = await Promise.race([workbus.app.add!(1, 1), new Promise((resolve) => setTimeout(() => resolve('timed out'), 3000))])
check((viaApp as { sum: number }).sum === 2, 'workbus.app.<method>(...) is the same call')
channel.port1.close()
stranger.port1.close()

// -- the API: which methods, and what crosses ----------------------------------------------------------------
const code = { mainModule: 'app.js', modules: { 'app.js': 'export class App {}' }, className: 'App' }
check(codeProblem({ ...code, ui: '<p>hi</p>', methods: ['count', 'add'] }) === null, 'a version may carry a ui and the methods it may call')
check(/one HTML document/.test(codeProblem({ ...code, ui: '' }) ?? '') && /over/.test(codeProblem({ ...code, ui: 'x'.repeat(500_001) }) ?? ''), 'a ui is a document, at most 500 KB')
for (const method of ['fetch', 'alarm', 'constructor', 'webSocketMessage', 'then']) check(/can't be called/.test(codeProblem({ ...code, methods: [method] }) ?? ''), method + ' is never callable')
check(/isn't a method name/.test(codeProblem({ ...code, methods: ['Count'] }) ?? '') && /isn't a method name/.test(codeProblem({ ...code, methods: ['__proto__'] }) ?? '') && /twice/.test(codeProblem({ ...code, methods: ['a', 'a'] }) ?? ''), 'names are plain identifiers, each once')
check(callable({ methods: ['count'] }, 'count') && !callable({ methods: ['count'] }, 'secret') && !callable({}, 'count') && !callable({ methods: ['fetch'] }, 'fetch') && !callable({ methods: ['count'] }, ['count']), "only what head's version names is callable, and never the reserved", [...RESERVED_METHODS].slice(0, 5))
check(isData({ a: [1, 'two', null, true, { b: 2.5 }] }) && isData([]) && isData(null), 'data: JSON values')
check(!isData(() => 1) && !isData({ f: () => 1 }) && !isData(new Date()) && !isData(new Map()) && !isData(Number.NaN) && !isData(undefined) && !isData(new (class Stub {})()), "not data: functions, class instances (a stub among them), NaN, undefined")
let deep: unknown = 1
for (let i = 0; i < 40; i++) deep = [deep]
check(!isData(deep), 'nor anything nested past 32')

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
