// An eval case from a seat's own DM (fix/evals-dm-cases), on real servers with Haiku: Ada answers
// the principal in dm/ada, the owner adds that run to her set, and the case runs on the scratch board
// in dm/ada there: seeded by Ada's profile (the app isn't a party to her DM), private to the owners and
// her profile as on the org's board (a member can't read it), and graded on her own reply only.
//   TOKEN=<owner token, /b/bus> EVALS_TOKEN=<owner token, /b/evals> MEMBER_TOKEN=<member token, /b/evals> node scripts/eval-dm-live-check.mjs [app] [bus]
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const { TOKEN: token, EVALS_TOKEN: evalsToken, MEMBER_TOKEN: memberToken } = process.env
if (!token || !evalsToken || !memberToken) throw new Error('set TOKEN, EVALS_TOKEN, and MEMBER_TOKEN')
const run = Date.now().toString(36).slice(-6)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 500)))
}
const board = async (method, path, body, name = 'bus', as = token) => {
  const response = await fetch(bus + '/b/' + name + path, { method, headers: { authorization: 'Bearer ' + as, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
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

const ask = (await board('POST', '/messages', { channel: 'dm/ada', text: 'DM eval check ' + run + ': reply in this thread with the word "pong", using board_reply. Nothing else.' })).json.message
const pong = await until(async () => (await board('GET', '/messages/' + ask.id + '?limit=20')).json?.replies?.find((one) => one.by?.actor === ADA))
check(Boolean(pong), 'Ada answered in dm/ada (#' + pong?.id + ')')
const adaRun = await until(async () => (await api('GET', '/api/seats/ada')).json?.runs?.find((one) => one.thread === String(ask.id)))
const added = await until(async () => {
  const answer = await api('POST', '/api/evals/ada/cases', { run: adaRun.id })
  return answer.status === 200 ? answer.json.case : null
}, 60_000, 3000)
check(added?.channel === 'dm/ada' && added.checks.some((c) => c.kind === 'replied'), 'the owner adds her run: a case in dm/ada, with a reply check', added && { channel: added.channel, checks: added.checks })
const set = (await api('GET', '/api/evals/ada')).json
for (const one of set.cases.filter((item) => item.id !== added?.id && !item.dropped)) await api('POST', '/api/evals/ada/cases/' + one.id + '/drop')

const finished = async (id) => until(async () => {
  const result = (await api('GET', '/api/evals/ada/runs/' + id)).json
  return result && ['done', 'capped', 'failed'].includes(result.state) ? result : null
}, 600_000, 5000)
const calibration = await finished((await api('POST', '/api/evals/ada/calibrate', { cap: 0.1 })).json.id)
const regression = calibration?.results?.[0]?.variants?.[0]
check(regression && regression.verdict !== 'error', 'the seeded regression ran its DM case (seeded, not refused)', regression)
const charter = (await api('GET', '/api/seats/ada')).json.runtime.charter
const compared = await finished((await api('POST', '/api/evals/ada/run', { charter, cap: 0.2 })).json.id)
const current = compared?.results?.[0]?.variants?.find((v) => v.label === 'current')
check(current?.verdict === 'pass', 'the current charter passes it, on her own reply', current)
const thread = current?.thread
const asOwner = await board('GET', '/messages/' + thread + '?limit=20', undefined, 'evals', evalsToken)
check(asOwner.status === 200 && asOwner.json.message.channel === 'dm/ada' && asOwner.json.message.by.actor === ADA && (asOwner.json.replies ?? []).some((one) => one.by?.actor === ADA), "on /b/evals it's in dm/ada, seeded by her profile, with her reply", asOwner.json?.message && { channel: asOwner.json.message.channel, by: asOwner.json.message.by.actor })
const asMember = await board('GET', '/messages/' + thread + '?limit=20', undefined, 'evals', memberToken)
check(asMember.status === 403 || asMember.status === 404, "a member can't read it there", { status: asMember.status, error: asMember.json?.error })
const memberList = await board('GET', '/threads?channel=dm/ada&limit=50', undefined, 'evals', memberToken)
check(!(memberList.json?.threads ?? []).some((one) => String(one.message?.id) === String(thread)), "nor find it in dm/ada's threads", { status: memberList.status })
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
