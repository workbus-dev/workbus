// Outcomes from a seat's DM (fix/dm-outcomes), on real servers with Haiku: a task the principal gives
// Ada in dm/ada that she completes, and the principal's +1 on her reply there, make outcomes, read
// from her DM as Ada (the Watch's tail can't see dm/<seat>). A Watch that saw none of it backfills
// the same from the start of the log. GET /api/outcomes shows the reads' state as dms.
//   TOKEN=<owner token> node scripts/dm-outcome-live-check.mjs [app] [bus]   (OUTCOMES_SETTLE_MS=15000 in .dev.vars)
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token')
const run = Date.now().toString(36).slice(-6)
const started = new Date().toISOString()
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
const ADA = 'worker:workbus-app+ada'
// More than a page of the log (200 rows) of other channels before the DM's events, as on workbus.dev (#74).
for (let i = 0; i < 210; i++) await board('POST', '/messages', { channel: 'eng', text: 'noise ' + run + ' ' + i })
const task = (await board('POST', '/tasks', { channel: 'dm/ada', for: ADA, text: 'DM outcome check ' + run + ': claim this task, reply "on it" in this thread, then complete it with the result "dm done". Nothing else.' })).json.task
check(Boolean(await until(async () => (await board('GET', '/messages/' + task.id)).json?.message?.task?.state === 'completed')), 'Ada completed #' + task.id + ' in dm/ada')
const reply = (await board('GET', '/messages/' + task.id + '?limit=20')).json?.replies?.find((one) => one.by?.actor === ADA)
check(Boolean(reply) && (await board('POST', '/messages/' + reply.id + '/reactions', { emoji: '+1' })).status === 200, 'the principal +1d her reply there (#' + reply?.id + ')')
const read = async () => api('/api/outcomes?since=' + encodeURIComponent(started))
const found = await until(async () => {
  const answer = await read()
  const done = answer?.outcomes?.find((one) => one.task === String(task.id) && one.result === 'completed')
  const liked = answer?.outcomes?.find((one) => one.kind === 'reaction' && one.task === String(reply?.id))
  return done && liked ? { answer, done, liked } : null
}, 300_000)
check(found?.done?.seat === 'ada' && found.done.channel === 'dm/ada' && found.done.cost > 0 && found.done.msToDone > 0, "her DM task's completion is an outcome: Ada's, in dm/ada, with its runs' cost and time to done", found?.done)
check(found?.liked?.seat === 'ada' && found.liked.emoji === '+1' && found.liked.channel === 'dm/ada', "the principal's +1 in her DM is one too", found?.liked)
check(found?.answer?.dms?.done === true && found.answer.dms.seats.includes('ada') && found.answer.dms.error === null, 'GET /api/outcomes shows the DM reads: done, every seat, no error', found?.answer?.dms)
// A Watch that saw none of it: the backfill from the start of the log.
const other = 'dm-backfill-' + run
const watch = (call, ...args) => fetch(app + '/dev/seat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat: other, call, args }) }).then((r) => r.json())
await watch('watch.readOutcomes', { since: Date.parse(started) })
const filled = await until(async () => {
  const answer = await watch('watch.readOutcomes', { since: Date.parse(started) })
  return answer?.dms?.done && answer.outcomes.some((one) => one.id === found?.done?.id) && answer.outcomes.some((one) => one.id === found?.liked?.id) ? answer : null
}, 180_000)
check(Boolean(filled), 'a fresh Watch backfills both from the start of the log (the same ids)', filled?.dms)
const again = await watch('watch.seatDms', 'ada')
check(again?.kept === 0 && again.error === null, 'read again: nothing new', again)
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
