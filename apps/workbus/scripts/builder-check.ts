// The builder (design/workbus.md §7.4), in node: its seat as seeded, its app tools against a
// stand-in workspace and AppHost, and the starter it scaffolds.
//   node scripts/builder-check.ts
import { codeProblem } from '../src/apps/manifest.ts'
import { appTools, nextStep, versionFrom } from '../src/harness/app-tools.ts'
import { APP_DIR, starter } from '../src/harness/app-template.ts'
import { BUILDER, CORE, SEED } from '../src/org/seed.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 300)))
}
const enc = new TextEncoder()

// -- the seat -------------------------------------------------------------------------------------------------
check(SEED.some((doc) => doc.channel === 'org/seats' && doc.slug === 'builder'), 'the builder is seeded, org/seats/builder')
check(JSON.stringify(BUILDER.can) === JSON.stringify({ 'apps/': ['read', 'post', 'react', 'label'] }), 'it posts in apps/ but can’t edit there: every spec doc, and every change to one, is a proposal the principal applies', BUILDER.can)
check(['board', 'computer', 'code', 'sandbox', 'web'].every((tool) => BUILDER.tools.includes(tool)) && BUILDER.occupant.model === 'anthropic/claude-haiku-5-5' && BUILDER.budget.month > 0, 'board, computer, code, sandbox, and web, on Haiku, with a budget')
check(JSON.stringify(BUILDER.wakes) === JSON.stringify(['dm', 'mention', { docs: 'apps/' }]), 'it wakes on its DM, mentions, and apps/’s docs made (a spec applied) or changed (a change request)', BUILDER.wakes)
check(CORE.seats.includes('builder') && CORE.edges.some((edge) => edge.from === 'builder' && edge.kind === 'escalates_to' && edge.to === 'principal'), 'it’s in Core, and escalates to the principal')

// -- the starter --------------------------------------------------------------------------------------------------
const files = starter('tally', 'Tally')
check(['package.json', 'app.json', 'build.mjs', 'src/app.js', 'src/ui.jsx', 'src/people.js', 'README.md'].every((path) => path in files), 'the starter: its class, its UI, people.js, app.json, and build.mjs', Object.keys(files))

// -- who and when, as people read them (src/people.js, run as the frame runs it) ---------------------------------------
const people = await import('data:text/javascript,' + encodeURIComponent(files['src/people.js']!))
check(people.who({ author: { name: 'Jared', handle: 'jared' }, by: { actor: 'workbus:user:jared' } }) === 'Jared' && people.who({ name: 'Ada' }) === 'Ada', 'who: the name, from a message or an author')
check(people.who({ author: { handle: 'ada' } }) === '@ada' && people.who({ by: { actor: 'worker:workbus-app+app-standup' } }) === 'someone' && people.who(null) === 'someone', 'its @handle without a name, and never the actor id')
const now = new Date(2026, 11, 2, 15, 0)
check(people.when(new Date(2026, 11, 2, 4, 53).toISOString(), now) === '4:53 AM', 'when: today is the time (4:53 AM)', people.when(new Date(2026, 11, 2, 4, 53).toISOString(), now))
check(people.when(new Date(2026, 11, 1, 16, 5).toISOString(), now) === 'Dec 1, 4:05 PM', 'this year is the day and the time (Dec 1, 4:05 PM)', people.when(new Date(2026, 11, 1, 16, 5).toISOString(), now))
check(people.when(new Date(2025, 11, 1, 9, 0).toISOString(), now) === 'Dec 1, 2025' && people.when('not a time', now) === '', 'before is the day and the year (Dec 1, 2025); junk is nothing')
check(!/T\d\d:\d\d/.test(people.when('2026-12-02T04:53:58.688Z', now)), 'never a raw timestamp')
check(/people\.js/.test(files['src/ui.jsx']!) && /who\(\) and when\(\)/.test(files['README.md']!), 'the starter’s UI and README point to them')
const app = JSON.parse(files['app.json']!)
check(app.className === 'App' && JSON.stringify(app.methods) === JSON.stringify(['total', 'add']) && !app.methods.includes('seed'), 'app.json names the methods the UI calls, never seed')
check(/async seed\(\)/.test(files['src/app.js']!) && /export class App extends DurableObject/.test(files['src/app.js']!), 'its class has seed(), for previews')
check(/export function useCall/.test(files['src/ui.jsx']!) && /workbus\.call\(method/.test(files['src/ui.jsx']!) && /var\(--brand\)/.test(files['src/ui.jsx']!), 'its UI has useCall over workbus.call, and the design tokens')
check(/format: 'esm'/.test(files['build.mjs']!) && /external: \['cloudflare:workers'\]/.test(files['build.mjs']!) && /format: 'iife'/.test(files['build.mjs']!) && /<\\\\\/script/.test(files['build.mjs']!), 'build.mjs: the class one ES module, the UI one document with its script inline (and no </script> to end it)')
check(/"esbuild"/.test(files['package.json']!) && /"react"/.test(files['package.json']!), 'it builds with esbuild, with React')
check(/can't be called/.test(codeProblem({ mainModule: 'a.js', modules: { 'a.js': '' }, className: 'App', methods: ['seed'] }) ?? ''), 'seed is never callable from a UI: a version naming it is refused')

// -- the tools, against a stand-in workspace and AppHost ---------------------------------------------------------------
const disk = new Map<string, Uint8Array>()
const space = {
  readFiles: async (paths: string[]) => paths.map((path) => { const data = disk.get(path); if (!data) throw new Error('ENOENT: ' + path); return { path, data } }),
  applyFiles: async (written: { path: string; data: Uint8Array }[]) => void written.forEach((file) => disk.set(file.path, file.data)),
}
const calls: unknown[] = []
let manifest: unknown = null
const host = {
  status: async () => ({ manifest, versions: [{ hash: 'h1', n: 1 }], head: null, wants: [], release: null, preview: null }),
  install: async (name: string, code: unknown) => (calls.push(['install', name, code]), { hash: 'h1', created: true, n: 1 }),
  preview: async (name: string, ref: string) => (calls.push(['preview', name, ref]), { hash: 'h1', n: 1, seeded: true, path: '/apps/' + name + '?preview=v1' }),
  requestRelease: async (name: string, ref: string, notes?: string) => (calls.push(['release', name, ref, notes]), { task: '77', n: 1, hash: 'h1' }),
}
const tools = Object.fromEntries(appTools({ host: () => host, files: () => space }).map((tool) => [tool.name, tool]))
const run = (name: string, input: unknown) => tools[name]!.run(input as never, {} as never)
check(JSON.stringify(Object.keys(tools)) === JSON.stringify(['app_scaffold', 'app_install', 'app_preview', 'app_release', 'app_status']), 'five app tools, and none moves head or grants', Object.keys(tools))
check((await run('app_scaffold', { app: 'Tally!' })).isError === true, 'an app’s name is a slug')
const scaffolded = await run('app_scaffold', { app: 'tally', title: 'Tally' })
check(!scaffolded.isError && disk.has(APP_DIR('tally') + '/src/app.js') && disk.has(APP_DIR('tally') + '/app.json'), 'app_scaffold writes the starter into /workspace/apps/tally', scaffolded.text)
check(/scaffolded already/.test((await run('app_scaffold', { app: 'tally' })).text), 'and never over an app already there')
disk.delete(APP_DIR('tally') + '/src/people.js')
disk.set(APP_DIR('tally') + '/src/app.js', enc.encode('// the app as it was'))
const topped = await run('app_scaffold', { app: 'tally' })
check(!topped.isError && /people\.js/.test(topped.text) && new TextDecoder().decode(disk.get(APP_DIR('tally') + '/src/app.js')) === '// the app as it was' && disk.has(APP_DIR('tally') + '/src/people.js'), 'on an app from before people.js, it adds only what the app lacks, and keeps the rest', topped.text)
check(/scaffolded already|people\.js|added/.test((await tools.app_scaffold!.run(tools.app_scaffold!.input.parse({ app: 'apps/tally' }), {} as never)).text), 'an app named by its spec doc’s path (apps/tally) is the same app')
check(tools.app_status!.input.parse({ app: 'Tally' }).app === 'tally' && tools.app_status!.input.parse({ app: '/apps/Tally/' }).app === 'tally', 'or by its title, as the doc’s heading has it (Tally): names are lowercase')
const unapplied = await run('app_install', { app: 'tally' })
check(unapplied.isError === true && /applied/.test(unapplied.text), 'app_install waits for the spec doc to be applied', unapplied.text)
manifest = { title: 'Tally' }
const unbuilt = await run('app_install', { app: 'tally' })
check(unbuilt.isError === true && /npm install && node build\.mjs/.test(unbuilt.text), 'and for a build: it says how to make one', unbuilt.text)
disk.set(APP_DIR('tally') + '/dist/app.js', enc.encode('export class App {}'))
disk.set(APP_DIR('tally') + '/dist/ui.html', enc.encode('<p>hi</p>'))
const installed = await run('app_install', { app: 'tally' })
const code = (calls.find((call) => (call as unknown[])[0] === 'install') as unknown[])?.[2] as Record<string, unknown>
check(!installed.isError && /"version": "v1"/.test(installed.text) && code?.mainModule === 'app.js' && JSON.stringify(code.methods) === JSON.stringify(['total', 'add']) && code.ui === '<p>hi</p>' && code.className === 'App', 'app_install installs dist/ and app.json as a version', installed.text)
const previewed = await run('app_preview', { app: 'tally', version: 'v1' })
check(/preview=v1/.test(previewed.text), 'app_preview answers where the principal sees it', previewed.text)
const released = await run('app_release', { app: 'tally', version: 'v1', notes: 'A counter.' })
check(!released.isError && JSON.stringify(calls.at(-1)) === JSON.stringify(['release', 'tally', 'v1', 'A counter.']), 'app_release asks for a card, with its notes')
check(typeof (await versionFrom(space, 'other')) === 'string', 'an app with no build installs nothing')

// -- what app_status says to do next ---------------------------------------------------------------------------------
check(/not applied/.test(nextStep({ manifest: null })), 'no manifest: wait for the apply')
check(/build v1 now/.test(nextStep({ manifest: { revision: 47 }, versions: [] })), 'applied, nothing built: build v1 now')
check(/spec changed \(revision 52\) since v1 \(built from revision 47\)/.test(nextStep({ manifest: { revision: 52 }, versions: [{ n: 1, spec: 47 }] })), 'the spec edited since the newest version: build a new one')
check(/release card is in the principal's inbox/.test(nextStep({ manifest: { revision: 47 }, versions: [{ n: 1, spec: 47 }], release: { n: 1 } })), 'a release waiting: nothing to do')
check(/up to date/.test(nextStep({ manifest: { revision: 47 }, versions: [{ n: 2, spec: 47 }, { n: 1, spec: 40 }] })), 'built from the spec as it is: nothing to build')

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
