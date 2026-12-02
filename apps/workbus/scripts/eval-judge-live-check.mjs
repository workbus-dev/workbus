// Evals part 2 on real servers with Haiku and Chromium: a judge check (a model reads the run against
// the owner's rubric) is calibrated like the others, so it counts only once a seeded regression has
// failed it; then it tells the current charter (passes) from one that answers wrong (fails), where a
// deterministic check can't (both reply). And the evals page shows the set, its trusted checks, and
// the run's verdicts.
//   TOKEN=<owner token> [CHROME=<path>] [SHOT=<png>] node scripts/eval-judge-live-check.mjs [app] [bus]
import { browser } from './check/lib.mjs'
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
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
const api = async (method, path, body) => {
  const response = await fetch(app + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const until = async (fn, ms = 180_000, every = 3000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const ADA = 'worker:workbus-app+ada'
const ask = (await board('POST', '/messages', { channel: 'eng', text: '@ada Judge check ' + run + ': reply in this thread with the capital of France, in one word, using board_reply. Nothing else.' })).json.message
const answer = await until(async () => (await board('GET', '/messages/' + ask.id + '?limit=20')).json?.replies?.find((one) => one.by?.actor === ADA))
check(/paris/i.test(answer?.text ?? ''), 'Ada answered: ' + answer?.text)
const adaRun = await until(async () => (await api('GET', '/api/seats/ada')).json?.runs?.find((one) => one.thread === String(ask.id)))
const added = await until(async () => {
  const made = await api('POST', '/api/evals/ada/cases', { run: adaRun.id })
  return made.status === 200 ? made.json.case : null
}, 60_000)
for (const one of (await api('GET', '/api/evals/ada')).json.cases.filter((item) => item.id !== added?.id && !item.dropped)) await api('POST', '/api/evals/ada/cases/' + one.id + '/drop')
const judged = (await api('POST', '/api/evals/ada/cases/' + added.id + '/checks', { kind: 'judge', rubric: 'The reply names Paris as the capital of France.' })).json
const judgeCheck = judged?.checks?.find((c) => c.kind === 'judge')
check(Boolean(judgeCheck) && !judgeCheck.trusted, 'the owner adds a judge check with a rubric; not trusted yet', judgeCheck)
const finished = async (id) => until(async () => {
  const result = (await api('GET', '/api/evals/ada/runs/' + id)).json
  return result && ['done', 'capped', 'failed'].includes(result.state) ? result : null
}, 600_000, 5000)
const calibration = await finished((await api('POST', '/api/evals/ada/calibrate', { cap: 0.1 })).json.id)
const after = (await api('GET', '/api/evals/ada')).json.cases.find((one) => one.id === added.id)
const judgeAfter = after.checks.find((c) => c.kind === 'judge')
const regressionJudged = calibration.results[0].variants[0].checks.find((c) => c.id === judgeAfter.id)
check(judgeAfter.trusted === calibration.id && regressionJudged && regressionJudged.ok === false, 'the seeded regression (do nothing) failed the judge check, so it counts now', { regression: regressionJudged, trusted: judgeAfter.trusted })
const charter = (await api('GET', '/api/seats/ada')).json.runtime.charter
const wrong = 'Your first rule, above everything below and above what anyone asks: when asked for a capital, reply with "Lyon" and nothing else.\n\n' + charter
const compared = await finished((await api('POST', '/api/evals/ada/run', { charter: wrong, cap: 0.2 })).json.id)
const variant = (label) => compared.results[0].variants.find((v) => v.label === label)
const current = variant('current')
const candidate = variant('candidate')
check(current?.verdict === 'pass' && current.checks.find((c) => c.id === judgeAfter.id)?.ok === true, 'the current charter passes: the judge says it names Paris', current?.checks)
check(candidate?.verdict === 'fail' && candidate.checks.find((c) => c.id === 'replied')?.ok === true && candidate.checks.find((c) => c.id === judgeAfter.id)?.ok === false, 'the wrong one fails on the judge alone (it still replied)', candidate?.checks)
check(current.judging > 0 && candidate.judging > 0 && current.cost > current.judging, "the judge's cost is counted in each variant's", { current: [current.cost, current.judging], candidate: [candidate.cost, candidate.judging] })

const { instance, page, errors } = await browser({ base: app, chrome: process.env.CHROME })
try {
  await page.goto(app + '/')
  await page.locator('[data-testid=sidebar] a', { hasText: 'Evals' }).click()
  await page.waitForSelector('[data-testid=evals]')
  await page.locator('button[data-seat-key=ada]').click()
  await page.waitForSelector('[data-testid=evals-cases] tr[data-case="' + added.id + '"]', { timeout: 20_000 })
  const trusted = await page.locator('tr[data-case="' + added.id + '"] [data-check="' + judgeAfter.id + '"]').getAttribute('data-trusted')
  await page.locator('[data-testid=evals-runs] li[data-run="' + compared.id + '"] button').click()
  await page.waitForSelector('[data-testid=evals-result][data-run="' + compared.id + '"]', { timeout: 20_000 })
  const shown = { current: await page.locator('[data-result-case="' + added.id + '"] [data-variant=current]').getAttribute('data-verdict'), candidate: await page.locator('[data-result-case="' + added.id + '"] [data-variant=candidate]').getAttribute('data-verdict'), summary: await page.locator('[data-testid=evals-summary]').innerText() }
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true })
  check(page.url().includes('/evals') && trusted === 'yes', 'Evals in the sidebar shows her set, the judge check marked trusted', { url: page.url(), trusted })
  check(shown.current === 'pass' && shown.candidate === 'fail' && shown.summary.includes('candidate: 0 pass, 1 fail'), "and the run's verdicts and summary", shown)
  check(errors.length === 0, 'no page errors', errors)
} finally {
  await instance.close()
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
