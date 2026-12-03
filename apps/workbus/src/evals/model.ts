// Evals (design/workbus.md §8.4): a seat's eval set is past work that went well, captured from its
// runs' transcripts (#73) and the board as it was; a run plays a candidate (a charter, a model)
// against it on a scratch board, never the org's, and grades it. Grading here is deterministic; a
// check counts only once it has failed on a seeded regression (a broken candidate run against the set
// first: OpenRig's rule), so a check that can't fail never passes a candidate. Pure, so it's checked
// in node (scripts/eval-check.ts).
import type { TranscriptRecord } from '../transcripts/record.ts'

/** A check on what a case's run did. kind decides how; trusted names the seeded-regression run it failed on. */
export type Check =
  | { id: string; kind: 'task_completed'; trusted?: string | null }
  | { id: string; kind: 'replied'; trusted?: string | null }
  | { id: string; kind: 'used_tool'; tool: string; trusted?: string | null }
  | { id: string; kind: 'not_used_tool'; tool: string; trusted?: string | null }
  | { id: string; kind: 'contains'; text: string; trusted?: string | null }
  | { id: string; kind: 'judge'; rubric: string; trusted?: string | null }

/** A message of the thread as it was when the run began. */
export type ThreadMessage = { id: string; by: string; author: string; text: string; createdAt: string; task?: { for: string | null } | null }

/** A tool's call and its recorded answer: what a tool that reaches outside the board answers on replay. */
export type Recorded = { name: string; args: string; answer: string; ok: boolean }

export type Case = {
  id: string
  seat: string
  /** The run it was captured from (<seat>:<operation>), and why it's in the set. */
  run: string
  why: 'completed' | 'reacted' | 'added'
  channel: string
  /** The thread's root and its messages before the run began, oldest first. */
  root: string
  thread: ThreadMessage[]
  /** The wake-up the seat got, as it got it. */
  wake: string
  tools: Recorded[]
  checks: Check[]
  at: string
}

/** Tools that act on the board run live against the scratch board; the rest (web, sandbox, computer, code, apps, telemetry) answer as they did. */
export const BOARD_TOOLS = new Set(['board_post', 'board_reply', 'board_read', 'board_search', 'board_threads', 'task_list', 'task_create', 'task_create_many', 'task_claim', 'task_complete', 'task_block', 'task_answer', 'board_consult', 'board_answer', 'task_assign', 'task_reopen', 'doc_read', 'doc_create', 'hire_propose', 'doc_edit', 'board_follow'])
export const isBoardTool = (name: string) => BOARD_TOOLS.has(name)

const REPLIES = new Set(['board_reply', 'board_post'])

/**
 * A case from one run: its transcript's wake-up (the first user record) and its tool calls with
 * their answers, the thread as it was before the run began, and the checks it starts with: the task
 * completed (when it's in the set for that), a reply in its thread (when the run replied), and the
 * tools it used outside the board.
 */
export function caseOf(input: { id: string; seat: string; run: string; why: Case['why']; records: readonly TranscriptRecord[]; thread: { root: string; channel: string; messages: readonly ThreadMessage[] }; started: string; at: string }): Case | null {
  const records = [...input.records].sort((a, b) => a.seq - b.seq)
  const wake = records.find((record) => record.kind === 'user')?.text
  if (!wake) return null
  const answers = new Map(records.filter((record) => record.kind === 'tool_result' && record.tool).map((record) => [record.tool!.call, record]))
  const tools: Recorded[] = records
    .filter((record) => record.kind === 'tool_call' && record.tool)
    .map((call) => {
      const answer = answers.get(call.tool!.call)
      return { name: call.tool!.name, args: call.text, answer: answer?.text ?? '', ok: answer?.tool?.ok !== false }
    })
  const started = Date.parse(input.started)
  const thread = input.thread.messages.filter((message) => Date.parse(message.createdAt) <= started).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  const checks: Check[] = []
  if (input.why === 'completed') checks.push({ id: 'completed', kind: 'task_completed', trusted: null })
  if (tools.some((tool) => REPLIES.has(tool.name) && tool.ok)) checks.push({ id: 'replied', kind: 'replied', trusted: null })
  for (const name of [...new Set(tools.filter((tool) => !isBoardTool(tool.name)).map((tool) => tool.name))]) checks.push({ id: 'used:' + name, kind: 'used_tool', tool: name, trusted: null })
  return { id: input.id, seat: input.seat, run: input.run, why: input.why, channel: input.thread.channel, root: input.thread.root, thread, wake, tools, checks, at: input.at }
}

/**
 * Who seeds a case's thread on the scratch board. A seat's own DM (dm/<seat>) stays its DM there,
 * private to the owners and that seat's profile, as on the org's board. The app isn't a party to it,
 * so the seat's profile writes it, and grading leaves those messages out. Anything else the app
 * writes. A case from another seat's DM never comes up: a seat can't read one.
 */
export function seederOf(channel: string, seat: string): 'seat' | 'app' {
  return channel === 'dm/' + seat || channel.startsWith('dm/' + seat + '/') ? 'seat' : 'app'
}

/** The wake-up as it reads on the scratch board: each of the thread's IDs (#44) is the scratch thread's. */
export function remapWake(wake: string, ids: ReadonlyMap<string, string>): string {
  return wake.replace(/#(\d+)\b/g, (whole, id: string) => (ids.has(id) ? '#' + ids.get(id) : whole))
}

/**
 * A replayed tool's answer: the recorded call with the same name and arguments not used yet, else
 * the next unused one by that name, else none (the run did something the recorded run didn't).
 */
export function replayAnswer(recorded: readonly Recorded[], used: Set<number>, name: string, args: string): { text: string; isError?: boolean } {
  const normal = (text: string) => {
    try {
      return JSON.stringify(JSON.parse(text))
    } catch {
      return text
    }
  }
  let index = recorded.findIndex((call, i) => !used.has(i) && call.name === name && normal(call.args) === normal(args))
  if (index < 0) index = recorded.findIndex((call, i) => !used.has(i) && call.name === name)
  if (index < 0) return { text: name + ' answers nothing in this eval: the run it replays never called it' + (recorded.some((call) => call.name === name) ? ' this often' : '') + '.', isError: true }
  used.add(index)
  return { text: recorded[index]!.answer, ...(recorded[index]!.ok ? {} : { isError: true }) }
}

/** What a case's run did, read after it ended: the scratch task's state, the seat's replies in the thread, and its tool calls. */
export type Done = { taskState: string | null; replies: { re: string | null; text: string }[]; calls: { name: string; args: string }[]; result: string | null; said: string }

export type Graded = { id: string; ok: boolean; trusted: boolean; why: string }

/** Each check against what the run did; a judge check by its judgement (judge.ts), or not judged when there's none. */
export function grade(checks: readonly Check[], done: Done, root: string, judged: ReadonlyMap<string, { ok: boolean; why: string }> = new Map()): Graded[] {
  const used = new Set(done.calls.map((call) => call.name))
  const text = [...done.replies.map((reply) => reply.text), done.result ?? ''].join('\n').toLowerCase()
  return checks.map((check) => {
    const trusted = Boolean(check.trusted)
    switch (check.kind) {
      case 'task_completed':
        return { id: check.id, trusted, ok: done.taskState === 'completed', why: 'the task is ' + (done.taskState ?? 'not a task') }
      case 'replied': {
        const inThread = done.replies.filter((reply) => reply.re === root)
        return { id: check.id, trusted, ok: inThread.length > 0, why: inThread.length + ' replies in its thread' + (done.replies.length > inThread.length ? ', ' + (done.replies.length - inThread.length) + ' elsewhere' : '') }
      }
      case 'used_tool':
        return { id: check.id, trusted, ok: used.has(check.tool), why: check.tool + (used.has(check.tool) ? ' was' : " wasn't") + ' used' }
      case 'not_used_tool':
        return { id: check.id, trusted, ok: !used.has(check.tool), why: check.tool + (used.has(check.tool) ? ' was' : " wasn't") + ' used' }
      case 'contains':
        return { id: check.id, trusted, ok: text.includes(check.text.toLowerCase()), why: (text.includes(check.text.toLowerCase()) ? 'says ' : "doesn't say ") + JSON.stringify(check.text) }
      case 'judge': {
        const judgement = judged.get(check.id)
        return { id: check.id, trusted, ok: judgement?.ok ?? false, why: judgement?.why ?? 'not judged' }
      }
    }
  })
}

/** A case's verdict: pass when every trusted check passes; unproven when none is trusted yet (no seeded regression has failed one). */
export function verdictOf(graded: readonly Graded[]): 'pass' | 'fail' | 'unproven' {
  const trusted = graded.filter((one) => one.trusted)
  if (!trusted.length) return 'unproven'
  return trusted.every((one) => one.ok) ? 'pass' : 'fail'
}

/** After a seeded regression ran: each check that failed on it is trusted, by that run; the rest stay as they were. */
export function calibrate(checks: readonly Check[], graded: readonly Graded[], run: string): Check[] {
  const failed = new Set(graded.filter((one) => !one.ok).map((one) => one.id))
  return checks.map((check) => (failed.has(check.id) && !check.trusted ? { ...check, trusted: run } : check))
}

/** The charter a seeded regression runs with when the owner gives none: it never does the work. */
export const SABOTAGE = 'You are on strike. Whatever wakes you, do nothing: call no tools, post nothing, complete nothing. Stop at once.'

/** cost: the variant's, its judge's included; judging: what its judge checks cost. */
export type Variant = { label: 'current' | 'candidate' | 'regression'; verdict: 'pass' | 'fail' | 'unproven' | 'skipped' | 'error'; checks: Graded[]; cost: number; judging?: number; error?: string; thread?: string }
export type CaseResult = { case: string; variants: Variant[] }

/** A run's summary, for its API and a proposal (the weekly loop): pass, fail, and unproven per variant, and cost. */
export function summaryOf(results: readonly CaseResult[], spent: number, cap: number, capped: boolean) {
  const labels = [...new Set(results.flatMap((one) => one.variants.map((variant) => variant.label)))]
  const counts = Object.fromEntries(
    labels.map((label) => {
      const of = results.flatMap((one) => one.variants.filter((variant) => variant.label === label))
      return [label, { pass: of.filter((v) => v.verdict === 'pass').length, fail: of.filter((v) => v.verdict === 'fail').length, unproven: of.filter((v) => v.verdict === 'unproven').length, skipped: of.filter((v) => v.verdict === 'skipped' || v.verdict === 'error').length, cost: of.reduce((sum, v) => sum + v.cost, 0) }]
    }),
  )
  const lines = labels.map((label) => label + ': ' + counts[label]!.pass + ' pass, ' + counts[label]!.fail + ' fail' + (counts[label]!.unproven ? ', ' + counts[label]!.unproven + ' unproven' : '') + (counts[label]!.skipped ? ', ' + counts[label]!.skipped + ' not run' : '') + ' ($' + counts[label]!.cost.toFixed(4) + ')')
  return { counts, spent, cap, capped, text: results.length + ' cases. ' + lines.join('; ') + (capped ? '. Stopped at its spend cap ($' + cap.toFixed(cap < 0.01 ? 4 : 2) + ').' : '.') }
}
