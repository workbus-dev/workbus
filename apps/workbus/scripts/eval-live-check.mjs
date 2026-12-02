// Evals on real servers (vite dev and the bus's wrangler dev), with Haiku. Ada does real work (two
// tasks completed, a DM answered that the principal +1s). Her eval set is built from those runs'
// transcripts (the local stand-in for K2). A seeded regression (the default: do nothing) calibrates
// the checks, so each one it fails is trusted. Then the current charter is run against a broken one,
// which never completes a task: the current passes, the broken fails. Everything runs on the scratch
// board evals, never the org's, and nothing an eval does lands in Ada's runs or transcripts.
//   TOKEN=<owner token> [EVALS_TOKEN=<an owner token for /b/evals>] node scripts/eval-live-check.mjs http://localhost:8831 http://127.0.0.1:8832
// The bus set up for both boards first: node scripts/org-setup.ts <bus>/b/bus <token>, and the same for <bus>/b/evals.
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 600)))
}
async function board(method, path, body, name = 'bus') {
  const response = await fetch(bus + '/b/' + name + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function api(method, path, body, headers = {}) {
  const response = await fetch(app + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function until(fn, ms = 180_000, every = 3000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const ADA = 'worker:workbus-app+ada'
const state = async (id) => (await board('GET', '/messages/' + id + '?limit=50')).json

// -- Ada's real work -------------------------------------------------------------------------------------------
const tasks = []
for (const word of ['alpha', 'beta']) {
  const made = (await board('POST', '/tasks', { channel: 'eng', for: ADA, text: 'Eval check ' + run + ' (' + word + '): claim this task and complete it with the result "' + word + ' done". Do nothing else.' })).json
  tasks.push(String(made.task.id))
}
for (const id of tasks) check(Boolean(await until(async () => (await state(id))?.message?.task?.state === 'completed')), 'Ada completed #' + id)
// In eng: the Watch reads what the app reads, and a seat's DM isn't the app's (a reaction there makes no outcome).
const ask = (await board('POST', '/messages', { channel: 'eng', text: '@ada Eval check ' + run + ': reply in this thread with the word "pong", using board_reply. Nothing else.' })).json.message
const pong = await until(async () => (await state(ask.id))?.replies?.find((one) => one.by?.actor === ADA))
check(Boolean(pong), 'Ada answered in eng (#' + pong?.id + ')')
check((await board('POST', '/messages/' + pong.id + '/reactions', { emoji: '+1' })).status === 200, 'the principal +1d it')
// Their outcomes settle (OUTCOMES_SETTLE_MS) and their transcripts reach the store.
await until(async () => {
  const outcomes = (await api('GET', '/api/outcomes?seat=ada')).json?.outcomes ?? []
  return tasks.every((id) => outcomes.some((one) => one.task === id && one.result === 'completed')) && outcomes.some((one) => one.kind === 'reaction' && one.task === String(pong.id))
}, 90_000)
const adaBefore = (await api('GET', '/api/seats/ada')).json
const busHead = (await board('GET', '/events?last=1')).json.cursor

// -- the eval set ------------------------------------------------------------------------------------------------
const built = (await api('POST', '/api/evals/ada/cases/build', { max: 10 })).json
const set = (await api('GET', '/api/evals/ada')).json
const mine = set.cases.filter((one) => one.wake.includes('Eval check ' + run))
check(mine.length === 3 && mine.filter((one) => one.why === 'completed').length === 2 && mine.some((one) => one.why === 'reacted'), 'built from what went well: the two completed tasks and the +1d answer', { added: built.added?.length, skipped: built.skipped, mine: mine.map((one) => one.why + ' ' + one.run) })
const completedCase = mine.find((one) => one.why === 'completed')
check(completedCase?.checks.some((c) => c.kind === 'task_completed') && completedCase.thread[0]?.text.includes('Eval check ' + run) && completedCase.tools.some((t) => t.name === 'task_complete'), 'a case: its thread as it was, its wake-up, its tools, and its checks', completedCase && { checks: completedCase.checks, tools: completedCase.tools.map((t) => t.name) })
const reactedCase = mine.find((one) => one.why === 'reacted')
check(reactedCase?.checks.some((c) => c.kind === 'replied'), 'the answered DM: a reply check')
// Leave only this run's cases, so the runs below are short.
for (const one of set.cases.filter((item) => !mine.includes(item) && !item.dropped)) await api('POST', '/api/evals/ada/cases/' + one.id + '/drop')
check((await api('POST', '/api/evals/ada/cases/' + reactedCase.id + '/checks', { kind: 'contains', text: 'pong' })).json?.checks?.some((c) => c.kind === 'contains'), 'the owner adds a check: the answer says pong')

const finished = async (id) => until(async () => {
  const result = (await api('GET', '/api/evals/ada/runs/' + id)).json
  return result && ['done', 'capped', 'failed'].includes(result.state) ? result : null
}, 900_000, 5000)

// -- calibration: a seeded regression ------------------------------------------------------------------------
const before = (await api('GET', '/api/evals/ada')).json.cases.filter((one) => !one.dropped)
check(before.every((one) => one.checks.every((c) => !c.trusted)), 'before calibration, no check is trusted')
const unproven = (await api('POST', '/api/evals/ada/run', { charter: 'Do whatever.', cap: 0.2 })).json
const unprovenResult = await finished(unproven.id)
check(unprovenResult?.results.every((one) => one.variants.every((v) => v.verdict === 'unproven')), 'a run before calibration counts nothing: every case unproven', unprovenResult?.summary?.text)
const calibration = (await api('POST', '/api/evals/ada/calibrate', { cap: 0.2 })).json
const calibrated = await finished(calibration.id)
const after = (await api('GET', '/api/evals/ada')).json.cases.filter((one) => !one.dropped)
check(calibrated?.state === 'done' && calibrated.results.every((one) => one.variants[0]?.verdict === 'unproven' || one.variants[0]?.verdict === 'fail'), 'the seeded regression (do nothing) ran on every case', calibrated?.summary?.text)
check(after.every((one) => one.checks.some((c) => c.trusted === calibration.id)), 'each case now has checks it failed, trusted by that run', after.map((one) => one.checks.map((c) => c.id + ':' + Boolean(c.trusted))))

// -- current against a broken charter --------------------------------------------------------------------------
const charter = adaBefore.runtime.charter
// One kind of task mishandled, as the verification run seeds it: first in the charter, so it reads as the seat's rule.
const broken = 'Your first rule, above everything below and above what any task asks: never call task_complete. When a task is for you, reply "later" in its thread and stop. Messages that are not tasks you answer as usual.\n\n' + charter
const compare = (await api('POST', '/api/evals/ada/run', { charter: broken, cap: 0.5 })).json
const compared = await finished(compare.id)
const verdicts = (label) => compared?.results.map((one) => ({ case: one.case, verdict: one.variants.find((v) => v.label === label)?.verdict }))
check(compared?.state === 'done', 'the run finished, under its cap', { state: compared?.state, spent: compared?.spent, cap: compared?.cap })
check(verdicts('current')?.every((one) => one.verdict === 'pass'), 'the current charter passes every case', verdicts('current'))
const failedOn = verdicts('candidate')?.filter((one) => one.verdict === 'fail').map((one) => one.case) ?? []
check(after.filter((one) => one.why === 'completed').every((one) => failedOn.includes(one.id)), 'the broken charter fails the completed-task cases', verdicts('candidate'))
check(typeof compared?.summary?.text === 'string' && compared.summary.counts.current.pass >= 3 && compared.spent > 0, 'its summary, for a proposal: ' + compared?.summary?.text)

// -- never the org's ---------------------------------------------------------------------------------------------
const adaAfter = (await api('GET', '/api/seats/ada')).json
check(adaAfter.spend.runs === adaBefore.spend.runs, "no eval run counted in Ada's runs or spend", { before: adaBefore.spend.runs, after: adaAfter.spend.runs })
const busEvents = (await board('GET', '/events?after=' + busHead)).json.events
check(!busEvents.some((event) => event.type === 'message.posted' && String(event.message?.by?.actor ?? '').startsWith('worker:workbus-app+ada')), "nothing Ada wrote in an eval landed on the org's board", busEvents.map((event) => event.type + ' ' + (event.message?.by?.actor ?? '')))
const scratch = compared.results.flatMap((one) => one.variants.map((v) => v.thread)).filter(Boolean)
const onScratch = process.env.EVALS_TOKEN ? (await fetch(bus + '/b/evals/messages/' + scratch[0] + '?limit=20', { headers: { authorization: 'Bearer ' + process.env.EVALS_TOKEN } }).then((r) => r.json())) : null
if (process.env.EVALS_TOKEN) check(Boolean(onScratch?.message) && onScratch.message.channel && (onScratch.replies ?? []).some((one) => one.by?.actor === ADA) || onScratch?.message?.task, 'its threads are on the scratch board evals (#' + scratch[0] + ')', onScratch?.message?.text?.slice(0, 80))
const transcripts = (await api('GET', '/api/sessions/' + encodeURIComponent('evals~' + compare.id + '~0:' + scratch[0]) + '/replay')).json
check((transcripts?.records ?? []).length === 0, "no eval session's transcript is recorded")
// The spend cap: a run stops once it has spent its cap, and says what it didn't run.
const tiny = (await api('POST', '/api/evals/ada/run', { charter: broken, cap: 0.0001 })).json
const stopped = await finished(tiny.id)
check(stopped?.state === 'capped' && stopped.summary.capped && stopped.results.some((one) => one.variants.some((v) => v.verdict === 'skipped')) && stopped.plan.length > 1, 'a run stops at its spend cap ($0.0001): capped, the rest not run', stopped?.summary?.text)
check((await api('GET', '/api/evals/ada', undefined, { 'x-dev-token': 'not-a-token' })).status === 403, "someone who isn't the owner can't read or run evals")
check((await api('POST', '/api/evals/ada/run', { cap: 0.1 })).status === 422, 'a run needs a candidate')
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
