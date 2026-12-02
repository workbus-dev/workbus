// The AppHost (design/workbus.md §7.1): one SQLite Durable Object per app, named by the app. It
// keeps the app's code versions (module sets, by content hash) and which is head, its manifest's
// wants, and its grants, in its own SQLite, which the app can't read. It runs head from a Dynamic
// Worker (LOADER.get, with an id that changes whenever the code or what the app gets changes) as a
// Facet, the app's exported class, whose own SQLite is the app's data. Moving head, or a change in
// what the app gets, aborts the running Facet, so the next request loads the new code with the new
// env; the Facet's data is never deleted.
//
// The app's env is built from its effective grants alone (manifest.ts effective()): BOARD (its
// narrowed Board, as app-<name>), AI (only with an ai grant), and its globalOutbound, the Egress in
// mode app with the hosts granted (null when none). Nothing else, and no secret, reaches it.
import { DurableObject } from 'cloudflare:workers'

import { appActor, appKey, canonical, codeProblem, effective, grantsProblem, type AppCode, type AppManifestState, type Grants } from './manifest.ts'

const FACET = 'app'
/** The Dynamic Worker's runtime: the app Worker's own date and flags. */
const COMPATIBILITY_DATE = '2026-11-17'
const COMPATIBILITY_FLAGS = ['nodejs_compat']

export type AppStatus = {
  name: string | null
  manifest: AppManifestState | null
  grants: Grants
  /** What the app gets now: its grants, within what the manifest still wants. */
  effective: Grants
  head: string | null
  versions: { hash: string; className: string; at: string; modules: string[] }[]
  /** The Dynamic Worker's id for head: changes with the code and with what the app gets. */
  loaded: string | null
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export class AppHost extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS app_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)')
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS app_versions (hash TEXT PRIMARY KEY, code TEXT NOT NULL, at INTEGER NOT NULL)')
  }

  #get<T>(key: string): T | null {
    const row = this.ctx.storage.sql.exec<{ v: string }>('SELECT v FROM app_meta WHERE k = ?', key).toArray()[0]
    return row ? (JSON.parse(row.v) as T) : null
  }
  #set(key: string, value: unknown): void {
    this.ctx.storage.sql.exec('INSERT INTO app_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', key, JSON.stringify(value))
  }

  /** This object is one app's: the first name it's called with is its name, and any other is refused. */
  #claim(name: string): void {
    const held = this.#get<string>('name')
    if (held === null) this.#set('name', name)
    else if (held !== name) throw new Error('this AppHost is ' + held + "'s, not " + name + "'s")
  }

  #effective(): Grants {
    return effective(this.#get<Grants>('grants') ?? {}, this.#get<AppManifestState>('manifest')?.wants ?? {})
  }

  /** Stops the running Facet, if any, so the next request loads head with the env as it is now. Its data stays. */
  #restart(why: string): void {
    this.ctx.facets.abort(FACET, new Error('the app restarted: ' + why))
  }

  /** The manifest, as the apps reconciler read it from apps/<name> (a valid revision; an older one is ignored). */
  async setManifest(name: string, manifest: AppManifestState): Promise<{ applied: boolean; effective: Grants }> {
    this.#claim(name)
    const before = this.#get<AppManifestState>('manifest')
    if (before && before.revision > manifest.revision) return { applied: false, effective: this.#effective() }
    const was = canonical(this.#effective())
    this.#set('manifest', manifest)
    const now = this.#effective()
    if (canonical(now) !== was) this.#restart('its manifest changed what it gets')
    return { applied: true, effective: now }
  }

  /**
   * The app's grants, set whole. Each must be something the manifest asks for. Step 1's owner API
   * calls this; the Powerbox (step 2) will call it as each card is approved or a grant revoked.
   */
  async setGrants(name: string, grants: Grants): Promise<{ grants: Grants; effective: Grants }> {
    this.#claim(name)
    const manifest = this.#get<AppManifestState>('manifest')
    if (!manifest) throw new Error('no_manifest: apps/' + name + ' has no manifest the app has read yet')
    const problem = grantsProblem(grants, manifest.wants)
    if (problem) throw new Error('beyond_wants: ' + problem)
    const was = canonical(this.#effective())
    this.#set('grants', grants)
    const now = this.#effective()
    if (canonical(now) !== was) this.#restart('its grants changed')
    return { grants, effective: now }
  }

  /** Stores a version (idempotent by content): its hash. It doesn't run until head moves to it. */
  async install(name: string, code: AppCode): Promise<{ hash: string; created: boolean }> {
    this.#claim(name)
    const problem = codeProblem(code)
    if (problem) throw new Error('invalid_code: ' + problem)
    const text = canonical({ mainModule: code.mainModule, modules: code.modules, className: code.className })
    const hash = await sha256(text)
    const there = this.ctx.storage.sql.exec('SELECT 1 FROM app_versions WHERE hash = ?', hash).toArray().length > 0
    if (!there) this.ctx.storage.sql.exec('INSERT INTO app_versions (hash, code, at) VALUES (?, ?, ?)', hash, text, Date.now())
    return { hash, created: !there }
  }

  /** Moves head to an installed version and aborts the running Facet; its data is kept. */
  async setHead(name: string, hash: string): Promise<{ head: string; previous: string | null }> {
    this.#claim(name)
    if (this.ctx.storage.sql.exec('SELECT 1 FROM app_versions WHERE hash = ?', hash).toArray().length === 0) throw new Error('no_version: ' + hash + ' is not installed')
    const previous = this.#get<string>('head')
    this.#set('head', hash)
    if (previous !== hash) this.#restart('head moved to ' + hash.slice(0, 12))
    return { head: hash, previous }
  }

  async status(name: string): Promise<AppStatus> {
    const held = this.#get<string>('name')
    if (held !== null && held !== name) throw new Error('this AppHost is ' + held + "'s, not " + name + "'s")
    const versions = this.ctx.storage.sql.exec<{ hash: string; code: string; at: number }>('SELECT hash, code, at FROM app_versions ORDER BY at').toArray().map((row) => {
      const code = JSON.parse(row.code) as AppCode
      return { hash: row.hash, className: code.className, at: new Date(row.at).toISOString(), modules: Object.keys(code.modules) }
    })
    const head = this.#get<string>('head')
    return { name: held, manifest: this.#get<AppManifestState>('manifest'), grants: this.#get<Grants>('grants') ?? {}, effective: this.#effective(), head, versions, loaded: head ? await this.#loaderId(held!, head) : null }
  }

  async #loaderId(name: string, head: string): Promise<string> {
    return 'app:' + name + ':' + head.slice(0, 16) + ':' + (await sha256(canonical(this.#effective()))).slice(0, 16)
  }

  /** The app's env: from its effective grants and nothing else. */
  #env(name: string, gets: Grants, title: string) {
    const env: Record<string, unknown> = { APP: { name, actor: appActor(name) } }
    if (gets.board || gets.schedule) env.BOARD = this.ctx.exports.AppBoard({ props: { app: name, name: title, can: gets.board ?? {}, schedule: gets.schedule === true } })
    if (gets.ai) env.AI = this.ctx.exports.AppAI({ props: { app: name, model: gets.ai } })
    return env
  }

  /** The app's own HTTP: the server forwards /apps/<name>/api/* here (its owner only), with x-workbus-app naming the app. */
  async fetch(request: Request): Promise<Response> {
    const name = request.headers.get('x-workbus-app')
    const held = this.#get<string>('name')
    if (!name || name !== held) return Response.json({ error: 'no app ' + name }, { status: 404 })
    const head = this.#get<string>('head')
    if (!head) return Response.json({ error: name + ' has no version at head: install one and move head to it' }, { status: 404 })
    const manifest = this.#get<AppManifestState>('manifest')
    const gets = this.#effective()
    const id = await this.#loaderId(name, head)
    const facet = this.ctx.facets.get(FACET, async () => {
      const row = this.ctx.storage.sql.exec<{ code: string }>('SELECT code FROM app_versions WHERE hash = ?', head).toArray()[0]!
      const code = JSON.parse(row.code) as AppCode
      const worker = this.env.LOADER.get(id, () => ({
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: COMPATIBILITY_FLAGS,
        mainModule: code.mainModule,
        modules: code.modules as Record<string, string>,
        env: this.#env(name, gets, manifest?.title ?? name),
        // The network: the egress, holding the app to its hosts, or none at all.
        globalOutbound: gets.egress?.length ? this.ctx.exports.Egress({ props: { seat: appKey(name), mode: 'app', hosts: gets.egress } }) : null,
      }))
      return { class: worker.getDurableObjectClass(code.className) }
    })
    const forwarded = new Request(request)
    forwarded.headers.delete('x-workbus-app')
    try {
      return await facet.fetch(forwarded)
    } catch (error) {
      return Response.json({ error: 'the app failed: ' + (error instanceof Error ? error.message : String(error)) }, { status: 500 })
    }
  }
}
