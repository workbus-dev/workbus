// Evals (design/workbus.md §8.4): one Durable Object for the org that keeps each seat's eval set and
// runs candidates against it on the scratch board (EVAL_BOARD), never the org's. A case's variant is
// one Session of its own (named evals~…, so never a seat's real session): the thread as it was, seeded
// on the scratch board; the recorded wake-up, its IDs the scratch thread's; board tools live there,
// every other tool answering as the recorded run's did (session.ts); then graded (model.ts). A run
// goes one variant per alarm, and stops at its spend cap. Read and started by the owner's routes.
import { DurableObject } from 'cloudflare:workers'
import { getAgentByName } from 'agents'

import { bus } from '../bus.ts'
import { seatRef } from '../seats/seat.ts'
import type { SeatRuntime } from '../org/rules.ts'
import type { TranscriptRecord } from '../transcripts/record.ts'
import type { SeatRef } from '../harness/types.ts'
import { judge } from './judge.ts'
import { SABOTAGE, seederOf, calibrate, caseOf, grade, remapWake, summaryOf, verdictOf, type Case, type CaseResult, type Check, type Done, type ThreadMessage, type Variant } from './model.ts'

/** The scratch board evals run on: on the same bus, never the org's. */
export const EVAL_BOARD = 'evals'
/** How long one variant's operation may run. */
const VARIANT_MS = 5 * 60 * 1000
/** A run's spend cap when none is given, and the most one may be given. */
export const DEFAULT_CAP = 0.5
export const MAX_CAP = 5
const SEAT_ACTOR = 'worker:workbus-app+'

type Candidate = { charter?: string; model?: string }
type RunState = 'queued' | 'running' | 'done' | 'capped' | 'failed'
export type EvalRun = { id: string; seat: string; kind: 'calibrate' | 'compare'; candidate: Candidate; cap: number; state: RunState; spent: number; created: string; finished: string | null; plan: { case: string; variant: Variant['label'] }[]; next: number; results: CaseResult[]; error: string | null }

type WatchStub = { readOutcomes(query: { seat?: string; since?: number; limit?: number }): Promise<{ outcomes: { at: string; kind: string; result: string; seat: string | null; task: string | null; thread: string; emoji: string | null }[] }> }
type SeatStub = { status(): Promise<{ runtime: SeatRuntime | null }>; runsIn(threads: string[]): Promise<{ id: string; thread: string; task: string | null; started: string; ended: string; outcome: string }[]>; runById(id: string): Promise<{ id: string; thread: string; task: string | null; started: string; ended: string } | null> }
type SessionStub = {
  configure(seat: SeatRef): Promise<void>
  submit(input: unknown, options: Record<string, unknown>): Promise<{ accepted: boolean }>
  wait(operationId: string, timeoutMs?: number): Promise<{ status: string; reason?: string; usage: { cost: number } }>
  messages(): Promise<{ role: string; text: string; tool?: { name: string; call: string; ok?: boolean } }[]>
}

export class Evals extends DurableObject<Env> {
  sql = this.ctx.storage.sql

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql.exec('CREATE TABLE IF NOT EXISTS eval_cases (id TEXT PRIMARY KEY, seat TEXT NOT NULL, run TEXT NOT NULL, dropped INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE (seat, run))')
    this.sql.exec('CREATE TABLE IF NOT EXISTS eval_runs (id TEXT PRIMARY KEY, seat TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)')
  }

  #seat(key: string): SeatStub {
    return this.env.SEAT.getByName(key) as unknown as SeatStub
  }

  #cases(seat: string, all = false): Case[] {
    return this.sql.exec<{ data: string }>('SELECT data FROM eval_cases WHERE seat = ?' + (all ? '' : ' AND dropped = 0') + ' ORDER BY at', seat).toArray().map((row) => JSON.parse(row.data) as Case)
  }

  #save(one: Case): void {
    this.sql.exec('UPDATE eval_cases SET data = ? WHERE id = ?', JSON.stringify(one), one.id)
  }

  /** A case from one of the seat's runs: its transcript (the store #73 fills), and its thread as it was, read as the seat. */
  async #capture(seat: string, runId: string, why: Case['why']): Promise<{ case?: Case; why?: string }> {
    if (this.sql.exec('SELECT 1 FROM eval_cases WHERE seat = ? AND run = ?', seat, runId).toArray().length) return { why: 'already in the set' }
    const run = await this.#seat(seat).runById(runId)
    if (!run) return { why: 'no run ' + runId }
    const records = (await (this.env.TRANSCRIPT_STORE.getByName('bus') as unknown as { run(id: string): Promise<TranscriptRecord[]> }).run(runId)) ?? []
    if (!records.length) return { why: 'no transcript for ' + runId + ' (before sessions were recorded, past 30 days, or not read from K2 yet)' }
    const asSeat = (bus().as as unknown as (profile: string) => ReturnType<typeof bus>)(seat)
    const read = (await Promise.resolve(asSeat.message(run.thread, { limit: 100 })).catch(() => null)) as { message?: any; replies?: any[] } | null
    if (!read?.message) return { why: "its thread #" + run.thread + " can't be read" }
    const view = (message: any): ThreadMessage => ({ id: String(message.id), by: String(message.by?.actor ?? ''), author: String(message.author?.handle ?? message.by?.actor ?? ''), text: String(message.text ?? ''), createdAt: String(message.createdAt), task: message.task && !message.re ? { for: message.task.for ?? null } : null })
    const id = crypto.randomUUID().slice(0, 8)
    const made = caseOf({ id, seat, run: runId, why, records, thread: { root: String(read.message.id), channel: String(read.message.channel), messages: [view(read.message), ...(read.replies ?? []).map(view)] }, started: run.started, at: new Date().toISOString() })
    if (!made) return { why: 'its transcript has no wake-up' }
    this.sql.exec('INSERT INTO eval_cases (id, seat, run, at, data) VALUES (?, ?, ?, ?, ?)', made.id, seat, runId, Date.now(), JSON.stringify(made))
    return { case: made }
  }

  /**
   * The seat's eval set from what went well: tasks it completed that were never reopened, and its
   * messages a person reacted +1 to; each the run that did it (the last that started before), at most max new.
   */
  async build(seat: string, options: { since?: number; max?: number } = {}): Promise<{ added: Case[]; skipped: { run: string | null; why: string }[] }> {
    const { outcomes } = await (this.env.WATCH.getByName('bus') as unknown as WatchStub).readOutcomes({ seat, since: options.since ?? Date.now() - 30 * 24 * 60 * 60 * 1000, limit: 2000 })
    const reopened = new Set(outcomes.filter((one) => one.result === 'reopened').map((one) => one.task))
    const good = outcomes.filter((one) => (one.kind === 'task' && one.result === 'completed' && one.task && !reopened.has(one.task)) || (one.kind === 'reaction' && one.result === 'reacted' && (one.emoji === '+1' || one.emoji === 'thumbsup')))
    const added: Case[] = []
    const skipped: { run: string | null; why: string }[] = []
    for (const outcome of good) {
      if (added.length >= (options.max ?? 20)) break
      const thread = outcome.kind === 'task' ? outcome.task! : outcome.thread
      const runs = (await this.#seat(seat).runsIn([thread]).catch(() => [])).filter((one) => Date.parse(one.started) <= Date.parse(outcome.at)).sort((a, b) => Date.parse(a.started) - Date.parse(b.started))
      const run = runs.at(-1)
      if (!run) {
        skipped.push({ run: null, why: 'no run behind ' + outcome.kind + ' in #' + thread })
        continue
      }
      const done = await this.#capture(seat, run.id, outcome.kind === 'task' ? 'completed' : 'reacted')
      if (done.case) added.push(done.case)
      else if (done.why !== 'already in the set') skipped.push({ run: run.id, why: done.why! })
    }
    return { added, skipped }
  }

  /** The owner adds one of the seat's runs to its set. */
  async add(seat: string, run: string): Promise<{ case?: Case; why?: string }> {
    if (!run.startsWith(seat + ':')) return { why: 'a run of ' + seat + "'s is " + seat + ':<operation>' }
    return this.#capture(seat, run, 'added')
  }

  async drop(seat: string, id: string): Promise<boolean> {
    return this.sql.exec('UPDATE eval_cases SET dropped = 1 WHERE seat = ? AND id = ?', seat, id).rowsWritten > 0
  }

  /** The owner adds a check to a case; it counts once a seeded regression has failed it (calibrate). */
  async addCheck(seat: string, id: string, check: Omit<Check, 'id' | 'trusted'>): Promise<Case | null> {
    const one = this.#cases(seat).find((item) => item.id === id)
    if (!one) return null
    const made = { ...check, id: check.kind + ':' + crypto.randomUUID().slice(0, 6), trusted: null } as Check
    one.checks.push(made)
    this.#save(one)
    return one
  }

  async list(seat: string) {
    const runs = this.sql.exec<{ data: string }>('SELECT data FROM eval_runs WHERE seat = ? ORDER BY at DESC LIMIT 20', seat).toArray().map((row) => JSON.parse(row.data) as EvalRun)
    return { cases: this.#cases(seat, true).map((one) => ({ ...one, dropped: this.sql.exec<{ dropped: number }>('SELECT dropped FROM eval_cases WHERE id = ?', one.id).toArray()[0]?.dropped === 1 })), runs: runs.map((run) => ({ id: run.id, kind: run.kind, state: run.state, spent: run.spent, cap: run.cap, created: run.created, finished: run.finished, candidate: { ...(run.candidate.model ? { model: run.candidate.model } : {}), ...(run.candidate.charter ? { charter: run.candidate.charter.slice(0, 200) } : {}) } })) }
  }

  run(seat: string, id: string): EvalRun | null {
    const row = this.sql.exec<{ data: string }>('SELECT data FROM eval_runs WHERE seat = ? AND id = ?', seat, id).toArray()[0]
    return row ? (JSON.parse(row.data) as EvalRun) : null
  }

  /**
   * A run against the seat's set: calibrate (a seeded regression: the given broken charter, or one
   * that does nothing; each check it fails is trusted from then on), or compare (the seat as it is
   * against a candidate charter or model). One variant per alarm; it stops at cap.
   */
  async start(seat: string, kind: EvalRun['kind'], candidate: Candidate, cap = DEFAULT_CAP): Promise<EvalRun | { error: string }> {
    const cases = this.#cases(seat)
    if (!cases.length) return { error: seat + ' has no eval set yet: build it first' }
    if (kind === 'compare' && !candidate.charter && !candidate.model) return { error: 'a candidate is a charter or a model' }
    const variants: Variant['label'][] = kind === 'calibrate' ? ['regression'] : ['current', 'candidate']
    const run: EvalRun = {
      id: 'e' + Date.now().toString(36),
      seat,
      kind,
      candidate,
      cap: Math.min(cap, MAX_CAP),
      state: 'queued',
      spent: 0,
      created: new Date().toISOString(),
      finished: null,
      plan: cases.flatMap((one) => variants.map((variant) => ({ case: one.id, variant }))),
      next: 0,
      results: cases.map((one) => ({ case: one.id, variants: [] })),
      error: null,
    }
    this.sql.exec('INSERT INTO eval_runs (id, seat, at, data) VALUES (?, ?, ?, ?)', run.id, seat, Date.now(), JSON.stringify(run))
    await this.ctx.storage.setAlarm(Date.now())
    return run
  }

  #saveRun(run: EvalRun): void {
    this.sql.exec('UPDATE eval_runs SET data = ? WHERE id = ?', JSON.stringify(run), run.id)
  }

  /** One step of the oldest run not finished: its next variant, or its end. */
  async alarm(): Promise<void> {
    const row = this.sql.exec<{ data: string }>("SELECT data FROM eval_runs WHERE json_extract(data, '$.state') IN ('queued', 'running') ORDER BY at LIMIT 1").toArray()[0]
    if (!row) return
    const run = JSON.parse(row.data) as EvalRun
    run.state = 'running'
    try {
      if (run.next >= run.plan.length) return this.#finish(run, 'done')
      if (run.spent >= run.cap) {
        for (const step of run.plan.slice(run.next)) run.results.find((one) => one.case === step.case)?.variants.push({ label: step.variant, verdict: 'skipped', checks: [], cost: 0 })
        run.next = run.plan.length
        return this.#finish(run, 'capped')
      }
      const step = run.plan[run.next]!
      const one = this.#cases(run.seat, true).find((item) => item.id === step.case)
      const variant: Variant = one ? await this.#variant(run, one, step.variant, run.next).catch((error: unknown) => ({ label: step.variant, verdict: 'error' as const, checks: [], cost: 0, error: String(error).slice(0, 500) })) : { label: step.variant, verdict: 'error', checks: [], cost: 0, error: 'the case is gone' }
      run.spent += variant.cost
      run.results.find((item) => item.case === step.case)!.variants.push(variant)
      // A seeded regression: each check it failed is trusted from now on, by this run.
      if (one && step.variant === 'regression' && variant.verdict !== 'error') {
        one.checks = calibrate(one.checks, variant.checks, run.id)
        this.#save(one)
      }
      run.next++
      this.#saveRun(run)
    } catch (error) {
      run.error = String(error).slice(0, 500)
      return this.#finish(run, 'failed')
    }
    await this.ctx.storage.setAlarm(Date.now() + 100)
  }

  async #finish(run: EvalRun, state: RunState): Promise<void> {
    run.state = state
    run.finished = new Date().toISOString()
    this.#saveRun(run)
    // The next queued run, if any.
    if (this.sql.exec("SELECT 1 FROM eval_runs WHERE json_extract(data, '$.state') = 'queued' LIMIT 1").toArray().length) await this.ctx.storage.setAlarm(Date.now() + 100)
  }

  /** The seat as an eval runs it: on the scratch board, replaying its case's tools, asking nothing, with the variant's charter and model. */
  async #ref(run: EvalRun, one: Case, label: Variant['label'], n: number): Promise<SeatRef> {
    const runtime = (await this.#seat(run.seat).status()).runtime
    if (!runtime) throw new Error(run.seat + ' has no runtime (retired, or not reconciled)')
    const { approve: _a, automatic: _b, reviewed: _c, ...base } = seatRef(runtime)
    const charter = label === 'regression' ? (run.candidate.charter ?? SABOTAGE) : label === 'candidate' ? (run.candidate.charter ?? base.prompt.charter) : base.prompt.charter
    const model = label === 'candidate' ? run.candidate.model : undefined
    return { ...base, prompt: { ...base.prompt, charter }, ...(model ? { model } : {}), board: EVAL_BOARD, eval: { replay: one.tools }, revision: 'eval-' + run.id + '-' + n }
  }

  /** One case under one variant: seed its thread on the scratch board, run its wake-up, grade what it did. */
  async #variant(run: EvalRun, one: Case, label: Variant['label'], n: number): Promise<Variant> {
    const ref = await this.#ref(run, one, label, n)
    const board = (this.env.WORKBUS as unknown as { board(name: string): ReturnType<typeof bus> }).board(EVAL_BOARD)
    // The thread as it was (each message says who wrote it), the root a task when it was one: by the app,
    // or in the seat's own DM (private there as on the org's board) by the seat's profile (seederOf).
    const scratch = seederOf(one.channel, run.seat) === 'seat' ? (board.as as unknown as (profile: string) => typeof board)(run.seat) : board
    const seeded = new Set<string>()
    const ids = new Map<string, string>()
    const say = (message: ThreadMessage) => '(' + message.author + ') ' + message.text
    const [first, ...rest] = one.thread
    if (!first) throw new Error('the case has no thread')
    const made = first.task
      ? await scratch.tasks.create({ channel: one.channel, text: say(first), ...(first.task.for ? { for: first.task.for } : {}) })
      : await scratch.post(one.channel, { text: say(first) })
    const root = String(made.task?.id ?? made.message?.id)
    ids.set(first.id, root)
    seeded.add(root)
    for (const message of rest) {
      const reply = await scratch.reply(root, { text: say(message) })
      ids.set(message.id, String(reply.message?.id))
      seeded.add(String(reply.message?.id))
    }
    // Its own session, never the seat's: evals~<run>~<n>:<scratch thread>.
    const session = (await getAgentByName(this.env.SESSION as never, 'evals~' + run.id + '~' + n + ':' + root)) as unknown as SessionStub
    await session.configure(ref)
    const op = 'eval-' + run.id + '-' + n
    await session.submit({ type: 'turn', parts: [{ type: 'text', text: remapWake(one.wake, ids) }] }, { operationId: op, whenBusy: 'followUp', request: null, ...(first.task ? { task: root } : {}) })
    const ended = await session.wait(op, VARIANT_MS)
    const after = (await scratch.message(root, { limit: 100 })) as { message: any; replies?: any[] }
    const mine = SEAT_ACTOR + ref.key
    const messages = await session.messages()
    const done: Done = {
      taskState: after.message?.task?.state ?? null,
      result: after.message?.task?.result ?? null,
      // The seat's own, not those seeding wrote as it (in its DM).
      replies: (after.replies ?? []).filter((reply) => reply.by?.actor === mine && !seeded.has(String(reply.id))).map((reply) => ({ re: reply.re ? String(reply.re) : null, text: String(reply.text ?? '') })),
      calls: messages.filter((message) => message.role === 'tool' && message.tool && message.tool.ok === undefined).map((message) => ({ name: message.tool!.name, args: message.text })),
      said: messages.filter((message) => message.role === 'assistant').map((message) => message.text).join('\n'),
    }
    // A judge check: the model reads what the run did against its rubric (judge.ts); its cost is the variant's.
    const judged = new Map<string, { ok: boolean; why: string }>()
    let judging = 0
    for (const check of one.checks) {
      if (check.kind !== 'judge') continue
      const judgement = await judge(this.env.AI, check.rubric, remapWake(one.wake, ids), done).catch((error: unknown) => ({ ok: false, why: 'the judge failed: ' + String(error).slice(0, 200), cost: 0 }))
      judged.set(check.id, judgement)
      judging += judgement.cost
    }
    const checks = grade(one.checks, done, root, judged)
    return { label, verdict: verdictOf(checks), checks, cost: (ended.usage?.cost ?? 0) + judging, ...(judged.size ? { judging } : {}), thread: root, ...(ended.status !== 'done' ? { error: 'its operation ended ' + ended.status + (ended.reason ? ': ' + ended.reason : '') } : {}) }
  }

  /** A run's result, for its route and a proposal: each case's variants and checks, and the summary. */
  result(seat: string, id: string) {
    const run = this.run(seat, id)
    if (!run) return null
    return { ...run, summary: summaryOf(run.results, run.spent, run.cap, run.state === 'capped') }
  }
}
