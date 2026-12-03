// The watchdog (design/workbus.md §8.6): code notices, agents decide. One Durable Object for the
// org, fed by the app's own wake on everything it can read ('watchdog', a tail of the whole board).
// When a claim's lease runs out, a task fails, a sync fails, or a ready task for a seat (or in a
// queue a seat serves) goes unclaimed too long, it raises it to the operator, once, as a wake-up
// with the facts; the Seats raise theirs too (a session stopped for making no progress). What the
// principal holds already isn't raised: a seat at its budget (its budget task is theirs), and a task
// waiting on a seat they paused or that is over budget. It also keeps what the daily brief reports (ops/briefs/<date>): tasks done and
// failed, hires and lets-go, what waits, and what it raised. The operator decides what to do about each.
import { DurableObject } from 'cloudflare:workers'

import { bus } from '../bus.ts'
import { readOrg } from '../org/reconcile.ts'
import type { Can } from '../org/rules.ts'
import { REQUEST } from './request.ts'
import { askedOf } from './asker.ts'
import { endOf, hireEnded, type HireEnd } from './hire-ended.ts'
import type { Delivered } from './seat.ts'
import { appWorkByRequest, briefText, countBy, doneWhat, windowOf, type AppBrief, type Fact, type RequestBrief } from './brief.ts'
import { Outcomes } from '../outcomes/store.ts'
import { appNamesOf, outcomeOf, seatOf as seatKeyOf, type Draft, type RunLike } from '../outcomes/outcome.ts'
import { appActor, appKey } from '../apps/manifest.ts'
import type { AppStatus } from '../apps/host.ts'
import { cardChannel } from '../apps/powerbox.ts'
import { READY_DDL, UNCLAIMED_MS, WAITING_MS, cut, dueRows, hireOf, mark, nextDue, queuesOf, reconcileReady, reopenHeld, seatOfActor, sinceOf, stallOf, stallText, track, untracked, waitingLines, type SeatView, type TaskMessage } from './stalls.ts'

/** What a run's tools say it used, for the brief: the web, the sandbox, running code. */
const USES: Record<string, string> = { web_fetch: 'web', web_search: 'web', sandbox_exec: 'sandbox', exec: 'code', code: 'code' }
/** What a run used, for the brief: its tools' tiers, and an app called from a script (app:<name>) as "app". */
const useOf = (name: string) => USES[name] ?? (name.startsWith('app:') ? 'app' : undefined)

/** The operator's key: it stays op when the operator is renamed (§5.8). */
export const OPERATOR = 'op'

/** then: what the operator is to do, when the raise knows (Seat.notice says it in place of its plain "decide what it needs"). */
export type Raised = { kind: 'expired' | 'failed' | 'sync_failed' | 'stalled' | 'budget' | 'declined' | 'withdrawn' | 'unclaimed'; ref: string; thread: string; text: string; then?: string }

const KEEP_MS = 30 * 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** The pages of the board's log (200 events each) the brief reads for one app's posts: a day's worth, and more. */
const POSTS_PAGES = 40
/** How long after an outcome its runs are read (the run that completed a task ends just after it); OUTCOMES_SETTLE_MS overrides it. */
const SETTLE_MS = 5 * 60 * 1000
/** The backfill of outcomes from the board's log (GET /events), its pages per alarm. */
const BACKFILL_PAGES = 10
type Backfill = { after: string; until: string; done: boolean; events: number; outcomes: number }
/** The apps' cards read (appCards): done once every app's were read to the end without an error. */
type Cards = { done: boolean; apps: string[]; read: number; kept: number; error: string | null; at: string }
/** Pages of the log a read of one app's cards scans per call (GET /events reads 200 rows a page, then filters). */
const CARD_PAGES = 100
/** How often the Watch reads the seats' DMs for outcomes (its tail can't: dm/<seat> is the owners' and that seat's). */
const DMS_MS = 2 * 60 * 1000
type Dms = { done: boolean; seats: string[]; read: number; kept: number; error: string | null; at: string }
/** After a read of the cards that failed, how long until the next. */
const CARDS_RETRY_MS = 10 * 60 * 1000
/** A seat's status as the stall rules read it: its handle, state, can, and the queues its ready rules serve. */
const seatView = (key: string, status: any): SeatView => ({ key, handle: String(status.runtime?.handle ?? key), state: String(status.state), can: status.runtime?.can ?? {}, queues: queuesOf(status.runtime?.rules) })

/** What Ask and Summarize cost, today and this month (assistSpend). */
export type AssistUse = { calls: number; tokens: number; cost: number }
export type AssistSpend = { day: string; month: string; today: { ask: AssistUse; summarize: AssistUse }; thisMonth: { ask: AssistUse; summarize: AssistUse } }
const plain = (row: { calls: number; tokens: number; cost: number }): AssistUse => ({ calls: Number(row.calls), tokens: Number(row.tokens), cost: Number(row.cost) })

export class Watch extends DurableObject<Env> {
  sql = this.ctx.storage.sql
  /** What happened to the work (outcomes/): kept here, beside the brief's facts, from the same tail of the board. */
  outcomes = new Outcomes(this.sql)

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec('create table if not exists facts (cursor text primary key, kind text not null, at integer not null, task text, seat text, text text not null)')
      // The request a fact's task was for (org.request), so the brief groups the day by request: added to the table the first brief made.
      try {
        this.sql.exec('alter table facts add column request text')
      } catch {
        // there already
      }
      this.sql.exec('create index if not exists facts_at on facts (at)')
      this.sql.exec('create table if not exists raised (id text primary key, kind text not null, thread text not null, text text not null, at integer not null)')
      // The stall clock (stalls.ts): each ready task nobody has claimed, since when.
      this.sql.exec(READY_DDL)
    })
  }

  /** How long a ready task may go unclaimed (stalls.ts); WATCHDOG_UNCLAIMED_MS overrides it. */
  get #unclaimedMs() {
    return Number((this.env as { WATCHDOG_UNCLAIMED_MS?: string }).WATCHDOG_UNCLAIMED_MS ?? UNCLAIMED_MS)
  }

  #fact(fact: Fact) {
    this.sql.exec('insert or ignore into facts (cursor, kind, at, task, seat, text, request) values (?, ?, ?, ?, ?, ?, ?)', fact.cursor, fact.kind, fact.at, fact.task, fact.seat, fact.text, fact.request ?? null)
  }

  /** One event of the board, as the app's watchdog wake delivers it: kept for the brief, raised when it needs the operator. */
  async event(event: Delivered): Promise<{ raised: boolean }> {
    // Moderation (#26) is an owner clearing things away, never a decline, a failure, or a stall: the
    // board's wakes don't deliver it, and should one come another way it's not the watchdog's news.
    if (event.payload?.moderation === true) return { raised: false }
    this.#outcome(event)
    const at = event.createdAt ? Date.parse(event.createdAt) : Date.now()
    const message = event.message
    const task = message ? String(message.re ?? message.id) : event.payload?.id !== undefined ? String(event.payload.id) : null
    const where = message?.channel ? ' in ' + message.channel : ''
    const title = message?.text ? ' ("' + cut(String(message.text).split('\n')[0]!, 80) + '")' : ''
    const request = message?.labels?.[REQUEST] ? String(message.labels[REQUEST]) : null
    // The event's actor, as the feed gives it: its view ({ id, … }) or its ID.
    const actor = typeof event.actor === 'string' ? event.actor : ((event.actor as { id?: string } | undefined)?.id ?? null)
    const by = seatOfActor(actor)
    // Each task event as it left the task starts or stops its stall clock (stalls.ts); any event may
    // bring the next sweep of the board's ready tasks forward, at most one per UNCLAIMED_MS.
    if (event.type.startsWith('task.') && message?.task && !message.re) track(this.sql, message as TaskMessage, at)
    await this.#arm().catch((error: unknown) => console.warn('watch: arming the stall clock', error))
    // A hire's proposal ended unapplied (failed or canceled): by a person, the principal declined it; by a seat (hire_propose
    // withdrawing its own when its work couldn't be made), it was withdrawn. The work waiting on it stops either way.
    const proposal = String(message?.labels?.['board.doc.proposal'] ?? '')
    // A proposal to change a seat (its doc in org/seats): the app evaluates it before the principal decides (evals/proposal.ts).
    if (event.type === 'task.created' && task && proposal && !proposal.startsWith('new:') && String(message?.channel ?? '') === 'org/seats')
      this.ctx.waitUntil((this.env.EVALS.getByName('bus') as unknown as { forProposal(task: string): Promise<unknown> }).forProposal(task).catch((error: unknown) => console.warn('watch: evaluating proposal #' + task, error)))
    if ((event.type === 'task.canceled' || event.type === 'task.failed') && task && proposal.startsWith('new:org/seats/'))
      return { raised: await this.#hireEnded(task, proposal.slice(4), event, endOf(actor), actor, by) }
    switch (event.type) {
      case 'task.completed': {
        if (message?.labels?.['org.handoff']) await this.#handoffDone(String(message.labels['org.handoff'])).catch((error: unknown) => console.warn('watch: a handoff done', error))
        // A hire proposal applied is the hire, not a task done.
        const hire = message ? hireOf(message) : null
        if (hire) this.#fact({ cursor: event.cursor, kind: 'applied', at, task, seat: hire.key, text: 'Applied the hire ' + hire.name + ' (@' + hire.handle + '), #' + task, request })
        else this.#fact({ cursor: event.cursor, kind: 'completed', at, task, seat: seatOfActor(message?.task?.claim?.actor) ?? seatOfActor(message?.task?.for) ?? by, text: '#' + task + where + title, request })
        return { raised: false }
      }
      case 'task.failed': {
        const reason = message?.task?.reason ?? event.payload?.reason ?? ''
        this.#fact({ cursor: event.cursor, kind: 'failed', at, task, seat: by, text: '#' + task + where + title + (reason ? ': ' + cut(String(reason)) : ''), request })
        // The operator failing a task decided it already.
        if (by === OPERATOR || !task) return { raised: false }
        return { raised: await this.raise({ kind: 'failed', ref: event.cursor, thread: task, text: 'Task #' + task + where + title + ' failed' + (actor ? ', by ' + actor : '') + (reason ? ': ' + reason : '') + '.' }) }
      }
      case 'task.expired': {
        if (!task) return { raised: false }
        const holder = message?.task?.for ? ' It is for ' + message.task.for + '.' : ''
        this.#fact({ cursor: event.cursor, kind: 'expired', at, task, seat: seatOfActor(message?.task?.for), text: '#' + task + where + title, request })
        return { raised: await this.raise({ kind: 'expired', ref: event.cursor, thread: task, text: 'Task #' + task + where + title + ': its claim\'s lease ran out (claim ' + (event.payload?.epoch ?? '?') + '), so the board gave it back; it is ready again.' + holder }) }
      }
      case 'message.sync_failed': {
        const detail = cut(JSON.stringify(event.payload ?? {}), 300)
        this.#fact({ cursor: event.cursor, kind: 'sync_failed', at, task, seat: null, text: '#' + (message?.id ?? task) + where + ': ' + detail })
        return { raised: await this.raise({ kind: 'sync_failed', ref: event.cursor, thread: String(message?.re ?? message?.id ?? task ?? ''), text: 'Copying #' + (message?.id ?? task) + where + ' to its sync failed: ' + detail + '. The principal can replay the sync\'s inbox.' }) }
      }
      // A seat doc made (by the principal, or by applying a hire): its seat block names it. The
      // watchdog's wake has a docs rule for org/seats for these: its tail never brings doc events.
      case 'doc.created':
        if (event.payload?.path?.startsWith('org/seats/')) {
          const key = String(event.payload.path).slice('org/seats/'.length)
          const data = (message?.blocks as { schema: string; data: any }[] | undefined)?.find((block) => block.schema === 'seat')?.data ?? {}
          this.#fact({ cursor: event.cursor, kind: 'hired', at, task: null, seat: key, text: (typeof data.name === 'string' ? data.name : String(event.payload.title ?? key)) + ' (@' + (typeof data.handle === 'string' ? data.handle : key) + ')' })
        }
        return { raised: false }
      default:
        return { raised: false }
    }
  }

  /**
   * A hire's proposal that ended unapplied: declined by the principal, or withdrawn by its proposer.
   * The work that waited on it is canceled, as its owner, and the operator is told what really
   * happened and where to tell the principal: in the thread of the request it came from (org.request)
   * when it may post there, else in its DM with them. The operator's own withdrawal (hire_propose's
   * answer told it already) is kept for the brief, not raised.
   */
  async #hireEnded(task: string, path: string, event: Delivered, how: HireEnd, actor: string | null, by: string | null): Promise<boolean> {
    const app = bus()
    const { tasks } = (await app.tasks.list({ needs: task, state: 'open', limit: 50 })) as { tasks: { message: { id: string } }[] }
    const canceled: string[] = []
    const left: string[] = []
    for (const { message } of tasks) {
      try {
        await app.tasks.cancel(message.id, 'The hire it waited on, ' + path + ' (#' + task + '), was ' + how + '.')
        canceled.push('#' + message.id)
      } catch (error) {
        left.push('#' + message.id)
        console.warn('watch: canceling #' + message.id + ' after a hire ' + how, error)
      }
    }
    const reason = event.message?.task?.reason ?? event.payload?.reason
    this.#fact({ cursor: event.cursor, kind: how, at: Date.now(), task, seat: path.slice('org/seats/'.length), text: path + ', #' + task + (reason ? ' ("' + cut(String(reason), 160) + '")' : '') })
    if (how === 'withdrawn' && by === OPERATOR) return false
    // The principal's request it came from, read where it is (a seat's DM is that seat's), and whether the operator may post there.
    const requestId = event.message?.labels?.[REQUEST] ? String(event.message.labels[REQUEST]) : null
    const seats = requestId ? (await readOrg(app)).filter((doc) => doc.channel === 'org/seats').map((doc) => doc.slug) : []
    const asked = requestId ? await askedOf(app, requestId, seats) : null
    const opCan = await (this.env.SEAT.getByName(OPERATOR) as unknown as { status(): Promise<{ runtime?: { can?: unknown } | null }> }).status().then((status) => (status.runtime?.can ?? null) as Can | null, () => null)
    const raised = hireEnded({ how, path, task, reason: reason ? String(reason) : null, actor, by, operator: OPERATOR, asked, opCan, canceled, left })
    if (!raised) return false
    return this.raise({ kind: how, ref: event.cursor, ...raised })
  }

  /**
   * The work a handoff became (its tasks labeled org.handoff) all done: the operator says so in the
   * handoff's thread, once, with what each task left.
   */
  async #handoffDone(handoff: string): Promise<void> {
    const app = bus()
    const { tasks } = (await app.tasks.list({ label: 'org.handoff=' + handoff, state: 'all', limit: 50 })) as { tasks: { message: { id: string; task: { state: string; result: string | null } } }[] }
    if (tasks.length === 0 || tasks.some(({ message }) => ['waiting', 'ready', 'claimed', 'blocked'].includes(message.task.state))) return
    const lines = tasks.map(({ message }) => '- #' + message.id + ', ' + message.task.state + (message.task.result ? ': ' + cut(message.task.result, 200) : ''))
    // As the operator by its key alone: its name and handle stay whatever the principal made them.
    await (app.as as unknown as (profile: string) => typeof app)(OPERATOR).reply(handoff, { text: 'Done: the work this handed off is finished.\n\n' + lines.join('\n'), id: 'handoff-done-' + handoff })
  }

  /** A seat retired (its seat doc gone): kept for the brief, by its name when the Seat says it ("Wren (@writer)"). */
  async letGo(seat: string, name?: string, handle?: string): Promise<void> {
    this.#fact({ cursor: 'let-go:' + seat + ':' + Date.now(), kind: 'let_go', at: Date.now(), task: null, seat, text: name ? name + ' (@' + (handle ?? seat) + ')' : 'org/seats/' + seat })
  }

  get #settleMs() {
    return Number((this.env as { OUTCOMES_SETTLE_MS?: string }).OUTCOMES_SETTLE_MS ?? SETTLE_MS)
  }

  /** An event's outcome, kept to settle once its runs are in; the first event starts the backfill of the board's log before it. */
  #outcome(event: Delivered): void {
    try {
      this.#startBackfill(String(event.cursor))
      const draft = outcomeOf(event)
      if (draft) this.outcomes.add(draft, Date.now() + this.#settleMs)
    } catch (error) {
      console.warn('watch: an outcome of ' + event.type + ' at ' + event.cursor, error)
    }
  }

  get #backfill(): Backfill | null {
    return this.ctx.storage.kv.get<Backfill>('outcomes.backfill') ?? null
  }

  /** Once: the outcomes of the board's log up to until (the first event the Watch kept one for), read from GET /events by the alarm. */
  #startBackfill(until: string): void {
    if (this.#backfill) return
    this.ctx.storage.kv.put('outcomes.backfill', { after: '0', until, done: false, events: 0, outcomes: 0 } satisfies Backfill)
  }

  /** The alarm's outcomes: a few pages of the backfill, then those due settled with their runs, then the settled sent to Basin. */
  async #outcomesWork(): Promise<{ backfilled: number; settled: number; sent: number }> {
    let backfilled = await this.#backfillPages()
    // Once: every app's cards so far (their releases), which the board's tail never brings. Done only
    // when every app's were read to the end without an error (#72's first try marked it done on a page
    // with nothing in it: its kv holds true, which isn't a Cards, so it runs again).
    if (this.#cardsDue(Date.now())) backfilled += (await this.appCards()).kept
    // The seats' DMs: the first read from the start (the backfill), then what's new every DMS_MS.
    if (this.#backfill && this.#dmsAt() <= Date.now()) backfilled += (await this.seatDms()).kept
    const settled = await this.#settleDue()
    let sent = 0
    try {
      sent = await this.outcomes.flush(this.env.OUTCOMES)
    } catch (error) {
      console.warn('watch: sending outcomes to Basin (they stay unsent)', error)
    }
    return { backfilled, settled, sent }
  }

  async #backfillPages(): Promise<number> {
    const state = this.#backfill
    if (!state || state.done) return 0
    let kept = 0
    for (let page = 0; page < BACKFILL_PAGES && !state.done; page++) {
      const answer = (await bus().events({ after: state.after })) as { events: Delivered[]; cursor: string }
      for (const event of answer.events) {
        if (Number(event.cursor) > Number(state.until)) break
        state.events++
        const draft = outcomeOf(event)
        // The past's runs are in: settle at once.
        if (draft && this.outcomes.add(draft, 0)) (kept++, state.outcomes++)
      }
      // GET /events scans 200 rows of the log a page and gives those the app may read: a page can be
      // empty well before the end. The end is the cursor reaching until, or not moving.
      const at = Number(answer.cursor)
      state.done = answer.cursor === state.after || at >= Number(state.until)
      state.after = answer.cursor
    }
    this.ctx.storage.kv.put('outcomes.backfill', state)
    return kept
  }

  /**
   * An app's cards, read as its profile: its dm/app-<name> is private to the owners and that
   * profile, so the board's tail never brings them. Their outcomes (a release applied or declined)
   * from the events since the last read, through the same outcomeOf, so each has its event's cursor
   * as its id and a second read adds nothing. The AppHost calls it when it answers a release card;
   * the first alarm after this reads every app's (the backfill). No name: every app in apps/.
   */
  async appCards(name?: string): Promise<{ read: number; kept: number; error: string | null; apps: string[] }> {
    const app = bus()
    let read = 0
    let kept = 0
    const errors: string[] = []
    let names: string[] = []
    let finished = true
    try {
      names = name ? [name] : appNamesOf(((await app.threads({ channel: 'apps/', limit: 200 })) as { threads: { message: any }[] }).threads.map(({ message }) => message))
    } catch (error) {
      errors.push('listing apps/: ' + String(error))
    }
    for (const one of names) {
      const key = 'outcomes.cards:' + one
      const profile = (app.as as unknown as (profile: string) => typeof app)(appKey(one))
      let after = this.ctx.storage.kv.get<string>(key) ?? '0'
      try {
        let page = 0
        for (; page < CARD_PAGES; page++) {
          const answer = (await profile.events({ channel: cardChannel(one), after })) as { events: Delivered[]; cursor: string }
          for (const event of answer.events) {
            read++
            const draft = outcomeOf(event)
            if (draft && this.outcomes.add(draft, 0)) kept++
          }
          // A page of the log with none of its cards isn't the end: the end is the cursor not moving.
          if (answer.cursor === after) break
          after = answer.cursor
        }
        if (page === CARD_PAGES) finished = false
      } catch (error) {
        errors.push(one + ': ' + String(error))
      }
      this.ctx.storage.kv.put(key, after)
    }
    const error = errors.length ? errors.join('; ') : null
    // Every app's, read to the end without an error: done. A read of one app (the AppHost's, live) leaves the backfill's state as it is.
    if (!name) this.ctx.storage.kv.put('outcomes.cards', { done: !error && finished, apps: names, read, kept, error, at: new Date().toISOString() } satisfies Cards)
    if (error) console.warn('watch: reading the apps\' cards: ' + error)
    if (kept || !finished || (!name && error)) await this.#arm()
    return { read, kept, error, apps: names }
  }

  /** When the apps' cards are to be read (again): now until done, and after an error, CARDS_RETRY_MS on. */
  /**
   * Each seat's DM, read as the seat (dm/<seat> is the owners' and that seat's, so the board's tail
   * never brings it): tasks there completed, failed, reopened, or canceled, and a person's reactions
   * on the seat's messages, through the same outcomeOf. From where each seat's last read ended (from
   * the start the first time: the backfill), to the end: a read ends when the cursor stops moving,
   * since GET /events scans 200 rows a page and a page can be empty long before the end (#74). Each
   * outcome's id is its event's cursor, so a second read keeps nothing twice. No key: every seat in org/seats.
   */
  async seatDms(key?: string): Promise<{ read: number; kept: number; error: string | null; seats: string[] }> {
    const app = bus()
    let read = 0
    let kept = 0
    const errors: string[] = []
    let seats: string[] = []
    let finished = true
    try {
      seats = key ? [key] : await this.#seatKeys()
    } catch (error) {
      errors.push('listing org/seats: ' + String(error))
    }
    const settleMs = this.#settleMs
    for (const seat of seats) {
      const cursorKey = 'outcomes.dm:' + seat
      const profile = (app.as as unknown as (profile: string) => typeof app)(seat)
      let after = this.ctx.storage.kv.get<string>(cursorKey) ?? '0'
      try {
        let page = 0
        for (; page < CARD_PAGES; page++) {
          const answer = (await profile.events({ channel: 'dm/' + seat, after })) as { events: Delivered[]; cursor: string }
          for (const event of answer.events) {
            read++
            const draft = outcomeOf(event)
            // A recent one waits for its runs to end, as live outcomes do; an old one settles at once.
            if (draft && this.outcomes.add(draft, Math.max(0, Date.parse(draft.at) + settleMs))) kept++
          }
          if (answer.cursor === after) break
          after = answer.cursor
        }
        if (page === CARD_PAGES) finished = false
      } catch (error) {
        errors.push(seat + ': ' + String(error))
      }
      this.ctx.storage.kv.put(cursorKey, after)
    }
    const error = errors.length ? errors.join('; ') : null
    if (!key) this.ctx.storage.kv.put('outcomes.dms', { done: !error && finished, seats, read, kept, error, at: new Date().toISOString() } satisfies Dms)
    if (error) console.warn("watch: reading the seats' DMs: " + error)
    if (kept || !finished) await this.#arm()
    return { read, kept, error, seats }
  }

  get #dms(): Dms | null {
    const value = this.ctx.storage.kv.get<unknown>('outcomes.dms')
    return value && typeof value === 'object' ? (value as Dms) : null
  }

  /** When the seats' DMs are read next: now the first time and until a read finishes, after an error CARDS_RETRY_MS on, else DMS_MS after the last. */
  #dmsAt(): number {
    const dms = this.#dms
    if (!dms || !dms.done) return dms?.error ? Date.parse(dms.at) + CARDS_RETRY_MS : 0
    return Date.parse(dms.at) + DMS_MS
  }

  #cardsAt(): number {
    const cards = this.#cards
    if (cards?.done) return Infinity
    return cards?.error ? Date.parse(cards.at) + CARDS_RETRY_MS : 0
  }

  #cardsDue(now: number): boolean {
    return Boolean(this.#backfill) && this.#cardsAt() <= now
  }

  /**
   * The owner's read of the apps' cards again (POST /api/outcomes/cards): from where each app's last
   * read ended, or (fromStart) from the beginning of the log. Ids are cursors, so nothing is kept twice.
   */
  async readCards(fromStart = false): Promise<{ read: number; kept: number; error: string | null; apps: string[]; cards: Cards | null }> {
    if (fromStart) for (const key of [...this.ctx.storage.kv.list({ prefix: 'outcomes.cards:' })].map(([key]) => key)) this.ctx.storage.kv.delete(key)
    const done = await this.appCards()
    return { ...done, cards: this.#cards }
  }

  /** The apps' cards read so far (appCards with no name), or null: a value from before it was kept (#72's true) reads as null. */
  get #cards(): Cards | null {
    const value = this.ctx.storage.kv.get<unknown>('outcomes.cards')
    return value && typeof value === 'object' ? (value as Cards) : null
  }

  /** Settles the outcomes due: each seat's runs in their tasks' threads read once, and a review's worker read from the task it reviewed. */
  async #settleDue(): Promise<number> {
    const due = this.outcomes.due(Date.now())
    if (!due.length) return 0
    const tasks = [...new Set(due.flatMap((draft) => (draft.task && draft.kind !== 'reaction' && draft.kind !== 'release' ? [draft.task] : [])))]
    const keys = tasks.length ? await this.#seatKeys().catch(() => [] as string[]) : []
    const runs = (await Promise.all(keys.map((key) => (this.env.SEAT.getByName(key) as unknown as { runsIn(threads: string[]): Promise<RunLike[]> }).runsIn(tasks).catch(() => [] as RunLike[])))).flat()
    const reviewed = new Map<string, string | null>()
    for (const draft of due) if (draft.kind === 'review' && draft.subject && !reviewed.has(draft.subject)) reviewed.set(draft.subject, await this.#workerOf(draft.subject))
    for (const draft of due) this.outcomes.settle(draft, runs, draft.kind === 'review' && draft.subject ? (reviewed.get(draft.subject) ?? null) : draft.seat)
    return due.length
  }

  /** Whose work a task was: the seat that claimed it, else the one it's for. */
  async #workerOf(task: string): Promise<string | null> {
    const read = (await bus().message(task, { limit: 1 }).catch(() => null)) as { message?: { task?: { claim?: { actor?: string } | null; for?: string | null } } } | null
    return seatKeyOf(read?.message?.task?.claim?.actor) ?? seatKeyOf(read?.message?.task?.for) ?? null
  }

  /** What the weekly review counts (seats/weekly.ts): the seats, outcomes since, the open tasks, lapses, and stalls raised (each with its task's seat). */
  async weeklyFacts(since: number) {
    const seats = await this.#seatKeys()
    const { tasks } = (await bus().tasks.list({ state: 'open', limit: 200 })) as { tasks: { message: { id: string; createdAt: string; task: { for?: string | null; claim?: { actor?: string } | null } } }[] }
    const listed = tasks.map(({ message }) => ({ id: String(message.id), for: message.task.for ?? null, claim: message.task.claim?.actor ?? null, createdAt: message.createdAt }))
    // A task a seat answered and left open: it replied in the thread and didn't finish (read for the seats' tasks only, at most 60).
    const open = await Promise.all(
      listed.map(async (task, index) => {
        const worker = task.claim ?? task.for
        if (!seatKeyOf(worker) || index >= 60) return task
        const read = (await bus().message(task.id, { limit: 50 }).catch(() => null)) as { replies?: { by?: { actor?: string } }[] } | null
        return { ...task, answered: (read?.replies ?? []).some((reply) => reply.by?.actor === worker) }
      }),
    )
    const whose = new Map(open.map((task) => [task.id, seatKeyOf(task.claim) ?? seatKeyOf(task.for)]))
    const facts = this.sql.exec<{ kind: string; seat: string | null; task: string | null }>("select kind, seat, task from facts where at >= ? and kind in ('failed', 'expired')", since).toArray()
    const stalls = this.sql.exec<{ thread: string }>("select thread from raised where at >= ? and kind = 'unclaimed'", since).toArray().map((row) => ({ seat: whose.get(row.thread) ?? null }))
    return { seats, outcomes: this.outcomes.list({ since, limit: 2000 }), open, facts, stalls }
  }

  /** Ask's and Summarize's spend (assist/server.ts): one row a call, kept 400 days. */
  async assistRecord(kind: 'ask' | 'summarize', tokens: number, cost: number): Promise<void> {
    this.#assistTables()
    this.sql.exec('insert into assist_calls (at, kind, tokens, cost) values (?, ?, ?, ?)', Date.now(), kind, tokens, cost)
    this.sql.exec('delete from assist_calls where at < ?', Date.now() - 400 * DAY_MS)
  }

  /** Ask's and Summarize's spend today and this month (UTC), each apart: calls, tokens, dollars. */
  async assistSpend(now = Date.now()): Promise<AssistSpend> {
    this.#assistTables()
    const day = new Date(now).toISOString().slice(0, 10)
    const month = day.slice(0, 7)
    const since = (from: number, kind: string) => this.sql.exec<{ calls: number; tokens: number; cost: number }>('select count(*) as calls, coalesce(sum(tokens), 0) as tokens, coalesce(sum(cost), 0) as cost from assist_calls where at >= ? and kind = ?', from, kind).one()
    const of = (from: number) => ({ ask: plain(since(from, 'ask')), summarize: plain(since(from, 'summarize')) })
    return { day, month, today: of(Date.parse(day + 'T00:00:00Z')), thisMonth: of(Date.parse(month + '-01T00:00:00Z')) }
  }

  /** A thread's summary at its key (its last message, and its task's record: assist/model.ts summaryKey), if one was made then. */
  async summaryGet(thread: string, last: string): Promise<unknown> {
    this.#assistTables()
    const row = this.sql.exec<{ answer: string }>('select answer from summaries where thread = ? and last = ?', thread, last).toArray()[0]
    return row ? JSON.parse(row.answer as string) : null
  }
  async summaryPut(thread: string, last: string, answer: unknown): Promise<void> {
    this.#assistTables()
    this.sql.exec('insert into summaries (thread, last, answer, at) values (?, ?, ?, ?) on conflict (thread) do update set last = excluded.last, answer = excluded.answer, at = excluded.at', thread, last, JSON.stringify(answer), Date.now())
  }
  #assistTables() {
    this.sql.exec('create table if not exists assist_calls (at integer not null, kind text not null, tokens integer not null, cost real not null)')
    this.sql.exec('create index if not exists assist_calls_at on assist_calls (at)')
    this.sql.exec('create table if not exists summaries (thread text primary key, last text not null, answer text not null, at integer not null)')
  }

  /** Tasks failed and claims lapsed since a time (the brief's facts), newest first: the Ops views' failures and lapses. */
  async lapses(since: number): Promise<{ at: number; kind: 'failed' | 'expired'; seat: string | null; task: string | null; text: string }[]> {
    return this.sql.exec<{ at: number; kind: 'failed' | 'expired'; seat: string | null; task: string | null; text: string }>("select at, kind, seat, task, text from facts where at >= ? and kind in ('failed', 'expired') order by at desc limit 100", since).toArray()
  }

  /** Outcomes for the Ops views (GET /api/outcomes): a seat's or all, since a time, and by day; with what's unsent and the backfill's state. */
  async readOutcomes(query: { seat?: string | null; since?: number; until?: number; limit?: number }) {
    if (!this.#backfill) {
      const head = (await bus().events({ last: 1 }).catch(() => null)) as { cursor?: string } | null
      if (head?.cursor) (this.#startBackfill(head.cursor), await this.#arm())
    }
    // A board whose only work is in seats' DMs brings the Watch no events: a read keeps its alarm (and the DM reads) going.
    else await this.#arm()
    return { outcomes: this.outcomes.list(query), days: this.outcomes.days(query), unsent: this.outcomes.unsent(), backfill: this.#backfill, cards: this.#cards, dms: this.#dms }
  }

  /** Sends outcomes to Basin again (since an ISO time): for a backfill once the stream has its pipeline. */
  async resendOutcomes(since?: string): Promise<{ marked: number; sent: number }> {
    const marked = this.outcomes.resend(since)
    return { marked, sent: await this.outcomes.flush(this.env.OUTCOMES) }
  }

  /**
   * The stall clock's alarm: when the next ready task's time is up, and a sweep of the board's ready
   * tasks at most once per UNCLAIMED_MS after any event (tasks made ready before the watchdog
   * watched, or by the app itself, whose events its wake doesn't bring).
   */
  async #arm(): Promise<void> {
    const now = Date.now()
    const backfill = this.#backfill
    const cards = backfill ? this.#cardsAt() : Infinity
    const dms = backfill ? this.#dmsAt() : Infinity
    const want = Math.min(this.#sweepAt(now), this.outcomes.nextDue() ?? Infinity, backfill && !backfill.done ? now : Infinity, Math.max(cards, now), Math.max(dms, now))
    if (want === Infinity) return
    const armed = await this.ctx.storage.getAlarm()
    if (armed === null || want < armed) await this.ctx.storage.setAlarm(Math.max(want, now))
  }

  /** When the stall clock wants a sweep: the next ready task's time, or now when none ran in UNCLAIMED_MS. */
  #sweepAt(now: number): number {
    const swept = this.ctx.storage.kv.get<number>('swept') ?? 0
    return Math.min(nextDue(this.sql, this.#unclaimedMs) ?? Infinity, swept + this.#unclaimedMs <= now ? now : Infinity)
  }

  async alarm(): Promise<void> {
    // The outcomes' work (settling, sending, the backfill) shares the alarm; each failing leaves the other.
    await this.#outcomesWork().catch((error: unknown) => console.warn('watch: outcomes', error))
    if (this.#sweepAt(Date.now()) <= Date.now()) {
      try {
        await this.sweep()
      } catch (error) {
        console.warn('watch: the stall sweep failed', error)
        await this.ctx.storage.setAlarm(Date.now() + this.#unclaimedMs)
        return
      }
    }
    await this.#arm()
  }

  /**
   * Reads the board's ready tasks, puts the ones it lacks on the clock (since the event that last
   * changed each), and raises each whose time is up and that's a seat's to claim, once: a task for a
   * seat, or for no one in a queue a seat serves. What it raised: the tasks' IDs.
   */
  async sweep(): Promise<{ raised: string[] }> {
    const app = bus()
    const now = Date.now()
    const LIMIT = 200
    const { tasks } = (await app.tasks.list({ state: 'ready', limit: LIMIT })) as { tasks: { message: TaskMessage }[] }
    const ready = tasks.map(({ message }) => message)
    const since = new Map<string, number>()
    for (const message of untracked(this.sql, ready)) {
      const at = await this.#lastChange(message).catch(() => null)
      if (at !== null) since.set(message.id, at)
    }
    reconcileReady(this.sql, ready, ready.length < LIMIT, since)
    reopenHeld(this.sql)
    this.ctx.storage.kv.put('swept', now)
    const due = dueRows(this.sql, now, this.#unclaimedMs)
    const raised: string[] = []
    if (!due.length) return { raised }
    const seats = await this.#seatViews()
    for (const row of due) {
      const message = ready.find((one) => one.id === row.task)
      const stall = message ? stallOf(message, seats) : null
      if (!message || !stall) {
        mark(this.sql, row.task, 2)
        continue
      }
      // Its seat is paused or over budget: the principal did that, or holds its budget task. The
      // operator can't change either, so it isn't woken; the brief's Waiting says why it waits.
      if (stall.held) {
        mark(this.sql, row.task, 3)
        continue
      }
      mark(this.sql, row.task, 1)
      if (await this.raise({ kind: 'unclaimed', ref: row.task + ':' + row.since, thread: row.task, text: stallText(message, stall, row.since, now) })) raised.push(row.task)
    }
    return { raised }
  }

  /** When a task last changed: the time of the event its version names (GET /events), else when it was made. */
  async #lastChange(message: TaskMessage): Promise<number | null> {
    const version = Number(message.version)
    if (Number.isInteger(version) && version > 0) {
      const { events } = (await bus().events({ after: String(version - 1) })) as { events: { cursor: string; createdAt: string }[] }
      const at = events[0]?.cursor === String(version) ? Date.parse(events[0].createdAt) : NaN
      if (Number.isFinite(at)) return at
    }
    const made = Date.parse(message.createdAt ?? '')
    return Number.isFinite(made) ? made : null
  }

  /** Tells the operator, once per (kind, ref): a wake-up on its Seat in the thread it concerns. */
  async raise(raised: Raised): Promise<boolean> {
    if (!raised.thread) return false
    const id = raised.kind + ':' + raised.ref
    const fresh = this.sql.exec('insert or ignore into raised (id, kind, thread, text, at) values (?, ?, ?, ?, ?)', id, raised.kind, raised.thread, raised.text, Date.now()).rowsWritten > 0
    if (!fresh) return false
    await (this.env.SEAT.getByName(OPERATOR) as unknown as { notice(notice: { id: string; thread: string; text: string; then?: string }): Promise<unknown> }).notice({ id, thread: raised.thread, text: raised.text, ...(raised.then ? { then: raised.then } : {}) })
    this.sql.exec('delete from facts where at < ?', Date.now() - KEEP_MS)
    this.sql.exec('delete from raised where at < ?', Date.now() - KEEP_MS)
    return true
  }

  /** The daily brief's body (§5.8): the 24 hours to until, short and factual (brief.ts). */
  async brief(until: number, date: string): Promise<string> {
    const { since } = windowOf(until)
    const facts = this.sql.exec<Fact>('select * from facts where at >= ? and at < ? order by at', since, until).toArray()
    const raised = this.sql.exec<{ id: string; kind: string; thread: string; text: string }>('select * from raised where at >= ? and at < ? order by at', since, until).toArray()
    // A sweep first: a stall whose time is up is raised now, and the clock knows each ready task's start.
    await this.sweep().catch((error: unknown) => console.warn("watch: the brief's stall sweep", error))
    const seats = await this.#seats(since)
    const { lines: held, requests: heldFor } = await this.#held(seats)
    const older = Number((this.env as { WATCHDOG_WAITING_MS?: string }).WATCHDOG_WAITING_MS ?? WAITING_MS)
    const names = await this.#names()
    const waiting = await this.#waiting(seats.map((seat) => seat.view), older, names).catch((error: unknown) => (console.warn("watch: the brief's waiting tasks", error), null))
    // Facts kept before the Watch kept their request: read their task's, as the app or as a seat (a DM's task is its seat's).
    await this.#requestsOf(facts, seats.map((seat) => seat.key)).catch((error: unknown) => console.warn("watch: the brief's older facts' requests", error))
    // What the apps did: releases, posts, AI; null when the apps couldn't be read.
    const apps = await this.#apps(since, until).catch((error: unknown) => (console.warn("watch: the brief's apps", error), null))
    const appWork = appWorkByRequest(apps ?? [])
    // The day by request: the requests its facts were for, then those with a task held for the principal, then those apps worked for.
    const ids = [...new Set([...facts.flatMap((fact) => (fact.request ? [fact.request] : [])), ...heldFor, ...appWork.keys()])].slice(0, 10)
    const requests = (await Promise.all(ids.map((id) => this.#request(id, facts, seats).then((one): RequestBrief => ({ ...one, apps: appWork.get(id) ?? [] })).catch((error: unknown) => (console.warn('watch: the brief\'s request #' + id, error), null))))).filter((one): one is RequestBrief => one !== null)
    return briefText({ date, until, facts, raised, seats, held, waiting, older, requests, names, apps: apps?.map((app) => app.brief) ?? null })
  }

  /**
   * Each app (a doc in apps/), what it did from since to until: its releases applied or declined (the
   * outcomes the Watch keeps), its posts (read from the board's log as the app, by its actor, from the
   * newest event the Watch kept before since; the tail never brings them, as they're the app's own writes), and its AI (its AppHost: the window's calls, the month's
   * spend and budget, as Ops reads them).
   */
  async #apps(since: number, until: number): Promise<{ brief: AppBrief; ai: { request: string; cost: number; calls: number }[] }[]> {
    const app = bus()
    const { threads } = (await app.threads({ channel: 'apps/', limit: 200 })) as { threads: { message: { doc?: { path?: string }; deleted?: boolean } }[] }
    const names = appNamesOf(threads.map(({ message }) => message))
    const releases = this.sql.exec<{ draft: string }>("select draft from outcomes where kind = 'release' and at >= ? and at < ? order by at", since, until).toArray().map((row) => JSON.parse(row.draft) as Draft)
    // Where the board's log was before since: the newest event the Watch kept (a fact, an outcome) from before it.
    const [start] = this.sql.exec<{ cursor: number | null }>("select max(cursor) as cursor from (select cast(cursor as integer) as cursor from facts where at < ? union all select cast(id as integer) from outcomes where at < ?)", since, since).toArray()
    return Promise.all(
      names.map(async (name) => {
        const host = this.env.APP_HOST.getByName(name) as unknown as { status(name: string): Promise<AppStatus>; aiSince(name: string, since: number, until: number): Promise<{ cost: number; calls: number; requests: { request: string; cost: number; calls: number }[] }> }
        const [status, day, posts] = await Promise.all([host.status(name).catch(() => null), host.aiSince(name, since, until).catch(() => null), this.#posts(appActor(name), since, until, start?.cursor ? String(start.cursor) : null).catch((error: unknown) => (console.warn("watch: the brief's posts of " + name, error), null))])
        const brief: AppBrief = {
          name,
          releases: releases.filter((one) => one.app === name && (one.result === 'applied' || one.result === 'declined')).map((one) => ({ version: one.subject ?? '?', result: one.result, by: one.actor })),
          posts: posts?.length ?? null,
          forRequests: countBy((posts ?? []).flatMap((post) => (post.request ? [post.request] : []))).map(([request, count]) => ({ request, posts: count })),
          ai: status && day ? { cost: day.cost, calls: day.calls, month: status.ai.spent, budget: status.ai.month } : null,
        }
        return { brief, ai: day?.requests ?? [] }
      }),
    )
  }

  /**
   * What one actor posted from since to until, with the request each carries now (org.request, stamped
   * when made or after). Read forward from after (where the log was before since), or, when the Watch
   * kept nothing that old, from the newest events back (as far as one read goes).
   */
  async #posts(actor: string, since: number, until: number, after: string | null): Promise<{ id: string; request: string | null }[]> {
    const app = bus()
    const out = new Map<string, string | null>()
    const keep = (events: { type: string; createdAt?: string; message?: { id: string; deleted?: boolean; labels?: Record<string, string> } }[]) => {
      for (const event of events) {
        const at = Date.parse(event.createdAt ?? '')
        if (event.type === 'message.posted' && event.message && !event.message.deleted && at >= since && at < until) out.set(String(event.message.id), event.message.labels?.[REQUEST] ?? null)
      }
    }
    if (after === null) {
      keep(((await app.events({ by: actor, all: true, last: 100 })) as { events: Parameters<typeof keep>[0] }).events)
    } else {
      for (let page = 0, cursor = after; page < POSTS_PAGES; page++) {
        const answer = (await app.events({ by: actor, all: true, after: cursor })) as { events: Parameters<typeof keep>[0]; cursor: string }
        keep(answer.events)
        if (answer.cursor === cursor || answer.events.some((event) => Date.parse(event.createdAt ?? '') >= until)) break
        cursor = answer.cursor
      }
    }
    return [...out].map(([id, request]) => ({ id, request }))
  }

  /** Each seat's state and spend: the day's from its runs, the month's from its totals. */
  async #seats(since: number) {
    const keys = await this.#seatKeys()
    return Promise.all(
      keys.map(async (key) => {
        const stub = this.#seat(key)
        const [status, day] = await Promise.all([stub.status(), stub.spentSince(new Date(since).toISOString())])
        return { key, state: String(status.state), runs: day.runs, day: day.cost, month: status.spend?.cost ?? 0, budget: status.runtime?.budget?.month ?? null, status, view: seatView(key, status) }
      }),
    )
  }

  /** The org's seats, as the stall rules need them (stalls.ts). */
  async #seatViews(): Promise<SeatView[]> {
    return Promise.all((await this.#seatKeys()).map(async (key) => seatView(key, await this.#seat(key).status())))
  }

  async #seatKeys(): Promise<string[]> {
    return (await readOrg(bus())).filter((doc) => doc.channel === 'org/seats').map((doc) => doc.slug).sort()
  }

  #seat(key: string) {
    return this.env.SEAT.getByName(key) as unknown as { status(): Promise<any>; spentSince(since: string): Promise<{ runs: number; cost: number }> }
  }

  /** Sets each fact's request from its task's labels, for the facts kept without one (before the column was): at most 40. */
  async #requestsOf(facts: Fact[], seats: string[]): Promise<void> {
    const app = bus()
    const as = (key: string) => (app as unknown as { as(key: string): typeof app }).as(key)
    const without = facts.filter((fact) => fact.task && !fact.request && ['completed', 'applied', 'failed', 'expired'].includes(fact.kind)).slice(0, 40)
    await Promise.all(
      without.map(async (fact) => {
        for (const reader of [app, ...seats.map(as)]) {
          const read = (await Promise.resolve(reader.message(fact.task!, { limit: 1 })).catch(() => null)) as { message?: { labels?: Record<string, string> } } | null
          if (!read?.message) continue
          fact.request = read.message.labels?.[REQUEST] ?? null
          if (fact.request) this.sql.exec('update facts set request = ? where cursor = ?', fact.request, fact.cursor)
          return
        }
      }),
    )
  }

  /** Each actor's handle, people's and seats'. */
  async #names(): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    const { actors } = ((await bus().actors().catch(() => null)) ?? { actors: [] }) as { actors: { id: string; handle?: string }[] }
    for (const actor of actors) if (actor.handle) names.set(actor.id, actor.handle)
    return names
  }

  /**
   * One request for the brief: who asked and where, its tasks done in the window with what each used
   * (from the seats' runs) and the approvals the principal answered for it, what's held or open now,
   * and what all its runs cost. Its tasks are read as the app and as each seat, since what a seat
   * holds for the principal (an approval, a budget task) is in its DM, which only it and the owners read.
   */
  async #request(id: string, facts: Fact[], seats: { key: string; status: any }[]): Promise<RequestBrief> {
    const app = bus()
    const keys = seats.map((seat) => seat.key)
    const as = (key: string) => (app as unknown as { as(key: string): typeof app }).as(key)
    const [asked, ...lists] = await Promise.all([
      askedOf(app, id, keys).catch(() => null),
      ...[app, ...keys.map(as)].map((reader) => Promise.resolve(reader.tasks.list({ label: REQUEST + '=' + id, state: 'all', limit: 100 })).catch(() => ({ tasks: [] }))),
    ])
    const tasks = new Map<string, TaskMessage & { task: { answer?: { decision?: string } | null } }>()
    for (const list of lists as { tasks: { message: any }[] }[]) for (const { message } of list.tasks) tasks.set(String(message.id), message)
    const threads = [id, ...(asked ? [asked.root] : []), ...tasks.keys()]
    // Every run the request caused, whatever thread it ran in (request-runs.ts): stamped with it, started by a wake-up carrying it, or in its threads.
    const runs = (await Promise.all(keys.map((key) => (this.env.SEAT.getByName(key) as unknown as { runsForRequest(id: string, threads: string[]): Promise<{ seat: string; task: string | null; thread: string; cost: number | null; tools: { name: string }[] }[]> }).runsForRequest(id, threads).catch(() => [])))).flat()
    // A done task the lists don't bring (deleted since): read it as the app, then as each seat, to say so.
    const gone = new Map<string, { deleted?: boolean; text?: string; labels?: Record<string, string> }>()
    for (const fact of facts.filter((one) => one.kind === 'completed' && one.request === id && one.task && !tasks.has(one.task)).slice(0, 20)) {
      for (const reader of [app, ...keys.map(as)]) {
        const read = (await Promise.resolve(reader.message(fact.task!, { limit: 1 })).catch(() => null)) as { message?: { deleted?: boolean; text?: string; labels?: Record<string, string> } } | null
        if (read?.message) {
          gone.set(fact.task!, read.message)
          break
        }
      }
    }
    const done = facts
      .filter((fact) => fact.kind === 'completed' && fact.request === id && fact.task)
      .map((fact) => {
        const its = runs.filter((run) => run.task === fact.task || run.thread === fact.task)
        const uses = [...new Set(its.flatMap((run) => run.tools.map((tool) => useOf(tool.name)).filter((use): use is string => !!use)))]
        const approvals = seats
          .flatMap((seat) => ((seat.status.holds ?? []) as { task: string; thread: string }[]).filter((hold) => hold.thread === fact.task))
          .map((hold) => ({ task: hold.task, decision: tasks.get(hold.task)?.task.answer?.decision ?? 'answered' }))
        // What it was: the proposal's change, or the task's first line (from the task itself, else the fact's quote of it).
        // What it was: the proposal's change, or the task's first line (from the task itself, else the fact's quote of it).
        const message = (tasks.get(fact.task!) ?? gone.get(fact.task!)) as { deleted?: boolean; text?: string; labels?: Record<string, string> } | undefined
        const quote = /\("([^"]*)"\)/.exec(fact.text)?.[1]
        const what = doneWhat(message) ?? (quote ? doneWhat({ text: quote }) : null)
        // A task deleted since (a clean-up's moderation): said so, and not quoted.
        return { task: fact.task!, seat: fact.seat, what, deleted: message?.deleted === true, uses, approvals }
      })
    const bySeat = new Map<string, { seat: string; runs: number; cost: number }>()
    for (const run of runs) {
      const row = bySeat.get(run.seat) ?? { seat: run.seat, runs: 0, cost: 0 }
      row.runs++
      row.cost += run.cost ?? 0
      bySeat.set(run.seat, row)
    }
    const state = (message: TaskMessage) => message.task.state
    const open = [...tasks.values()]
    return {
      id,
      asker: asked?.principal ?? null,
      channel: asked?.channel ?? null,
      title: asked?.text ? cut(asked.text.split('\n').find((line) => line.trim()) ?? '', 100) : '',
      // No reader could read it: said so, not "has no text".
      untitled: asked ? (asked.untitled ?? null) : 'unreadable',
      done,
      held: open.filter((message) => state(message) === 'blocked').map((message) => String(message.id)),
      open: open.filter((message) => ['waiting', 'ready', 'claimed'].includes(state(message))).map((message) => String(message.id)),
      bySeat: [...bySeat.values()],
    }
  }

  /** The brief's Waiting (stalls.ts): open tasks older than older, with who they're for and why they wait. */
  async #waiting(seats: SeatView[], older: number, names: Map<string, string>): Promise<string[]> {
    const app = bus()
    const { tasks } = (await app.tasks.list({ state: 'open', limit: 200 })) as { tasks: { message: TaskMessage }[] }
    const open = tasks.map(({ message }) => message)
    // A need that isn't open is done, or will never be (canceled, failed): read the few that matter.
    const ids = new Set(open.map((message) => message.id))
    const needState = new Map<string, string>()
    const missing = [...new Set(open.filter((message) => message.task.state === 'waiting').flatMap((message) => message.task.needs ?? []))].filter((need) => !ids.has(need)).slice(0, 20)
    for (const need of missing) {
      const read = await app.message(need, { limit: 1 }).catch(() => null)
      needState.set(need, read ? (read.message.deleted ? 'deleted' : (read.message.task?.state ?? 'not a task')) : 'unreadable')
    }
    return waitingLines({ open, seats, names, since: sinceOf(this.sql), needState, now: Date.now(), older })
  }

  /** What waits on the principal: tasks held (blocked) that the app sees, and each seat's own holds (approvals, budget); and the requests the tasks it sees are for. */
  async #held(seats: { key: string; status: any }[]): Promise<{ lines: string[]; requests: string[] }> {
    const out: string[] = []
    const requests: string[] = []
    const seen = new Set<string>()
    const { tasks } = await bus().tasks.list({ state: 'blocked', limit: 100 })
    for (const { message } of tasks as { message: any }[]) {
      seen.add(String(message.id))
      if (message.labels?.[REQUEST]) requests.push(String(message.labels[REQUEST]))
      out.push('#' + message.id + ' in ' + message.channel + ', ' + (message.task.blocked?.kind ?? 'held') + ': ' + cut(String(message.task.blocked?.reason ?? message.text).split('\n')[0]!, 120))
    }
    for (const seat of seats) {
      for (const hold of (seat.status.holds ?? []) as { task: string; thread: string; state: string }[]) if (hold.state === 'held' && !seen.has(hold.task)) (seen.add(hold.task), out.push('#' + hold.task + ', approval: ' + seat.key + ' waits to run a step in #' + hold.thread))
      for (const task of (seat.status.budget?.tasks ?? []) as { task: string; kind: string; open: number }[]) if (task.open && !seen.has(task.task)) (seen.add(task.task), out.push('#' + task.task + ', budget: ' + seat.key + "'s " + (task.kind === 'limit' ? 'limit' : 'alert')))
    }
    return { lines: out, requests }
  }
}
