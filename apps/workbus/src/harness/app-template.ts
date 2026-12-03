// The builder's starter (design/workbus.md §7.4): an app's files, written into the builder's
// workspace at /workspace/apps/<name>/ by app_scaffold, for it to change and build in its sandbox.
// A counter, so a new app runs before the builder writes a line: its class (src/app.js, with seed()
// for previews), its UI (src/ui.jsx: React, the design system's tokens already in the frame, and a
// useCall hook over workbus.call), app.json (its title, class, and the methods its UI may call), and
// build.mjs (esbuild: the class as one ES module, the UI as one HTML document with its script inline).

export const APP_DIR = (name: string) => '/workspace/apps/' + name

export function starter(name: string, title: string): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name, private: true, type: 'module', scripts: { build: 'node build.mjs' }, dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' }, devDependencies: { esbuild: '^0.28.2' } }, null, 2) + '\n',
    'app.json': JSON.stringify({ title, className: 'App', methods: ['total', 'add'], types: { total: '() => Promise<number>', add: '(by?: number) => Promise<number>' } }, null, 2) + '\n',
    'build.mjs': BUILD,
    'src/app.js': APP,
    'src/ui.jsx': UI,
    'src/people.js': PEOPLE,
    'README.md': README(name),
  }
}

const BUILD = `// Builds the app: dist/app.js (the class, one ES module) and dist/ui.html (the UI, one document, its script inline).
// In the sandbox: npm install && node build.mjs. Then app_install takes dist/ and app.json.
import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const app = JSON.parse(await readFile('app.json', 'utf8'))
await mkdir('dist', { recursive: true })
await build({ entryPoints: ['src/app.js'], bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', external: ['cloudflare:workers'], outfile: 'dist/app.js', logLevel: 'warning' })
const ui = await build({ entryPoints: ['src/ui.jsx'], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', jsx: 'automatic', minify: true, write: false, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning' })
// The UI runs in a frame with no network: everything it needs is in this one document.
const js = ui.outputFiles[0].text.replace(/<\\/script/gi, '<\\\\/script')
const title = String(app.title ?? 'App').replace(/[<&]/g, '')
await writeFile('dist/ui.html', '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title></head><body><div id="root"></div><script>' + js + '</script></body></html>')
console.log('built dist/app.js (' + (await readFile('dist/app.js')).length + ' bytes) and dist/ui.html (' + (await readFile('dist/ui.html')).length + ' bytes)')
`

const APP = `import { DurableObject } from 'cloudflare:workers'

// The app: a Durable Object. Its methods named in app.json are what its UI calls (data in, data out);
// this.ctx.storage.sql is its data, kept across versions. this.env has what its grants give:
// this.env.BOARD (the board, as the app: post, reply, message, messages, threads, search(q), ...),
// this.env.AI (a model), and fetch() to its granted hosts. BOARD.search(q, { mode, limit }) finds by
// words and meaning, only in what the app's grant reads.
// A method that writes to the board returns what it made (the { message } a post answers, or its id):
// when a seat's script calls it, what the app wrote then carries that seat's request.
export class App extends DurableObject {
  #ready() {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS counts (n INTEGER NOT NULL)')
  }

  // Sample data for a preview: called once, in a fresh preview, never on the app's live data.
  async seed() {
    this.#ready()
    this.ctx.storage.sql.exec('INSERT INTO counts (n) VALUES (3)')
  }

  async total() {
    this.#ready()
    return this.ctx.storage.sql.exec('SELECT coalesce(sum(n), 0) AS n FROM counts').one().n
  }

  async add(by = 1) {
    this.#ready()
    this.ctx.storage.sql.exec('INSERT INTO counts (n) VALUES (?)', Number(by) || 1)
    return this.total()
  }
}
`

const UI = `import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'

// workbus.call(method, ...args) is the UI's one way out: to the app's methods (app.json's methods),
// data in and data out. The design system's tokens are already on the page: var(--text), var(--body),
// var(--muted), var(--line), var(--raised), var(--brand), var(--on-brand).
// Showing who wrote something, or when? who() and when() in ./people.js: a name and a readable time.
export function useCall(method, ...args) {
  const key = JSON.stringify(args)
  const [state, setState] = useState({ loading: true, value: undefined, error: null })
  const refresh = useCallback(() => {
    setState((was) => ({ ...was, loading: true }))
    return workbus.call(method, ...JSON.parse(key)).then(
      (value) => (setState({ loading: false, value, error: null }), value),
      (error) => setState({ loading: false, value: undefined, error: String(error?.message ?? error) }),
    )
  }, [method, key])
  useEffect(() => void refresh(), [refresh])
  return { ...state, refresh }
}

function App() {
  const total = useCall('total')
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    await workbus.call('add', 1).finally(() => setBusy(false))
    await total.refresh()
  }
  return (
    <main style={{ display: 'grid', gap: 12, maxWidth: 480 }}>
      <h1 style={{ margin: 0, fontSize: 18 }}>Counter</h1>
      {total.error ? <p style={{ color: 'var(--danger)' }}>{total.error}</p> : <p data-total={total.value ?? ''} style={{ fontSize: 32, margin: 0, color: 'var(--text)' }}>{total.loading && total.value === undefined ? '…' : total.value}</p>}
      <div>
        <button onClick={add} disabled={busy} style={{ background: 'var(--brand)', color: 'var(--on-brand)', border: 0 }}>Add one</button>
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')).render(<App />)
`

const PEOPLE = `// Who wrote something, and when, as people read them: never an actor id (worker:workbus-app+…,
// workbus:user:…) or a raw timestamp (2026-12-02T04:53:58.688Z). A message from the board
// (this.env.BOARD in the app's class) carries author: { name, handle, kind } beside by.actor, and
// createdAt: return them from the app's methods, and show them with these in the UI.
//   import { who, when } from './people.js'
//   <li>{who(note)} · {when(note.createdAt)}</li>

/** A message's (or an author's) name; @handle when it has no name; "someone" when it has neither. */
export function who(message) {
  const author = message && typeof message === 'object' && 'author' in message ? message.author : message
  if (author && typeof author.name === 'string' && author.name) return author.name
  if (author && typeof author.handle === 'string' && author.handle) return '@' + author.handle
  return 'someone'
}

/** A time as people read it, in the viewer's own zone: 4:53 AM today, Dec 1, 4:53 AM this year, Dec 1, 2025 before. */
export function when(at, now = new Date()) {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  if (date.toDateString() === now.toDateString()) return time
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  return date.getFullYear() === now.getFullYear() ? day + ', ' + time : day + ', ' + date.getFullYear()
}
`

const README = (name: string) => `# ${name}

An app on the board (design/workbus.md §7). Change src/app.js (its class and data), src/ui.jsx (its UI),
and app.json (its title, class, the methods the UI may call: list every method the UI calls, and
never seed, and each method's type, which is what seats that call the app are told). To show who
wrote something and when, return each message's author and createdAt from the class, and show them
with who() and when() from src/people.js: a name and a readable time, never an actor id or a raw timestamp. Then, in the sandbox, in this directory: npm install && node build.mjs. Then app_install.
`
