// A request's cost in the brief counts every run it caused (fix/brief-request-cost), on real servers
// with Haiku. The principal asks the operator in its DM to consult the advisor and to have Ada do a
// task. The advisor's run is in the consult's thread, not one of the request's own (its message's,
// its tasks'), so the brief's "Spent" left it out; now it's in, as every run the request's sessions
// stamped (or whose wake-up carried it) is.
//   TOKEN=<owner token> node scripts/brief-cost-live-check.mjs [app] [bus]
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 700)))
}
const board = async (method, path, body) => {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const seat = (key, call, ...args) => fetch(app + '/dev/seat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat: key, call, args }) }).then((r) => r.json())
const until = async (fn, ms = 300_000, every = 5000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const asked = (await board('POST', '/messages', { channel: 'dm/op', text: 'Brief check ' + run + ': two things. Consult @advisor with board_consult, asking for one short tip on naming tasks. And make a task in eng for @ada: "Brief check ' + run + ': reply in this thread with the word done, then complete this task." Then tell me the tip here.' })).json.message
const R = String(asked.id)
check(Boolean(asked?.id), 'the principal asks the operator (request #' + R + ')')
const adaTask = await until(async () => {
  const { tasks } = (await board('GET', '/tasks?label=' + encodeURIComponent('org.request=' + R) + '&state=all&limit=20')).json
  const found = tasks.map((one) => one.message).find((m) => m.task?.for === 'worker:workbus-app+ada')
  return found && found.task.state === 'completed' ? found : null
}, 420_000)
check(Boolean(adaTask), "Ada's task for it (#" + adaTask?.id + ') completed')
const advisorRuns = await until(async () => {
  const runs = await seat('advisor', 'runsForRequest', R, [])
  return Array.isArray(runs) && runs.length ? runs : null
}, 300_000)
check(Boolean(advisorRuns), "the advisor's run for it, in the consult's thread (#" + advisorRuns?.[0]?.thread + ')', advisorRuns?.map((one) => ({ thread: one.thread, request: one.request, cost: one.cost })))
await sleep(20_000)
// What the brief counted before: runs in the request's own threads (its message, its tasks).
const { tasks } = (await board('GET', '/tasks?label=' + encodeURIComponent('org.request=' + R) + '&state=all&limit=50')).json
const threads = [R, ...tasks.map((one) => String(one.message.id))]
const keys = ['op', 'ada', 'advisor', 'builder']
const before = (await Promise.all(keys.map((key) => seat(key, 'runsIn', threads)))).flat()
const now = (await Promise.all(keys.map((key) => seat(key, 'runsForRequest', R, threads)))).flat()
const sum = (runs) => runs.reduce((total, one) => total + one.cost, 0)
check(advisorRuns && !threads.includes(advisorRuns[0].thread) && !before.some((one) => one.seat === 'advisor') && now.some((one) => one.seat === 'advisor'), "the advisor's run is outside the request's own threads: missed before, counted now", { before: before.map((one) => one.seat + ' ' + one.thread), now: now.map((one) => one.seat + ' ' + one.thread) })
const text = await fetch(app + '/api/briefs').then((r) => r.text())
const block = text.split('### ').find((part) => part.startsWith('[Request #' + R + ']')) ?? ''
const spent = /- Spent \$([0-9.]+) over (\d+) runs?: ([^\n]*)/.exec(block)
check(Boolean(spent) && Number(spent[2]) === now.length && Math.abs(Number(spent[1]) - sum(now)) < 0.00006 && /advisor/.test(spent[3]), "the brief's Spent for #" + R + ' counts every run it caused, the advisor\'s too', { spent: spent?.[0], now: { runs: now.length, cost: sum(now) }, before: { runs: before.length, cost: sum(before) } })
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
