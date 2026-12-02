// The brief says what was done and what was asked (fix/brief-done-and-ask), on real servers with
// Haiku. The principal asks Ada in her DM to make herself a task and do it; a proposal of a new doc
// is made for the same request (org.request; made here directly, as Haiku seldom proposes on cue),
// and the principal applies it. The brief's request names each done item (the task's first
// line; "the proposal of the new doc …, applied"). Then a clean-up deletes the request's message
// (moderation, as on workbus.dev for #2037 and #2133): the brief says its message was deleted, where
// it said "Its message".
// The request's page says the same where its ask was an empty line.
//   TOKEN=<owner token> [CHROME=<path>] node scripts/brief-done-live-check.mjs [app] [bus]
import { browser } from './check/lib.mjs'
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
const until = async (fn, ms = 300_000, every = 5000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const slug = 'brief-' + run
const asked = (await board('POST', '/messages', { channel: 'dm/ada', text: 'Brief check ' + run + ': make a task in eng for yourself titled "Tidy the brief check ' + run + '", then claim it and complete it. Then reply here that it is done.' })).json.message
const R = String(asked.id)
const labeled = async () => ((await board('GET', '/tasks?label=' + encodeURIComponent('org.request=' + R) + '&state=all&limit=50')).json?.tasks ?? []).map((one) => one.message)
const task = await until(async () => (await labeled()).find((m) => !m.labels?.['board.doc.proposal'] && m.task?.state === 'completed'), 300_000)
check(Boolean(task), "Ada's task for it (#" + task?.id + ') completed: ' + task?.text?.split('\n')[0])
const proposed = await board('POST', '/docs', { channel: 'docs/notes', slug, body: 'A note for the brief check.', propose: true, note: 'For request #' + R })
if (proposed.json?.proposal?.id) await board('POST', '/messages/' + proposed.json.proposal.id + '/labels', { set: { 'org.request': R } })
const proposal = await until(async () => (await labeled()).find((m) => m.labels?.['board.doc.proposal'] === 'new:docs/notes/' + slug), 30_000, 2000)
check(Boolean(proposal) && (await board('POST', '/tasks/' + proposal.id + '/complete', {})).status === 200, 'a proposal of docs/notes/' + slug + ' for it (#' + proposal?.id + '), applied by the principal', proposal ? '' : proposed)
await sleep(10_000)
const block = async () => {
  const text = await fetch(app + '/api/briefs').then((r) => r.text())
  return text.split('### ').find((part) => part.startsWith('[Request #' + R + ']')) ?? ''
}
const before = await until(async () => {
  const one = await block()
  return one.includes('#' + proposal.id) && one.includes('#' + task.id) ? one : null
}, 120_000)
const done = before?.split('\n').find((line) => line.startsWith('- Done')) ?? ''
check(done.includes('#' + task.id + ', "') && done.includes('#' + proposal.id + ', the proposal of the new doc docs/notes/' + slug + ', applied'), 'Done names what each was: the task by its first line, the proposal by its doc', done)
check(/"Brief check [a-z0-9]+: make a task/.test(before ?? ''), 'and the ask is its first line', before?.split('\n')[2])
// A clean-up deletes the request's message (moderation), as on workbus.dev.
check((await board('POST', '/messages/' + R + '/delete', { moderation: true })).status === 200, 'a clean-up deletes the ask (#' + R + ')')
const after = await until(async () => {
  const one = await block()
  return one.includes('Its message was deleted') ? one : null
}, 60_000, 3000)
check(Boolean(after) && after.includes('Its message was deleted, asked by @[') && !after.includes('Its message, asked'), 'the brief says its message was deleted, and who asked', (after ?? (await block())).split('\n')[2])
const { instance, page } = await browser({ base: app, chrome: process.env.CHROME })
try {
  await page.goto(app + '/requests/' + R)
  await page.waitForFunction(() => document.body.innerText.includes('asked in dm/ada'), null, { timeout: 30_000 }).catch(() => null)
  const line = (await page.locator('body').innerText()).split('\n').find((one) => one.includes('asked in dm/ada')) ?? ''
  check(line.includes('asked in dm/ada: (its message was deleted)'), '/requests/' + R + ' says its message was deleted, not an empty ask', line)
} finally {
  await instance.close()
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
