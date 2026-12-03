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
// By meaning (step 3), for a deployment that gives it an embedder and a vector store (meaning.ts):
// each entry, in chunks, is embedded off the feed, batched under the alarm, into one namespace per
// board, its vector IDs from the entry and chunk, so an edit replaces them and a delete removes them.
// What's indexed already when meaning comes on is embedded the same way (its backfill). A query ranks
// by words, by meaning, or both fused (reciprocal rank), and a doc whose path or section title says
// what was asked is lifted over messages that only mention it.
//
// It answers candidates only: the Gateway (protocol/search.ts) reads each hit as the caller by ID
// before answering, and asks only for channels the caller reads.
import { DurableObject } from 'cloudflare:workers'
import { entriesOf, type Entry, type MessageView } from './entries.ts'
import { matchOf, type Kind, type Parsed } from './query.ts'
import { EMBED_BATCH, chunksOf, fuse, namedNeeds, namesIt, vectorFilter, vectorId, type Meaning, type Usage } from './meaning.ts'
import type { Caller } from '../ledger/core.ts'
import type { Mount } from '../ledger/ops.ts'
import type { WorkbusConfig } from '../ledger/ledger.ts'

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

export type Mode = 'words' | 'meaning' | 'both'
export type SearchInput = { parsed: Parsed; channels: string[]; me: string | null; offset: number; limit: number; now: number; mode?: Mode }

export type IndexStatus = {
  started: boolean
  /** The last event of the log the live feed has given it. */
  cursor: string | null
  entries: number
  backfill: { running: boolean; after: string; until: string; events: number; jobs: number } | null
  /** Search by meaning: off without an embedder; else its model, its backfill, what it has cost, and its last error. */
  meaning: {
    on: boolean
    model: string | null
    backfill: { running: boolean; pending: number; embedded: number; chunks: number }
    /** unpriced: some of it was a model whose price isn't known, so its dollars are left out, not taken as $0. */
    cost: { index: Spent; query: Spent; estimated: boolean; unpriced: boolean }
    error: string | null
    /** Entries the model gave no vector for MAX_EMBED_ATTEMPTS times at the same text: out of the queue until it changes, with why. */
    parked: { count: number; entries: { key: string; reason: string; attempts: number; at: string }[] }
  }
}
export type Spent = { tokens: number; usd: number; calls: number }

/** The events that change what a message is: each one brings the message as it is now. */
const INDEXED = (type: string) => type.startsWith('message.') || type.startsWith('task.') || type === 'doc.created' || type === 'doc.edited' || type === 'doc.moved'
/** How long one alarm runs the backfill before it gives way and arms again. */
const BACKFILL_SLICE_MS = 20_000
const MARK_OPEN = '\uE000'
const MARK_CLOSE = '\uE001'
const SNIPPET_TOKENS = 24
/** Keys of entries the meaning queue takes in one turn, and how long it waits after a failure. */
const EMBED_TURN = 100
const EMBED_RETRY_MS = 30_000
/** How many words hits are fused with meaning's, and how many vectors a query reads (Vectorize's topK). */
const FUSED_WORDS = 200
const TOP_K = 100
/** Fewer hits than this with every word, and both mode adds those with any of them, below. */
const FEW_WORDS = 10
/** Tries an entry gets at one text before it's parked (each a paid call). */
const MAX_EMBED_ATTEMPTS = 5
/** The fewest words a text needs to be a hit by meaning alone. */
const MEANING_MIN_WORDS = 3
const wordsIn = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean).length
/** A doc whose path or section title says what was asked ranks this much higher. */
const NAMED_BOOST = 3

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

/** The SearchIndex class, with the deployment's config (its meaning, if any). */
export function searchIndexClass<E>(configure: (env: E) => WorkbusConfig = () => ({})) {
  return class SearchIndex extends SearchIndexBase {
    constructor(ctx: DurableObjectState, env: E & { LEDGER: DurableObjectNamespace }) {
      super(ctx, env, configure(env).meaning ?? null)
    }
  }
}

class SearchIndexBase extends DurableObject<{ LEDGER: DurableObjectNamespace }> {
  private sql: SqlStorage
  private meaningOf: WorkbusConfig['meaning'] | null
  /** Queries embedded lately, so paging through one doesn't embed it again. */
  private queries = new Map<string, number[]>()

  constructor(ctx: DurableObjectState, env: { LEDGER: DurableObjectNamespace }, meaning: WorkbusConfig['meaning'] | null) {
    super(ctx, env)
    this.meaningOf = meaning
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
    // And what it was taken as (a task's first event shows it before it's a task, at the same version).
    try {
      this.sql.exec('alter table versions add column kind text')
    } catch {
      // there already
    }
    this.sql.exec('create table if not exists archived (channel text primary key)')
    // Replays of the log: the backfill (every channel), and a channel unarchived (that channel).
    this.sql.exec('create table if not exists jobs (job integer primary key, after integer not null, until integer not null, channel text, events integer not null default 0)')
    this.sql.exec('create table if not exists meta (key text primary key, value text not null)')
    // By meaning: the entries to embed again (or remove), each entry's chunks as embedded, and what that was.
    this.sql.exec('create table if not exists embed_queue (key text primary key, seq integer not null)')
    this.sql.exec('create table if not exists chunks (vid text primary key, key text not null, chunk integer not null, text text not null)')
    this.sql.exec('create index if not exists chunks_key on chunks (key)')
    this.sql.exec('create table if not exists embedded (key text primary key, hash text not null)')
    // An entry the model gave no vector for: its tries at this text (its hash), and once it's had
    // MAX_EMBED_ATTEMPTS, parked with why, so it neither blocks nor spends until its text changes.
    this.sql.exec('create table if not exists embed_attempts (key text primary key, hash text not null, attempts integer not null, reason text not null, parked integer not null default 0, at integer not null)')
    // An index built before versions kept the kind: replayed once, so a task taken as a message is a task.
    if (this.meta('started') !== null && this.meta('schema') !== '2') {
      this.sql.exec('insert into jobs (after, until, channel) values (0, ?, null)', Number(this.meta('cursor') ?? 0))
      this.setMeta('backfillEvents', '0')
      ctx.waitUntil(ctx.storage.setAlarm(Date.now()))
    }
    this.setMeta('schema', '2')
  }

  /** This board's meaning, when the deployment has one for it. */
  private meaning(): { board: string; meaning: Meaning } | null {
    const mount = JSON.parse(this.meta('mount') ?? 'null') as Mount | null
    if (!mount || !this.meaningOf) return null
    const meaning = typeof this.meaningOf === 'function' ? this.meaningOf(mount.name) : this.meaningOf
    if (!meaning) return null
    // Meaning just came on, or with another model: everything indexed so far is to be embedded (its
    // backfill), each vector replaced in place by the new model's.
    if (this.meta('meaningStarted') === null || this.meta('meaningModel') !== meaning.embedder.model) {
      this.setMeta('meaningStarted', String(Date.now()))
      this.setMeta('meaningModel', meaning.embedder.model)
      this.setMeta('cost.estimated', '0')
      this.sql.exec('insert into embed_queue (key, seq) select key, 0 from entries where true on conflict (key) do nothing')
    }
    return { board: mount.name, meaning }
  }

  /** An entry to embed again, or to remove from the vectors: once meaning is on. */
  private queue(key: string) {
    if (this.meta('meaningStarted') === null) return
    const seq = Number(this.meta('queueSeq') ?? 0) + 1
    this.setMeta('queueSeq', String(seq))
    this.sql.exec('insert into embed_queue (key, seq) values (?, ?) on conflict (key) do update set seq = excluded.seq', key, seq)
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
    // A channel unarchived left a replay to run, or there's something to embed: soon, in a batch.
    await this.armFor(this.meaning() !== null)
    return { cursor: this.meta('cursor')! }
  }

  /** What a page says: archived channels now, then each event's message as it is now (in one channel, for a channel's replay). */
  private take(page: FeedPage, channel: string | null): number {
    let taken = 0
    // Meaning on first, if it is: so what's taken now is queued to embed.
    this.meaning()
    this.ctx.storage.transactionSync(() => {
      this.archive(page.archived)
      for (const event of page.events) {
        if (!INDEXED(event.type) || !event.message) continue
        if (channel !== null && event.message.channel !== channel) continue
        // A doc moved takes its whole thread (its replies' rows don't change version): their entries move with it.
        if (event.type === 'doc.moved') {
          this.sql.exec('update entries set channel = ? where thread = ?', event.message.channel, Number(event.message.id))
          for (const row of this.sql.exec<{ key: string }>('select key from entries where thread = ?', Number(event.message.id)).toArray()) this.queue(row.key as string)
        }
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
      for (const row of this.sql.exec<{ key: string }>('select key from entries where channel = ?', channel).toArray()) this.queue(row.key as string)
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
    const kind = kindOf(message)
    const had = this.sql.exec<{ version: number; kind: string | null }>('select version, kind from versions where id = ?', id).toArray()[0]
    if (had && (Number(had.version) > message.version || (Number(had.version) === message.version && had.kind === kind))) return
    for (const row of this.sql.exec<{ key: string }>('select key from entries where id = ?', id).toArray()) this.queue(row.key as string)
    this.sql.exec('delete from fts where rowid in (select rowid from entries where id = ?)', id)
    this.sql.exec('delete from entries where id = ?', id)
    if (this.sql.exec('select 1 from archived where channel = ?', message.channel).toArray().length) {
      this.sql.exec('delete from versions where id = ?', id)
      return
    }
    for (const entry of entriesOf(message)) this.insert(entry)
    this.sql.exec('insert into versions (id, version, kind) values (?, ?, ?) on conflict (id) do update set version = excluded.version, kind = excluded.kind', id, message.version, kind)
  }

  private insert(entry: Entry) {
    const row = this.sql
      .exec<{ rowid: number }>(
        'insert into entries (key, id, kind, channel, thread, actor, handle, at, path, section, section_title) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning rowid',
        entry.key, entry.id, entry.kind, entry.channel, entry.thread, entry.actor, entry.handle, entry.at, entry.path, entry.section, entry.sectionTitle,
      )
      .one()
    this.sql.exec('insert into fts (rowid, body) values (?, ?)', row.rowid, entry.body)
    this.queue(entry.key)
  }

  /** The alarm, when a replay or embedding is waiting and none is set. */
  private async armFor(meaning: boolean, at = Date.now() + 250) {
    const waiting = this.sql.exec('select 1 from jobs limit 1').toArray().length > 0 || (meaning && this.sql.exec('select 1 from embed_queue limit 1').toArray().length > 0)
    if (!waiting) return
    // Sooner than one already set (a failure's 30 s wait): new work doesn't wait behind it.
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > at) await this.ctx.storage.setAlarm(at)
  }

  /** The backfill and channel replays (pages of the log through the Ledger, until each reaches its end), then what's to embed. */
  async alarm(): Promise<void> {
    const mount = JSON.parse(this.meta('mount') ?? 'null') as Mount | null
    if (!mount) return
    const ledger = (this.env.LEDGER as unknown as { getByName(name: string): LedgerFeed }).getByName(mount.name)
    const started = Date.now()
    for (;;) {
      const job = this.sql.exec<{ job: number; after: number; until: number; channel: string | null; events: number }>('select * from jobs order by job limit 1').toArray()[0]
      if (!job || Date.now() - started > BACKFILL_SLICE_MS) break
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
    const meaning = this.meaning()
    if (meaning) {
      try {
        while (Date.now() - started < BACKFILL_SLICE_MS && (await this.embedTurn(meaning.board, meaning.meaning)) > 0);
        // Entries the model gave no vector for: left queued, tried again in 30 s, not at once.
        if (this.failedLast > 0) {
          this.setMeta('meaningError', 'no vector for ' + this.failedLast + (this.failedLast === 1 ? ' entry' : ' entries') + ': tried again in 30 s')
          await this.ctx.storage.setAlarm(Date.now() + EMBED_RETRY_MS)
          return
        }
        this.setMeta('meaningError', '')
      } catch (error) {
        console.error('[workbus] search by meaning (tried again in 30 s):', error)
        this.setMeta('meaningError', String((error as Error)?.message ?? error).slice(0, 300))
        await this.ctx.storage.setAlarm(Date.now() + EMBED_RETRY_MS)
        return
      }
    }
    await this.armFor(meaning !== null, Date.now() + 100)
  }

  /**
   * One turn of the meaning queue: each entry's chunks embedded and upserted (a batch of texts a call),
   * the vectors it no longer has deleted; an entry that's gone has all of its deleted. An entry whose
   * chunks, channel, and kind are as they were embedded is left as it is. How many it took.
   */
  private async embedTurn(board: string, meaning: Meaning): Promise<number> {
    const turn = this.sql.exec<{ key: string; seq: number }>('select key, seq from embed_queue order by seq limit ?', EMBED_TURN).toArray()
    if (turn.length === 0) return 0
    type Planned = { key: string; seq: number; hash: string; texts: string[]; metadata: Record<string, string> }
    const planned: Planned[] = []
    const removed: string[] = []
    const done: { key: string; seq: number }[] = []
    for (const { key, seq } of turn) {
      const entry = this.sql.exec<{ id: number; kind: string; channel: string; thread: number; body: string }>('select e.id, e.kind, e.channel, e.thread, f.body from entries e join fts f on f.rowid = e.rowid where e.key = ?', key).toArray()[0]
      if (!entry) {
        removed.push(key as string)
        done.push({ key: key as string, seq: seq as number })
        continue
      }
      const texts = chunksOf(String(entry.body))
      const metadata = { channel: String(entry.channel), kind: String(entry.kind), thread: String(entry.thread), entry: key as string }
      const hash = JSON.stringify([meaning.embedder.model, texts, metadata])
      const had = this.sql.exec<{ hash: string }>('select hash from embedded where key = ?', key).toArray()[0]
      const tried = this.sql.exec<{ hash: string; parked: number }>('select hash, parked from embed_attempts where key = ?', key).toArray()[0]
      // Its text changed since it was tried (an edit): fresh, its tries forgotten.
      if (tried && tried.hash !== hash) this.sql.exec('delete from embed_attempts where key = ?', key)
      if (had?.hash === hash) done.push({ key: key as string, seq: seq as number })
      // Parked at this text: left alone, no call made, until it changes.
      else if (tried?.hash === hash && tried.parked) done.push({ key: key as string, seq: seq as number })
      else planned.push({ key: key as string, seq: seq as number, hash, texts, metadata })
    }
    // Gone: their vectors deleted, in Vectorize and here.
    const gone = removed.flatMap((key) => this.sql.exec<{ vid: string }>('select vid from chunks where key = ?', key).toArray().map((row) => row.vid as string))
    for (let i = 0; i < gone.length; i += 500) await meaning.vectors.deleteByIds(gone.slice(i, i + 500))
    for (const key of removed) {
      this.sql.exec('delete from chunks where key = ?', key)
      this.sql.exec('delete from embedded where key = ?', key)
      this.sql.exec('delete from embed_attempts where key = ?', key)
    }
    // To embed: every chunk of every entry, a batch a call.
    const texts = planned.flatMap((one) => one.texts.map((text, chunk) => ({ one, text, chunk })))
    const vectors: { id: string; values: number[]; namespace: string; metadata: Record<string, string> }[] = []
    // Each chunk's vector ID, by entry and chunk; an entry a chunk of which got no vector fails, alone,
    // and stays queued for the next try, the rest going on.
    const ids = new Map<string, string>()
    const failed = new Set<string>()
    const at = (key: string, chunk: number) => key + '\n' + chunk
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH)
      const { vectors: values, usage } = await meaning.embedder.embed(batch.map((item) => item.text), 'document')
      this.spend('index', usage)
      for (let j = 0; j < batch.length; j++) {
        const { one, chunk } = batch[j]!
        const values_ = values[j]
        if (!Array.isArray(values_) || values_.length === 0) {
          failed.add(one.key)
          continue
        }
        const id = await vectorId(board, one.key, chunk)
        ids.set(at(one.key, chunk), id)
        vectors.push({ id, values: values_, namespace: board, metadata: one.metadata })
      }
    }
    const taking = planned.filter((one) => !failed.has(one.key) && one.texts.every((_, chunk) => ids.has(at(one.key, chunk))))
    for (const one of planned) if (!taking.includes(one)) failed.add(one.key)
    if (failed.size) console.warn('[workbus] search by meaning: no vector for ' + failed.size + ' entries (' + [...failed].slice(0, 5).join(', ') + '): left to try again')
    // Each failure counted against its text; at the cap, parked (out of the queue) with why.
    const parked = new Set<string>()
    for (const one of planned.filter((entry) => failed.has(entry.key))) {
      const tries = Number(this.sql.exec<{ attempts: number }>('select attempts from embed_attempts where key = ? and hash = ?', one.key, one.hash).toArray()[0]?.attempts ?? 0) + 1
      const reason = 'the model gave no vector for ' + (one.texts.length === 1 ? 'its text' : 'a chunk of its ' + one.texts.length) + ', ' + tries + (tries === 1 ? ' try' : ' tries')
      const park = tries >= MAX_EMBED_ATTEMPTS
      this.sql.exec('insert into embed_attempts (key, hash, attempts, reason, parked, at) values (?, ?, ?, ?, ?, ?) on conflict (key) do update set hash = excluded.hash, attempts = excluded.attempts, reason = excluded.reason, parked = excluded.parked, at = excluded.at', one.key, one.hash, tries, reason, park ? 1 : 0, Date.now())
      if (park) {
        parked.add(one.key)
        done.push({ key: one.key, seq: one.seq })
        console.warn('[workbus] search by meaning: parked ' + one.key + ' after ' + tries + ' tries: ' + reason)
      }
    }
    const upserting = vectors.filter((vector) => !failed.has(vector.metadata.entry!))
    for (let i = 0; i < upserting.length; i += 500) await meaning.vectors.upsert(upserting.slice(i, i + 500))
    // What each entry no longer has (fewer chunks than before): deleted.
    const stale: string[] = []
    for (const one of taking) {
      const keep = new Set(await Promise.all(one.texts.map((_, chunk) => vectorId(board, one.key, chunk))))
      for (const row of this.sql.exec<{ vid: string }>('select vid from chunks where key = ?', one.key).toArray()) if (!keep.has(row.vid as string)) stale.push(row.vid as string)
    }
    if (stale.length) await meaning.vectors.deleteByIds(stale)
    this.ctx.storage.transactionSync(() => {
      for (const one of taking) {
        this.sql.exec('delete from chunks where key = ?', one.key)
        for (let chunk = 0; chunk < one.texts.length; chunk++) this.sql.exec('insert into chunks (vid, key, chunk, text) values (?, ?, ?, ?) on conflict (vid) do update set key = excluded.key, chunk = excluded.chunk, text = excluded.text', ids.get(at(one.key, chunk))!, one.key, chunk, one.texts[chunk]!)
        this.sql.exec('insert into embedded (key, hash) values (?, ?) on conflict (key) do update set hash = excluded.hash', one.key, one.hash)
        this.sql.exec('delete from embed_attempts where key = ?', one.key)
        done.push({ key: one.key, seq: one.seq })
      }
      // Taken unless it was queued again meanwhile (a newer change to embed next turn).
      for (const { key, seq } of done) this.sql.exec('delete from embed_queue where key = ? and seq = ?', key, seq)
    })
    // Parked ones don't wait the 30 s: they're out of the queue.
    this.failedLast = failed.size - parked.size
    return done.length
  }
  /** Entries parked: how many, and the first few with why. */
  private parkedView(): { count: number; entries: { key: string; reason: string; attempts: number; at: string }[] } {
    const count = Number(this.sql.exec<{ n: number }>('select count(*) as n from embed_attempts where parked = 1').one().n)
    const entries = this.sql.exec<{ key: string; reason: string; attempts: number; at: number }>('select key, reason, attempts, at from embed_attempts where parked = 1 order by at desc limit 10').toArray().map((row) => ({ key: row.key as string, reason: row.reason as string, attempts: Number(row.attempts), at: new Date(Number(row.at)).toISOString() }))
    return { count, entries }
  }
  /** How many entries the last turn couldn't embed (left queued). */
  private failedLast = 0

  /** What embedding cost, for indexing or for queries, kept per board. */
  private spend(what: 'index' | 'query', usage: Usage) {
    const prefix = 'cost.' + what + '.'
    this.setMeta(prefix + 'tokens', String(Number(this.meta(prefix + 'tokens') ?? 0) + usage.tokens))
    // A model with no known price: its tokens count, its dollars aren't guessed (unpriced says so).
    if (usage.usd === null) this.setMeta('cost.unpriced', '1')
    else this.setMeta(prefix + 'usd', String(Number(this.meta(prefix + 'usd') ?? 0) + usage.usd))
    this.setMeta(prefix + 'calls', String(Number(this.meta(prefix + 'calls') ?? 0) + 1))
    if (usage.estimated) this.setMeta('cost.estimated', '1')
  }

  async status(): Promise<IndexStatus> {
    const started = this.meta('started') !== null
    if (this.meaning()) await this.armFor(true)
    const jobs = this.sql.exec<{ after: number; until: number; channel: string | null; events: number }>('select * from jobs order by job').toArray()
    const backfill = jobs.find((job) => job.channel === null)
    const entries = Number(this.sql.exec<{ n: number }>('select count(*) as n from entries').one().n)
    const meaning = this.meaning()
    const count = (query: string) => Number(this.sql.exec<{ n: number }>(query).one().n)
    const spent = (what: string): Spent => ({ tokens: Number(this.meta('cost.' + what + '.tokens') ?? 0), usd: Number(this.meta('cost.' + what + '.usd') ?? 0), calls: Number(this.meta('cost.' + what + '.calls') ?? 0) })
    const pending = meaning ? count('select count(*) as n from embed_queue') : 0
    return {
      started,
      cursor: this.meta('cursor'),
      entries,
      backfill: started ? { running: Boolean(backfill), after: String(backfill?.after ?? this.meta('cursor') ?? 0), until: String(backfill?.until ?? this.meta('cursor') ?? 0), events: Number(this.meta('backfillEvents') ?? 0), jobs: jobs.length } : null,
      meaning: {
        on: meaning !== null,
        model: meaning?.meaning.embedder.model ?? null,
        backfill: { running: pending > 0, pending, embedded: count('select count(*) as n from embedded'), chunks: count('select count(*) as n from chunks') },
        cost: { index: spent('index'), query: spent('query'), estimated: this.meta('cost.estimated') === '1', unpriced: this.meta('cost.unpriced') === '1' },
        error: this.meta('meaningError') || null,
        parked: this.parkedView(),
      },
    }
  }

  /** The filters a query asks for, as SQL over entries e: within the caller's channels, always. */
  private whereOf(input: SearchInput): { sql: string; bindings: unknown[] } {
    const { parsed, channels } = input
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
      const named = parsed.from.map((one) => (one === 'me' ? (input.me ?? '') : one))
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
    return { sql: where.join(' and '), bindings }
  }

  /** The words asked for, one by one (a phrase's too): what a doc's path or section title is checked for. */
  private static words(parsed: Parsed): string[] {
    return parsed.terms.flatMap((term) => term.text.toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((word) => word.length > 1 && !STOPWORDS.has(word))
  }

  /**
   * Candidates for a query, best first, only in the channels given (those the caller reads):
   * - words: bm25 times a boost for recency (twice as strong now, half that a week on, fading after),
   *   a doc whose path or section title says what was asked (half its words, at least) three times higher, newer first among
   *   equals; without words, newest first;
   * - meaning: the query embedded, the nearest chunks in the board's namespace, each entry by its best;
   * - both (the default where meaning is on): the two fused by reciprocal rank, with the same lift for
   *   a doc that names it.
   * limit + 1 are read, so the caller knows whether more follow.
   */
  async search(input: SearchInput): Promise<{ candidates: Candidate[]; more: boolean; mode: Mode }> {
    const meaning = this.meaning()
    if (meaning) await this.armFor(true)
    const words = SearchIndexBase.words(input.parsed)
    const mode: Mode = !meaning || input.parsed.terms.length === 0 ? 'words' : (input.mode ?? 'both')
    if (mode === 'words') {
      const ranked = this.byWords(input, input.offset, input.limit)
      return { candidates: ranked.candidates.map((one) => one.candidate), more: ranked.more, mode }
    }
    // Meaning, and (for both) words: each a ranking of entry keys, fused, then the page cut from it.
    const near = await this.byMeaning(input, meaning!)
    const lists = [near.keys]
    let snippets = new Map<string, Candidate['snippet']>()
    if (mode === 'both') {
      const ranked = this.byWords(input, 0, FUSED_WORDS).candidates
      // Few with every word: those with any of them follow, ranked below ("standup spec" finds the
      // standup spec, which doesn't say "spec"). Words alone (mode=words) still asks for every word.
      if (ranked.length < FEW_WORDS && input.parsed.terms.length > 1) {
        const have = new Set(ranked.map((one) => one.key))
        ranked.push(...this.byWords(input, 0, FUSED_WORDS, true).candidates.filter((one) => !have.has(one.key)))
      }
      lists.unshift(ranked.map((one) => one.key))
      snippets = new Map(ranked.map((one) => [one.key, one.candidate.snippet]))
    }
    const rows = new Map(this.rowsOf([...new Set(lists.flat())], input).map((row) => [row.key as string, row]))
    const fused = fuse(lists)
      .filter((one) => rows.has(one.key))
      .map((one) => ({ ...one, score: one.score * (namesIt({ kind: rows.get(one.key)!.kind as Kind, path: rows.get(one.key)!.path as string | null, sectionTitle: rows.get(one.key)!.section_title as string | null }, words) ? NAMED_BOOST : 1) }))
      .sort((a, b) => b.score - a.score)
    const page = fused.slice(input.offset, input.offset + input.limit)
    const candidates = page.map((one) => {
      const row = rows.get(one.key)!
      return candidateOf(row, snippets.get(one.key) ?? excerpt(near.best.get(one.key) ?? '', words))
    })
    return { candidates, more: fused.length > input.offset + input.limit, mode }
  }

  /** Entries by key, with what a candidate needs, filtered as the query asks (and within the caller's channels). */
  private rowsOf(keys: string[], input: SearchInput): Row[] {
    if (keys.length === 0) return []
    const where = this.whereOf(input)
    return this.sql.exec<Row>('select e.key, ' + COLUMNS + ' from entries e where e.key in (select value from json_each(?)) and ' + where.sql, JSON.stringify(keys), ...where.bindings).toArray()
  }

  /** The words ranking: candidates from offset, limit of them (one more is read, to know whether more follow). */
  private byWords(input: SearchInput, offset: number, limit: number, any = false): { candidates: { key: string; candidate: Candidate }[]; more: boolean } {
    const where = this.whereOf(input)
    const match = matchOf(input.parsed.terms, any)
    const words = SearchIndexBase.words(input.parsed)
    // A doc whose path or section title has at least half the words (namesIt): lifted over what only mentions it.
    const named = words.length ? '(case when e.kind = \'doc\' and (' + words.map(() => "(instr(lower(coalesce(e.path, '') || ' ' || coalesce(e.section_title, '')), ?) > 0)").join(' + ') + ') >= ' + namedNeeds(words.length) + ' then ' + NAMED_BOOST + '.0 else 1.0 end)' : '1.0'
    const rows = match
      ? this.sql
          .exec<Row>(
            'select e.key, ' + COLUMNS + ', snippet(fts, 0, ?, ?, ?, ?) as snippet, bm25(fts) * (1.0 + 1.0 / (1.0 + max(0, ? - e.at) / 604800000.0)) * ' + named + ' as score ' +
              'from fts join entries e on e.rowid = fts.rowid where fts match ? and ' + where.sql + ' order by score, e.at desc, e.rowid desc limit ? offset ?',
            MARK_OPEN, MARK_CLOSE, '…', SNIPPET_TOKENS, input.now, ...words, match, ...where.bindings, limit + 1, offset,
          )
          .toArray()
      : this.sql
          .exec<Row>(
            'select e.key, ' + COLUMNS + ", substr((select body from fts where fts.rowid = e.rowid), 1, 200) as snippet from entries e where " + where.sql + ' order by e.at desc, e.rowid desc limit ? offset ?',
            ...where.bindings, limit + 1, offset,
          )
          .toArray()
    return { candidates: rows.slice(0, limit).map((row) => ({ key: row.key as string, candidate: candidateOf(row, marked(String(row.snippet ?? ''))) })), more: rows.length > limit }
  }

  /**
   * The meaning ranking: q embedded (once, while it's asked again), the nearest chunks in the board's
   * namespace (within the caller's channels and the kinds asked for, when the filter fits Vectorize's
   * 2 KiB; else more of them, unfiltered, and the entries' own filter decides), each entry by its best
   * chunk, nearest first.
   */
  private async byMeaning(input: SearchInput, { board, meaning }: { board: string; meaning: Meaning }): Promise<{ keys: string[]; best: Map<string, string> }> {
    const text = input.parsed.terms.map((term) => term.text).join(' ')
    let vector = this.queries.get(text)
    if (!vector) {
      const { vectors, usage } = await meaning.embedder.embed([text], 'query')
      this.spend('query', usage)
      vector = vectors[0]!
      this.queries.set(text, vector)
      if (this.queries.size > 50) this.queries.delete(this.queries.keys().next().value!)
    }
    const { filter } = vectorFilter(input.channels, input.parsed.is)
    const found = await meaning.vectors.query(vector, { topK: TOP_K, namespace: board, returnMetadata: 'none', ...(filter ? { filter } : {}) })
    const keys: string[] = []
    const best = new Map<string, string>()
    const vids = found.matches.map((match) => match.id)
    const chunks = new Map(this.sql.exec<{ vid: string; key: string; text: string }>('select vid, key, text from chunks where vid in (select value from json_each(?))', JSON.stringify(vids)).toArray().map((row) => [row.vid as string, row]))
    const sorted = [...found.matches].sort((a, b) => b.score - a.score)
    // Only what's near enough to be about it: at least the floor, and within the band below the best (the nearest of the unrelated isn't a hit).
    const floor = Math.max(meaning.minScore ?? 0, (sorted[0]?.score ?? 0) - (meaning.band ?? Infinity))
    for (const match of sorted) {
      if (match.score < floor) break
      const chunk = chunks.get(match.id)
      if (!chunk || best.has(chunk.key as string)) continue
      // A text of a word or two ("gamma") is near too much to say what it's about: words find it, meaning doesn't.
      if (wordsIn(chunk.text as string) < MEANING_MIN_WORDS) continue
      best.set(chunk.key as string, chunk.text as string)
      keys.push(chunk.key as string)
    }
    return { keys, best }
  }
}

/** Words too common to mark in a snippet or to lift a doc by. */
const STOPWORDS = new Set(['the', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'is', 'it', 'its', 'that', 'this', 'with', 'as', 'by', 'be', 'are', 'was', 'what', 'which', 'who', 'how', 'when', 'where', 'do', 'does', 'from', 'about'])

/** What a message is taken as: a doc's root, a task, a thread's root, or a reply. */
const kindOf = (message: MessageView): Kind => (message.doc && message.re === null ? 'doc' : message.task ? 'task' : message.re === null ? 'message' : 'reply')

type Row = { key: string; id: number; kind: Kind; channel: string; thread: number; actor: string; at: number; path: string | null; section: string | null; section_title: string | null; snippet?: string }
const COLUMNS = 'e.id, e.kind, e.channel, e.thread, e.actor, e.at, e.path, e.section, e.section_title'

function candidateOf(row: Row, snippet: Candidate['snippet']): Candidate {
  return {
    id: String(row.id),
    kind: row.kind as Kind,
    channel: row.channel as string,
    thread: String(row.thread),
    actor: row.actor as string,
    at: new Date(Number(row.at)).toISOString(),
    path: (row.path as string | null) ?? null,
    section: (row.section as string | null) ?? null,
    sectionTitle: (row.section_title as string | null) ?? null,
    snippet,
  }
}

/** A meaning hit's snippet: the part of its best chunk with the most of the query's words, about 200 characters, the words marked. */
export function excerpt(text: string, words: string[], size = 200): Candidate['snippet'] {
  const flat = text.replace(/\s+/g, ' ').trim()
  let start = 0
  if (flat.length > size && words.length) {
    const lower = flat.toLowerCase()
    let bestCount = -1
    for (let at = 0; at < flat.length; at += 40) {
      const window = lower.slice(at, at + size)
      const count = words.filter((word) => window.includes(word)).length
      if (count > bestCount) [bestCount, start] = [count, at]
    }
    const space = flat.lastIndexOf(' ', start)
    start = space > 0 && start - space < 30 ? space + 1 : start
  }
  const body = flat.slice(start, start + size)
  const out = (start > 0 ? '…' : '') + body + (start + size < flat.length ? '…' : '')
  const marks: [number, number][] = []
  const lower = out.toLowerCase()
  // Each word where a word starts, marked to that word's end: "app" marks "apps", never the "app" inside "happen".
  const wordy = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_']/u.test(char)
  for (const word of words)
    for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + word.length)) {
      if (wordy(lower[at - 1])) continue
      let end = at + word.length
      while (wordy(lower[end])) end++
      marks.push([at, end])
    }
  marks.sort((a, b) => a[0] - b[0])
  return { text: out, marks: marks.filter((mark, i) => i === 0 || mark[0] >= marks[i - 1]![1]) }
}

/** The SearchIndex with no meaning: words only. */
export const SearchIndex = searchIndexClass()
