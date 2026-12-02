// The code tier on real servers (design/workbus.md §5.4), against vite dev and the bus's wrangler dev.
// Without a model, through the app's /dev/code door (the code tool's run, as a session runs it): a
// script reads and posts as its seat; it can't reach the network, can't read past its seat's narrowing
// (another seat's DM, ops/ for a seat without it), can't write as anyone else, and is stopped at its
// time limit, its board refusing it from then on (a busy loop, by the CPU limit: "spin"). With Haiku ("model"): a seat
// with code reads a channel and posts a summary as itself in one script, the run's tools carrying
// code; and a seat whose doc puts code behind an approval is held until the principal answers.
//   pnpm dev:bus & pnpm dev   (the bus set up: node scripts/org-setup.ts <board url> <owner token>)
//   TOKEN=<owner token> node scripts/code-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [model]
import { busClient, cleaner } from './check/cleanup.mjs'
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832', extra = ''] = process.argv.slice(2)
const token = process.env.TOKEN
if (!token) throw new Error('set TOKEN: an owner token for the bus')
const run = Date.now().toString(36)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}
const clean = cleaner({ owner: busClient(bus + '/b/bus', { authorization: 'Bearer ' + token }) }).guard()
clean.marker(run)
async function board(path, body) {
  const response = await fetch(bus + '/b/bus' + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const answer = await response.json()
  return body ? clean.note(path, answer) : answer
}
async function code(seat, script, timeoutMs, lingerMs, request) {
  const response = await fetch(app + '/dev/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat, code: script, ...(timeoutMs ? { timeoutMs } : {}), ...(lingerMs ? { lingerMs } : {}), ...(request ? { request } : {}) }) })
  return response.json()
}
async function session(seat, thread, call, ...args) {
  const response = await fetch(app + '/dev/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat, thread, call, args }) })
  const body = await response.json()
  if (!response.ok) throw new Error(call + ': ' + (body?.error ?? response.status))
  return body
}

// Ada as her seat doc narrows her: eng/ and her own DM. Not ops/, not another seat's DM.
const can = { 'eng/': ['read', 'post', 'react', 'label', 'edit'], 'dm/ada/': ['read', 'post', 'react', 'label', 'edit'] }
const ada = { key: 'ada', name: 'Ada', handle: 'ada', can }
const channel = 'eng/code-' + run
const seeded = []
for (const text of ['The deploy moved to Thursday ' + run + '.', 'Thursday works for QA ' + run + '.', 'Docs need the new flag ' + run + '.']) seeded.push((await board('/messages', { channel, text })).message.id)
const inOps = (await board('/messages', { channel: 'ops/code-' + run, text: 'Not for Ada ' + run + '.' })).message.id
const inOpDm = (await board('/messages', { channel: 'dm/op', text: 'For op alone ' + run + '.' })).message.id

// -- a script, as its seat ------------------------------------------------------------------------------
const summary = await code(ada, 'async () => { const { messages } = await board.messages(' + JSON.stringify(channel) + ', { limit: 10 }); console.log("read", messages.length); const { message } = await board.post(' + JSON.stringify(channel) + ', "Summary: " + messages.length + " messages (' + run + ')"); return { read: messages.length, id: message.id, actor: message.by.actor } }')
check(summary.result?.read === 3 && summary.result.actor === 'worker:workbus-app+ada' && summary.logs?.[0] === 'read 3', 'a script reads a channel and posts a summary, as its seat', summary)
const onBus = summary.result?.id ? await board('/messages/' + summary.result.id) : null
check(onBus?.message?.by?.actor === 'worker:workbus-app+ada' && onBus.message.by.profile === 'ada', 'the bus has it as worker:workbus-app+ada', onBus?.message?.by)

// -- the request its writes carry (org.request), as the board tools' do ------------------------------------
const asked = seeded[0]
const stampCan = { ...can, 'org/': ['read', 'post'] }
const stampedRun = await code({ ...ada, can: stampCan }, 'async () => { const a = await board.post(' + JSON.stringify(channel) + ', { text: "for the request ' + run + '", labels: { "org.request": "forged" } }); const b = await board.reply(a.message.id, "a reply ' + run + '"); const t = await board.tasks.create({ channel: ' + JSON.stringify(channel) + ', text: "a task ' + run + '" }); const o = await board.post("org", "in org, where Ada may post but not label ' + run + '"); return [a.message.id, b.message.id, t.task.id, o.message.id] }', undefined, undefined, asked)
const stampedIds = stampedRun.result ?? []
const labels = await Promise.all(stampedIds.map(async (id) => (await board('/messages/' + id)).message?.labels?.['org.request'] ?? (await board('/messages/' + id)).replies?.find((one) => one.id === id)?.labels?.['org.request']))
check(stampedIds.length === 4 && labels.every((label) => label === asked), "a script's post, reply, task, and a post where it may not label all carry the request (" + asked + '), never the one it names', { labels, error: stampedRun.error })

// -- what it can't do -----------------------------------------------------------------------------------
const net = await code(ada, 'async () => { const r = await fetch("https://example.com/"); return r.status }')
check(typeof net.error === 'string' && net.result === undefined, 'a script has no network: fetch fails', net.error)
const ops = await code(ada, 'async () => (await board.read(' + JSON.stringify(inOps) + ')).message.text')
check(/not found|forbidden/i.test(ops.error ?? ''), 'it can’t read ops/, which its seat doesn’t have', ops.error ?? ops.result)
const opsPost = await code(ada, 'async () => board.post("ops/code-' + run + '", "x")')
check(/forbidden/i.test(opsPost.error ?? ''), 'nor post there', opsPost.error ?? opsPost.result)
const dm = await code(ada, 'async () => (await board.read(' + JSON.stringify(inOpDm) + ')).message.text')
check(/not found|forbidden/i.test(dm.error ?? ''), 'nor read another seat’s DM (dm/op)', dm.error ?? dm.result)
const dmList = await code(ada, 'async () => (await board.messages("dm/op")).messages.length')
check(dmList.result === 0 || /forbidden|not found/i.test(dmList.error ?? ''), 'nor list it', dmList)
const as = await code(ada, 'async () => { const tries = []; try { await board.as({ key: "op" }).post(' + JSON.stringify(channel) + ', "as op") ; tries.push("board.as") } catch (e) { tries.push("refused: " + e.message) } try { await env.BOARD.as({ key: "op" }) ; tries.push("env.BOARD.as") } catch (e) { tries.push("refused: " + e.message) } return tries }')
check(Array.isArray(as.result) && as.result.every((one) => one.startsWith('refused')), 'it can’t write as anyone else: no as(), on board or its binding', as.result ?? as.error)
const posted = (await board('/messages?channel=' + channel + '&limit=50')).messages
check(posted.every((message) => message.by.actor === 'workbus:user:jared' || message.by.actor === 'worker:workbus-app+ada') && !posted.some((message) => message.text === 'as op'), 'every message in the channel is the owner’s or Ada’s', posted.map((message) => message.by.actor))

// -- its time limit ---------------------------------------------------------------------------------------
const started = Date.now()
const ticking = await code(ada, 'async () => { for (let i = 0; i < 40; i++) { await board.post(' + JSON.stringify(channel) + ', "tick " + i + " ' + run + '"); await new Promise((r) => setTimeout(r, 250)) } return "done" }', 2000, 4000)
const took = Date.now() - started
// Its caller lives on 4 seconds after the limit, as a session does: the script mustn't write in them.
check(/ran longer than 2 seconds/.test(ticking.error ?? ''), 'a script past its time limit is stopped, and says so', { error: ticking.error, took })
await sleep(1000)
const ticks = (await board('/messages?channel=' + channel + '&limit=100')).messages.filter((message) => message.text.startsWith('tick '))
const last = Math.max(...ticks.map((message) => Date.parse(message.createdAt)))
check(ticks.length > 0 && ticks.length < 12 && last <= started + 2500, 'and writes nothing after it: its board refuses the rest', { ticks: ticks.length, lastAfterStartMs: last - started })
// A busy loop is stopped by the loader's CPU limit (limits.cpuMs), which local workerd doesn't
// enforce: there it spins on the dev server's thread until the server is stopped. So only on asking
// ("spin"), against a runtime that enforces it.
if (extra.split(',').includes('spin')) {
  const busy = Date.now()
  const spin = await code(ada, 'async () => { for (;;) {} }', 3000)
  check(typeof spin.error === 'string' && Date.now() - busy < 15000, 'a busy loop is stopped too, by the CPU limit', { error: spin.error, ms: Date.now() - busy })
}

// -- with Haiku ----------------------------------------------------------------------------------------------
if (extra.split(',').includes('model')) {
  const seat = (more = {}) => ({ key: 'ada', name: 'Ada', handle: 'ada', team: 'eng', can, tools: ['board', 'code'], prompt: { charter: 'You are an engineer. Use your code tool for board work that takes several calls. Be brief.' }, revision: run + JSON.stringify(more), ...more })
  const turn = (text) => ({ type: 'turn', parts: [{ type: 'text', text }] })
  const t = (await board('/messages', { channel, text: 'A thread for the code run ' + run })).message.id
  await session('ada', t, 'configure', seat())
  await session('ada', t, 'submit', turn('Use the code tool once: in one script, read the messages in ' + channel + ' and post there a one-line summary of them that starts with "Summary by code ' + run + ':". Then answer "done".'), { operationId: 'cursor-1', request: { id: t, via: 'person', reply: false } })
  const answered = await session('ada', t, 'wait', 'cursor-1', 180000)
  const tools = answered.usage?.tools ?? []
  check(tools.some((tool) => tool.name === 'code' && tool.ok), 'Haiku used the code tool, and the run record’s tools carry code', tools)
  const found = (await board('/messages?channel=' + channel + '&limit=100')).messages.find((message) => message.text.startsWith('Summary by code ' + run))
  check(found?.by?.actor === 'worker:workbus-app+ada', 'its summary is in the channel, posted as Ada', found ? { text: found.text, by: found.by.actor } : null)
  check(found?.labels?.['org.request'] === t, "and it carries the session's request, as a board tool's post would", found?.labels)

  // A held call is a task in its thread, so the thread is a real one.
  const h = (await board('/messages', { channel, text: 'A thread for the held code call ' + run })).message.id
  await session('ada', h, 'configure', seat({ approve: { code: 'approval' } }))
  await session('ada', h, 'submit', turn('Use the code tool once to post "held ' + run + '" in ' + channel + '. Then answer "done".'), { operationId: 'cursor-1' })
  let held = null
  for (let i = 0; i < 60 && !held; i++) {
    held = (await session('ada', h, 'inspect')).approvals?.find((one) => one.state === 'held') ?? null
    if (!held) await sleep(1000)
  }
  check(Boolean(held), 'with approve: { code: approval }, the code call is held for the principal', held ?? (await session('ada', h, 'wait', 'cursor-1', 1000).catch((error) => String(error))))
  const before = (await board('/messages?channel=' + channel + '&limit=100')).messages.some((message) => message.text === 'held ' + run)
  check(!before, 'and nothing is posted while it waits')
  const task = held && (await board('/tasks?state=blocked&limit=500')).tasks.find((row) => row.message.id === held.id)
  check(held?.tool === 'code' && task?.message.task.blocked?.kind === 'approval', 'a task is held for the principal on the bus, kind approval', task?.message?.task)
  if (held) {
    // The principal's answer, as the Seat routes it to the parked session.
    await session('ada', h, 'submit', { type: 'approval', approvalId: held.id, approved: true }, { operationId: 'cursor-2' })
    let done = null
    for (let i = 0; i < 6 && !done; i++) {
      done = await session('ada', h, 'wait', 'cursor-1', 20000).catch(() => null)
      if (done) break
      for (const more of (await session('ada', h, 'inspect')).approvals.filter((one) => one.state === 'held')) await session('ada', h, 'submit', { type: 'approval', approvalId: more.id, approved: true }, { operationId: 'cursor-more-' + more.id })
    }
    const after = (await board('/messages?channel=' + channel + '&limit=100')).messages.find((message) => message.text === 'held ' + run)
    check(after?.by?.actor === 'worker:workbus-app+ada', 'approved, it runs, as Ada', { status: done?.status, by: after?.by?.actor })
  }
}

await clean.finish?.()
console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
