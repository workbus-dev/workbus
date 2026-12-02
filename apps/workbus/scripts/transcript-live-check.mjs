// Session transcripts on real servers (vite dev and the bus's wrangler dev), with Haiku: the principal
// asks Ada in her DM, she answers with a tool call (board_reply), and her run's transcript, read
// through GET /api/runs/<id> (the owner's alone), shows the prompt, the wake-up, the call with its
// arguments, its answer, and the end, in order, each once. K2 has no local emulation, so in vite dev
// the transcripts store stands in for the stream and its subscription (produce, consume, ack).
//   TOKEN=<owner token> [CHROME=<path>] [SHOT=<png>] node scripts/transcript-live-check.mjs http://localhost:8831 http://127.0.0.1:8832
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

const asked = (await board('POST', '/messages', { channel: 'dm/ada', text: 'Transcript check ' + run + ': reply in this thread with just the number 6 times 7, using board_reply. Nothing else.' })).json?.message
check(Boolean(asked?.id), 'the principal asks Ada in dm/ada (#' + asked?.id + ')')
const reply = await until(async () => (await board('GET', '/messages/' + asked.id + '?limit=20')).json?.replies?.find((one) => one.by?.actor === ADA))
check(Boolean(reply) && /42/.test(reply.text), 'Ada replies in the thread', reply?.text)
const seatRun = await until(async () => (await api('/api/seats/ada')).json?.runs?.find((one) => one.thread === asked.id))
check(Boolean(seatRun), 'her run in #' + asked.id + ' is recorded: ' + seatRun?.id)

const read = await until(async () => {
  const answer = await api('/api/runs/' + encodeURIComponent(seatRun.id))
  return answer.json?.records?.some((one) => one.kind === 'end') ? answer : null
}, 60_000, 2000)
const records = read?.json?.records ?? []
check(read?.status === 200 && read.json.run?.id === seatRun.id, 'GET /api/runs/<id>: the run record, from her Seat', read?.json?.run?.id)
const kinds = records.map((one) => one.kind)
const call = records.find((one) => one.kind === 'tool_call' && one.tool?.name === 'board_reply')
const answer = records.find((one) => one.kind === 'tool_result' && one.tool?.call === call?.tool?.call)
const wake = records.find((one) => one.kind === 'user')
check(wake && wake.text.includes('Transcript check ' + run), 'the wake-up: what woke her, with the principal\'s ask', wake?.text?.slice(0, 200))
check(Boolean(call) && /42/.test(call.text) && JSON.parse(call.text), 'the call: board_reply, with its arguments', call?.text)
check(Boolean(answer) && answer.tool.ok === true && answer.text.length > 0, 'its answer', answer?.text?.slice(0, 200))
check(kinds.at(-1) === 'end' && records.at(-1).end.status === 'done' && records.at(-1).end.cost > 0, 'the end: done, with its cost', records.at(-1)?.end)
const seqs = records.map((one) => one.seq)
check(seqs.every((seq, i) => i === 0 || seq > seqs[i - 1]) && new Set(seqs).size === seqs.length, 'in order, each once', seqs)
check(records.every((one) => one.run === seatRun.id && one.session === 'ada:' + asked.id), "each the run's, in the session ada:" + asked.id)
check(kinds.indexOf('user') < kinds.indexOf('tool_call') && kinds.indexOf('tool_call') < kinds.indexOf('tool_result'), 'the wake-up, then the call, then its answer', kinds)
const prompt = (await api('/api/sessions/' + encodeURIComponent('ada:' + asked.id) + '/replay')).json
check(prompt?.records?.[0]?.kind === 'prompt' && prompt.records[0].text.includes('@ada') && prompt.records.length >= records.length, "the session's replay starts with its system prompt, then the run", prompt?.records?.map((one) => one.kind))

// Asked again in the same thread: the session's next run, numbered on, the prompt not again.
await board('POST', '/messages', { re: asked.id, text: 'Thanks. Now reply with 6 times 8, the same way (' + run + ').' })
const second = await until(async () => (await api('/api/seats/ada')).json?.runs?.find((one) => one.thread === asked.id && one.id !== seatRun.id))
const again = second ? await until(async () => {
  const answer = (await api('/api/sessions/' + encodeURIComponent('ada:' + asked.id) + '/replay')).json
  return answer?.records?.some((one) => one.run === second.id && one.kind === 'end') ? answer : null
}, 60_000, 2000) : null
const theirs = again?.records?.filter((one) => one.run === second?.id) ?? []
check(theirs.length > 0 && theirs[0].seq > records.at(-1).seq && !theirs.some((one) => one.kind === 'prompt' || one.text.includes('Transcript check ' + run + ': reply')), 'the second run in the thread: numbered on, without the prompt or the first wake-up again', theirs.map((one) => one.seq + ' ' + one.kind))

// The owner's alone.
check((await api('/api/runs/' + encodeURIComponent(seatRun.id), { 'x-dev-token': 'not-a-token' })).status === 403, "someone who isn't the owner can't read a run's transcript")
check((await api('/api/sessions/' + encodeURIComponent('ada:' + asked.id) + '/replay', { 'x-dev-token': 'not-a-token' })).status === 403, "nor a session's")
check((await api('/api/runs/nonsense')).status === 400, 'a run is <seat>:<operation>')
// In the browser: a run on Ada's page opens its transcript.
const { instance, page, errors } = await browser({ base: app, chrome: process.env.CHROME })
try {
  await page.goto(app + '/seats/ada')
  await page.locator('tr[data-run="' + seatRun.id + '"] [data-testid=run-transcript]').click()
  await page.waitForSelector('[data-testid=transcript] li[data-kind=end]', { timeout: 20_000 }).catch(() => null)
  const shown = await page.locator('[data-testid=transcript] li').evaluateAll((items) => items.map((item) => item.getAttribute('data-kind')))
  const text = await page.locator('[data-testid=transcript]').innerText().catch(() => '')
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true })
  check(page.url().endsWith('/runs/' + encodeURIComponent(seatRun.id)) && shown.includes('tool_call') && shown.at(-1) === 'end' && text.includes('board_reply') && text.includes('Transcript check ' + run), "a run on Ada's page opens its transcript: the wake-up, the call, the end", { url: page.url(), shown, errors })
} finally {
  await instance.close()
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
