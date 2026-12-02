// The search index (design/workbus.md §11, §12 phase 6 step 2): one SearchIndex Durable Object per
// board, its own SQLite with FTS5, so what it writes (FTS5's virtual tables count as rows) never lands
// on the Ledger. It's fed after commit, from the Ledger's log, in order: the Ledger's dispatch reads
// each page after its 'search' outbox cursor (ledger/search.ts) and hands it here, moving the cursor
// once it's taken. Each event brings its message as it is now, so the index keeps what a message is
// now, version by version: a page that arrives late (the backfill's, over history) never undoes a newer
// one. A deleted message keeps a tombstone (its version), so a late page can't bring it back.
//
// The backfill: when the Ledger first feeds it, the index replays the whole log up to that point
// through the same feed (sealed segments and cold threads included, read in place), under its alarm, in
// pages. A channel unarchived is replayed the same way, for that channel.
//
// It answers candidates only: the Gateway (protocol/search.ts) reads each hit as the caller by ID
// before answering, and asks only for channels the caller reads.
import { DurableObject } from 'cloudflare:workers'
import { entriesOf, type Entry, type MessageView } from './entries.ts'
import { matchOf, type Kind, type Parsed } from './query.ts'
import type { Caller } from '../ledger/core.ts'
import type { Mount } from '../ledger/ops.ts'

/** A page of the search feed, as the Ledger's searchFeed op answers it. */
export type FeedPage = { events: FeedEvent[]; cursor: string; head: string; archived: string[] }
export type FeedEvent = { cursor: string; type: string; createdAt: string; payload: Record<string, unknown>; message?: MessageView }

/** A candidate hit, before the Gateway reads it as the caller. */
export type Candidate = {
  id: string
  kind: Kind
  channel: string
  thread: string
  actor: string
  at: string
  path: string | null
  section: string | null
  sectionTitle: string | null
  snippet: { text: string; marks: [number, number][] }
}

export type SearchInput = { parsed: Parsed; channels: string[]; me: string | null; offset: number; limit: number; now: number }

export type IndexStatus = {
  started: boolean
  /** The last event of the log the live feed has given it. */
  cursor: string | null
  entries: number
  backfill: { running: boolean; after: string; until: string; events: number; jobs: number } | null
}

/** The events that change what a message is: each one brings the message as it is now. */
const INDEXED = (type: string) => type.startsWith('message.') || type.startsWith('task.') || type === 'doc.created' || type === 'doc.edited' || type === 'doc.moved'
/** How long one alarm runs the backfill before it gives way and arms again. */
const BACKFILL_SLICE_MS = 20_000
const MARK_OPEN = '\uE000'
const MARK_CLOSE = '\uE001'
const SNIPPET_TOKENS = 24

type LedgerFeed = { call(caller: Caller, method: string, input: unknown, mount?: Mount): Promise<{ ok: true; value: unknown } | { ok: false; failure: { status: number; code: string; message: string } }> }

/** The board's own code, as the feed's reader. */
const feedCaller: Caller = {
  principal: { id: 'workbus:search', kind: 'deployment', handle: 'search', name: 'search', facts: null, expiresAt: null, own: true },
  profile: null,
  narrow: null,
  via: 'board',
}

/** A snippet with its marks as offsets into its text. */
export function marked(raw: string): { text: string; marks: [number, number][] } {
  let text = ''
  const marks: [number, number][] = []
  let open = -1
  for (const char of raw) {
    if (char === MARK_OPEN) open = text.length
    else if (char === MARK_CLOSE) {
      if (open >= 0) marks.push([open, text.length])
      open = -1
    } else text += char
  }
  return { text, marks }
}

export class SearchIndex extends DurableObject<{ LEDGER: DurableObjectNamespace }> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: { LEDGER: DurableObjectNamespace }) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    // An entry per message (a doc: per section); its FTS5 row shares its rowid.
    this.sql.exec(`create table if not exists entries (
      rowid integer primary key, key text not null unique, id integer not null, kind text not null, channel text not null,
      thread integer not null, actor text not null, handle text, at integer not null, path text, section text, section_title text)`)
    this.sql.exec('create index if not exists entries_id on entries (id)')
    this.sql.exec('create index if not exists entries_thread on entries (thread)')
    this.sql.exec('create index if not exists entries_channel on entries (channel)')
    this.sql.exec("create virtual table if not exists fts using fts5(body, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')")
    // Each message's version as the index last took it (a deleted one too: its tombstone).
    this.sql.exec('create table if not exists versions (id integer primary key, version integer not null)')
    this.sql.exec('create table if not exists archived (channel text primary key)')
    // Replays of the log: the backfill (every channel), and a channel unarchived (that channel).
    this.sql.exec('create table if not exists jobs (job integer primary key, after integer not null, until integer not null, channel text, events integer not null default 0)')
    this.sql.exec('create table if not exists meta (key text primary key, value text not null)')
  }

  private meta(key: string): string | null {
    return (this.sql.exec<{ value: string }>('select value from meta where key = ?', key).toArray()[0]?.value as string | undefined) ?? null
  }
  private setMeta(key: string, value: string) {
    this.sql.exec('insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value', key, value)
  }

  /** From the Ledger's first feed: where the live feed starts, and the backfill to it. Again, nothing. */
  async start(mount: Mount, until: string): Promise<void> {
    if (this.meta('started')) return
    this.setMeta('mount', JSON.stringify(mount))
    this.setMeta('started', String(Date.now()))
    this.setMeta('cursor', until)
    this.setMeta('backfillEvents', '0')
    this.sql.exec('insert into jobs (after, until, channel) values (0, ?, null)', Number(until))
    await this.ctx.storage.setAlarm(Date.now())
  }

  /** A page of the live feed: taken in order, once. */
  async apply(page: FeedPage): Promise<{ cursor: string }> {
    this.take(page, null)
    const cursor = Number(this.meta('cursor') ?? 0)
    if (Number(page.cursor) > cursor) this.setMeta('cursor', page.cursor)
    // A channel unarchived left a replay to run.
    if (this.sql.exec('select 1 from jobs limit 1').toArray().length && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now())
    return { cursor: this.meta('cursor')! }
  }

  /** What a page says: archived channels now, then each event's message as it is now (in one channel, for a channel's replay). */
  private take(page: FeedPage, channel: string | null): number {
    let taken = 0
    this.ctx.storage.transactionSync(() => {
      this.archive(page.archived)
      for (const event of page.events) {
        if (!INDEXED(event.type) || !event.message) continue
        if (channel !== null && event.message.channel !== channel) continue
        // A doc moved takes its whole thread (its replies' rows don't change version): their entries move with it.
        if (event.type === 'doc.moved') this.sql.exec('update entries set channel = ? where thread = ?', event.message.channel, Number(event.message.id))
        this.upsert(event.message)
        taken++
      }
    })
    return taken
  }

  /** Channels archived now: their entries go; one no longer archived is replayed. */
  private archive(now: string[]) {
    const was = new Set(this.sql.exec<{ channel: string }>('select channel from archived').toArray().map((row) => row.channel as string))
    const is = new Set(now)
    for (const channel of is) {
      if (was.has(channel)) continue
      this.sql.exec('insert into archived (channel) values (?)', channel)
      this.sql.exec('delete from fts where rowid in (select rowid from entries where channel = ?)', channel)
      this.sql.exec('delete from versions where id in (select id from entries where channel = ?)', channel)
      this.sql.exec('delete from entries where channel = ?', channel)
    }
    for (const channel of was) {
      if (is.has(channel)) continue
      this.sql.exec('delete from archived where channel = ?', channel)
      this.sql.exec('insert into jobs (after, until, channel) values (0, ?, ?)', Number(this.meta('cursor') ?? 0), channel)
    }
  }

  /** A message as it is now, unless the index has it at this version or newer already. */
  private upsert(message: MessageView) {
    const id = Number(message.id)
    const had = this.sql.exec<{ version: number }>('select version from versions where id = ?', id).toArray()[0]
    if (had && Number(had.version) >= message.version) return
    this.sql.exec('delete from fts where rowid in (select rowid from entries where id = ?)', id)
    this.sql.exec('delete from entries where id = ?', id)
    if (this.sql.exec('select 1 from archived where channel = ?', message.channel).toArray().length) {
      this.sql.exec('delete from versions where id = ?', id)
      return
    }
    for (const entry of entriesOf(message)) this.insert(entry)
    this.sql.exec('insert into versions (id, version) values (?, ?) on conflict (id) do update set version = excluded.version', id, message.version)
  }

  private insert(entry: Entry) {
    const row = this.sql
      .exec<{ rowid: number }>(
        'insert into entries (key, id, kind, channel, thread, actor, handle, at, path, section, section_title) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning rowid',
        entry.key, entry.id, entry.kind, entry.channel, entry.thread, entry.actor, entry.handle, entry.at, entry.path, entry.section, entry.sectionTitle,
      )
      .one()
    this.sql.exec('insert into fts (rowid, body) values (?, ?)', row.rowid, entry.body)
  }

  /** The backfill and channel replays: pages of the log through the Ledger, until each reaches its end. */
  async alarm(): Promise<void> {
    const mount = JSON.parse(this.meta('mount') ?? 'null') as Mount | null
    if (!mount) return
    const ledger = (this.env.LEDGER as unknown as { getByName(name: string): LedgerFeed }).getByName(mount.name)
    const started = Date.now()
    for (;;) {
      const job = this.sql.exec<{ job: number; after: number; until: number; channel: string | null; events: number }>('select * from jobs order by job limit 1').toArray()[0]
      if (!job) return
      if (Date.now() - started > BACKFILL_SLICE_MS) break
      const answer = await ledger.call(feedCaller, 'searchFeed', { after: String(job.after) }, mount)
      if (!answer.ok) throw new Error('the search feed: ' + answer.failure.code + ': ' + answer.failure.message)
      const page = answer.value as FeedPage
      // Only what the job covers: events past its end are the live feed's.
      const until = Number(job.until)
      const within = { ...page, events: page.events.filter((event) => Number(event.cursor) <= until) }
      const taken = this.take(within, job.channel as string | null)
      const next = Number(page.cursor)
      if (next >= until || next <= Number(job.after)) this.sql.exec('delete from jobs where job = ?', job.job)
      else this.sql.exec('update jobs set after = ?, events = events + ? where job = ?', next, page.events.length, job.job)
      if (job.channel === null) this.setMeta('backfillEvents', String(Number(this.meta('backfillEvents') ?? 0) + taken))
    }
    await this.ctx.storage.setAlarm(Date.now() + 100)
  }

  async status(): Promise<IndexStatus> {
    const started = this.meta('started') !== null
    const jobs = this.sql.exec<{ after: number; until: number; channel: string | null; events: number }>('select * from jobs order by job').toArray()
    const backfill = jobs.find((job) => job.channel === null)
    const entries = Number(this.sql.exec<{ n: number }>('select count(*) as n from entries').one().n)
    return {
      started,
      cursor: this.meta('cursor'),
      entries,
      backfill: started ? { running: Boolean(backfill), after: String(backfill?.after ?? this.meta('cursor') ?? 0), until: String(backfill?.until ?? this.meta('cursor') ?? 0), events: Number(this.meta('backfillEvents') ?? 0), jobs: jobs.length } : null,
    }
  }

  /**
   * Candidates for a query, best first: bm25 with a boost for recency (twice as strong now, half that a
   * week on, fading after), newer first among equals; only in the channels given (those the caller
   * reads). Without words, newest first. limit + 1 are read, so the caller knows whether more follow.
   */
  async search(input: SearchInput): Promise<{ candidates: Candidate[]; more: boolean }> {
    const { parsed, channels, offset, limit, now } = input
    const where: string[] = ['e.channel in (select value from json_each(?))']
    const bindings: unknown[] = [JSON.stringify(channels)]
    if (parsed.in.length) {
      where.push('(' + parsed.in.map(() => '(e.channel = ? or substr(e.channel, 1, ?) = ?)').join(' or ') + ')')
      for (const channel of parsed.in) bindings.push(channel, channel.length + 1, channel + '/')
    }
    if (parsed.is.length) {
      where.push('e.kind in (' + parsed.is.map(() => '?').join(', ') + ')')
      bindings.push(...parsed.is)
    }
    if (parsed.from.length) {
      const named = parsed.from.map((one) => (one === 'me' ? input.me ?? '' : one))
      where.push('(' + named.map(() => '(e.actor = ? or lower(e.handle) = lower(?))').join(' or ') + ')')
      for (const one of named) bindings.push(one, one)
    }
    if (parsed.before !== null) {
      where.push('e.at < ?')
      bindings.push(parsed.before)
    }
    if (parsed.after !== null) {
      where.push('e.at >= ?')
      bindings.push(parsed.after)
    }
    const match = matchOf(parsed.terms)
    const columns = 'e.id, e.kind, e.channel, e.thread, e.actor, e.at, e.path, e.section, e.section_title'
    type Row = { id: number; kind: Kind; channel: string; thread: number; actor: string; at: number; path: string | null; section: string | null; section_title: string | null; snippet: string }
    const rows = match
      ? this.sql
          .exec<Row>(
            'select ' + columns + ', snippet(fts, 0, ?, ?, ?, ?) as snippet, bm25(fts) * (1.0 + 1.0 / (1.0 + max(0, ? - e.at) / 604800000.0)) as score ' +
              'from fts join entries e on e.rowid = fts.rowid where fts match ? and ' + where.join(' and ') + ' order by score, e.at desc, e.rowid desc limit ? offset ?',
            MARK_OPEN, MARK_CLOSE, '…', SNIPPET_TOKENS, now, match, ...bindings, limit + 1, offset,
          )
          .toArray()
      : this.sql
          .exec<Row>(
            'select ' + columns + ", substr((select body from fts where fts.rowid = e.rowid), 1, 200) as snippet from entries e where " + where.join(' and ') + ' order by e.at desc, e.rowid desc limit ? offset ?',
            ...bindings, limit + 1, offset,
          )
          .toArray()
    const candidates = rows.slice(0, limit).map((row): Candidate => ({
      id: String(row.id),
      kind: row.kind as Kind,
      channel: row.channel as string,
      thread: String(row.thread),
      actor: row.actor as string,
      at: new Date(Number(row.at)).toISOString(),
      path: (row.path as string | null) ?? null,
      section: (row.section as string | null) ?? null,
      sectionTitle: (row.section_title as string | null) ?? null,
      snippet: marked(String(row.snippet ?? '')),
    }))
    return { candidates, more: rows.length > limit }
  }
}
