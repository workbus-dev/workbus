// Outcomes on real servers (vite dev and the bus's wrangler dev), with Haiku: Ada completes a task and
// fails one, a proposal is applied, and the principal reacts to Ada's reply. The Watch keeps each as
// an outcome, settles it with the runs behind it (cost up to it, time to done), and sends it to the
// OUTCOMES pipeline binding (local: a stand-in); GET /api/outcomes reads them, the owner alone; a
// second Watch that saw none of it backfills the same outcomes from the board's log.
//   TOKEN=<owner token> [MEMBER_TOKEN=<a member's>] node scripts/outcome-live-check.mjs http://localhost:8831 http://127.0.0.1:8832
// The app's .dev.vars sets OUTCOMES_SETTLE_MS (15000) so outcomes settle in seconds.
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
// Someone who isn't the board's owner: a member's token, or (a local board makes every person an owner) one the bus refuses.
const member = process.env.MEMBER_TOKEN ?? 'not-a-token'
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
const started = new Date().toISOString()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 500)))
}
async function board(method, path, body, as = token) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + as, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function api(method, path, headers = {}) {
  const response = await fetch(app + path, { method, headers })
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
const stateOf = async (id) => (await board('GET', '/messages/' + id + '?limit=50')).json

// 1. Ada completes a task, replying first.
const doTask = (await board('POST', '/tasks', { channel: 'eng', for: ADA, text: 'Outcome check ' + run + ': reply in this thread with the words "on it", then claim this task and complete it with the result "done ' + run + '". Do nothing else.' })).json
const one = String(doTask?.task?.id ?? doTask?.message?.id)
// 2. One fails: Ada claims it, and the principal fails it (a seat has no tool to fail a task; it holds one instead).
const failTask = (await board('POST', '/tasks', { channel: 'eng', for: ADA, text: 'Outcome check ' + run + ', the second: claim this task and then stop. Do not complete it, hold it, or reply. Do nothing else.' })).json
const two = String(failTask?.task?.id ?? failTask?.message?.id)
check(one !== 'undefined' && two !== 'undefined', 'two tasks for Ada, #' + one + ' and #' + two, one === 'undefined' ? doTask : '')
const done = await until(async () => ((await stateOf(one))?.message?.task?.state === 'completed' ? await stateOf(one) : null))
check(Boolean(done), 'Ada completed #' + one, done?.message?.task)
const claimed = await until(async () => ((await stateOf(two))?.message?.task?.state === 'claimed' ? true : null))
const failedNow = claimed ? await board('POST', '/tasks/' + two + '/fail', { reason: 'failed on purpose ' + run }) : { status: 0 }
check(failedNow.status === 200, 'Ada claimed #' + two + ', and the principal failed it', failedNow.json?.error ?? '')

// 3. A proposal, applied by the principal.
const proposed = (await board('POST', '/docs', { channel: 'docs/notes', slug: 'outcomes-' + run, body: '# Outcomes ' + run + '\n\nA note.', propose: true, note: 'for the outcome check' })).json
const proposal = String(proposed?.proposal?.id ?? '')
const appliedNow = await board('POST', '/tasks/' + proposal + '/complete', {})
check(appliedNow.status === 200, 'the principal applied proposal #' + proposal, appliedNow.json)

// 4. The principal reacts to Ada's reply (an emoji's name, as the board keeps them).
const reply = (done?.replies ?? []).find((one) => one.by?.actor === ADA)
const reacted = reply ? await board('POST', '/messages/' + reply.id + '/reactions', { emoji: '+1' }) : { status: 0 }
check(reacted.status === 200, "the principal reacted +1 to Ada's reply #" + reply?.id, reacted.json?.error ?? '')

// The outcomes, settled and sent.
const read = async (query = '') => (await api('GET', '/api/outcomes?since=' + encodeURIComponent(started) + query)).json
const want = (outcomes) => {
  const by = (task, result) => outcomes.find((one) => one.task === task && one.result === result)
  return { completed: by(one, 'completed'), failed: by(two, 'failed'), applied: by(proposal, 'applied'), reacted: reply ? by(reply.id, 'reacted') : null }
}
const got = await until(async () => {
  const answer = await read()
  const found = want(answer?.outcomes ?? [])
  return found.completed && found.failed && found.applied && found.reacted ? { answer, found } : null
}, 120_000)
check(Boolean(got), 'all four outcomes are kept and settled', got ? null : (await read())?.outcomes?.map((one) => one.task + ' ' + one.result))
if (got) {
  const { completed, failed: lost, applied, reacted: thumbs } = got.found
  check(completed.kind === 'task' && completed.seat === 'ada' && completed.cost > 0 && completed.runs >= 1 && completed.msToDone > 0 && completed.model && completed.charter, "the completed task: Ada's, with its runs' cost, time to done, charter, and model", completed)
  check(lost.kind === 'task' && lost.seat === 'ada' && lost.actor === 'workbus:user:jared' && lost.cost > 0 && lost.msToDone === null, "the failed task: Ada's (the principal failed it), its runs' cost, no time to done", lost)
  check(applied.kind === 'proposal' && applied.subject === 'docs/notes/outcomes-' + run && applied.msToDone >= 0, 'the proposal applied, its doc as subject', applied)
  check(thumbs.kind === 'reaction' && thumbs.seat === 'ada' && thumbs.emoji === '+1' && thumbs.thread === one && thumbs.cost === null, "the +1: Ada's, in #" + one + "'s thread", thumbs)
  // The seat's own record agrees: the cost is its runs in the task's thread, started by completion.
  const status = (await api('GET', '/api/seats/ada')).json
  check(status && typeof status === 'object', "Ada's status read")
  const seatRuns = (await fetch(app + '/dev/seat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat: 'ada', call: 'runsIn', args: [[one]] }) }).then((r) => r.json())) ?? []
  const behind = seatRuns.filter((r) => Date.parse(r.started) <= Date.parse(completed.at))
  const sum = behind.reduce((s, r) => s + r.cost, 0)
  check(Math.abs(sum - completed.cost) < 1e-9 && behind.length === completed.runs, "its cost is Ada's runs in #" + one + ' started by its completion', { runs: seatRuns.length, behind: behind.length, sum, cost: completed.cost })
  const ada = (await read('&seat=ada')).outcomes
  check(ada.length >= 3 && ada.every((row) => row.seat === 'ada'), "?seat=ada: only Ada's", ada.length)
  const day = got.answer.days.find((row) => row.seat === 'ada' && row.day === completed.at.slice(0, 10))
  check(day && day.results.completed >= 1 && day.results.failed >= 1 && day.results.reacted >= 1 && day.cost > 0, 'by day: Ada\'s completed, failed, and reacted, with cost', day)
}
// Sent to the pipeline binding (the Watch marks each sent once send() resolves).
const sent = await until(async () => ((await read())?.unsent === 0 ? true : null), 60_000)
check(Boolean(sent), 'none unsent: each sent to the OUTCOMES binding', (await read())?.unsent)
const resent = await fetch(app + '/api/outcomes/resend?since=' + encodeURIComponent(started), { method: 'POST' }).then((r) => r.json())
check(resent.marked >= 4 && resent.sent === resent.marked, 'resend: marked again and sent', resent)
// The owner alone.
const refused = await api('GET', '/api/outcomes', { 'x-dev-token': member })
check(refused.status === 403, "someone who isn't the owner is refused", refused)
check((await fetch(app + '/api/outcomes/resend', { method: 'POST', headers: { 'x-dev-token': member } })).status === 403, 'and refused a resend')
check((await api('GET', '/api/outcomes?since=yesterday')).status === 400, 'since must be a time')

// A Watch that saw none of it backfills the same outcomes from the board's log.
const other = 'outcomes-backfill-' + run
const seat = (call, ...args) => fetch(app + '/dev/seat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat: other, call, args }) }).then((r) => r.json())
await seat('watch.readOutcomes', { since: Date.parse(started) })
const filled = await until(async () => {
  const answer = await seat('watch.readOutcomes', { since: Date.parse(started) })
  return answer?.backfill?.done ? answer : null
}, 120_000)
check(Boolean(filled), 'the backfill finished', filled?.backfill)
if (filled && got) {
  const live = new Map((await read()).outcomes.map((one) => [one.id, one]))
  const back = filled.outcomes.filter((one) => live.has(one.id))
  const same = back.every((one) => { const l = live.get(one.id); return l.kind === one.kind && l.result === one.result && l.seat === one.seat && l.task === one.task && l.cost === one.cost && l.runs === one.runs && l.msToDone === one.msToDone })
  const ours = Object.values(got.found).map((one) => one.id)
  check(ours.every((id) => filled.outcomes.some((one) => one.id === id)) && same, 'the backfill has the four, each the same as the live one (kind, result, seat, cost, runs, time to done)', { backfilled: filled.outcomes.length, live: live.size, compared: back.length })
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
