// A request's timeline (src/requests/model.ts), in node: what an app or a seat wrote and the board
// stamped after (labels.changed) shows, as its maker's, once; a root that became a task, a
// proposal, or a doc says only that.
//   node scripts/timeline-check.ts
import { entryOf, timelineOf, type BoardEvent } from '../src/requests/model.ts'
import type { Message } from '../src/data/index.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}

const NAMES: Record<string, string> = { 'workbus:user:jared': 'jared', 'worker:workbus-app+seat-ada': 'ada', 'worker:workbus-app+app-standup': 'app-standup', 'worker:workbus-app': 'workbus-app' }
const at = (actor: string) => '@' + (NAMES[actor] ?? actor)
const REQ = '2213'
const message = (id: string, by: string, channel: string, text: string, more: Partial<Message> & { doc?: unknown } = {}) =>
  ({ id, by: { actor: by }, channel, text, re: null, createdAt: '2026-12-02T05:41:0' + (Number(id) % 10) + 'Z', labels: { 'org.request': REQ }, ...more }) as unknown as Message
let cursor = 3000
const event = (type: string, msg: Message, actor: string, payload: Record<string, unknown> = {}): BoardEvent =>
  ({ cursor: String(cursor++), type, createdAt: msg.createdAt, payload: { id: msg.id, ...payload }, message: msg as BoardEvent['message'], actor: { id: actor, handle: '', name: '', kind: '' } })
const stamp = (msg: Message) => event('labels.changed', msg, 'worker:workbus-app', { set: { 'org.request': REQ } })

const root = message(REQ, 'workbus:user:jared', 'dm/ada', 'Post a note through standup', { labels: {} })
const reply = message('2215', 'worker:workbus-app+seat-ada', 'dm/ada', 'Done: posted it.', { re: REQ })
// The live case (request #2213): standup's note #2214, posted by the app during Ada's call, stamped after by its AppHost.
const note = message('2214', 'worker:workbus-app+app-standup', 'eng/apps-check', 'Standup: shipped the request fix\nmore')
const live = timelineOf(root, [stamp(note), event('message.posted', reply, 'worker:workbus-app+seat-ada')], at)
const said = live.map((entry) => entry.kind + ' ' + entry.text)
check(said.includes('post @app-standup posted in eng/apps-check: Standup: shipped the request fix'), "an app's post stamped after it was made shows, as the app's", said)
check(live.find((entry) => entry.id === '2214')?.actor === 'worker:workbus-app+app-standup', 'with the app as its actor, not the stamper')
check(said.length === 3 && said[0].startsWith('asked ') && said[2].startsWith('reply @ada replied in dm/ada'), 'between the ask and the reply, in time order', said)

// An ask a clean-up deleted (moderation) reads back with its author but no text: the page says so.
const gone = timelineOf(message(REQ, 'workbus:user:jared', 'dm/builder', '', { labels: {}, deleted: true }), [], at)[0]
check(gone?.text === '@jared asked in dm/builder: (its message was deleted)', 'an ask deleted by a clean-up: says so, not an empty line', gone?.text)
const onlyFiles = timelineOf(message(REQ, 'workbus:user:jared', 'dm/builder', ' ', { labels: {}, attachments: [{ id: 'f1' }] }), [], at)[0]
check(onlyFiles?.text === '@jared asked in dm/builder: (its message is only attachments)', 'an ask that is only attachments: says so', onlyFiles?.text)

// Other messages deleted since (a clean-up): "(deleted)", not an empty line.
const goneReply = entryOf(event('message.posted', message('2230', 'worker:workbus-app+seat-ada', 'dm/ada', '', { re: REQ, deleted: true }), 'worker:workbus-app+seat-ada'), at)
const gonePost = entryOf(stamp(message('2231', 'worker:workbus-app+seat-ada', 'apps', '', { deleted: true })), at)
check(goneReply?.text === '@ada replied in dm/ada: (deleted)' && gonePost?.text === '@ada posted in apps: (deleted)', 'a reply or post deleted since says "(deleted)"', [goneReply?.text, gonePost?.text])

// A reply an app made in a stamped thread, stamped after.
const appReply = message('2216', 'worker:workbus-app+app-standup', 'eng/apps-check', 'Also: one more', { re: '2214' })
const r = entryOf(stamp(appReply), at)
check(r?.kind === 'reply' && r.text === '@app-standup replied in eng/apps-check: Also: one more' && r.thread === '2214', 'a reply stamped after shows as a reply, in its thread', r)

// A seat's post in org/ its Seat stamps after.
const orgPost = message('2217', 'worker:workbus-app+seat-ada', 'org/notes', 'Notes for the week')
check(entryOf(stamp(orgPost), at)?.text === '@ada posted in org/notes: Notes for the week', "a seat's post its Seat stamps after shows, as the seat's")

// Once: posted with the label, and stamped again later.
const twice = timelineOf(root, [event('message.posted', note, 'worker:workbus-app+app-standup'), stamp(note), event('message.posted', reply, 'worker:workbus-app+seat-ada'), stamp(reply), stamp(reply)], at)
check(twice.filter((entry) => entry.id === '2214').length === 1, 'a post posted with the label and stamped after shows once', twice.map((e) => e.kind + ' ' + e.id))
check(twice.filter((entry) => entry.id === '2215').length === 1, 'a reply posted with the label and stamped twice after shows once')
check(twice.find((entry) => entry.id === '2214')?.cursor === twice.find((entry) => entry.id === '2214' && entry.kind === 'post')?.cursor && twice.findIndex((e) => e.id === '2214') === 1, 'at its first appearance (when it was posted)')
check(timelineOf(root, [stamp(root)], at).length === 1, 'the ask, stamped, shows once (as the ask)')

// A root that became a task, a proposal, or a doc says only that.
const task = message('2218', 'worker:workbus-app+seat-ada', 'eng/work', 'Fix the page', { task: { state: 'ready', for: null } as unknown as Message['task'] })
const taskLine = timelineOf(root, [event('message.posted', task, 'worker:workbus-app+seat-ada'), event('task.created', task, 'worker:workbus-app+seat-ada'), stamp(task)], at).filter((entry) => entry.thread === '2218')
check(taskLine.length === 1 && taskLine[0].kind === 'task', 'a task root, posted and stamped, says only that it was made', taskLine.map((e) => e.kind))
const taskStamped = timelineOf(root, [stamp(task)], at).filter((entry) => entry.thread === '2218')
check(taskStamped.length === 1 && taskStamped[0].kind === 'task' && taskStamped[0].text.startsWith('@ada made a task in eng/work'), 'a task stamped after it was made says it was made, as its maker', taskStamped)
const proposal = message('2220', 'worker:workbus-app+seat-ada', 'org/seats', 'Proposed change', { labels: { 'org.request': REQ, 'board.doc.proposal': 'new:org/seats/notes' }, task: { state: 'ready', for: null } as unknown as Message['task'] })
const proposalLine = timelineOf(root, [event('message.posted', proposal, 'worker:workbus-app+seat-ada'), event('task.created', proposal, 'worker:workbus-app+seat-ada'), stamp(proposal)], at).filter((entry) => entry.thread === '2220')
check(proposalLine.length === 1 && proposalLine[0].kind === 'proposal', 'a proposal root, posted and stamped, says only that it was proposed', proposalLine.map((e) => e.kind))
const doc = message('2219', 'worker:workbus-app+seat-ada', 'org/plans', '# Plan', { doc: { path: 'org/plans/plan' } })
const docLine = timelineOf(root, [event('message.posted', doc, 'worker:workbus-app+seat-ada'), event('doc.created', doc, 'worker:workbus-app+seat-ada'), stamp(doc)], at).filter((entry) => entry.thread === '2219')
check(docLine.length === 1 && docLine[0].kind === 'doc', 'a doc root, posted, written, and stamped, says only that it was written', docLine.map((e) => e.kind))

// A labels.changed that doesn't set the request says nothing.
check(entryOf(event('labels.changed', note, 'worker:workbus-app', { set: { other: 'x' } }), at) === null, "a label change that isn't the request's says nothing")

console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
