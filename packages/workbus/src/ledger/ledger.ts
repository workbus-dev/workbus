// The Ledger: one Durable Object per board. Every protocol method is one call, and one synchronous
// transaction: the input gate keeps everything else out while it decides and writes, and the
// output gate holds its answer, and every ring and delivery it starts, until the write is durable.
import { DurableObject } from 'cloudflare:workers'
import { WorkbusError, failureOf, type Failure } from '../errors.ts'
import { Board, actorOf, type Caller, type Principal, type Privacy } from './core.ts'
import { DDL } from './schema.ts'
import { Sql } from './sql.ts'
import { ASYNC_TIMERS, OPS, READS, TIMERS, contextFor, type Ctx, type Mount, type Runtime } from './ops.ts'
import { ARCHIVE_ROUNDS, archiveBusy, beginRun, closeSession, faulted, loadFaults, openSession, prepare, remember, unlessFaulted } from './archive.ts'
import { eventView } from './feed.ts'
import { compile, type Compiled } from './messages.ts'
import { parseTail } from './tail.ts'
import type { Sink } from '../mailbox.ts'
import { courierId, type SyncProvider } from '../sync/provider.ts'
import { courierMatch } from './sync.ts'
import { matchWake, sinkAllows, wakerOf, wakeId, wakeOf, wakesOf, type SinkConfig } from './wakes.ts'
import './messages.ts'
import './feed.ts'
import './search.ts'
import './domains.ts'
import { ROUTES } from '../protocol/routes.ts'
import '../protocol/core.ts'
import type { Namespace } from '../gateway/gateway.ts'
import type { Meaning } from '../search/meaning.ts'

export type Answer = { ok: true; value: unknown } | { ok: false; failure: Failure }

/** The timer that feeds the search index again after a page failed, and how long it waits. */
const SEARCH_TIMER = 'search'
const SEARCH_RETRY_MS = 30_000

/** Timers by kind: what the alarm runs when one is due. Each part registers its own. */
export { TIMERS }

/** A watcher sees private channels' events only when it says so (private), and its sink's calls back hold to the same. */
export type WatchConfig = { tail: string; sink: Sink; private?: boolean }
export type WorkbusConfig = {
  /**
   * Who is the board's owner when they sign in through Cloudflare Access: an email (matched to the
   * Access token's email, any case) or an Access sub. ACCESS_OWNERS in the Worker's env adds more,
   * comma-separated, so they needn't be in code.
   */
  owners?: string | readonly string[]
  /** The deployment's private channels: a channel's parties, or null where the grants decide (design/private-channels.md). */
  private?: Privacy
  watch?: Record<string, WatchConfig>
  /** The board's own syncs, by key: an Inbox takes each one's webhooks (/webhooks/<key>), and a courier copies what's written on the board back. */
  sync?: Record<string, SyncProvider>
  /**
   * The service sinks wakes may deliver to, by name (design/registered-watchers.md): the
   * service binding in env, the method called on it (wake, say), and the principals that may target
   * it. A wake names one; it never gives one.
   */
  sinks?: Record<string, SinkConfig>
  /**
   * Search (design/workbus.md §11): the boards whose SearchIndex this Ledger feeds, after each write,
   * from its log. true for every board, a list of board names, or a test of one. Off unless given,
   * and off without a SEARCH binding (the SearchIndex class) in env.
   */
  search?: boolean | readonly string[] | ((board: string) => boolean)
  /**
   * Search by meaning (design/workbus.md §12 phase 6 step 3): what embeds and where the vectors go
   * (search/meaning.ts, workersAiMeaning for Workers AI and Vectorize), for every board searched, or a
   * board's (null: words only there). Off unless given.
   */
  meaning?: Meaning | ((board: string) => Meaning | null)
}

/** Whether a deployment's config indexes this board. */
export const searches = (config: WorkbusConfig, board: string) =>
  typeof config.search === 'function' ? config.search(board) : Array.isArray(config.search) ? config.search.includes(board) : config.search === true

export { courierId }

/** The board's own code, as a caller: everything, outside the grants. */
export const selfCaller = (id = 'workbus:self', name = 'workbus', outsider = false): Caller => ({
  principal: { id, kind: 'deployment', handle: name, name, facts: null, expiresAt: null, own: true, ...(outsider ? { outsider } : {}) } satisfies Principal,
  profile: null,
  narrow: null,
  via: 'board',
})

export function ledgerClass<E extends { RELAY: Namespace; MAILBOX?: Namespace }>(configure: (env: E) => WorkbusConfig = () => ({})) {
  return class Ledger extends DurableObject<E> {
    board: Board
    sql: Sql
    private config: WorkbusConfig
    private watchers: { id: string; tail: Compiled | null; spec: ReturnType<typeof parseTail>; sink: Sink; private: boolean }[] | null = null

    constructor(ctx: DurableObjectState, env: E) {
      super(ctx, env)
      this.sql = new Sql(ctx.storage)
      ctx.blockConcurrencyWhile(async () => {
        for (const statement of DDL) ctx.storage.sql.exec(statement)
      })
      for (const statement of DDL) ctx.storage.sql.exec(statement)
      this.board = new Board(this.sql)
      this.config = configure(env)
      this.board.privacy = this.config.private ?? null
      for (const [name, sink] of Object.entries(this.config.sinks ?? {})) this.board.sinks.set(name, sink)
      this.board.clearMailbox = async (name) => {
        if (this.env.MAILBOX) await (this.env.MAILBOX as any).getByName(name).clear()
      }
      for (const [key, provider] of Object.entries(this.config.sync ?? {})) {
        this.board.sync.set(key, provider.platform)
        if (provider.docTarget) this.board.docTargets.push((path) => provider.docTarget!(path, key))
      }
      // A watcher (and a sync's courier) sees what comes after it's deployed: mark where that is before any write lands.
      for (const id of [...Object.keys(this.config.watch ?? {}), ...Object.keys(this.config.sync ?? {}).map(courierId)]) {
        const known = this.sql.one('select seq from outbox where destination = ?', 'watch:' + id)
        if (!known && this.ctx.storage.kv.get('watchStart:' + id) === undefined) this.ctx.storage.kv.put('watchStart:' + id, this.board.head)
      }
    }

    /** Where this board is reached: its first discovery request is enough for a binding to find it. */
    async remember(given: Mount): Promise<void> {
      this.mount(given)
    }

    private mount(given?: Mount): Mount {
      const known = this.ctx.storage.kv.get<Mount>('mount')
      if (known) return known
      if (!given) throw new WorkbusError(500, 'no_mount', 'this board has served nothing yet')
      this.ctx.storage.kv.put('mount', given)
      return given
    }

    private timers() {
      return {
        set: (kind: string, ref: string, due: number) => {
          this.sql.run('insert into timers (kind, ref, due) values (?, ?, ?) on conflict (kind, ref) do update set due = excluded.due', kind, ref, due)
        },
        clear: (kind: string, ref: string) => {
          this.sql.run('delete from timers where kind = ? and ref = ?', kind, ref)
        },
      }
    }

    /** What a step outside any transaction gets (archival). */
    private runtime(mount: Mount): Runtime {
      const rt: Runtime = { board: this.board, sql: this.sql, storage: this.ctx.storage, env: this.env as unknown as Record<string, unknown>, mount, timer: (kind, ref, due) => this.timers().set(kind, ref, due) }
      remember(rt)
      return rt
    }

    /** One protocol method, for a caller the Gateway verified. */
    async call(caller: Caller, method: string, input: unknown, mount?: Mount): Promise<Answer> {
      const fn = OPS[method]
      if (!fn) return { ok: false, failure: { status: 404, code: 'not_found', message: 'no route: ' + method } }
      const at = this.mount(mount)
      const rt = this.runtime(at)
      const session = openSession(rt, method)
      try {
        // A run that reached archived history is thrown away, what it needs loaded, and run again.
        for (let round = 1; ; round++) {
          const after: Ctx['after'] = []
          const startHead = this.board.head
          let value: unknown
          try {
            beginRun(this.board, session)
            value = READS.has(method)
              ? unlessFaulted(this.board, fn(contextFor(this.board, caller, at, Date.now(), after, this.timers()), input))
              : this.sql.transaction(() => unlessFaulted(this.board, fn(contextFor(this.board, caller, at, Date.now(), after, this.timers()), input)))
          } catch (error) {
            // A transaction that threw wrote nothing: its positions are given back.
            this.board.head = startHead
            if (faulted(this.board)) {
              if (round >= ARCHIVE_ROUNDS) return { ok: false, failure: archiveBusy().toFailure() }
              try {
                await loadFaults(rt, session)
              } catch (loading) {
                return { ok: false, failure: failureOf(loading) }
              }
              continue
            }
            return { ok: false, failure: failureOf(error) }
          }
          await this.settle(startHead, after)
          return { ok: true, value }
        }
      } finally {
        closeSession(this.board, session)
      }
    }

    /** What a committed write starts: the next alarm, rings, watcher deliveries, and its own after-work. */
    private async settle(startHead: number, after: Ctx['after']) {
      // The alarm arms once when it's done: arming after each timer it runs would wake it again at once.
      if (!this.alarming) await this.arm()
      for (const task of after) this.ctx.waitUntil(Promise.resolve().then(task).catch((error) => console.error('[workbus] after a write:', error)))
      if (this.board.head > startHead) {
        this.ring()
        this.ctx.waitUntil(this.dispatch().catch((error) => console.error('[workbus] dispatch:', error)))
      }
    }

    private async arm() {
      const next = this.sql.one<{ due: number | null }>('select min(due) as due from timers')?.due ?? null
      const current = await this.ctx.storage.getAlarm()
      if (next === null) {
        if (current !== null && !(this.watcherBacklog())) await this.ctx.storage.deleteAlarm()
      } else if (current === null || current > next || current < Date.now() - 1000) await this.ctx.storage.setAlarm(Math.max(next, Date.now()))
    }

    private watcherBacklog() {
      return false
    }

    private alarming = false
    async alarm(): Promise<void> {
      const mount = this.ctx.storage.kv.get<Mount>('mount')
      if (!mount) return
      this.alarming = true
      try {
        await this.runTimers(mount)
      } finally {
        this.alarming = false
      }
      await this.arm()
    }

    private async runTimers(mount: Mount): Promise<void> {
      prepare(this.runtime(mount))
      const started = Date.now()
      for (;;) {
        const due = this.sql.all<{ kind: string; ref: string; due: number }>('select kind, ref, due from timers where due <= ? order by due limit 25', Date.now())
        if (due.length === 0 || Date.now() - started > 10 * 60 * 1000) break
        for (const timer of due) {
          if (timer.kind === SEARCH_TIMER) {
            this.sql.run('delete from timers where kind = ? and ref = ? and due = ?', timer.kind, timer.ref, timer.due)
            await this.dispatch()
            continue
          }
          const slow = ASYNC_TIMERS[timer.kind]
          if (slow) {
            this.sql.run('delete from timers where kind = ? and ref = ? and due = ?', timer.kind, timer.ref, timer.due)
            try {
              await slow(this.runtime(mount), timer.ref)
            } catch (error) {
              console.error('[workbus] timer', timer.kind, timer.ref, 'failed:', error)
              this.sql.run('insert into timers (kind, ref, due) values (?, ?, ?) on conflict (kind, ref) do nothing', timer.kind, timer.ref, Date.now() + 60_000)
            }
            continue
          }
          const handler = TIMERS[timer.kind]
          const rt = this.runtime(mount)
          const session = openSession(rt, null)
          try {
            // One that reached archived history runs again once it's back.
            for (let round = 1; ; round++) {
              const after: Ctx['after'] = []
              const startHead = this.board.head
              try {
                beginRun(this.board, session)
                this.sql.transaction(() => {
                  this.sql.run('delete from timers where kind = ? and ref = ? and due = ?', timer.kind, timer.ref, timer.due)
                  handler?.(contextFor(this.board, selfCaller(), mount, Date.now(), after, this.timers()), timer.ref)
                  unlessFaulted(this.board, null)
                })
              } catch (error) {
                this.board.head = startHead
                if (faulted(this.board) && round < ARCHIVE_ROUNDS && (await loadFaults(rt, session).then(() => true, () => false))) continue
                console.error('[workbus] timer', timer.kind, timer.ref, 'failed:', error)
                // Tried again in a minute, unless something re-armed it meanwhile.
                this.sql.run('insert into timers (kind, ref, due) values (?, ?, ?) on conflict (kind, ref) do update set due = excluded.due where timers.due = ?', timer.kind, timer.ref, Date.now() + 60_000, timer.due)
              }
              await this.settle(startHead, after)
              break
            }
          } finally {
            closeSession(this.board, session)
          }
        }
      }
    }

    /** The OIDC issuers this board's grants name: the Gateway trusts their tokens. */
    async issuers(): Promise<string[]> {
      const out = new Set<string>()
      for (const grant of this.board.grants()) for (const named of grant.principals) if (named.kind === 'oidc' && typeof named.issuer === 'string') out.add(named.issuer)
      return [...out]
    }

    // -- rings: the Relays that hold this board's waits --------------------------------------
    private ringing: ReturnType<typeof setTimeout> | null = null
    private ring() {
      if (this.ringing) return
      this.ringing = setTimeout(() => {
        this.ringing = null
        const head = this.board.head
        for (const name of this.ctx.storage.kv.get<string[]>('relays') ?? [])
          this.ctx.waitUntil((this.env.RELAY as any).getByName(name).ring(head).catch((error: unknown) => console.error('[workbus] ring', name, error)))
      }, 10)
    }
    async attachRelay(name: string) {
      const relays = new Set(this.ctx.storage.kv.get<string[]>('relays') ?? [])
      relays.add(name)
      this.ctx.storage.kv.put('relays', [...relays])
    }
    async detachRelay(name: string) {
      const relays = new Set(this.ctx.storage.kv.get<string[]>('relays') ?? [])
      relays.delete(name)
      this.ctx.storage.kv.put('relays', [...relays])
    }

    // -- watchers: config wiring, delivered by Mailboxes ----------------------------------------
    private watchersActors = -1
    private compiledWatchers(ctx: Ctx) {
      // A tail names actors by handle (--by, --for): compiled again when an actor is new.
      const actors = this.sql.one<{ n: number }>('select count(*) as n from actors')?.n ?? 0
      if (this.watchers && actors === this.watchersActors) return this.watchers
      this.watchersActors = actors
      this.watchers = Object.entries(this.config.watch ?? {}).map(([id, watch]) => {
        const spec = parseTail(watch.tail)
        return { id, spec, tail: compile(ctx, spec), sink: watch.sink, private: Boolean(watch.private) }
      })
      return this.watchers
    }

    private dispatching: Promise<void> | null = null
    /** Hands each new event's matches to its watcher's Mailbox, in order, once each. */
    private dispatch(): Promise<void> {
      this.dispatching ??= (async () => {
        // Its body starts after the assignment, so the finally below clears this run, never one before it.
        await null
        try {
          const mount = this.ctx.storage.kv.get<Mount>('mount')
          if (!mount) return
          const searching = this.searching(mount)
          if (!this.env.MAILBOX) {
            if (searching) while (await this.feedSearch(mount));
            return
          }
          const waking = this.sql.one<{ n: number }>('select count(*) as n from wakes')?.n ?? 0
          if (!this.config.watch && !this.config.sync && !waking && !searching) return
          for (;;) {
            const ctx = contextFor(this.board, selfCaller(), mount, Date.now(), [], this.timers())
            // A watcher that didn't ask for private channels sees the board as an outsider to them.
            const outside = contextFor(this.board, selfCaller('workbus:self', 'workbus', true), mount, ctx.now, [], this.timers())
            const watchers = this.compiledWatchers(ctx)
            let moved = false
            // Each sync's courier: its matches, to its Mailbox, in order, once each.
            for (const key of Object.keys(this.config.sync ?? {})) {
              const id = courierId(key)
              const destination = 'watch:' + id
              const from = this.sql.one<{ seq: number }>('select seq from outbox where destination = ?', destination)?.seq
              const start = from ?? this.ctx.storage.kv.get<number>('watchStart:' + id) ?? this.firstSeen(id)
              const rows = this.sql.all<any>('select * from events where seq > ? order by seq limit 100', start)
              if (rows.length === 0) continue
              const matches: { id: string; watcher: string; thread: string; event: unknown }[] = []
              for (const row of rows) {
                const found = courierMatch(ctx, row, key)
                if (found) matches.push({ id: id + ':' + row.seq, watcher: id, thread: found.thread, event: found.event })
              }
              if (matches.length) await (this.env.MAILBOX as any).getByName(mount.name + ':' + id).enqueue(mount.name, { kind: 'sync', key } satisfies Sink, matches)
              this.sql.run('insert into outbox (destination, seq) values (?, ?) on conflict (destination) do update set seq = excluded.seq', destination, rows.at(-1).seq)
              moved = true
            }
            for (const watcher of watchers) {
              const destination = 'watch:' + watcher.id
              const from = this.sql.one<{ seq: number }>('select seq from outbox where destination = ?', destination)?.seq
              const start = from ?? this.ctx.storage.kv.get<number>('watchStart:' + watcher.id) ?? this.firstSeen(watcher.id)
              const rows = this.sql.all<any>('select * from events where seq > ? order by seq limit 100', start)
              if (rows.length === 0) continue
              const own = 'workbus:watch:' + watcher.id
              const matches: { id: string; watcher: string; thread: string; event: unknown }[] = []
              for (const row of rows) {
                const by = (JSON.parse(row.payload) as { by?: { actor?: string } }).by?.actor
                const view = eventView(watcher.private ? ctx : outside, row, watcher.tail!, Boolean(watcher.spec.all), true)
                if (!view) continue
                const message = view.message as { schedule?: unknown; re: string | null; id: string } | undefined
                if (by === own && !(row.type === 'message.posted' && message?.schedule)) continue
                matches.push({ id: watcher.id + ':' + row.seq, watcher: watcher.id, thread: message ? (message.re ?? message.id) : 'board', event: view })
              }
              if (matches.length) await (this.env.MAILBOX as any).getByName(mount.name + ':' + watcher.id).enqueue(mount.name, watcher.sink, matches)
              this.sql.run('insert into outbox (destination, seq) values (?, ?) on conflict (destination) do update set seq = excluded.seq', destination, rows.at(-1).seq)
              moved = true
            }
            // Wakes: each one's matches, as the caller that set it sees them, to its Mailbox, in order, once each.
            for (const sub of waking ? wakesOf(this) : []) {
              const destination = wakeId(sub.owner, sub.key)
              const from = this.sql.one<{ seq: number }>('select seq from outbox where destination = ?', destination)?.seq
              if (from === undefined) continue
              const rows = this.sql.all<any>('select * from events where seq > ? order by seq limit 100', from)
              if (rows.length === 0) continue
              const sink = this.config.sinks?.[sub.sink]
              // Asked again at each hand-off: a sink the code no longer declares, or no longer lets this principal target, gets nothing.
              if (sinkAllows(sink, sub.owner)) {
                const matches = matchWake(this.board, mount, sub, rows)
                const target: Sink = { kind: 'service', binding: sink!.binding, ...(sink!.method ? { method: sink!.method } : {}), wake: { key: sub.key, principal: sub.owner, actor: actorOf(wakerOf(sub)).id } }
                if (matches.length) await (this.env.MAILBOX as any).getByName(mount.name + ':' + destination).enqueue(mount.name, target, matches)
              } else console.error('[workbus] wake', destination, 'names sink', sub.sink, "which isn't there for it: its matches are dropped")
              // Removed while its matches were on their way: its Mailbox is emptied again, and it keeps no cursor.
              if (!wakeOf(this, sub.owner, sub.key)) {
                await this.board.clearMailbox?.(mount.name + ':' + destination)
                continue
              }
              this.sql.run('update outbox set seq = ? where destination = ?', rows.at(-1).seq, destination)
              moved = true
            }
            // The search index: the next page of the log, after it's taken.
            if (searching && (await this.feedSearch(mount))) moved = true
            if (!moved) return
          }
        } finally {
          this.dispatching = null
        }
      })()
      return this.dispatching
    }

    /** Whether this board feeds a search index: the deployment indexes it, and binds SEARCH. */
    private searching(mount: Mount): boolean {
      return Boolean((this.env as { SEARCH?: unknown }).SEARCH) && searches(this.config, mount.name)
    }

    /**
     * One page of the log to the search index, after its outbox cursor ('search'), read through the
     * feed's own path (ledger/search.ts) outside any write; the cursor moves once the index has it. The
     * first time, the cursor starts at the head and the index backfills everything before it. A page
     * that fails is tried again by a timer, so the index catches up without waiting for a write.
     * Whether it moved.
     */
    private async feedSearch(mount: Mount): Promise<boolean> {
      const index = ((this.env as { SEARCH?: unknown }).SEARCH as Namespace).getByName(mount.name) as unknown as { start(mount: Mount, until: string): Promise<void>; apply(page: unknown): Promise<unknown> }
      try {
        const from = this.sql.one<{ seq: number }>("select seq from outbox where destination = 'search'")?.seq
        if (from === undefined) {
          const head = this.board.head
          await index.start(mount, String(head))
          this.sql.run("insert into outbox (destination, seq) values ('search', ?) on conflict (destination) do nothing", head)
          return true
        }
        const answer = await this.call(selfCaller('workbus:search', 'search'), 'searchFeed', { after: String(from) }, mount)
        if (!answer.ok) throw new WorkbusError(answer.failure.status, answer.failure.code, answer.failure.message)
        const page = answer.value as { events: unknown[]; cursor: string }
        if (Number(page.cursor) <= from) return false
        await index.apply(page)
        this.sql.run("update outbox set seq = ? where destination = 'search' and seq = ?", Number(page.cursor), from)
        return true
      } catch (error) {
        console.error('[workbus] search feed (tried again in 30 s):', error)
        this.timers().set(SEARCH_TIMER, 'feed', Date.now() + SEARCH_RETRY_MS)
        await this.arm()
        return false
      }
    }

    /** Whether the board is indexed, and so answers GET /search; its first ask starts the index, if no write has. */
    async searchOn(): Promise<boolean> {
      const mount = this.ctx.storage.kv.get<Mount>('mount')
      if (!mount || !this.searching(mount)) return false
      if (!this.sql.one("select 1 from outbox where destination = 'search'")) await this.dispatch()
      return true
    }

    /** A watcher starts at the head when it's first deployed: it sees what comes after. */
    private firstSeen(id: string): number {
      const head = this.board.head
      this.ctx.storage.kv.put('watchStart:' + id, head)
      return head
    }

    /** A watcher's write or read, from its Mailbox: as the watcher, IDs derived from the match. */
    async act(watcher: string, match: string, method: string, args: unknown[], seq?: number): Promise<unknown> {
      // Only a config watcher acts as the board's own code: a wake's sink is handed no board.
      if (!this.config.watch?.[watcher]) throw new WorkbusError(404, 'not_found', 'no watcher ' + watcher + ' on this board')
      const caller = selfCaller('workbus:watch:' + watcher, watcher, !this.config.watch[watcher]!.private)
      // A write's ID comes from its place in its delivery attempt, so a retried delivery's writes replay instead of repeating.
      const writes = seq && seq > 0 ? seq : (this.writes.get(match) ?? 0) + 1
      if (!seq) this.writes.set(match, writes)
      checkWatcherCall(method, args)
      const call = (name: string, input: unknown) => this.call(caller, name, input).then((answer) => {
        if (!answer.ok) throw new WorkbusError(answer.failure.status, answer.failure.code, answer.failure.message)
        return answer.value
      })
      const text = (input: unknown) => (typeof input === 'string' ? { text: input } : (input as Record<string, unknown>))
      switch (method) {
        case 'me': return call('me', {})
        case 'message': return call('message', { id: args[0] })
        case 'threads': return call('threads', args[0] ?? {})
        case 'post': return call('post', { channel: args[0], id: 'watch:' + match + ':' + writes, ...text(args[1]) })
        case 'reply': return call('post', { re: args[0], id: 'watch:' + match + ':' + writes, ...text(args[1]) })
        case 'react': return call('react', { id: args[0], emoji: args[1] })
        case 'label': return call('label', { id: args[0], ...(args[1] as object) })
        case 'typing': return call('typing', { id: args[0], ...(args[1] ? { status: args[1] } : {}) })
        default: throw new WorkbusError(400, 'invalid_request', "a watcher can't " + method)
      }
    }
    private writes = new Map<string, number>()
  }
}

const MESSAGE_ID = /^[1-9]\d{0,15}$/
/** A watcher's call, checked as the HTTP route would check it: a mistake is a 400, never a 500 from deep in a write. */
function checkWatcherCall(method: string, args: unknown[]) {
  const bad = (message: string) => new WorkbusError(400, 'invalid_request', message)
  const id = (value: unknown, what: string) => {
    if (typeof value !== 'string' || !MESSAGE_ID.test(value)) throw bad(what + ' takes a message ID like "12", got ' + JSON.stringify(value ?? null))
  }
  const body = (name: string, value: unknown) => {
    const schema = ROUTES.find((route) => route.name === name)?.body
    if (!schema) return
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw bad(parsed.error.issues.map((issue) => (issue.path.length ? issue.path.join('.') + ': ' : '') + issue.message).join('; '))
  }
  const text = (input: unknown) => (typeof input === 'string' ? { text: input } : input)
  switch (method) {
    case 'post':
      if (typeof args[0] !== 'string' || args[0] === '') throw bad('post takes a channel, got ' + JSON.stringify(args[0] ?? null))
      return body('post', { channel: args[0], ...(text(args[1]) as object) })
    case 'reply':
      id(args[0], 'reply')
      return body('post', { re: args[0], ...(text(args[1]) as object) })
    case 'message':
      return id(args[0], 'message')
    case 'react':
      id(args[0], 'react')
      return body('react', { emoji: args[1] })
    case 'label':
      id(args[0], 'label')
      return body('label', args[1] ?? {})
    case 'typing':
      return id(args[0], 'typing')
  }
}