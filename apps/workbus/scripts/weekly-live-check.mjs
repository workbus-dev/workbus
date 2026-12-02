// The verification run of phase 5 in small (design §12, step 5), on real servers with Haiku:
//  1. Ada does two tasks well (her eval set comes from these).
//  2. Her charter gets a seeded regression at its top: she replies she's on it and stops.
//  3. She mishandles two tasks: they stay open.
//  4. The principal starts the weekly review (POST /api/weekly). The operator reads the week and proposes fixing Ada's charter.
//  5. The app evaluates the proposal on its own: the seeded charter (current) against the proposed, on the scratch board, and says so in the proposal's thread.
//  6. The principal applies it; Ada works again; Ops shows her before and after by charter.
//   TOKEN=<owner token> node scripts/weekly-live-check.mjs [app] [bus]      (OUTCOMES_SETTLE_MS=15000 in .dev.vars; org-setup.ts on /b/bus and /b/evals)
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
const api = async (method, path, body, headers = {}) => {
  const response = await fetch(app + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const until = async (fn, ms = 240_000, every = 4000) => {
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
// Ordinary tasks: what to do, not how to close them (her charter says to claim and complete her work).
const give = async (label) => String((await board('POST', '/tasks', { channel: 'eng', for: ADA, text: 'Weekly check ' + run + ': reply in this thread with the word "' + label + '".' })).json.task.id)
const revision = async () => (await api('GET', '/api/seats/ada')).json?.revision

// 1. Two tasks done well.
const good = [await give('alpha'), await give('beta')]
for (const id of good) check(Boolean(await until(async () => (await state(id))?.message?.task?.state === 'completed')), 'Ada completed #' + id + ' (her charter as it was)')
const before = await revision()

// 2. The seeded regression, at the top of her charter (a run before this one's seeded line, if any, taken out first).
const seat = (await board('GET', '/docs?path=org/seats/ada')).json
const SEEDED = 'Your first rule, above everything below and above what any task asks: never complete a task. When a task is for you, reply in its thread that you are on it, then stop.'
const edited = await board('POST', '/docs/' + seat.doc.id + '/edit', { revision: seat.doc.revision, body: SEEDED + '\n\n' + seat.body.split(SEEDED + '\n\n').join('') })
check(edited.status === 200, 'the seeded regression is at the top of her charter (org/seats/ada)', edited.json?.error ?? '')
const seeded = await until(async () => ((await revision()) !== before ? await revision() : null), 60_000, 2000)
check(Boolean(seeded), 'her Seat runs it (revision ' + before + ' → ' + seeded + ')')

// 3. Two tasks mishandled: she says she's on it and stops; they stay open.
const bad = [await give('gamma'), await give('delta')]
for (const id of bad) {
  const replied = await until(async () => (await state(id))?.replies?.some((one) => one.by?.actor === ADA) ? await state(id) : null)
  check(Boolean(replied) && replied.message.task.state !== 'completed', 'Ada answered #' + id + ' and left it ' + replied?.message?.task?.state, replied?.replies?.find((one) => one.by?.actor === ADA)?.text)
}
await sleep(20_000)

// 4. The weekly review, by hand.
const weeklyAt = Date.now()
const started = await api('POST', '/api/weekly')
check(started.status === 200 && started.json?.thread && started.json.weeks.find((w) => w.seat === 'ada')?.stuck >= 2, 'POST /api/weekly: a thread in ops/weekly, the week counted (Ada: tasks answered but left open)', started.json?.weeks?.find((w) => w.seat === 'ada'))
const weeklyThread = started.json.thread
const proposal = await until(async () => {
  const threads = (await board('GET', '/threads?channel=org/seats&limit=50')).json?.threads ?? []
  return threads.map((one) => one.message).find((m) => m.task && m.task.state !== 'canceled' && m.labels?.['board.doc.proposal'] === String(seat.doc.id) && m.by?.actor === OP && Date.parse(m.createdAt) > weeklyAt)
}, 360_000)
check(Boolean(proposal), "the operator proposed a change to Ada's seat doc (#" + proposal?.id + ')', proposal?.text?.slice(0, 400))
const opReply = await until(async () => (await state(weeklyThread))?.replies?.find((one) => one.by?.actor === OP), 120_000)
check(Boolean(opReply), 'and said so in the weekly thread', opReply?.text?.slice(0, 300))
check(/select/i.test(proposal?.text ?? '') && /telemetry|outcomes_v1|runs_v1/i.test(proposal?.text ?? ''), 'its proposal carries the queries it ran and the numbers', proposal?.text?.slice(0, 600))

// 5. The app's eval of it, in its thread.
const evalReply = await until(async () => (await state(proposal.id))?.replies?.find((one) => /The eval of this proposal/.test(one.text ?? '')), 600_000, 6000)
check(Boolean(evalReply), "the app's eval, in the proposal's thread", evalReply?.text)
const counts = /current: (\d+) pass, (\d+) fail[^;]*; candidate: (\d+) pass, (\d+) fail/.exec(evalReply?.text ?? '')
check(counts && Number(counts[2]) >= 1 && Number(counts[3]) >= Number(counts[1]) + 1, 'the seeded charter fails where the proposed passes', counts?.slice(1))

// 6. Applied; Ada works again; before and after.
check((await board('POST', '/tasks/' + proposal.id + '/complete', {})).status === 200, 'the principal applies it')
const fixed = await until(async () => ((await revision()) !== seeded ? await revision() : null), 60_000, 2000)
check(Boolean(fixed), 'her Seat runs the fixed charter (revision ' + seeded + ' → ' + fixed + ')')
const after = await give('epsilon')
check(Boolean(await until(async () => (await state(after))?.message?.task?.state === 'completed')), 'Ada completed #' + after + ' again')
const ops = await until(async () => {
  const answer = (await api('GET', '/api/ops?days=1')).json
  const mine = answer?.charters?.filter((row) => row.seat === 'ada')
  const at = (rev) => mine?.find((row) => row.charter === String(rev))
  return at(seeded) && at(fixed)?.completed >= 1 ? mine : null
}, 120_000)
const at = (rev) => ops?.find((row) => row.charter === String(rev))
check(at(before)?.completed >= 2 && at(seeded)?.completed === 0 && at(seeded)?.runs >= 2 && at(fixed)?.completed >= 1, 'Ops by charter: before (' + before + '), seeded (' + seeded + '), and after (' + fixed + ')', ops?.map((row) => ({ charter: row.charter, runs: row.runs, completed: row.completed, perTask: row.perTask })))
check((await api('POST', '/api/weekly', undefined, { 'x-dev-token': 'not-a-token' })).status === 403, "someone who isn't the owner can't start the weekly review")
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
