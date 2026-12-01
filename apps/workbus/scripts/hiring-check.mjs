// The hiring path, on the dev stack (design/workbus.md §5.7, §5.8, §8.6): only the operator hires,
// a hire's work goes where its seat can work, a withdrawn proposal is never the principal's decline,
// the operator tells the principal where they asked, and a seat given a task it can't see says so
// in its DM with the principal. Parts:
// - cantwork (no model): a seat provisioned with a ready task for it in a channel it can't read
//   (ops/plans, as the live #1880 was) posts once in its DM, mentioning the principal and naming
//   the task, and takes up no turn for it. The principal's inbox has it (a mention).
// - ended (Haiku, two of op's turns): a hire withdrawn by a seat (an event as the watchdog gets
//   it) and one the principal declines (for real). The waiting work is canceled with the right word;
//   op is told what happened and tells the principal where they asked: their request's thread when
//   it may post there (eng), else its DM with them (the request in dm/advisor), mentioning them.
//   Op's own withdrawal is not raised.
// - flow (Haiku): the user's own request to the advisor, then "propose a hire", then "hand it off":
//   one hire proposal, by op, its work in a channel the new seat can read and claim in; applied, the
//   new seat claims and does it.
//   TOKEN=<owner token> node scripts/hiring-check.mjs [app] [bus] [cantwork,ended,flow]
import { busClient, cleaner } from './check/cleanup.mjs'
import { canWork } from '../src/org/rules.ts'

const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832', only = 'cantwork'] = process.argv.slice(2)
const pick = new Set(only.split(','))
const auth = { authorization: 'Bearer ' + process.env.TOKEN }
const clean = cleaner({ owner: busClient(bus + '/b/bus', auth) }).guard()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const run = Math.random().toString(36).slice(2, 7)
const OP = 'worker:workbus-app+op'
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 600)))
}
async function board(method, path, body) {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const answer = await response.json()
  if (!response.ok) throw new Error(method + ' ' + path + ': ' + response.status + ' ' + JSON.stringify(answer))
  return method === 'POST' ? clean.note(path, answer, { request: path === '/messages' }) : answer
}
async function seat(body) {
  const response = await fetch(app + '/dev/seat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const answer = await response.json()
  if (!response.ok) throw new Error('dev/seat ' + body.call + ': ' + (answer?.error ?? response.status))
  return answer
}
async function until(fn, ms = 15000, every = 1000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const me = (await board('GET', '/me')).actor
const thread = async (id) => board('GET', '/messages/' + id + '?limit=200')
/** A seat doc from a template, as the owner writes one (no proposal): name, handle, {{name}}, {{key}}, and its hiring notes dropped. */
async function fromTemplate(role, key, name, change = (block) => block) {
  const { body } = await board('GET', '/docs?path=org/templates/' + role)
  const fence = /(\u0060\u0060\u0060json#seat@\d+\n)([\s\S]*?)(\n\u0060\u0060\u0060)/
  const block = change({ ...JSON.parse(fence.exec(body)[2]), name, handle: key })
  return body.replace(fence, (_all, open, _old, close) => open + JSON.stringify(block, null, 2) + close).replace(/^# .*$/m, '# ' + name).replace(/\{\{name\}\}/g, name).replace(/\{\{key\}\}/g, key).replace(/\n## Hiring from this template[\s\S]*$/, '\n')
}

/**
 * Tasks made by the app, for a seat, as a hire's work is (its waiting work is the app's to cancel, and
 * the app may make a task for a seat the board hasn't seen): a review task (Seat.review) of a task
 * the owner makes, by a Seat configured paused, so it never runs a turn.
 */
const makers = []
async function appTask(channel, forKey, labels) {
  const base = (await board('POST', '/tasks', { channel, text: 'check ' + run + ': the work, as a seat made it.', ...(labels ? { labels } : {}) })).task
  const maker = 'mk' + forKey
  makers.push(maker)
  await seat({ seat: maker, call: 'configure', args: [{ key: maker, name: 'Maker', handle: maker, avatar: null, role: 'engineer', team: null, model: 'anthropic/claude-haiku-5-5', tools: ['board'], can: {}, approve: {}, automatic: [], sessions: 1, budget: { month: null, alert: 0.8 }, state: 'paused', rules: {}, charter: '', teamDoc: null, structure: null, assigns: null, escalates: null, reviewers: [forKey], consults: [], consultedBy: [], revision: 1, configRevision: 1, doc: base.id, request: null }, 1] })
  const id = (await seat({ seat: maker, call: 'review', args: [base.id] })).reviews?.[0]
  clean.track(id)
  return id
}

if (pick.has('cantwork')) {
  // The rule itself: read and claim (label), from the seat's can.
  const writer = { 'docs/': ['read', 'post', 'react', 'label', 'edit'], 'eng/': ['read', 'post', 'react', 'label'], 'org/': ['read', 'post'], 'dm/w/': ['read', 'post', 'label'] }
  check(!canWork(writer, 'ops/plans') && !canWork(writer, 'org/seats') && canWork(writer, 'eng/queue') && canWork(writer, 'docs/notes'), "a writer can work in eng/queue and docs/, not ops/plans (no read) or org/ (no claim)")
  const key = 'cw' + run
  const actor = 'worker:workbus-app+' + key
  // The principal's request, in the advisor's DM, as the live one (#1867) was.
  const request = (await board('POST', '/messages', { channel: 'dm/advisor', text: 'check ' + run + ': plan a doc for a new writer.' })).message
  // The task for the seat-to-be, in ops/plans (as the advisor put it, live #1880), made before it exists, by the app.
  const task = await appTask('ops/plans', key, { 'org.request': request.id })
  const view = (await thread(task)).message
  check(view?.channel === 'ops/plans' && view.task.for === actor && view.task.state === 'ready', 'a ready task for the seat-to-be, in ops/plans', view && { id: view.id, for: view.task.for, state: view.task.state })
  // The seat: from the writer template, paused, so no turn of its own runs.
  const doc = (await board('POST', '/docs', { channel: 'org/seats', slug: key, body: await fromTemplate('writer', key, 'Wren', (block) => ({ ...block, state: 'paused' })) })).message
  const status = await until(async () => { const one = await seat({ seat: key, call: 'status' }); return one.runtime ? one : null }, 60000)
  check(Boolean(status), 'the seat is provisioned', status?.state)
  const said = await until(async () => (await board('GET', '/threads?channel=dm/' + key + '&limit=20')).threads.map((one) => one.message).find((message) => message.by.actor === actor && message.text.includes('#' + task)), 30000)
  check(Boolean(said) && said.text.includes('@[' + me + ']') && said.text.includes('ops/plans') && !/worker:workbus-app\+(?!cw)/.test(said.text), "it says so once in its DM with the principal, mentioning them and naming the task and its channel, no other seat", said?.text)
  check(said?.labels?.['org.request'] === request.id, "what it says carries the request", said?.labels)
  const wakes = (await seat({ seat: key, call: 'status' })).wakes ?? []
  check(!wakes.some((wake) => wake.id === 'adopt:' + task), 'and takes up no turn for a task it would meet as "message not found"', wakes.map((wake) => wake.id))
  // The inbox shows what's held for the principal: it's held for them, a decision.
  const held = (await board('GET', '/tasks?state=blocked&limit=100')).tasks.map((entry) => entry.message).find((message) => message.id === said?.id)
  check(held?.task.blocked?.kind === 'decision' && held.task.blocked.reason.includes('#' + task), "it's held for the principal (a decision), so their inbox shows it", held?.task.blocked)
  // Their answer ends it, and starts no turn: the task remade where the seat can work wakes it by itself.
  if (said) await board('POST', '/tasks/' + said.id + '/unblock', { decision: 'approved', note: 'I will have it made again in eng/queue.' })
  const ended = await until(async () => { const one = (await thread(said.id)).message.task; return one.state === 'completed' ? one : null }, 20000)
  const after = (await seat({ seat: key, call: 'status' })).wakes ?? []
  check(Boolean(ended && /^Noted by the principal: I will have it made again/.test(ended.result)) && after.length === wakes.length, "the principal's answer ends it, with their note, and wakes no turn", { result: ended?.result, wakes: after.map((wake) => wake.id) })
  // Gone again: the seat let go (its doc deleted).
  await board('POST', '/messages/' + doc.id + '/delete', {})
}

/** Op's wake for a raise, in a thread, once it's done. */
const notice = async (prefix, where) => until(async () => (await seat({ seat: 'op', call: 'status' })).wakes.find((wake) => wake.id.startsWith(prefix) && wake.thread === where && wake.state === 'done'), 150000, 3000)
/** What a seat's session read first in a thread: the turn its wake gave it (the transcript's first user message). */
async function firstTurn(key, where) {
  const controller = new AbortController()
  const response = await fetch(app + '/dev/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat: key, thread: where, call: 'watch' }), signal: controller.signal })
  const reader = response.body.getReader()
  let text = ''
  const decoder = new TextDecoder()
  for (const end = Date.now() + 5000; Date.now() < end; ) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
    const line = text.split('\n').find((one) => one.includes('"role":"user"'))
    if (line) {
      controller.abort()
      return JSON.parse(line).message.text
    }
  }
  controller.abort()
  return null
}
/** A hire proposal the owner makes (as op would), labeled with its request, and a task waiting on it. */
async function proposal(request, key) {
  const made = await board('POST', '/docs', { channel: 'org/seats', slug: key, body: await fromTemplate('writer', key, 'Wren'), propose: true, note: 'check ' + run })
  const id = made.proposal.id
  await board('POST', '/messages/' + id + '/labels', { set: { 'org.request': request } })
  // Its work, as op's would be: the app's, for the new seat, waiting on the proposal.
  const waiting = await appTask('eng/queue', key)
  await board('POST', '/tasks/' + waiting + '/needs', { needs: [id] })
  return { id, waiting, view: (await thread(id)).message }
}

if (pick.has('ended')) {
  // Withdrawn by a seat (the advisor's, as live #1871): the event as the watchdog's wake delivers it.
  const asked = (await board('POST', '/messages', { channel: 'dm/advisor', text: 'check ' + run + ': we need a writer for a short doc.' })).message
  const one = await proposal(asked.id, 'wd' + run)
  const reason = "Withdrawn by @advisor, its proposer: its work couldn't be made (forbidden: this token can't post in eng/queue)."
  const withdrawn = { cursor: 'check-withdrawn-' + run, type: 'task.canceled', createdAt: new Date().toISOString(), actor: 'worker:workbus-app+advisor', payload: { id: one.id, reason }, message: { ...one.view, task: { ...one.view.task, state: 'canceled', reason } } }
  const raised = await seat({ call: 'watch.event', args: [withdrawn] })
  check(raised.raised === true, 'a hire withdrawn by a seat is raised to op', raised)
  const work = (await thread(one.waiting)).message.task
  check(work.state === 'canceled' && /was withdrawn\.$/.test(work.reason ?? ''), 'its waiting work is canceled, "withdrawn", not "declined"', work)
  const heard = await notice('notice:withdrawn:check-withdrawn-' + run, one.id)
  check(Boolean(heard), "op hears it in the proposal's thread: it can't post in dm/advisor, where the principal asked", heard)
  const turn = heard ? await firstTurn('op', one.id) : null
  check(Boolean(turn && /was withdrawn by @advisor, its proposer: the principal did not decline it/.test(turn) && turn.includes("post once in your DM with them, dm/op (board_post), mentioning them (@[" + me + '])') && !turn.includes('Decide what it needs')), 'its notice says what happened and where to tell the principal, in place of the plain "decide"', turn)
  const posted = await until(async () => (await board('GET', '/threads?channel=dm/op&limit=20')).threads.map((entry) => entry.message).find((message) => message.by.actor === OP && Date.parse(message.createdAt) >= Date.parse(withdrawn.createdAt)), 60000, 3000)
  check(Boolean(posted && posted.text.includes('@[' + me + ']') && !posted.text.includes('@[worker:workbus-app]')), 'op tells the principal in its DM with them, dm/op, mentioning them (never the app)', posted?.text)
  check(Boolean(posted && /withdrawn/i.test(posted.text) && !/\b(you|was|were|has been) declined/i.test(posted.text)), 'and says it was withdrawn, not that the principal declined it', posted?.text)
  const inProposal = (await thread(one.id)).replies.filter((message) => message.by.actor === OP)
  check(inProposal.length === 0, "and posts nothing in the proposal's thread", inProposal.map((message) => message.text))
  if (posted) clean.track(posted.id)

  // Op's own withdrawal (hire_propose's answer told it): kept, not raised.
  const two = await proposal(asked.id, 'ow' + run)
  const own = { cursor: 'check-own-' + run, type: 'task.canceled', createdAt: new Date().toISOString(), actor: OP, payload: { id: two.id, reason: 'Withdrawn by @op, its proposer: x' }, message: { ...two.view, task: { ...two.view.task, state: 'canceled' } } }
  check((await seat({ call: 'watch.event', args: [own] })).raised === false, "op's own withdrawal isn't raised to it")

  // Declined by the principal, for real, from a request where op may post (eng, which wakes no one): op answers in that thread.
  const direct = (await board('POST', '/messages', { channel: 'eng', text: 'check ' + run + ': we need a writer for a short doc.' })).message
  const three = await proposal(direct.id, 'dc' + run)
  const declinedAt = Date.now()
  await board('POST', '/tasks/' + three.id + '/cancel', { reason: 'Not now.' })
  const stopped = await until(async () => { const one = (await thread(three.waiting)).message.task; return one.state === 'canceled' ? one : null }, 30000)
  check(Boolean(stopped && /was declined\.$/.test(stopped.reason)), 'declined by the principal: its waiting work is canceled, "declined"', stopped)
  const told = await notice('notice:declined:', direct.id)
  check(Boolean(told), "op hears it in the principal's request's thread, which it may post in (eng)", told)
  const reply = await until(async () => (await thread(direct.id)).replies.find((message) => message.by.actor === OP && Date.parse(message.createdAt) >= declinedAt), 60000, 3000)
  check(Boolean(reply && reply.text.includes('@[' + me + ']') && /declin/i.test(reply.text)), 'op tells the principal there, mentioning them, that they declined it, and asks how to proceed', reply?.text)
}

if (pick.has('flow')) {
  const since = new Date().toISOString()
  const proposals = async () => (await board('GET', '/tasks?channel=org/seats&state=all&limit=100')).tasks.map((entry) => entry.message).filter((message) => (message.labels['board.doc.proposal'] ?? '').startsWith('new:org/seats/') && message.createdAt >= since)
  const replyBy = async (id, actor, after) => until(async () => (await thread(id)).replies.find((message) => message.by.actor === actor && message.createdAt > after), 240000, 3000)
  const ADVISOR = 'worker:workbus-app+advisor'
  const asked = (await board('POST', '/messages', { channel: 'dm/advisor', text: "Plan a short doc comparing three npm date libraries' weekly downloads. It needs a new writer with a $0.05/month test budget." })).message
  const first = await replyBy(asked.id, ADVISOR, asked.createdAt)
  console.log('     advisor: ' + first?.text.replace(/\n/g, ' ').slice(0, 300))
  const second = (await board('POST', '/messages', { re: asked.id, text: 'propose a hire' })).message
  const answered = await replyBy(asked.id, ADVISOR, second.createdAt)
  console.log('     advisor: ' + answered?.text.replace(/\n/g, ' ').slice(0, 300))
  check((await proposals()).length === 0, 'after "propose a hire", no hire is proposed yet, and none by the advisor', (await proposals()).map((message) => message.by.actor))
  const third = (await board('POST', '/messages', { re: asked.id, text: 'hand it off' })).message
  const hire = await until(async () => (await proposals())[0] ?? null, 300000, 3000)
  await sleep(20000)
  const all = await proposals()
  check(all.length === 1 && hire?.by.actor === OP, 'exactly one hire proposal, by op', all.map((message) => ({ id: message.id, by: message.by.actor, path: message.labels['board.doc.proposal'] })))
  const key = hire?.labels['board.doc.proposal'].slice('new:org/seats/'.length)
  const actor = 'worker:workbus-app+' + key
  const block = hire ? JSON.parse(/\u0060\u0060\u0060json#seat@\d+\n([\s\S]*?)\n\u0060\u0060\u0060/.exec(hire.text)[1]) : null
  check(block?.role === 'writer' && block?.budget?.month === 0.05, "from the writer template, with the principal's $0.05 a month", block && { role: block.role, budget: block.budget })
  const waiting = hire ? (await board('GET', '/tasks?needs=' + hire.id + '&state=open&limit=50')).tasks.map((entry) => entry.message) : []
  check(waiting.length > 0 && waiting.every((message) => message.task.for === actor && canWork(block.can, message.channel)), 'its work waits on it, for the new seat, in a channel the new seat can read and claim in', waiting.map((message) => ({ id: message.id, channel: message.channel, for: message.task.for })))
  console.log('     ' + third.id + ' handed off; proposal #' + hire?.id + ' ' + key + '; work ' + waiting.map((message) => '#' + message.id + ' in ' + message.channel).join(', '))
  if (hire) {
    await board('POST', '/tasks/' + hire.id + '/complete', {})
    const claimed = await until(async () => { const views = await Promise.all(waiting.map(async (message) => (await thread(message.id)).message)); return views.some((view) => view.task.claim?.actor === actor || view.task.state === 'completed') ? views : null }, 300000, 3000)
    check(Boolean(claimed), 'applied, the new seat claims its work', claimed?.map((view) => ({ id: view.id, state: view.task.state, claim: view.task.claim?.actor })))
    const done = await until(async () => { const views = await Promise.all(waiting.map(async (message) => (await thread(message.id)).message)); return views.every((view) => view.task.state === 'completed') ? views : null }, 420000, 5000)
    check(Boolean(done), 'and does it', (done ?? claimed)?.map((view) => ({ id: view.id, state: view.task.state, result: view.task.result })))
    const docs = (await board('GET', '/threads?channel=docs/&limit=50').catch(() => ({ threads: [] }))).threads.map((one) => one.message).filter((message) => message.doc && message.by.actor === actor)
    console.log('     its docs: ' + docs.map((message) => message.doc.path).join(', '))
    const status = await seat({ seat: key, call: 'status' })
    console.log('     ' + key + ': ' + status.state + ', spend $' + (status.spend?.cost ?? 0).toFixed(4) + ' of $' + status.spend?.budget + '; runs ' + (status.runs ?? []).length)
  }
}

// The makers retired: their Seats let go, with nothing of theirs left running.
for (const maker of makers) await seat({ seat: maker, call: 'configure', args: [null, 2] }).catch(() => undefined)
await clean.finish()
if (failures) {
  console.log(failures + ' failed')
  process.exit(1)
}
console.log('all passed')
