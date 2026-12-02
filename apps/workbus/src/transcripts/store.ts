// The transcripts store (design/workbus.md §8.1): one Durable Object for the org that reads the K2
// subscription and keeps each record by session and order, for 30 days, so a run's transcript and a
// session's replay are read by key. K2 delivers at least once; a record is kept once, by (session,
// seq). Read only by the app's owner routes (server.ts): GET /api/runs/<id>, GET /api/sessions/<name>/replay.
// In vite dev it's also K2's stand-in (produce, consume, ack with leases), since K2 can't run locally.
import { DurableObject } from 'cloudflare:workers'
import { decode, inOrder, type TranscriptRecord } from './record.ts'
import { httpConsumer, type Batch, type Consumer, type K2Record, type Produced } from './k2.ts'

/** Standard base64, as K2's consume API gives content, a chunk at a time (a record can be 64 KB). */
const base64 = (bytes: Uint8Array) => {
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}

const KEEP_MS = 30 * 24 * 60 * 60 * 1000
/** How often the store reads the subscription with nothing poking it: a backstop for a missed poke. */
const BACKSTOP_MS = 15 * 60 * 1000
const LEASE_MS = 5 * 60 * 1000
const PAGE = 500

type TranscriptEnv = Env & { K2_CONSUME_TOKEN?: string; K2_TRANSCRIPTS_STREAM?: string; K2_TRANSCRIPTS_SUBSCRIPTION?: string; TRANSCRIPTS?: unknown }

export class Transcripts extends DurableObject<Env> {
  sql = this.ctx.storage.sql

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS transcript (session TEXT NOT NULL, seq INTEGER NOT NULL, run TEXT NOT NULL, seat TEXT NOT NULL,
      at INTEGER NOT NULL, kind TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (session, seq))`)
    this.sql.exec('CREATE INDEX IF NOT EXISTS transcript_run ON transcript (run, session, seq)')
    this.sql.exec('CREATE INDEX IF NOT EXISTS transcript_at ON transcript (at)')
    // K2's stand-in in vite dev: an ordered log, each record leased to a batch until acked.
    this.sql.exec('CREATE TABLE IF NOT EXISTS k2_local (offset INTEGER PRIMARY KEY AUTOINCREMENT, content BLOB NOT NULL, headers TEXT NOT NULL, at INTEGER NOT NULL, batch TEXT, leased INTEGER, acked INTEGER NOT NULL DEFAULT 0)')
  }

  get #env(): TranscriptEnv {
    return this.env as TranscriptEnv
  }

  /** Where records come from: the K2 subscription, or (vite dev, no stream bound) the stand-in. */
  #consumer(): Consumer | null {
    const env = this.#env
    if (env.TRANSCRIPTS) {
      // Not set yet (wrangler.jsonc's K2_SUBSCRIPTION_ID placeholder, a missing secret): nothing is read, and records wait in K2.
      const id = (value: string | undefined) => (value && /^[0-9a-f]{32}$/.test(value) ? value : null)
      const stream = id(env.K2_TRANSCRIPTS_STREAM)
      const subscription = id(env.K2_TRANSCRIPTS_SUBSCRIPTION)
      if (!env.K2_CONSUME_TOKEN || !stream || !subscription) return null
      return httpConsumer({ stream, subscription, token: env.K2_CONSUME_TOKEN })
    }
    if (!import.meta.env.DEV) return null
    return { consume: async (max) => this.#localConsume(max), ack: async (batch) => this.#localAck(batch) }
  }

  /** vite dev: K2's produce, as the stand-in. A batch is kept whole or not at all. */
  async produce(records: K2Record[]): Promise<Produced> {
    if (!import.meta.env.DEV || this.#env.TRANSCRIPTS) return { success: false, error: { code: 10200, message: 'the stand-in is for vite dev only', retryable: false } }
    this.ctx.storage.transactionSync(() => {
      for (const record of records) this.sql.exec('INSERT INTO k2_local (content, headers, at) VALUES (?, ?, ?)', record.content, JSON.stringify(record.headers), Date.now())
    })
    return { success: true }
  }

  #localConsume(max: number): Batch {
    const now = Date.now()
    // An expired lease's records go back to anyone.
    this.sql.exec('UPDATE k2_local SET batch = NULL, leased = NULL WHERE acked = 0 AND leased IS NOT NULL AND leased < ?', now)
    const held = this.sql.exec<{ batch: string }>('SELECT batch FROM k2_local WHERE acked = 0 AND batch IS NOT NULL LIMIT 1').toArray()[0]?.batch
    const batch = held ?? crypto.randomUUID().replace(/-/g, '')
    if (!held) this.sql.exec('UPDATE k2_local SET batch = ?, leased = ? WHERE offset IN (SELECT offset FROM k2_local WHERE acked = 0 AND batch IS NULL ORDER BY offset LIMIT ?)', batch, now + LEASE_MS, max)
    const rows = this.sql.exec<{ content: ArrayBuffer; headers: string; at: number }>('SELECT content, headers, at FROM k2_local WHERE batch = ? AND acked = 0 ORDER BY offset', batch).toArray()
    if (!rows.length) return { batch: null, records: [] }
    return { batch, records: rows.map((row) => ({ content: base64(new Uint8Array(row.content)), headers: JSON.parse(row.headers), timestamp_ms: row.at })) }
  }

  #localAck(batch: string): void {
    this.sql.exec('UPDATE k2_local SET acked = 1 WHERE batch = ?', batch)
    this.sql.exec('DELETE FROM k2_local WHERE acked = 1 AND at < ?', Date.now() - KEEP_MS)
  }

  /** Keeps records, each once by (session, seq); not ours, skipped. Returns how many were new. */
  keep(records: readonly (TranscriptRecord | null)[]): number {
    let kept = 0
    for (const record of records) {
      if (!record) continue
      const at = Date.parse(record.at)
      kept += this.sql.exec('INSERT OR IGNORE INTO transcript (session, seq, run, seat, at, kind, record) VALUES (?, ?, ?, ?, ?, ?, ?)', record.session, record.seq, record.run, record.seat, Number.isFinite(at) ? at : Date.now(), record.kind, JSON.stringify(record)).rowsWritten
    }
    return kept
  }

  /**
   * Reads the subscription until it's empty (at most a few pages a call), keeping each record and
   * acking each batch once kept; then drops what's past 30 days. A Session pokes it after it
   * produces; the alarm reads it as a backstop.
   */
  async drain(pages = 20): Promise<{ read: number; kept: number; error?: string }> {
    const consumer = this.#consumer()
    let read = 0
    let kept = 0
    try {
      if (!consumer) return { read, kept, error: 'no subscription to read: K2_CONSUME_TOKEN, K2_TRANSCRIPTS_STREAM, or K2_TRANSCRIPTS_SUBSCRIPTION unset' }
      for (let page = 0; page < pages; page++) {
        const batch = await consumer.consume(PAGE)
        if (!batch.batch || !batch.records.length) break
        read += batch.records.length
        kept += this.keep(batch.records.map((record) => decode(record.content)))
        await consumer.ack(batch.batch)
      }
      return { read, kept }
    } catch (error) {
      console.warn('transcripts: reading the subscription', error)
      return { read, kept, error: String(error) }
    } finally {
      this.sql.exec('DELETE FROM transcript WHERE at < ?', Date.now() - KEEP_MS)
      const armed = await this.ctx.storage.getAlarm()
      const next = Date.now() + (read ? 30_000 : BACKSTOP_MS)
      if (armed === null || next < armed) await this.ctx.storage.setAlarm(next)
    }
  }

  async alarm(): Promise<void> {
    await this.drain()
  }

  #records(rows: { record: string }[]): TranscriptRecord[] {
    return inOrder(rows.map((row) => JSON.parse(row.record) as TranscriptRecord))
  }

  /** runs.get: one run's transcript (its operation's records), after a read of what's waiting. */
  async run(id: string): Promise<TranscriptRecord[]> {
    await this.drain(5)
    return this.#records(this.sql.exec<{ record: string }>('SELECT record FROM transcript WHERE run = ? ORDER BY session, seq LIMIT 5000', id).toArray())
  }

  /** session.replay: a session's whole transcript, in order, after a read of what's waiting. */
  async replay(session: string): Promise<TranscriptRecord[]> {
    await this.drain(5)
    return this.#records(this.sql.exec<{ record: string }>('SELECT record FROM transcript WHERE session = ? ORDER BY seq LIMIT 20000', session).toArray())
  }
}
