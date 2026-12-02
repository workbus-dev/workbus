// The builder's app tools (design/workbus.md §7.4): what the @builder seat uses to make an app,
// beside its computer (the workspace), its sandbox (where it builds), and the board (where it writes
// the spec doc as a proposal the principal applies). Each acts on the app's AppHost:
//   app_scaffold  the starter (app-template.ts) into /workspace/apps/<name>/
//   app_install   dist/app.js, dist/ui.html, and app.json from there, as a new version (v1, v2, …)
//   app_preview   a version on data the app seeds itself, at /apps/<name>?preview=vN
//   app_release   a release card for the principal: only applying it makes a version live
//   app_status    the app as its AppHost has it: its versions, head, wants, and any release card
// No tool moves head or grants anything: the principal does both, on cards.
import { z } from 'zod'

import { APP_NAME, type AppCode } from '../apps/manifest.ts'
import { APP_DIR, starter } from './app-template.ts'
import type { Tool, ToolResult } from './types.ts'

type Host = {
  status(name: string): Promise<any>
  install(name: string, code: AppCode): Promise<{ hash: string; created: boolean; n: number | null }>
  preview(name: string, ref: string | number): Promise<{ hash: string; n: number | null; seeded: boolean; path: string }>
  requestRelease(name: string, ref: string, notes?: string): Promise<{ task: string | null; n: number | null; hash: string }>
}
type Files = {
  readFiles(paths: string[]): Promise<{ path: string; data: Uint8Array }[]>
  applyFiles(written: { path: string; data: Uint8Array }[]): Promise<unknown>
}
export type AppToolDeps = { host: (name: string) => Host; files: () => Files }

const json = (value: unknown): ToolResult => ({ text: JSON.stringify(value, null, 1) })
const fail = (text: string): ToolResult => ({ text, isError: true })
/** An app's name as the model may write it: tally, apps/tally (its spec doc's path), or Tally (its doc's title, as a heading has it). */
const App = z.string().transform((name) => name.trim().replace(/^\/?apps\//, '').replace(/\/+$/, '').toLowerCase()).describe("The app's name (tally): its spec doc is apps/<name>")
const decoder = new TextDecoder()

async function answer(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run()
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

/** Reads one file from the workspace, or null. */
async function readText(files: Files, path: string): Promise<string | null> {
  const [found] = await files.readFiles([path]).catch(() => [])
  return found ? decoder.decode(found.data) : null
}

/** The version app_install would install, from the app's directory: its built class and UI, and app.json. Pure, but for the reads. */
export async function versionFrom(files: Files, name: string): Promise<AppCode | string> {
  const dir = APP_DIR(name)
  const [main, ui, meta] = await Promise.all([readText(files, dir + '/dist/app.js'), readText(files, dir + '/dist/ui.html'), readText(files, dir + '/app.json')])
  if (main === null || ui === null) return 'no build in ' + dir + '/dist: run npm install && node build.mjs there in your sandbox first'
  if (meta === null) return 'no ' + dir + '/app.json'
  let app: { className?: unknown; methods?: unknown; types?: unknown; context?: unknown }
  try {
    app = JSON.parse(meta)
  } catch {
    return dir + "/app.json isn't JSON"
  }
  return {
    mainModule: 'app.js',
    modules: { 'app.js': main },
    className: typeof app.className === 'string' ? app.className : 'App',
    methods: Array.isArray(app.methods) ? (app.methods as string[]) : [],
    ui,
    ...(app.types && typeof app.types === 'object' ? { types: app.types as Record<string, string> } : {}),
    ...(typeof app.context === 'boolean' ? { context: app.context } : {}),
  }
}

/**
 * What the builder does next, from the app as its AppHost has it: the spec applied and nothing built
 * yet is "build v1"; the spec changed since the newest version is "build a new version"; a release
 * asked for is waiting on the principal. Said in the tool's answer, so the model needn't infer it.
 */
export function nextStep(s: { manifest?: { revision: number } | null; versions?: { n: number; spec: number | null }[]; release?: { n: number } | null }): string {
  if (!s.manifest) return 'Its spec doc is not applied yet: wait for the principal to apply your proposal.'
  const newest = [...(s.versions ?? [])].sort((a, b) => b.n - a.n)[0]
  if (!newest) return 'Its spec is applied and nothing is built yet: build v1 now (app_scaffold, change the files to match the spec, build in your sandbox, app_install, app_preview, app_release).'
  if (newest.spec !== null && newest.spec < s.manifest.revision) return 'Its spec changed (revision ' + s.manifest.revision + ') since v' + newest.n + ' (built from revision ' + newest.spec + '): change the code to match it, build, app_install, app_preview, and app_release the new version with notes on what changed.'
  if (s.release) return 'v' + s.release.n + "'s release card is in the principal's inbox: nothing to do until they answer it."
  return 'It is up to date with its spec: nothing to build.'
}

export function appTools(deps: AppToolDeps): Tool<any>[] {
  const named = (name: string) => (APP_NAME.test(name) ? null : fail(name + " isn't an app's name: a lowercase letter, then up to 27 lowercase letters, numbers, and hyphens"))
  return [
    {
      name: 'app_scaffold',
      description: "Write the starter app into your workspace at /workspace/apps/<app>/: a counter that already builds and runs. Its files: src/app.js (the app's class: its data, its methods, and seed() for previews), src/ui.jsx (React, with a useCall hook over workbus.call), app.json (title, class, and the methods its UI may call), and build.mjs. Change them to make the app, then build in your sandbox (cd /workspace/apps/<app> && npm install && node build.mjs) and app_install. On an app already scaffolded it overwrites nothing: it adds only the starter's files the app lacks (src/people.js, say).",
      input: z.object({ app: App, title: z.string().max(64).optional().describe("The app's display name") }),
      replay: 'safe',
      approval: 'never',
      run: ({ app, title }) =>
        answer(async () => {
          const bad = named(app)
          if (bad) return bad
          const files = deps.files()
          // An app already there keeps every file it has: only the starter's files it lacks are added (src/people.js, to an app from before it).
          const there = (await readText(files, APP_DIR(app) + '/app.json')) !== null
          const all = Object.entries(starter(app, title ?? app)).map(([path, text]) => ({ path: APP_DIR(app) + '/' + path, data: new TextEncoder().encode(text) }))
          const written = there ? (await Promise.all(all.map(async (file) => ((await readText(files, file.path)) === null ? file : null)))).filter((file): file is (typeof all)[number] => file !== null) : all
          if (there && !written.length) return fail(APP_DIR(app) + ' is scaffolded already, with every starter file: change its files instead')
          await files.applyFiles(written)
          if (there) return json({ dir: APP_DIR(app), added: written.map((file) => file.path), kept: 'every file it had' })
          return json({ dir: APP_DIR(app), files: written.map((file) => file.path), next: 'Change src/app.js, src/ui.jsx, and app.json; then in your sandbox: cd ' + APP_DIR(app) + ' && npm install && node build.mjs; then app_install.' })
        }),
    },
    {
      name: 'app_install',
      description: "Install what you built in /workspace/apps/<app>/ (dist/app.js, dist/ui.html, and app.json's className and methods) as a new version of the app: v1, v2, …, by content (the same build is the same version). It doesn't go live: preview it with app_preview, then ask for a release with app_release. The app's spec doc must be applied first (the principal applies your proposal).",
      input: z.object({ app: App }),
      replay: 'safe',
      approval: 'never',
      run: ({ app }) =>
        answer(async () => {
          const bad = named(app)
          if (bad) return bad
          const status = await deps.host(app).status(app)
          if (!status?.manifest) return fail('apps/' + app + " has no manifest the app reads yet: its spec doc has to be applied (the principal applies your proposal) before a version can be installed")
          const code = await versionFrom(deps.files(), app)
          if (typeof code === 'string') return fail(code)
          const made = await deps.host(app).install(app, code)
          return json({ version: 'v' + made.n, hash: made.hash, new: made.created, methods: code.methods, next: 'app_preview it, then app_release.' })
        }),
    },
    {
      name: 'app_preview',
      description: "Run a version of the app in a fresh preview, on data its seed() makes, never its live data: the board read-only within its grants, no network. Answers the path the principal opens to see it (/apps/<app>?preview=vN). Previewing another version starts that one fresh.",
      input: z.object({ app: App, version: z.string().describe('v1, v2, …, or a hash') }),
      replay: 'safe',
      approval: 'never',
      run: ({ app, version }) => answer(async () => named(app) ?? json(await deps.host(app).preview(app, version))),
    },
    {
      name: 'app_release',
      description: "Ask the principal to release a version: a card in their inbox (\"Release v3 of …\") with your notes, which they apply or decline. Only an applied release makes a version live. A newer release closes the older card. Say in the notes what changed.",
      input: z.object({ app: App, version: z.string().describe('v1, v2, …, or a hash'), notes: z.string().max(2000).describe('What this version does, or what changed') }),
      replay: 'safe',
      approval: 'never',
      run: ({ app, version, notes }) => answer(async () => named(app) ?? json(await deps.host(app).requestRelease(app, version, notes))),
    },
    {
      name: 'app_status',
      description: "The app as its host has it: its versions, which is live, its wants and whether each is granted, any release card open, and its preview.",
      input: z.object({ app: App }),
      replay: 'safe',
      approval: 'never',
      run: ({ app }) =>
        answer(async () => {
          const bad = named(app)
          if (bad) return bad
          const s = await deps.host(app).status(app)
          const label = (hash: string | null) => (hash ? 'v' + (s.versions?.find((one: { hash: string }) => one.hash === hash)?.n ?? '?') : null)
          return json({ manifest: s.manifest ? { title: s.manifest.title, revision: s.manifest.revision } : null, live: label(s.head), versions: (s.versions ?? []).map((one: { n: number; spec: number | null }) => 'v' + one.n + (one.spec ? ' (from the spec at revision ' + one.spec + ')' : '')), wants: (s.wants ?? []).map((want: { words: string; state: string }) => want.state + ': ' + want.words), release: s.release ? { version: 'v' + s.release.n, card: s.release.task } : null, preview: s.preview ? 'v' + s.preview.n : null, next: nextStep(s) })
        }),
    },
  ]
}
