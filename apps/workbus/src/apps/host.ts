// The AppHost (design/workbus.md §7.1): one SQLite Durable Object per app, named by the app. It
// keeps the app's code versions (module sets, by content hash) and which is head, its manifest's
// wants, and its grants, in its own SQLite, which the app can't read. It runs head from a Dynamic
// Worker (LOADER.get, with an id that changes whenever the code or what the app gets changes) as a
// Facet, the app's exported class, whose own SQLite is the app's data. Moving head, or a change in
// what the app gets, aborts the running Facet, so the next request loads the new code with the new
// env; the Facet's data is never deleted.
//
// The app's grants are the Powerbox's (powerbox.ts): each want in the manifest is a card held for
// the principal in dm/app-<name> (private to the owners and the app's profile, which writes it), and
// an approved card is a grant until it's revoked. The app's env is built from its approved wants alone, cut to what the manifest still
// asks for (manifest.ts effective()): BOARD (its narrowed Board, as app-<name>), AI (only with an
// ai grant, held to its budget), and its globalOutbound, the Egress in mode app with the hosts
// granted (null when none). Nothing else, and no secret, reaches it.
import { DurableObject } from 'cloudflare:workers'

import { bus } from '../bus.ts'
import { periodOf } from '../seats/budget.ts'
import { isData, MAX_CALL_BYTES } from './frame.ts'
import { answerIds, requestOfCalls, stampable } from './request.ts'
import { REQUEST } from '../harness/stamp.ts'
import { appActor, appKey, callable, canonical, codeProblem, effective, grantsProblem, type AppCode, type AppManifestState, type Grants } from './manifest.ts'
import { previewFacet, previewGrants, releaseCard, releaseNote, releaseProblem, resolveVersion, versionLabel } from './release.ts'
import { answer, answerNote, answeredBy, appOfChannel, card, cardChannel, closing, grantsOf, keyOf, plan, revoke, sentence, specsOf, type Spec, type Want } from './powerbox.ts'

/** Who may answer a card: a person. Only owners can read dm/app-<name>; an answer by a Worker (the app's own profile, say) is ignored. */
const answeredByPerson = (actor: string) => !actor.startsWith('worker:')
/** The wake each app's cards come back by: the tasks its profile made, changing state (seats/wake.ts). */
export const POWERBOX_PREFIX = 'powerbox.'

const FACET = 'app'
const AI_CALLS_KEEP_MS = 40 * 24 * 60 * 60 * 1000
/** The Dynamic Worker's runtime: the app Worker's own date and flags. */
const COMPATIBILITY_DATE = '2026-11-17'
const COMPATIBILITY_FLAGS = ['nodejs_compat']

/** One want as the /apps page shows it: its words, and where it stands. */
export type WantStatus = { key: string; words: string; state: 'granted' | 'asked' | 'declined' | 'not asked'; spec: Spec | null; granted: Spec | null; card: string | null; refused: Spec | null }
/** A release asked for: its version, and its card (a task held for the principal in dm/app-<name>). */
export type ReleaseState = { hash: string; n: number | null; task: string | null; ask: number; notes: string }
export type AiSpend = { period: string; spent: number; calls: number; month: number | null }

export type AppStatus = {
  name: string | null
  /** The handle its profile claims (app-<name>), false when another actor held it, null before it's decided. */
  handle?: string | false | null
  manifest: AppManifestState | null
  grants: Grants
  wants: WantStatus[]
  ai: AiSpend
  /** What the app gets now: its grants, within what the manifest still wants. */
  effective: Grants
  head: string | null
  versions: { hash: string; n: number | null; className: string; at: string; modules: string[]; ui: boolean; methods: string[]; spec: number | null }[]
  /** The release card open for a version, if any, and the version being previewed. */
  release: ReleaseState | null
  preview: { hash: string; n: number | null; seeded: boolean } | null
  /** The Dynamic Worker's id for head: changes with the code and with what the app gets. */
  loaded: string | null
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export class AppHost extends DurableObject<Env> {
  /** The calls running now, each with its request (a seat's session's) or null: what the app's AI calls served. */
  #calls = new Map<number, string | null>()
  #callSeq = 0

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS app_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)')
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS app_versions (hash TEXT PRIMARY KEY, code TEXT NOT NULL, at INTEGER NOT NULL)')
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS app_wants (key TEXT PRIMARY KEY, want TEXT NOT NULL)')
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS app_ai (period TEXT PRIMARY KEY, cost REAL NOT NULL, calls INTEGER NOT NULL)')
    // Each AI call, when and for which request (a seat's call's, when one alone was running), for the brief's day: kept 40 days.
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS app_ai_calls (at INTEGER NOT NULL, request TEXT NOT NULL DEFAULT '', cost REAL NOT NULL)")
    ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS app_ai_calls_at ON app_ai_calls (at)')
    // Versions are numbered (v1, v2, …) in the order they were installed; those from before numbers get theirs now.
    if (!ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(app_versions)').toArray().some((column) => column.name === 'n')) ctx.storage.sql.exec('ALTER TABLE app_versions ADD COLUMN n INTEGER')
    for (const row of ctx.storage.sql.exec<{ hash: string }>('SELECT hash FROM app_versions WHERE n IS NULL ORDER BY at, rowid').toArray())
      ctx.storage.sql.exec('UPDATE app_versions SET n = (SELECT coalesce(max(n), 0) + 1 FROM app_versions) WHERE hash = ?', row.hash)
  }

  /** Card work, one pass at a time: its bus calls await, and two passes mustn't ask twice. */
  #queue: Promise<unknown> = Promise.resolve()
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn)
    this.#queue = next.catch(() => undefined)
    return next
  }

  #wants(): Want[] {
    return this.ctx.storage.sql.exec<{ want: string }>('SELECT want FROM app_wants ORDER BY key').toArray().map((row) => JSON.parse(row.want) as Want)
  }
  #saveWants(wants: Want[]): void {
    this.ctx.storage.sql.exec('DELETE FROM app_wants')
    for (const want of wants) this.ctx.storage.sql.exec('INSERT INTO app_wants (key, want) VALUES (?, ?)', want.key, JSON.stringify(want))
  }
  #saveWant(want: Want): void {
    this.ctx.storage.sql.exec('INSERT INTO app_wants (key, want) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET want = excluded.want', want.key, JSON.stringify(want))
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

  /** What the app gets: its approved wants, cut to what the manifest asks for now. */
  #effective(): Grants {
    const wants = this.#get<AppManifestState>('manifest')?.wants ?? {}
    const grants = grantsOf(this.#wants())
    // The records are kept within the wants by plan(); this holds if they ever weren't.
    if (grantsProblem(grants, wants)) console.warn('apphost: grants beyond the wants, cut:', grantsProblem(grants, wants))
    return effective(grants, wants)
  }

  /** The app's profile on the bus, unnarrowed: what makes, closes, and reads its cards in dm/app-<name>. Never handed to the app. */
  #profile(name: string) {
    const handle = this.#handle()
    return bus().as({ key: appKey(name), name: this.#get<AppManifestState>('manifest')?.title ?? name, ...(handle ? { handle } : {}) })
  }

  /** The handle the app's profile claims (app-<name>), once #decideHandle found it free; else none (it shows as workbus-app/app-<name>). */
  #handle(): string | undefined {
    return this.#get<string | false>('handle') || undefined
  }

  /**
   * Whether the app's profile claims @app-<name>: once, when no other actor on the board holds it.
   * Its first write as the profile then claims it (the host's cards, or the app's own posts), and a
   * claimed handle sticks. A handle another holds is never claimed: the board would refuse each write.
   */
  async #decideHandle(name: string): Promise<void> {
    if (this.#get<string | false>('handle') !== null) return
    const read = (await bus().actors().catch(() => null)) as { actors: { id: string; handle?: string }[] } | null
    if (!read) return
    const wanted = appKey(name)
    const taken = read.actors.some((one) => one.id !== appActor(name) && one.handle?.toLowerCase() === wanted)
    this.#set('handle', taken ? false : wanted)
    // A Facet running from before loads again, so the app's own writes claim it too.
    if (!taken) this.#restart('its profile claims @' + wanted)
  }

  /** An actor's handle on the board, or null: how a card's result names someone who isn't the principal. */
  async #handleOf(name: string, actor: string): Promise<string | null> {
    const { actors } = (await this.#profile(name).actors().catch(() => ({ actors: [] }))) as { actors: { id: string; handle?: string }[] }
    return actors.find((one) => one.id === actor)?.handle ?? null
  }

  /** After a change: if what the app gets changed, its Facet restarts on the next request. */
  #changed(was: string, why: string): boolean {
    if (canonical(this.#effective()) === was) return false
    this.#restart(why)
    return true
  }

  /** Stops the running Facet, if any, so the next request loads head with the env as it is now. Its data stays. */
  #restart(why: string): void {
    this.ctx.facets.abort(FACET, new Error('the app restarted: ' + why))
  }

  /**
   * The manifest, as the apps reconciler read it from apps/<name> (a valid revision; an older one is
   * ignored), and the cards it calls for (powerbox.ts plan()): made, or closed.
   */
  async setManifest(name: string, manifest: AppManifestState): Promise<{ applied: boolean; effective: Grants; opened: string[]; closed: string[] }> {
    this.#claim(name)
    const before = this.#get<AppManifestState>('manifest')
    if (before && before.revision > manifest.revision) return { applied: false, effective: this.#effective(), opened: [], closed: [] }
    // What the app got before the manifest changed: a manifest that asks for less cuts it at once.
    const was = canonical(this.#effective())
    this.#set('manifest', manifest)
    this.#changed(was, 'its manifest changed what it gets')
    return { applied: true, ...(await this.#sync(name)), effective: this.#effective() }
  }

  /** The records brought to the manifest: the cards plan() says to make are made, those it closes are closed. */
  #sync(name: string): Promise<{ opened: string[]; closed: string[] }> {
    return this.#serial(async () => {
      const manifest = this.#get<AppManifestState>('manifest')
      if (!manifest) return { opened: [], closed: [] }
      const was = canonical(this.#effective())
      const next = plan(manifest.wants, this.#wants())
      this.#saveWants(next.wants)
      this.#changed(was, 'its manifest changed what it gets')
      await this.#decideHandle(name)
      const profile = this.#profile(name)
      // Once: the wake the cards' answers come back by, set as the profile that makes them.
      await this.#keepWake(name)
      const tasks = profile.tasks
      const closed: string[] = []
      for (const close of next.close) {
        await tasks.cancel(close.task, closing(name, close.why)).then(() => closed.push(close.task), (error: unknown) => console.warn('apphost ' + name + ': closing card #' + close.task, String(error)))
      }
      const opened: string[] = []
      for (const open of next.open) {
        const words = card(name, manifest.title, open.spec, open.n, await sha256(open.key + ' ' + canonical(open.spec)))
        try {
          // By its client ID: a second pass, or a retry, finds the first's task.
          const made = await tasks.create({ channel: cardChannel(name), text: words.text, id: words.id })
          const task = String(made.task?.id ?? made.message?.id)
          await tasks.block(task, words.reason, 'capability').catch((error: unknown) => {
            if (!/already|blocked/.test(String(error))) throw error
          })
          const want = this.#wants().find((one) => one.key === open.key)
          if (want?.card && want.card.n === open.n) this.#saveWant({ ...want, card: { ...want.card, task } })
          opened.push(task)
        } catch (error) {
          // Left with no task: the next pass makes it, by the same client ID.
          console.error('apphost ' + name + ': the card for ' + open.key, String(error))
        }
      }
      return { opened, closed }
    })
  }

  /**
   * The principal answered a card (task.unblocked with a decision, by its wake, or read back by
   * syncCards()): approved, the want is granted and the app restarts with it; declined, it isn't
   * asked again until the manifest changes it. Either way the card's task ends, saying so.
   */
  async answer(name: string, task: string, decision: 'approved' | 'declined', by: string): Promise<{ answered: boolean; key?: string; effective: Grants }> {
    this.#claim(name)
    return this.#serial(async () => {
      const release = this.#get<ReleaseState>('release')
      if (release?.task === task) return this.#answerRelease(name, release, decision, by)
      const want = this.#wants().find((one) => one.card?.task === task)
      if (!want) return { answered: false, effective: this.#effective() }
      if (!answeredByPerson(by)) {
        console.warn('apphost ' + name + ': card #' + task + ' answered by ' + by + ', not a person: ignored')
        return { answered: false, effective: this.#effective() }
      }
      const was = canonical(this.#effective())
      const next = answer(want, task, decision === 'approved')!
      this.#saveWant(next)
      this.#changed(was, 'a card was ' + decision)
      const spec = want.card!.spec
      // Who answered, in words (no actor ID): the principal, or someone's handle (powerbox.ts answeredBy).
      const handle = appOfChannel(cardChannel(name)) !== null && !by.startsWith('worker:') ? null : await this.#handleOf(name, by)
      const note = answerNote(name, spec, decision === 'approved', answeredBy(by, cardChannel(name), handle))
      await this.#profile(name).tasks.complete(task, note).catch((error: unknown) => console.warn('apphost ' + name + ': ending card #' + task, String(error)))
      return { answered: true, key: want.key, effective: this.#effective() }
    })
  }

  /** A release card answered by a person: applied, head moves to its version (and its preview, done, goes); declined, the app stays as it is. */
  async #answerRelease(name: string, release: ReleaseState, decision: 'approved' | 'declined', by: string): Promise<{ answered: boolean; key?: string; effective: Grants }> {
    if (!answeredByPerson(by)) {
      console.warn('apphost ' + name + ': release card #' + release.task + ' answered by ' + by + ', not a person: ignored')
      return { answered: false, effective: this.#effective() }
    }
    if (decision === 'approved') {
      this.#moveHead(release.hash)
      const preview = this.#get<{ hash: string }>('preview')
      if (preview?.hash === release.hash) {
        this.ctx.facets.delete(previewFacet(release.hash))
        this.#set('preview', null)
      }
    }
    this.#set('release', null)
    const handle = !by.startsWith('worker:') ? null : await this.#handleOf(name, by)
    await this.#profile(name).tasks.complete(release.task!, releaseNote(name, release.n, decision === 'approved', answeredBy(by, cardChannel(name), handle))).catch((error: unknown) => console.warn('apphost ' + name + ': ending release card #' + release.task, String(error)))
    // Its outcome (a release applied or declined): the Watch reads this app's cards as its profile, since the board's tail can't.
    await (this.env.WATCH.getByName('bus') as unknown as { appCards(name: string): Promise<unknown> }).appCards(name).catch((error: unknown) => console.warn('apphost ' + name + ': telling the Watch of release #' + release.task, String(error)))
    return { answered: true, key: 'release', effective: this.#effective() }
  }

  /** Answers the wake missed: each open card's task read back, and any answer it carries applied. */
  async syncCards(name: string): Promise<{ answered: string[] }> {
    this.#claim(name)
    const answered: string[] = []
    const release = this.#get<ReleaseState>('release')?.task
    for (const task of [...this.#wants().map((want) => want.card?.task), release]) {
      if (!task) continue
      const read = await this.#profile(name).message(task).catch(() => null)
      const view = read?.message?.task as { state?: string; answer?: { decision?: string; by?: string } | null } | undefined
      const decision = view?.answer?.decision
      if (view?.state !== 'blocked' && (decision === 'approved' || decision === 'declined')) {
        const done = await this.answer(name, task, decision, String(view!.answer!.by ?? ''))
        if (done.answered) answered.push(task)
      }
    }
    return { answered }
  }

  /** An owner's revoke (/apps): the grant goes and the app restarts without it; the same want isn't asked again until it changes, or the owner asks again. */
  async revoke(name: string, key: string): Promise<{ revoked: boolean; effective: Grants }> {
    this.#claim(name)
    return this.#serial(async () => {
      const want = this.#wants().find((one) => one.key === key)
      if (!want?.granted) return { revoked: false, effective: this.#effective() }
      const current = specsOf(this.#get<AppManifestState>('manifest')?.wants ?? {}).find((spec) => keyOf(spec) === key) ?? null
      const was = canonical(this.#effective())
      this.#saveWant(revoke(want, current))
      this.#changed(was, key + ' was revoked')
      return { revoked: true, effective: this.#effective() }
    })
  }

  /** An owner asks again for a want that was declined or revoked: a new card. */
  async askAgain(name: string, key: string): Promise<{ opened: string[] }> {
    this.#claim(name)
    const want = this.#wants().find((one) => one.key === key)
    if (!want || want.granted || want.card || !want.refused) return { opened: [] }
    await this.#serial(async () => this.#saveWant({ ...want, refused: null }))
    return { opened: (await this.#sync(name)).opened }
  }

  /** The app's AI this month: what it spent, in how many calls, and its budget (null with no ai grant). */
  async aiSpend(name: string): Promise<AiSpend> {
    this.#claim(name)
    const period = periodOf(Date.now())
    const row = this.ctx.storage.sql.exec<{ cost: number; calls: number }>('SELECT cost, calls FROM app_ai WHERE period = ?', period).toArray()[0]
    return { period, spent: row?.cost ?? 0, calls: row?.calls ?? 0, month: this.#effective().ai?.month ?? null }
  }

  /** One AI call's cost, recorded against this month, and as a call of its own (when, and the request it served). */
  async aiRecord(name: string, cost: number): Promise<AiSpend> {
    this.#claim(name)
    const now = Date.now()
    const period = periodOf(now)
    this.ctx.storage.sql.exec('INSERT INTO app_ai (period, cost, calls) VALUES (?, ?, 1) ON CONFLICT (period) DO UPDATE SET cost = cost + excluded.cost, calls = calls + 1', period, Math.max(0, cost))
    this.ctx.storage.sql.exec('INSERT INTO app_ai_calls (at, request, cost) VALUES (?, ?, ?)', now, requestOfCalls(this.#calls.values()) ?? '', Math.max(0, cost))
    this.ctx.storage.sql.exec('DELETE FROM app_ai_calls WHERE at < ?', now - AI_CALLS_KEEP_MS)
    return this.aiSpend(name)
  }

  /** The app's AI from since to until: what it spent, in how many calls, and how much of it served each request. */
  async aiSince(name: string, since: number, until: number = Date.now()): Promise<{ cost: number; calls: number; requests: { request: string; cost: number; calls: number }[] }> {
    this.#claim(name)
    const rows = this.ctx.storage.sql.exec<{ request: string; cost: number; calls: number }>('SELECT request, sum(cost) AS cost, count(*) AS calls FROM app_ai_calls WHERE at >= ? AND at < ? GROUP BY request', since, until).toArray()
    return {
      cost: rows.reduce((sum, row) => sum + row.cost, 0),
      calls: rows.reduce((sum, row) => sum + row.calls, 0),
      requests: rows.filter((row) => row.request !== '').map((row) => ({ request: row.request, cost: row.cost, calls: row.calls })),
    }
  }

  /** Stores a version (idempotent by content): its hash. It doesn't run until head moves to it. */
  async install(name: string, code: AppCode): Promise<{ hash: string; created: boolean; n: number | null }> {
    this.#claim(name)
    const problem = codeProblem(code)
    if (problem) throw new Error('invalid_code: ' + problem)
    // A version's UI and API are part of it, hashed with its modules (a version without them hashes as before).
    const text = canonical({ mainModule: code.mainModule, modules: code.modules, className: code.className, ...(code.ui !== undefined ? { ui: code.ui } : {}), ...(code.methods !== undefined ? { methods: code.methods } : {}), ...(code.types !== undefined ? { types: code.types } : {}), ...(code.context !== undefined ? { context: code.context } : {}) })
    const hash = await sha256(text)
    const there = this.ctx.storage.sql.exec('SELECT 1 FROM app_versions WHERE hash = ?', hash).toArray().length > 0
    if (!there) this.ctx.storage.sql.exec('INSERT INTO app_versions (hash, code, at, n) VALUES (?, ?, ?, (SELECT coalesce(max(n), 0) + 1 FROM app_versions))', hash, text, Date.now())
    // The spec it was built from: what the builder's app_status compares the spec doc with.
    if (!there) this.#set('spec:' + hash, this.#get<AppManifestState>('manifest')?.revision ?? null)
    return { hash, created: !there, n: this.#number(hash) }
  }

  #number(hash: string): number | null {
    return this.ctx.storage.sql.exec<{ n: number | null }>('SELECT n FROM app_versions WHERE hash = ?', hash).toArray()[0]?.n ?? null
  }
  #versions(): { hash: string; n: number | null }[] {
    return this.ctx.storage.sql.exec<{ hash: string; n: number | null }>('SELECT hash, n FROM app_versions ORDER BY n').toArray()
  }

  /**
   * Moves head to an installed version and aborts the running Facet; its data is kept. Private: only
   * an applied release card moves head (answer()), never a route.
   */
  #moveHead(hash: string): { head: string; previous: string | null } {
    const previous = this.#get<string>('head')
    this.#set('head', hash)
    if (previous !== hash) this.#restart('head moved to ' + hash.slice(0, 12))
    return { head: hash, previous }
  }

  /**
   * A release asked for (by the builder, or the owner): a card held for the principal in
   * dm/app-<name>, "Release v3 of Tally". One is open at a time: a newer one closes the older card.
   */
  async requestRelease(name: string, ref: string, notes = ''): Promise<{ task: string | null; n: number | null; hash: string }> {
    this.#claim(name)
    const hash = resolveVersion(ref, this.#versions())
    const problem = releaseProblem(hash, this.#get<string>('head'))
    if (problem) throw new Error('no_release: ' + problem)
    return this.#serial(async () => {
      const open = this.#get<ReleaseState>('release')
      await this.#decideHandle(name)
      const profile = this.#profile(name)
      if (open?.task && open.hash !== hash) await profile.tasks.cancel(open.task, 'A newer release of ' + name + ' is asked for: ' + versionLabel(this.#number(hash!)) + '.').catch((error: unknown) => console.warn('apphost ' + name + ': closing release card #' + open.task, String(error)))
      if (open?.task && open.hash === hash) return { task: open.task, n: open.n, hash: hash! }
      const n = this.#number(hash!)
      const ask = (this.#get<number>('releaseAsks') ?? 0) + 1
      this.#set('releaseAsks', ask)
      const title = this.#get<AppManifestState>('manifest')?.title ?? name
      const words = releaseCard(name, title, n, hash!, notes, ask)
      await this.#keepWake(name)
      const made = await profile.tasks.create({ channel: cardChannel(name), text: words.text, id: words.id })
      const task = String(made.task?.id ?? made.message?.id)
      await profile.tasks.block(task, words.reason, 'release').catch((error: unknown) => {
        if (!/already|blocked/.test(String(error))) throw error
      })
      this.#set('release', { hash: hash!, n, task, ask, notes } satisfies ReleaseState)
      return { task, n, hash: hash! }
    })
  }

  /** The wake the cards' answers come back by (powerbox and release cards alike), set once as the app's profile. */
  async #keepWake(name: string): Promise<void> {
    if (this.#get<boolean>('wake')) return
    await this.#profile(name).setWake(POWERBOX_PREFIX + name, { sink: 'wake', rules: { owned: 'owned' } })
    this.#set('wake', true)
  }

  async status(name: string): Promise<AppStatus> {
    const held = this.#get<string>('name')
    if (held !== null && held !== name) throw new Error('this AppHost is ' + held + "'s, not " + name + "'s")
    const versions = this.ctx.storage.sql.exec<{ hash: string; code: string; at: number; n: number | null }>('SELECT hash, code, at, n FROM app_versions ORDER BY n').toArray().map((row) => {
      const code = JSON.parse(row.code) as AppCode
      return { hash: row.hash, n: row.n, spec: this.#get<number>('spec:' + row.hash), className: code.className, at: new Date(row.at).toISOString(), modules: Object.keys(code.modules), ui: typeof code.ui === 'string', methods: code.methods ?? [] }
    })
    const head = this.#get<string>('head')
    const manifest = this.#get<AppManifestState>('manifest')
    const specs = specsOf(manifest?.wants ?? {})
    const wants: WantStatus[] = this.#wants().map((want) => {
      const spec = specs.find((one) => keyOf(one) === want.key) ?? null
      const state = want.card ? 'asked' : want.granted ? 'granted' : want.refused ? 'declined' : 'not asked'
      return { key: want.key, words: sentence(held ?? name, spec ?? want.granted ?? want.refused!), state, spec, granted: want.granted, card: want.card?.task ?? null, refused: want.refused }
    })
    const period = periodOf(Date.now())
    const row = this.ctx.storage.sql.exec<{ cost: number; calls: number }>('SELECT cost, calls FROM app_ai WHERE period = ?', period).toArray()[0]
    const gets = this.#effective()
    return { name: held, manifest, grants: grantsOf(this.#wants()), wants, ai: { period, spent: row?.cost ?? 0, calls: row?.calls ?? 0, month: gets.ai?.month ?? null }, effective: gets, head, versions, release: this.#get<ReleaseState>('release'), preview: this.#get<{ hash: string; n: number | null; seeded: boolean }>('preview'), handle: this.#get<string | false>('handle'), loaded: head && held ? await this.#loaderId(held, head) : null }
  }

  async #loaderId(name: string, head: string): Promise<string> {
    await this.#decideHandle(name)
    // The handle is in it: an app loaded before its profile had one loads again with it.
    if (this.#handle()) return 'app:' + name + ':' + head.slice(0, 16) + ':' + (await sha256(canonical(this.#effective()) + ' @' + this.#handle())).slice(0, 16)
    return 'app:' + name + ':' + head.slice(0, 16) + ':' + (await sha256(canonical(this.#effective()))).slice(0, 16)
  }

  /** The app's env: from its effective grants and nothing else. */
  #env(name: string, gets: Grants, title: string) {
    const env: Record<string, unknown> = { APP: { name, actor: appActor(name) } }
    if (gets.board || gets.schedule) env.BOARD = this.ctx.exports.AppBoard({ props: { app: name, name: title, ...(this.#handle() ? { handle: this.#handle() } : {}), can: gets.board ?? {}, schedule: gets.schedule === true } })
    if (gets.ai) env.AI = this.ctx.exports.AppAI({ props: { app: name, model: gets.ai.model, month: gets.ai.month } })
    return env
  }

  #code(head: string): AppCode {
    const row = this.ctx.storage.sql.exec<{ code: string }>('SELECT code FROM app_versions WHERE hash = ?', head).toArray()[0]!
    return JSON.parse(row.code) as AppCode
  }

  /** Head's Facet: loaded from a Dynamic Worker with the env its grants give, or the one running. */
  async #facet(name: string, head: string) {
    const manifest = this.#get<AppManifestState>('manifest')
    const gets = this.#effective()
    const id = await this.#loaderId(name, head)
    return this.ctx.facets.get(FACET, async () => {
      const code = this.#code(head)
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
  }

  /**
   * A version's preview Facet (design/workbus.md §7.4, §14): its own, named by the version, never the
   * app's, so a candidate never sees live data. Its env is previewGrants(): the board read-only within
   * the app's grants, its AI as granted (counted against the app's budget), no egress, no schedule.
   * The first time, the app seeds it: its class's seed(), if it has one. Previewing another version
   * deletes the last one's Facet, so each preview starts fresh.
   */
  async #previewFacet(name: string, hash: string) {
    const was = this.#get<{ hash: string; n: number | null; seeded: boolean }>('preview')
    if (was && was.hash !== hash) this.ctx.facets.delete(previewFacet(was.hash))
    const gets = previewGrants(this.#effective())
    const id = 'app:' + name + ':preview:' + hash.slice(0, 16) + ':' + (await sha256(canonical(gets))).slice(0, 16)
    const title = this.#get<AppManifestState>('manifest')?.title ?? name
    const facet = this.ctx.facets.get(previewFacet(hash), async () => {
      const code = this.#code(hash)
      const worker = this.env.LOADER.get(id, () => ({
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: COMPATIBILITY_FLAGS,
        mainModule: code.mainModule,
        modules: code.modules as Record<string, string>,
        env: this.#env(name, gets, title),
        globalOutbound: null,
      }))
      return { class: worker.getDurableObjectClass(code.className) }
    })
    if (!was || was.hash !== hash || !was.seeded) {
      let seeded = true
      try {
        await (facet as unknown as { seed(): Promise<unknown> }).seed()
      } catch (error) {
        // No seed(): the preview starts empty. Any other failure is the version's, said where it's previewed.
        if (!/does not implement|is not a function|RPC receiver/i.test(String(error))) console.warn('apphost ' + name + ': seeding ' + hash.slice(0, 12), String(error))
        seeded = /does not implement|is not a function|RPC receiver/i.test(String(error))
      }
      this.#set('preview', { hash, n: this.#number(hash), seeded })
    }
    return facet
  }

  /** A version's preview, made (and seeded by the app) now: what the builder shows the principal before it asks for a release. */
  async preview(name: string, ref: string | number): Promise<{ hash: string; n: number | null; seeded: boolean; path: string }> {
    this.#claim(name)
    const hash = resolveVersion(ref, this.#versions())
    if (!hash) throw new Error('no_version: no version ' + String(ref) + ' of ' + name)
    await this.#previewFacet(name, hash)
    const state = this.#get<{ hash: string; n: number | null; seeded: boolean }>('preview')!
    return { hash, n: state.n, seeded: state.seeded, path: '/apps/' + name + '?preview=' + versionLabel(state.n) }
  }

  /** Which version a call or a UI is for: head, or a version previewed (its number or hash). */
  #which(preview: string | number | null | undefined): { hash: string | null; preview: boolean } {
    if (preview === undefined || preview === null || preview === '') return { hash: this.#get<string>('head'), preview: false }
    return { hash: resolveVersion(preview, this.#versions()), preview: true }
  }

  /** A version's UI (design/workbus.md §7.3): head's, or a previewed version's, with its methods. Head's changes only when head moves. */
  async ui(name: string, preview?: string | number | null): Promise<{ head: string | null; ui: string | null; methods: string[]; types: Record<string, string>; version: { hash: string; n: number | null; preview: boolean } | null }> {
    this.#claim(name)
    const head = this.#get<string>('head')
    const which = this.#which(preview)
    if (!which.hash) return { head, ui: null, methods: [], types: {}, version: null }
    const code = this.#code(which.hash)
    return { head, ui: code.ui ?? null, methods: code.methods ?? [], types: code.types ?? {}, version: { hash: which.hash, n: this.#number(which.hash), preview: which.preview } }
  }

  /**
   * One call from the app's UI, forwarded by the shell and the server (the owner's, same-site): a
   * method head's version names in its methods, on the Facet, with the app's grants as its HTTP has
   * them. Arguments and the answer are data, never stubs: anything else is refused.
   */
  async call(name: string, method: string, args: unknown[], preview?: string | number | null, caller?: { actor: string | null; kind: 'seat' | 'person'; request?: string | null }): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
    this.#claim(name)
    const which = this.#which(preview)
    if (!which.hash) return { ok: false, status: 404, error: which.preview ? 'no such version of ' + name + ' to preview' : name + ' has no version at head' }
    const code = this.#code(which.hash)
    if (!callable(code, method)) return { ok: false, status: 403, error: String(method) + " isn't one of " + name + "'s methods" + (code.methods?.length ? ' (' + code.methods.join(', ') + ')' : ': its version names none') }
    if (!Array.isArray(args) || !isData(args) || JSON.stringify(args).length > MAX_CALL_BYTES) return { ok: false, status: 400, error: 'arguments are a list of data (JSON), under ' + MAX_CALL_BYTES + ' bytes' }
    // Who's calling, as data the app may read: its version asks for it (context), and gets it as each call's last argument.
    if (code.context) args = [...args, { caller: caller ? { actor: caller.actor, kind: caller.kind } : { actor: null, kind: 'person' } }]
    // A seat's call with a request (its session's): the board's head now, so what the app writes during the call can carry it.
    const request = !which.preview && caller?.request ? caller.request : null
    const before = request ? Number((await bus().events({ last: 1 }).catch(() => null))?.cursor ?? Number.MAX_SAFE_INTEGER) : 0
    const facet = (which.preview ? await this.#previewFacet(name, which.hash) : await this.#facet(name, which.hash)) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    let value: unknown
    // While it runs, the app's AI calls are this call's: its request's, or none (a person's call, a seat's without one).
    const id = ++this.#callSeq
    this.#calls.set(id, request)
    try {
      value = await facet[method]!(...args)
    } catch (error) {
      return { ok: false, status: 500, error: 'the app failed: ' + (error instanceof Error ? error.message : String(error)) }
    } finally {
      this.#calls.delete(id)
    }
    if (value === undefined) value = null
    if (!isData(value) || JSON.stringify(value).length > MAX_CALL_BYTES) return { ok: false, status: 502, error: "the app's answer to " + method + " isn't data (JSON)" }
    if (request) await this.#stampMade(name, value, request, before)
    return { ok: true, value }
  }

  /**
   * The seat's request on what the app wrote during its call (apps/request.ts): each message the answer
   * names that the app's own actor wrote after the call began, labeled as the app Worker. Anything
   * else the answer names (someone else's message, an older one of the app's) is left as it is.
   */
  async #stampMade(name: string, value: unknown, request: string, before: number): Promise<void> {
    for (const id of answerIds(value)) {
      try {
        const read = await bus().message(id)
        const view = [read?.message, ...(read?.replies ?? [])].find((one: { id?: string } | undefined) => one?.id === id)
        if (stampable(id, view, appActor(name), before)) await bus().label(id, { set: { [REQUEST]: request } })
      } catch (error) {
        console.warn('apphost ' + name + ': stamping #' + id + ' with request ' + request, String(error))
      }
    }
  }

  /** The app's own HTTP: the server forwards /apps/<name>/api/* here (its owner only), with x-workbus-app naming the app. */
  async fetch(request: Request): Promise<Response> {
    const name = request.headers.get('x-workbus-app')
    const held = this.#get<string>('name')
    if (!name || name !== held) return Response.json({ error: 'no app ' + name }, { status: 404 })
    const head = this.#get<string>('head')
    if (!head) return Response.json({ error: name + ' has no version at head: install one and move head to it' }, { status: 404 })
    const facet = await this.#facet(name, head)
    const forwarded = new Request(request)
    forwarded.headers.delete('x-workbus-app')
    try {
      return await facet.fetch(forwarded)
    } catch (error) {
      return Response.json({ error: 'the app failed: ' + (error instanceof Error ? error.message : String(error)) }, { status: 500 })
    }
  }
}
