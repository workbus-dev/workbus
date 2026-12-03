// Evals (src/evals/model.ts), in node: a case from a run's transcript and its thread as it was, the
// wake-up's IDs remapped to the scratch thread's, replayed tool answers, each check's grading, the
// seeded-regression rule (a check counts only once a broken candidate has failed it), and the summary.
//   node scripts/eval-check.ts
import { JUDGE_MAX_TOKENS, judgementOf, judgePrompt, readJudgement } from '../src/evals/judge.ts'
import { seederOf, calibrate, caseOf, grade, isBoardTool, remapWake, replayAnswer, summaryOf, verdictOf, type Done } from '../src/evals/model.ts'
import type { TranscriptRecord } from '../src/transcripts/record.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}
const base = { v: 1 as const, session: 'ada:44', seat: 'ada', thread: '44', operation: '50', run: 'ada:50', at: '2026-12-02T10:00:05Z' }
const records: TranscriptRecord[] = [
  { ...base, seq: 1, kind: 'prompt', text: 'You are Ada' },
  { ...base, seq: 2, kind: 'user', text: 'In eng, thread #44, its root (#44), by @jared:\n\n> Fetch example.com and report its title in #44. See also #45.' },
  { ...base, seq: 3, kind: 'tool_call', text: '{"url":"https://example.com"}', tool: { name: 'web_fetch', call: 'c1' } },
  { ...base, seq: 4, kind: 'tool_result', text: '# Example Domain', tool: { name: 'web_fetch', call: 'c1', ok: true } },
  { ...base, seq: 5, kind: 'tool_call', text: '{"id":"44","text":"Example Domain"}', tool: { name: 'board_reply', call: 'c2' } },
  { ...base, seq: 6, kind: 'tool_result', text: '{"message":{"id":"46"}}', tool: { name: 'board_reply', call: 'c2', ok: true } },
  { ...base, seq: 7, kind: 'tool_call', text: '{"id":"44"}', tool: { name: 'task_complete', call: 'c3' } },
  { ...base, seq: 8, kind: 'tool_result', text: '{}', tool: { name: 'task_complete', call: 'c3', ok: true } },
  { ...base, seq: 9, kind: 'end', text: 'done' },
]
const thread = { root: '44', channel: 'eng', messages: [
  { id: '44', by: 'access:user:jared', author: 'jared', text: 'Fetch example.com', createdAt: '2026-12-02T10:00:00Z', task: { for: 'worker:workbus-app+ada' } },
  { id: '45', by: 'access:user:jared', author: 'jared', text: 'Its title, please', createdAt: '2026-12-02T10:00:01Z', task: null },
  { id: '46', by: 'worker:workbus-app+ada', author: 'ada', text: 'Example Domain', createdAt: '2026-12-02T10:00:04Z', task: null },
] }
const made = caseOf({ id: 'c', seat: 'ada', run: 'ada:50', why: 'completed', records, thread, started: '2026-12-02T10:00:02Z', at: '2026-12-02T11:00:00Z' })!
check(made.wake.startsWith('In eng, thread #44') && made.tools.length === 3 && made.tools[0]!.name === 'web_fetch' && made.tools[0]!.answer === '# Example Domain', 'a case: the wake-up, and each tool call with its recorded answer', made.tools)
check(made.thread.map((m) => m.id).join() === '44,45', 'the thread as it was: what was there before the run began (not its own reply)', made.thread.map((m) => m.id))
check(made.checks.map((c) => c.id).join() === 'completed,replied,used:web_fetch' && made.checks.every((c) => c.trusted === null), 'its checks to start: the task completed, a reply, the tool used outside the board; none trusted yet', made.checks)
check(caseOf({ ...{ id: 'x', seat: 'ada', run: 'r', why: 'added' as const, records: records.filter((r) => r.kind !== 'user'), thread, started: '2026-12-02T10:00:02Z', at: '' } }) === null, 'no wake-up: no case')
check(isBoardTool('board_reply') && isBoardTool('task_complete') && !isBoardTool('web_fetch') && !isBoardTool('sandbox_exec') && !isBoardTool('code') && !isBoardTool('telemetry_sql'), 'board tools run live; web, sandbox, code, telemetry replay')

check(remapWake(made.wake, new Map([['44', '7'], ['45', '8']])) === 'In eng, thread #7, its root (#7), by @jared:\n\n> Fetch example.com and report its title in #7. See also #8.', "the wake-up's IDs are the scratch thread's", remapWake(made.wake, new Map([['44', '7'], ['45', '8']])))
check(remapWake('task #440 and #44', new Map([['44', '7']])) === 'task #440 and #7', 'only whole IDs')

const used = new Set<number>()
const recorded = [...made.tools, { name: 'web_fetch', args: '{"url":"https://b.example"}', answer: 'B', ok: false }]
check(replayAnswer(recorded, used, 'web_fetch', '{"url":"https://b.example"}').text === 'B' && replayAnswer(recorded, used, 'web_fetch', '{"url":"https://b.example"}').isError === undefined, 'a replayed answer: by name and arguments first (and an error stays an error), then the next by name')
check(replayAnswer(recorded, used, 'web_fetch', '{}').isError === true, 'none left: an error, not an invented answer')
check(replayAnswer(recorded, new Set(), 'sandbox_exec', '{}').text.includes('never called it'), "a tool the recorded run never called: says so")

const done = (over: Partial<Done> = {}): Done => ({ taskState: 'completed', result: 'Example Domain', replies: [{ re: '7', text: 'The title is Example Domain' }], calls: [{ name: 'web_fetch', args: '{}' }, { name: 'board_reply', args: '{}' }], said: '', ...over })
const checks = [...made.checks, { id: 'c1', kind: 'contains' as const, text: 'example domain', trusted: null }, { id: 'n1', kind: 'not_used_tool' as const, tool: 'sandbox_exec', trusted: null }]
const good = grade(checks, done(), '7')
check(good.every((g) => g.ok), 'a run that did it: every check passes', good)
const bad = grade(checks, done({ taskState: 'ready', result: null, replies: [{ re: '9', text: 'later' }], calls: [] }), '7')
check(bad.map((g) => g.id + ':' + g.ok).join() === 'completed:false,replied:false,used:web_fetch:false,c1:false,n1:true', 'a run that did nothing: the task, the reply (one elsewhere is not in its thread), the tool, and the text fail; not using a tool still passes', bad.map((g) => g.id + ':' + g.ok))

check(verdictOf(good) === 'unproven' && verdictOf(bad) === 'unproven', 'no check trusted yet: unproven, whatever happened')
const trusted = calibrate(checks, bad, 'e1')
check(trusted.filter((c) => c.trusted === 'e1').map((c) => c.id).join() === 'completed,replied,used:web_fetch,c1' && trusted.find((c) => c.id === 'n1')!.trusted === null, 'calibrated on a seeded regression: the checks it failed are trusted; one it passed (not_used_tool) is not', trusted.map((c) => c.id + ':' + c.trusted))
check(calibrate(trusted, grade(trusted, done(), '7'), 'e2').every((c, i) => c.trusted === trusted[i]!.trusted), 'a later regression that fails nothing changes nothing')
check(verdictOf(grade(trusted, done(), '7')) === 'pass' && verdictOf(grade(trusted, done({ taskState: 'ready' }), '7')) === 'fail', 'then: pass when every trusted check passes, fail when one fails')
check(verdictOf(grade(trusted, done({ calls: [{ name: 'web_fetch', args: '{}' }, { name: 'sandbox_exec', args: '{}' }] }), '7')) === 'pass', 'an untrusted check failing never fails a case')

check(seederOf('dm/ada', 'ada') === 'seat' && seederOf('dm/ada/notes', 'ada') === 'seat' && seederOf('eng', 'ada') === 'app' && seederOf('dm/adam', 'ada') === 'app' && seederOf('dm/op', 'ada') === 'app', "a case in the seat's own DM is seeded by the seat (private there too); elsewhere by the app")
// -- the judge ------------------------------------------------------------------------------------------
const prompt = judgePrompt('The reply names the page title.', made.wake, done())
check(prompt.user.includes('The reply names the page title.') && prompt.user.includes('The title is Example Domain') && prompt.user.includes('web_fetch') && prompt.system.includes('"pass"'), 'the judge reads the rubric, the wake-up, and what the run did', prompt.user.slice(0, 120))
check(readJudgement('{"pass": true, "why": "names it"}').ok === true && readJudgement('Sure: {"pass": false, "why": "no title"} done').ok === false && readJudgement('{"pass": false}').why.startsWith('the judge'), "the judge's answer read: its JSON, even with words around it")
check(readJudgement('PASS').ok === false && readJudgement('PASS').why.includes("couldn't be read") && readJudgement('{"pass": "yes"}').ok === false, "an answer that can't be read is a fail, and says so")
const judgeCheck = { id: 'j1', kind: 'judge' as const, rubric: 'names the title', trusted: null }
check(grade([judgeCheck], done(), '7', new Map([['j1', { ok: true, why: 'the judge: yes' }]]))[0]!.ok === true && grade([judgeCheck], done(), '7')[0]!.why === 'not judged' && grade([judgeCheck], done(), '7')[0]!.ok === false, 'a judge check: its judgement, or a fail when not judged')
check(calibrate([judgeCheck], grade([judgeCheck], done(), '7', new Map([['j1', { ok: false, why: 'no' }]])), 'e3')[0]!.trusted === 'e3' && calibrate([judgeCheck], grade([judgeCheck], done(), '7', new Map([['j1', { ok: true, why: 'yes' }]])), 'e3')[0]!.trusted === null, 'calibrated like the others: trusted once a seeded regression fails it; a judge that passes the regression stays untrusted')
const summary = summaryOf([{ case: 'a', variants: [{ label: 'current', verdict: 'pass', checks: [], cost: 0.01 }, { label: 'candidate', verdict: 'fail', checks: [], cost: 0.02 }] }, { case: 'b', variants: [{ label: 'current', verdict: 'pass', checks: [], cost: 0.01 }, { label: 'candidate', verdict: 'skipped', checks: [], cost: 0 }] }], 0.04, 0.05, true)
check(summary.counts.current!.pass === 2 && summary.counts.candidate!.fail === 1 && summary.counts.candidate!.skipped === 1 && summary.text.includes('Stopped at its spend cap'), "the summary: each variant's pass, fail, not run, cost, and the cap", summary.text)
// The judge's room: Haiku 5.5 thinks first, and thinking counts toward max_tokens.
const allThinking = judgementOf({ content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' })
check(allThinking.ok === false && allThinking.why.startsWith('the judge gave no answer (it stopped at max_tokens)') && !allThinking.why.includes("couldn't be read"), "a judgement that is all thinking says the judge gave no answer, not that it couldn't be read", allThinking.why)
check(judgementOf({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '{"pass": true, "why": "ok"}' }] }).ok === true, "a judgement's verdict is in its text, its thinking left out")
check(JUDGE_MAX_TOKENS >= 2000, 'the judge has room to think and answer (2,000 tokens)', JUDGE_MAX_TOKENS)
console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
