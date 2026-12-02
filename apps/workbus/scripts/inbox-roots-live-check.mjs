// The inbox titles every item by its root (feat/messages-by-id, issue #11), on real servers and
// Chromium, no model. A thread the owner started long ago, 55 threads back (past the first page of
// threads the app loads), gets a reply that mentions the owner from someone else while the inbox is
// open: its root isn't in memory, so the app reads it by ID (GET /messages?ids=) and titles the item
// by the root, not by the reply. A thread in dm/ada, which a member can't read, is in the same read
// for the owner.
//   TOKEN=<owner token> MEMBER_TOKEN=<member token> [CHROME=<path>] node scripts/inbox-roots-live-check.mjs [app] [bus]
import { browser, hydrated, until } from './check/lib.mjs'
const [app = 'http://localhost:8831', bus = 'http://127.0.0.1:8832'] = process.argv.slice(2)
const token = process.env.TOKEN
const memberToken = process.env.MEMBER_TOKEN
if (!token || !memberToken) throw new Error('set TOKEN (an owner token) and MEMBER_TOKEN (a member token)')
const run = Date.now().toString(36).slice(-6)
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 600)))
}
const as = (bearer) => async (method, path, body) => {
  const response = await fetch(bus + '/b/bus' + path, { method, headers: { authorization: 'Bearer ' + bearer, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const owner = as(token)
const member = as(memberToken)
const me = (await owner('GET', '/me')).json
const channel = 'checks/inbox-roots-' + run
const root = (await owner('POST', '/messages', { channel, text: 'The canary threshold, decided ' + run })).json.message
const dmRoot = (await owner('POST', '/messages', { channel: 'dm/ada', text: 'A zebra thread for ada ' + run })).json.message
for (let i = 0; i < 55; i++) await owner('POST', '/messages', { channel, text: 'filler ' + i + ' ' + run })
// The read the inbox makes, by hand: the owner gets both roots; a member only the public one.
const ids = root.id + ',' + dmRoot.id
const ownerRead = (await owner('GET', '/messages?ids=' + ids)).json
const memberRead = (await member('GET', '/messages?ids=' + ids)).json
check(ownerRead?.messages?.map((m) => m.id).join() === ids, 'GET /messages?ids= answers the owner both roots', ownerRead?.messages?.map((m) => m.id))
check(memberRead?.messages?.map((m) => m.id).join() === String(root.id) && !JSON.stringify(memberRead).includes('zebra'), 'and a member the public one alone', memberRead?.messages?.map((m) => m.id))

const { instance, page } = await browser({ base: app, chrome: process.env.CHROME })
const reads = []
page.on('request', (request) => { if (/\/messages\?ids=/.test(request.url())) reads.push(decodeURIComponent(request.url().split('ids=')[1])) })
try {
  await page.goto(app + '/')
  await hydrated(page)
  await until(() => page.getByTestId('inbox').isVisible(), 15_000)
  // Now, with the first pages loaded, someone else replies in the old thread, mentioning the owner.
  const reply = (await member('POST', '/messages', { re: root.id, text: '@[' + me.actor + '] I changed my mind: three percent ' + run })).json.message
  check(Boolean(reply?.id), 'a member replies in the old thread, mentioning the owner (#' + reply?.id + ')')
  const item = page.locator('[data-testid=inbox] [data-item="' + root.id + '"]')
  let text = ''
  const titled = await until(async () => (text = (await item.innerText().catch(() => ''))).includes('The canary threshold, decided ' + run), 15_000)
  check(Boolean(titled), 'the item is titled by its root, read by ID', text.replace(/\s+/g, ' ').slice(0, 300))
  check(reads.some((one) => one.split(',').includes(String(root.id))), 'through GET /messages?ids=', reads)
} finally {
  await instance.close()
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
