// What a clean-up deleted reads as deleted (fix/brief-polish), on real servers with Haiku and
// Chromium. The principal asks Ada in her DM to make herself a task, do it, and reply. Then a clean-up
// deletes the task and her reply (moderation, as the 2026-12-02 clean-up did): the brief's request
// reads "#<task> (deleted) by ada", not the task bare or quoted, and the request's page reads
// "@ada replied in dm/ada: (deleted)", not an empty line.
//   TOKEN=<owner token> [CHROME=<path>] node scripts/brief-polish-live-check.mjs [app] [bus]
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
const asked = (await board('POST', '/messages', { channel: 'dm/ada', text: 'Polish check ' + run + ': make a task in eng for yourself titled "Tidy the polish check ' + run + '", then claim it and complete it. Then reply here that it is done.' })).json.message
const R = String(asked.id)
const task = await until(async () => ((await board('GET', '/tasks?label=' + encodeURIComponent('org.request=' + R) + '&state=all&limit=50')).json?.tasks ?? []).map((one) => one.message).find((m) => m.task?.state === 'completed'))
check(Boolean(task), "Ada's task (#" + task?.id + ') completed')
const reply = await until(async () => ((await board('GET', '/messages/' + R + '?limit=50')).json?.replies ?? []).find((m) => m.by?.actor === 'worker:workbus-app+ada' && m.text?.trim()), 180_000)
check(Boolean(reply), 'and her reply (#' + reply?.id + ')')
const block = async () => {
  const text = await fetch(app + '/api/briefs').then((r) => r.text())
  return text.split('### ').find((part) => part.startsWith('[Request #' + R + ']')) ?? ''
}
const before = await until(async () => ((await block()).includes('#' + task.id) ? block() : null), 120_000)
check(/- Done: #\d+, "Tidy the polish check/.test(before ?? ''), 'before: Done quotes the task', before?.split('\n').find((line) => line.startsWith('- Done')))
// The clean-up: the task and the reply deleted (moderation).
check((await board('POST', '/messages/' + task.id + '/delete', { moderation: true })).status === 200 && (await board('POST', '/messages/' + reply.id + '/delete', { moderation: true })).status === 200, 'a clean-up deletes the task and the reply')
const done = (await block()).split('\n').find((line) => line.startsWith('- Done')) ?? ''
check(done === '- Done: #' + task.id + ' (deleted) by ada.', 'the brief: the task "(deleted)", by whom, and not quoted', done)
const { instance, page } = await browser({ base: app, chrome: process.env.CHROME })
try {
  await page.goto(app + '/requests/' + R)
  await page.waitForFunction(() => document.body.innerText.includes('replied in dm/ada'), null, { timeout: 30_000 }).catch(() => null)
  const lines = (await page.locator('body').innerText()).split('\n').filter((one) => one.includes('replied in dm/ada'))
  check(lines.some((line) => line.endsWith('replied in dm/ada: (deleted)')) && !lines.some((line) => /replied in dm\/ada:\s*$/.test(line)), '/requests/' + R + ': her deleted reply says "(deleted)", not an empty line', lines)
} finally {
  await instance.close()
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
