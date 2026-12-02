// The Ops views and the telemetry tool on real servers (vite dev and the bus's wrangler dev), with
// Haiku: Ada completes a task and has one failed, then GET /api/ops (the owner's alone) and the Ops
// page draw those numbers; and the operator, asked in its DM, answers with telemetry_sql, run against
// a stand-in for Basin SQL (BASIN_SQL_URL in .dev.vars) that logs each query it gets.
//   TOKEN=<owner token> BASIN_LOG=<the stand-in's log> [CHROME=<path>] [SHOT=<png>] node scripts/ops-live-check.mjs http://localhost:8831 http://127.0.0.1:8832
import { readFileSync, existsSync } from 'node:fs'
import { browser } from './check/lib.mjs'
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
const basinLog = process.env.BASIN_LOG
if (!token || !basinLog) throw new Error('set TOKEN (an owner token) and BASIN_LOG (the Basin SQL stand-in\'s log)')
const run = Date.now().toString(36).slice(-6)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 500)))
}
async function board(method, path, body) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
async function api(path, headers = {}) {
  const response = await fetch(app + path, { headers })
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
const OP = 'worker:workbus-app+op'
const state = async (id) => (await board('GET', '/messages/' + id + '?limit=50')).json

// -- some work: Ada completes one task, and one fails -------------------------------------------------------
const one = (await board('POST', '/tasks', { channel: 'eng', for: ADA, text: 'Ops check ' + run + ': claim this task and complete it with the result "done ' + run + '". Do nothing else.' })).json?.task?.id
// The second is Ada's, and the principal fails it (a seat has no tool to fail a task).
const two = (await board('POST', '/tasks', { channel: 'eng', for: ADA, text: 'Ops check ' + run + ', the second: leave this one; the principal will close it.' })).json?.task?.id
check(Boolean(await until(async () => (await state(one))?.message?.task?.state === 'completed')), 'Ada completed #' + one)
check((await board('POST', '/tasks/' + two + '/fail', { reason: 'failed on purpose ' + run })).status === 200, 'the principal failed #' + two + ", Ada's")
const settled = await until(async () => {
  const answer = (await api('/api/outcomes?seat=ada')).json
  const done = answer?.outcomes?.find((row) => row.task === String(one) && row.result === 'completed')
  return done && answer.outcomes.some((row) => row.task === String(two) && row.result === 'failed') ? done : null
}, 90_000)
check(Boolean(settled), 'their outcomes settled', settled)

// -- GET /api/ops -------------------------------------------------------------------------------------------
const ops = (await api('/api/ops?days=7')).json
const seatRuns = (await api('/api/seats/ada')).json?.runs ?? []
const adaRuns = ops?.runs?.filter((row) => row.seat === 'ada').reduce((sum, row) => sum + row.runs, 0)
check(ops?.days?.length === 7 && ops.seats.includes('ada') && ops.runs.length === 7 * ops.seats.length, 'seven days, every seat on each', { days: ops?.days, seats: ops?.seats })
check(adaRuns >= 2 && adaRuns >= seatRuns.filter((one) => Date.parse(one.ended) >= Date.parse(ops.since)).length, "Ada's runs by day add up to her Seat's", { adaRuns, seat: seatRuns.length })
const ada = ops?.completed?.find((row) => row.seat === 'ada')
check(ada && ada.tasks >= 1 && ada.perTask > 0 && Math.abs(ada.cost - (((await api('/api/outcomes?seat=ada')).json?.outcomes ?? []).filter((row) => row.kind === 'task' && row.result === 'completed').reduce((sum, row) => sum + (row.cost ?? 0), 0))) < 1e-9, "cost per completed task: Ada's, from her outcomes' runs", ada)
check(ops?.outcomes?.some((row) => row.seat === 'ada' && row.result === 'completed') && ops.outcomes.some((row) => row.seat === 'ada' && row.result === 'failed'), 'outcomes by day: completed and failed')
check(ops?.failures?.some((row) => row.kind === 'failed' && row.task === String(two)), 'failures: #' + two, ops?.failures?.slice(0, 3))
check((await api('/api/ops', { 'x-dev-token': 'not-a-token' })).status === 403, "someone who isn't the owner can't read Ops")
check((await api('/api/ops?days=0')).status === 400, 'days is 1 to 90')

// -- the page ------------------------------------------------------------------------------------------------
const { instance, page, errors } = await browser({ base: app, chrome: process.env.CHROME })
try {
  await page.goto(app + '/')
  await page.locator('[data-testid=sidebar] a', { hasText: 'Ops' }).click()
  await page.waitForSelector('[data-testid=ops-totals]', { timeout: 20_000 })
  await page.locator('button[data-span="7"]').click()
  await page.waitForFunction((runs) => document.querySelector('[data-testid=ops-totals]')?.getAttribute('data-runs') === String(runs), (await api('/api/ops?days=7')).json.totals.runs, { timeout: 20_000 }).catch(() => null)
  const totals = await page.locator('[data-testid=ops-totals]').getAttribute('data-runs')
  const bars = {}
  for (const id of ['ops-spend', 'ops-runs', 'ops-outcomes']) bars[id] = await page.locator('[data-testid=' + id + '] svg rect, [data-testid=' + id + '] svg path').count()
  const perTask = await page.locator('[data-testid=ops-completed] tr[data-seat=ada]').getAttribute('data-per-task').catch(() => null)
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true })
  const now = (await api('/api/ops?days=7')).json
  check(page.url().endsWith('/ops') && totals === String(now.totals.runs), 'Ops in the sidebar opens the page, its totals the API\'s', { url: page.url(), totals })
  check(Object.values(bars).every((n) => n > 0), 'each chart draws its marks', bars)
  check(Number(perTask) === now.completed.find((row) => row.seat === 'ada').perTask, "the cost per completed task row is Ada's", perTask)
  check(errors.length === 0, 'no page errors', errors)
} finally {
  await instance.close()
}

// -- the telemetry tool -----------------------------------------------------------------------------------------
const before = existsSync(basinLog) ? readFileSync(basinLog, 'utf8').split('\n').filter(Boolean).length : 0
const asked = (await board('POST', '/messages', { channel: 'dm/op', text: 'Ops check ' + run + ': use your telemetry_sql tool to count the runs each seat had (GROUP BY seat over telemetry.runs_v1), then reply in this thread with each seat and its runs. Nothing else.' })).json?.message
const reply = await until(async () => (await state(asked.id))?.replies?.find((one) => one.by?.actor === OP))
const queries = (existsSync(basinLog) ? readFileSync(basinLog, 'utf8').split('\n').filter(Boolean) : []).slice(before).map((line) => JSON.parse(line))
check(queries.length >= 1, 'the operator ran telemetry_sql: Basin SQL got ' + queries.length + ' quer' + (queries.length === 1 ? 'y' : 'ies'), queries.map((q) => q.body.query))
check(queries.every((q) => q.auth === 'Bearer stub-token' && /^(select|with)\b/i.test(q.body.query) && /LIMIT \d+$/.test(q.body.query) && /telemetry\.(runs|outcomes)_v1/.test(q.body.query) && !/\bthread\b/i.test(q.body.query)), "each checked: a SELECT on the two tables, bounded, with the app's token, no thread", queries.map((q) => q.body.query))
check(Boolean(reply) && /\b7\b/.test(reply.text), "its reply has the stand-in's numbers (ada: 7)", reply?.text)
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
