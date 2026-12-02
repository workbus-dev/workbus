// Apps as tools (design/workbus.md §7.5), in node: the app:<name> tier as the reconciler checks it,
// a script's apps (the module run against stand-ins), the types the model is told, what a run records,
// and what a version may say about its API.
//   node scripts/apptool-check.ts
import { readFileSync } from 'node:fs'
import { codeProblem } from '../src/apps/manifest.ts'
import { answerIds, stampable, unrequested } from '../src/apps/request.ts'
import { appsTypes, codeModule, codeTool, runCode } from '../src/harness/code.ts'
import { versionFrom } from '../src/harness/app-tools.ts'
import { appsOf, appToolProblems, plan, type AppFacts, type Permission } from '../src/org/rules.ts'
import { APP_CAN } from '../src/org/grant.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 300)))
}
const holds = APP_CAN as Record<string, Permission[]>

// -- the tier ----------------------------------------------------------------------------------------------------
const seatDoc = (tools: string[]) => ({ id: '9', channel: 'org/seats', slug: 'ada', title: 'Ada', revision: 9, text: '', blocks: [{ schema: 'seat', version: 1, data: { tools, can: { 'eng/': ['read'] }, wakes: [] } }] })
const planned = (tools: string[]) => plan([seatDoc(tools)], holds)
check(planned(['board', 'code', 'app:tally']).problems.length === 0 && planned(['board', 'code', 'app:tally']).seats[0]?.tools.includes('app:tally'), 'a seat doc may name app:<name>, with code')
check(/add "code"/.test(planned(['board', 'app:tally']).problems[0]?.why ?? ''), 'an app is called from scripts: app:<name> needs code', planned(['board', 'app:tally']).problems[0]?.why)
for (const bad of ['app:Tally', 'app:', 'app:apps/tally', 'app:a b']) check(/isn't an app's tool/.test(planned(['board', 'code', bad]).problems[0]?.why ?? ''), bad + ' is refused')
check(JSON.stringify(appsOf(['board', 'code', 'app:tally', 'app:notes', 'web'])) === JSON.stringify(['tally', 'notes']), 'the apps a seat names')
const seats = [{ key: 'ada', doc: '9', tools: ['board', 'code', 'app:tally'] }, { key: 'bob', doc: '10', tools: ['board', 'code', 'app:nope'] }, { key: 'cy', doc: '11', tools: ['board'] }]
const docs = [{ id: '9', channel: 'org/seats', slug: 'ada', revision: 9 }, { id: '10', channel: 'org/seats', slug: 'bob', revision: 10 }, { id: '11', channel: 'org/seats', slug: 'cy', revision: 11 }]
const live = appToolProblems(seats, docs, new Map<string, AppFacts>([['tally', { exists: true, live: true }]]))
check(live.refused.has('bob') && !live.refused.has('ada') && /there is no app nope/.test(live.problems[0]?.why ?? '') && live.problems[0]?.path === 'org/seats/bob', 'a seat naming an app that doesn’t exist is refused, saying so; one naming a live app applies', live.problems)
const idle = appToolProblems(seats.slice(0, 1), docs, new Map<string, AppFacts>([['tally', { exists: true, live: false }]]))
check(idle.refused.size === 0 && /app:tally has no live version yet/.test(idle.notices[0]?.why ?? ''), 'an app with no live version applies, with a notice', idle.notices)

// -- a script's apps ------------------------------------------------------------------------------------------------
async function run(code: string, apps: string[], host: (app: string, method: string, args: unknown[]) => unknown) {
  const calls: unknown[] = []
  const APPS = { call: async (app: string, method: string, args: unknown[]) => (calls.push([app, method, args]), host(app, method, args)) }
  const module = await import('data:text/javascript,' + encodeURIComponent(codeModule(code, apps)))
  const response: Response = await module.default.fetch(new Request('https://code/run'), { BOARD: {}, APPS })
  return { ...(await response.json()), calls }
}
const added = await run('async () => { await apps.tally.add(1); return await apps.tally.total() }', ['tally'], (_, method) => (method === 'total' ? 4 : 4))
check(added.result === 4 && JSON.stringify(added.calls) === JSON.stringify([['tally', 'add', [1]], ['tally', 'total', []]]) && JSON.stringify(added.apps) === '["tally"]', 'apps.tally.add(1) is one call on env.APPS, and the run says it called tally', added)
const other = await run('async () => typeof apps.notes', ['tally'], () => null)
check(other.result === 'undefined', 'an app the seat doesn’t name isn’t on apps')
const refused = await run('async () => apps.tally.seed()', ['tally'], () => { throw new Error("seed isn't one of tally's methods (total, add)") })
check(/seed isn't one of/.test(refused.error ?? '') && JSON.stringify(refused.apps) === '["tally"]', "the app's refusal is the script's error", refused.error)
const none = await run('async () => Object.keys(apps).length', [], () => null)
check(none.result === 0, 'a seat with no apps has none')

// -- the types the model is told ---------------------------------------------------------------------------------------
const typed = appsTypes([{ name: 'tally', methods: ['total', 'add'], types: { total: '() => Promise<number>', add: '(by?: number) => Promise<number>' } }, { name: 'notes', methods: ['list'] }])
check(typed.includes('"tally": {') && typed.includes('total: () => Promise<number>') && typed.includes('add: (by?: number) => Promise<number>'), "each app's methods, typed from its version", typed)
check(typed.includes('list: (...args: unknown[]) => Promise<unknown>'), 'a method with no type is (...args: unknown[]) => Promise<unknown>')
check(/as the app \(with its grants, not yours\)/.test(typed) && /live version/.test(typed), 'the model is told whose rights an app call runs with')
check(appsTypes([]) === '' && codeTool({ loader: {} as never, board: () => ({}) }, [{ name: 'tally', methods: ['total'], types: { total: '() => Promise<number>' } }]).description.includes('total: () => Promise<number>'), "the code tool's description carries them")

// -- what a run records ---------------------------------------------------------------------------------------------------
const recorded: unknown[] = []
const loader = { load: (code: { env: Record<string, unknown> }) => ({ getEntrypoint: () => ({ fetch: async () => Response.json({ result: 1, logs: [], apps: Object.keys(code.env).includes('APPS') ? ['tally'] : [] }) }) }) }
const tool = codeTool({ loader: loader as never, board: () => ({}), apps: { names: ['tally'], binding: () => ({}) }, record: (apps, ok) => void recorded.push([apps, ok]) })
await tool.run({ code: 'async () => 1' }, {} as never)
check(JSON.stringify(recorded) === JSON.stringify([[['tally'], true]]), 'a script that called an app records app:tally for the run', recorded)
let env: Record<string, unknown> = {}
await runCode({ loader: { load: (code: { env: Record<string, unknown> }) => ((env = code.env), loader.load(code)) } as never, board: () => 'b' }, 'async () => 1')
check(JSON.stringify(Object.keys(env)) === '["BOARD"]', 'a seat with no apps gets no APPS binding')
const watch = readFileSync(new URL('../src/seats/watch.ts', import.meta.url), 'utf8')
check(/name\.startsWith\('app:'\) \? 'app'/.test(watch), "the brief reads app:<name> as an app's use")

// -- a version's API -----------------------------------------------------------------------------------------------------------
const base = { mainModule: 'a.js', modules: { 'a.js': '' }, className: 'App', methods: ['total', 'add'] }
check(codeProblem({ ...base, types: { total: '() => Promise<number>' }, context: true }) === null, 'a version may type its methods, and ask to be told who calls')
check(/isn't one of its methods/.test(codeProblem({ ...base, types: { seed: '() => void' } }) ?? '') && /one line/.test(codeProblem({ ...base, types: { total: 'x\ny' } }) ?? '') && /true or false/.test(codeProblem({ ...base, context: 'yes' as never }) ?? ''), 'types only for its methods, one line each; context true or false')
const disk = new Map<string, Uint8Array>([['/workspace/apps/t/dist/app.js', new TextEncoder().encode('x')], ['/workspace/apps/t/dist/ui.html', new TextEncoder().encode('<p>')], ['/workspace/apps/t/app.json', new TextEncoder().encode(JSON.stringify({ methods: ['total'], types: { total: '() => Promise<number>' }, context: true }))]])
const files = { readFiles: async (paths: string[]) => paths.map((path) => ({ path, data: disk.get(path)! })), applyFiles: async () => undefined }
const version = await versionFrom(files, 't')
check(typeof version !== 'string' && version.types?.total === '() => Promise<number>' && version.context === true, "the builder's app_install carries app.json's types and context", version)

// -- what an app writes during a seat's call carries that seat's request (apps/request.ts) ----------------------------------
check(JSON.stringify(answerIds({ message: { id: '2185', channel: 'eng/standup', text: 'x' } })) === '["2185"]' && JSON.stringify(answerIds('2186')) === '["2186"]' && JSON.stringify(answerIds({ id: '2187' })) === '["2187"]', 'the ids an answer names: a post’s { message }, a bare id, an id field')
check(JSON.stringify(answerIds([{ message: { id: '1', channel: 'a' } }, { id: '2' }]).sort()) === '["1","2"]' && JSON.stringify(answerIds(42)) === '[]' && JSON.stringify(answerIds({ count: 3 })) === '[]' && JSON.stringify(answerIds('abc')) === '[]', 'from lists too, and nothing from what isn’t an id')
const me = 'worker:workbus-app+app-standup'
check(stampable('2185', { id: '2185', by: { actor: me } }, me, 2180), 'the app’s own message, made during the call, gets the request')
check(!stampable('2185', { id: '2185', by: { actor: 'workbus:user:jared' } }, me, 2180) && !stampable('2185', { id: '2185', by: { actor: 'worker:workbus-app+ada' } }, me, 2180), 'someone else’s message never does (a person’s, or the calling seat’s own)')
check(!stampable('2170', { id: '2170', by: { actor: me } }, me, 2180) && !stampable('2180', { id: '2180', by: { actor: me } }, me, 2180), 'nor the app’s older messages, from before the call')
check(!stampable('2185', null, me, 2180) && !stampable('2185', { id: '2186', by: { actor: me } }, me, 2180), 'nor a message the app Worker can’t read, or another than the one named')

check(JSON.stringify(unrequested({ text: 'x', labels: { 'org.request': '999', team: 'eng' } })) === JSON.stringify({ text: 'x', labels: { team: 'eng' } }) && unrequested('plain') === 'plain', 'an app never names a request: its own org.request is dropped from what it writes')

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
