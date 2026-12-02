// The app evaluates a proposal to change a seat on its own (evals/proposal.ts), on real servers with
// Haiku: the owner proposes a charter edit to org/seats/ada; the app runs it against her eval set
// (already built and proven) and replies in the proposal's thread. A proposal withdrawn at once gets
// no eval: nothing is spent on it.
//   TOKEN=<owner token> node scripts/proposal-eval-live-check.mjs [app] [bus]
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 500)))
}
const board = async (method, path, body) => {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const api = async (path) => (await fetch(app + path)).json().catch(() => null)
const until = async (fn, ms = 300_000, every = 5000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const seat = (await board('GET', '/docs?path=org/seats/ada')).json
const propose = async (line) => (await board('POST', '/docs/' + seat.doc.id + '/edit', { revision: seat.doc.revision, body: seat.body.replace(/^# Ada\n/m, '# Ada\n\n' + line + '\n'), propose: true, note: 'a check of the eval behind a proposal' })).json
const runsBefore = ((await api('/api/evals/ada'))?.runs ?? []).length
const made = await propose('Say what you did in one line when you finish.')
const task = String(made?.proposal?.id ?? made?.task?.id ?? '')
check(Boolean(task), 'the owner proposes a charter edit to org/seats/ada (#' + task + ')', made?.error ?? '')
const reply = await until(async () => (await board('GET', '/messages/' + task + '?limit=20')).json?.replies?.find((one) => /The eval of this proposal/.test(one.text ?? '')))
check(Boolean(reply) && /current: \d+ pass/.test(reply.text) && /candidate: \d+ pass/.test(reply.text), "the app evaluated it on its own and replied in its thread", reply?.text?.slice(0, 300))
await board('POST', '/tasks/' + task + '/cancel', { reason: 'only a check' })
const runsBeforeSecond = ((await api('/api/evals/ada'))?.runs ?? []).length
const seat2 = (await board('GET', '/docs?path=org/seats/ada')).json
const withdrawn = (await board('POST', '/docs/' + seat2.doc.id + '/edit', { revision: seat2.doc.revision, body: seat2.body.replace(/^# Ada\n/m, '# Ada\n\nKeep replies short.\n'), propose: true, note: 'withdrawn at once' })).json
const second = String(withdrawn?.proposal?.id ?? withdrawn?.task?.id ?? '')
await board('POST', '/tasks/' + second + '/cancel', { reason: 'withdrawn at once' })
// Its eval may have started before the withdrawal reached it; it stops at its next step, says nothing, and spends no more.
await sleep(150_000)
const runsAfter = ((await api('/api/evals/ada'))?.runs ?? []).length
const replies = (await board('GET', '/messages/' + second + '?limit=20')).json?.replies ?? []
check(runsAfter - runsBeforeSecond <= 1 && !replies.some((one) => /eval/i.test(one.text ?? '')), 'a proposal withdrawn at once: its eval stops (at most the run already started), and nothing is said in its thread', { runsBefore, runsBeforeSecond, runsAfter, replies: replies.map((one) => one.text.slice(0, 80)) })
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
