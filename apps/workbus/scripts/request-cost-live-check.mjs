// The request page's cost counts every run the request caused (fix/request-page-cost), as the brief's
// does (#85), on real servers with Haiku and Chromium. The principal asks the operator to consult the
// advisor and give Ada a task. The page read runs by the threads that carry the request's label; a
// run in a thread that doesn't (here the consult's, its labels taken off, as a seat's DM or a doc's
// thread can be) was left out. It's counted now, by the request its run record keeps.
//   TOKEN=<owner token> [CHROME=<path>] node scripts/request-cost-live-check.mjs [app] [bus]
import { browser } from './check/lib.mjs'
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
const asked = (await board('POST', '/messages', { channel: 'dm/op', text: 'Request page check ' + run + ': two things. Consult @advisor with board_consult, asking for one short tip on naming tasks. And make a task in eng for @ada: "Request page check ' + run + ': reply in this thread with the word done, then complete this task." Then tell me the tip here.' })).json.message
const R = String(asked.id)
check(Boolean(asked?.id), 'the principal asks the operator (request #' + R + ')')
const advisorRuns = await until(async () => {
  const runs = await seat('advisor', 'runsForRequest', R, [])
  return Array.isArray(runs) && runs.length ? runs : null
}, 420_000)
check(Boolean(advisorRuns), "the advisor's run for it, in the consult's thread (#" + advisorRuns?.[0]?.thread + ')')
await until(async () => {
  const { tasks } = (await board('GET', '/tasks?label=' + encodeURIComponent('org.request=' + R) + '&state=all&limit=20')).json
  return tasks.some((one) => one.message.task?.for === 'worker:workbus-app+ada' && one.message.task.state === 'completed')
}, 300_000)
await sleep(15_000)
// The consult's thread without the request's label, as a thread the page can't find by label.
const consult = (await board('GET', '/messages/' + advisorRuns[0].thread + '?limit=50')).json
for (const one of [consult.message, ...(consult.replies ?? [])].filter((m) => m.labels?.['org.request'])) await board('POST', '/messages/' + one.id + '/labels', { unset: ['org.request'] })
// The page's threads: the request's message, and every thread carrying its label (as use-request reads them).
const labeled = (await board('GET', '/threads?label=' + encodeURIComponent('org.request=' + R) + '&limit=200')).json.threads.map((one) => String(one.message.id))
const threads = [...new Set([R, ...labeled])]
const keys = ['op', 'ada', 'advisor', 'builder']
const all = (await Promise.all(keys.map((key) => seat(key, 'runsForRequest', R, threads)))).flat().filter((one) => one.model !== 'none')
const byThreads = (await Promise.all(keys.map((key) => seat(key, 'runsIn', threads)))).flat().filter((one) => one.model !== 'none')
const sum = (runs) => runs.reduce((total, one) => total + one.cost, 0)
check(sum(all) > sum(byThreads) && !threads.includes(advisorRuns[0].thread), "the advisor's run is outside the request's own threads", { all: [all.length, sum(all)], byThreads: [byThreads.length, sum(byThreads)] })
const { instance, page } = await browser({ base: app, chrome: process.env.CHROME })
try {
  await page.goto(app + '/requests/' + R)
  await page.waitForFunction((n) => (document.querySelector('[data-testid=request-facts]')?.textContent ?? '').includes(' over ' + n + ' run'), all.length, { timeout: 30_000 }).catch(() => null)
  const facts = page.locator('[data-testid=request-facts]').first()
  const cost = Number(await facts.getAttribute('data-cost'))
  const text = (await facts.innerText()).replace(/\s+/g, ' ')
  check(Math.abs(cost - sum(all)) < 1e-9 && text.includes('over ' + all.length + ' runs') && text.includes('@advisor'), '/requests/' + R + ' counts every run it caused, the advisor\'s too', { cost, text, all: sum(all), byThreads: sum(byThreads) })
} finally {
  await instance.close()
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
