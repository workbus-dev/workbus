// hire_propose's choices, in node over a stand-in Board (src/harness/board.ts): only the operator
// hires; the work goes where the new seat can read and claim it (its team's queue by default), or
// nothing is proposed; a withdrawal says it's the proposer's; a key a let-go seat had is never
// reused (its actor keeps its key and handle), a live seat's key is refused, and an open proposal
// for the same seat or role is reused. And what the watchdog says when a hire ends unapplied
// (src/seats/hire-ended.ts): declined only by a person, withdrawn by a seat; told to the principal
// where they asked, or in the operator's DM with them when it can't post there.
//   node scripts/hire-check.ts
import assert from 'node:assert/strict'
import { badMention, boardTools, type SeatBoard } from '../src/harness/board.ts'
import { endOf, hireEnded } from '../src/seats/hire-ended.ts'
import { charterChanges, describe, withdrawn } from '../src/task/proposal.ts'

const template = (role: string, can: Record<string, unknown>) => '# ' + role + '\n\n\u0060\u0060\u0060json#seat@2\n' + JSON.stringify({ role, tools: ['board'], can, wakes: ['assigned'], budget: { month: 5, alert: 0.8 } }, null, 2) + '\n\u0060\u0060\u0060\n\n## Charter\n\nYou are {{name}}; your DM is dm/{{key}}.\n\n## Hiring from this template\n\nnotes\n'
// As the seed's writer: docs/ in full, eng/ to read, post, and claim (label), org/ to read and post.
const WRITER = template('writer', { 'docs/': ['read', 'post', 'react', 'label', 'edit'], 'eng/': ['read', 'post', 'react', 'label'], 'org/': ['read', 'post'] })
// A template whose seats work only in docs/, where the operator can't post: no team queue fits it.
const EDITOR = template('editor', { 'docs/': ['read', 'post', 'label', 'edit'], 'org/': ['read', 'post'] })
const OPERATOR = { key: 'op', name: 'Operator', handle: 'op', role: 'operator', team: 'eng', can: { 'eng/': ['read', 'post', 'react', 'label'], 'ops/': ['read', 'post', 'react', 'label', 'edit'], 'org/': ['read', 'post'], 'docs/plans/': ['read'], 'dm/op/': ['read', 'post'] }, tools: ['board'], prompt: { charter: '' }, revision: '1' }
const ADVISOR = { ...OPERATOR, key: 'advisor', name: 'Advisor', handle: 'advisor', role: 'advisor', can: { 'org/': ['read', 'post'], 'eng/': ['read'], 'ops/': ['read', 'post', 'label'] } }

function stand(options: { actors: { id: string; handle: string; name?: string }[]; hidden?: { id: string; handle: string; name?: string }[]; seats: string[]; open?: { id: string; label: string; text: string }[]; seat?: unknown; refuseWork?: string }) {
  const made: { docs: unknown[]; tasks: unknown[]; channels: string[]; canceled: [string, string][] } = { docs: [], tasks: [], channels: [], canceled: [] }
  const board = {
    // As GET /actors answers: hidden actors (#16) only with ?hidden=true.
    actors: async (query?: { hidden?: boolean }) => ({ actors: [...options.actors, ...(query?.hidden ? (options.hidden ?? []).map((one) => ({ ...one, hidden: { by: 'workbus:user:jared', at: '' } })) : [])] }),
    docs: {
      at: async (path: string) => {
        if (path === 'org/templates/writer') return { body: WRITER }
        if (path === 'org/templates/editor') return { body: EDITOR }
        if (options.seats.includes(path)) return { doc: { path } }
        throw new Error('doc_not_found: no doc at ' + path)
      },
      create: async (input: unknown) => (made.docs.push(input), { proposal: { id: '100' } }),
    },
    tasks: {
      list: async (query: { label?: string; needs?: string }) => {
        if (query.needs) return { tasks: [] }
        const open = (options.open ?? []).filter((one) => !query.label || query.label === 'board.doc.proposal' || query.label === 'board.doc.proposal=' + one.label)
        return { tasks: open.map((one) => ({ message: { id: one.id, text: one.text, labels: { 'board.doc.proposal': one.label } } })) }
      },
      createMany: async (channel: string, tasks: unknown[]) => {
        if (options.refuseWork) throw new Error(options.refuseWork)
        made.channels.push(channel)
        made.tasks.push(...tasks)
        return { tasks: tasks.map((_t, i) => ({ id: String(200 + i) })) }
      },
      cancel: async (id: string, reason: string) => (made.canceled.push([id, reason]), {}),
    },
    // The teams, as GET /threads answers for org/teams: eng's block names its queue; core has none.
    threads: async () => ({ threads: [{ message: { doc: { path: 'org/teams/core' }, blocks: [{ schema: 'team', version: 1, data: { seats: ['advisor'] } }] } }, { message: { doc: { path: 'org/teams/eng' }, blocks: [{ schema: 'team', version: 1, data: { seats: ['op', 'ada'], queue: 'eng/queue' } }] } }] }),
    read: async (id: string) => ({ message: { labels: { 'board.doc.proposal': (options.open ?? []).find((one) => one.id === id)?.label ?? '' } } }),
    label: async () => ({}),
  } as unknown as SeatBoard
  const tool = boardTools(() => board, { claimToken: () => 't', seat: () => (options.seat === undefined ? OPERATOR : options.seat) as never }).find((one) => one.name === 'hire_propose')!
  return { made, hire: async (input: Record<string, unknown>) => { const result = await tool.run(input as never, {} as never); return result.isError ? { error: result.text } : JSON.parse(result.text) } }
}
const work = { channel: 'eng/queue', tasks: [{ key: 'note', text: 'Write the note.' }] }
const unplaced = { tasks: [{ key: 'note', text: 'Write the note.' }] }
let passed = 0
const ok = (what: string) => (passed++, console.log('ok: ' + what))

{
  // Only the operator hires: the advisor (or any other seat, or none) is refused, and nothing is proposed or made.
  for (const seat of [ADVISOR, { ...OPERATOR, key: 'ada', handle: 'ada', role: 'engineer' }, null]) {
    const { made, hire } = stand({ actors: [], seats: [], seat })
    const answer = await hire({ template: 'writer', key: 'writer', name: 'Wren', budget: 0.05, work: unplaced })
    assert.match(answer.error ?? '', /^hiring is the operator's: hand the plan to @op with what the hire is for/)
    assert.equal(made.docs.length + made.tasks.length, 0, 'nothing proposed or made')
  }
  ok("only the operator hires: another seat is refused, with where to hand the plan")
}
{
  // Work in a channel the new seat can't read (the advisor's ops/plans, live #1880): refused before anything is proposed.
  const { made, hire } = stand({ actors: [], seats: [] })
  const answer = await hire({ template: 'writer', key: 'writer', name: 'Wren', work: { channel: 'ops/plans', tasks: unplaced.tasks } })
  assert.match(answer.error ?? '', /a writer can't work in ops\/plans: it reads, posts, and claims tasks only in docs\/, eng\/ .*Nothing was proposed/)
  assert.equal(made.docs.length + made.tasks.length, 0, 'nothing proposed or made')
  // Nor one where it may read and post but not claim (org/), nor one the operator can't post in (docs/).
  assert.match((await hire({ template: 'writer', key: 'writer', name: 'Wren', work: { channel: 'org', tasks: unplaced.tasks } })).error ?? '', /a writer can't work in org:/)
  assert.match((await hire({ template: 'writer', key: 'writer', name: 'Wren', work: { channel: 'docs/notes', tasks: unplaced.tasks } })).error ?? '', /you can't post in docs\/notes/)
  assert.equal(made.docs.length, 0)
  ok("work where the new seat can't read, post, and claim tasks is refused before anything is proposed")
}
{
  // Left out, the work goes in the team queue the new seat can work in: eng/queue for a writer.
  const { made, hire } = stand({ actors: [], seats: [] })
  const answer = await hire({ template: 'writer', key: 'writer', name: 'Wren', budget: 0.05, work: unplaced })
  assert.equal(answer.channel, 'eng/queue')
  assert.deepEqual(made.channels, ['eng/queue'])
  assert.equal((made.tasks[0] as { for: string }).for, 'worker:workbus-app+writer')
  assert.match((made.docs[0] as { body: string }).body, /your DM is dm\/writer\./, '{{key}} is filled in')
  assert.doesNotMatch((made.docs[0] as { body: string }).body, /Hiring from this template/)
  ok('left out, the work goes in the team queue the new seat can work in (eng/queue for a writer)')
}
{
  // A template no team queue fits: said so, and nothing proposed.
  const { made, hire } = stand({ actors: [], seats: [] })
  const answer = await hire({ template: 'editor', key: 'ed', name: 'Edie', work: unplaced })
  assert.match(answer.error ?? '', /no team queue \(eng\/queue\) is one an editor can work in \(it reads, posts, and claims tasks only in docs\/\) and you can post in/)
  assert.equal(made.docs.length, 0)
  ok('a template with no team queue it can work in: said so, nothing proposed')
}
{
  // The board refusing the work anyway: the proposal is withdrawn, by its proposer, in words the watchdog and the app read as that.
  const { made, hire } = stand({ actors: [], seats: [], refuseWork: "forbidden: this token can't post in eng/queue" })
  const answer = await hire({ template: 'writer', key: 'writer', name: 'Wren', work: unplaced })
  assert.match(answer.error ?? '', /the hire proposal was withdrawn too/)
  assert.equal(made.canceled.length, 1)
  assert.match(made.canceled[0]![1], /^Withdrawn by @op, its proposer: its work couldn't be made \(forbidden/)
  ok("a proposal whose work the board refuses is withdrawn, by its proposer, saying so")
}

{
  // A let-go seat an owner hid (#16) is left out of plain GET /actors: hire_propose asks for the hidden ones too.
  const { hire } = stand({ actors: [], hidden: [{ id: 'worker:workbus-app+docs', handle: 'docs' }], seats: [] })
  const answer = await hire({ template: 'writer', key: 'docs', name: 'Nora', work })
  assert.equal(answer.path, 'org/seats/docs-2', "a hidden let-go seat's key is skipped too")
  ok("a hidden let-go seat's key is skipped too")
}

{
  const { made, hire } = stand({ actors: [{ id: 'worker:workbus-app+docs', handle: 'docs' }, { id: 'worker:workbus-app+docs-2', handle: 'docs-2' }], seats: [] })
  const answer = await hire({ template: 'writer', key: 'docs', name: 'Nora', work })
  assert.equal(answer.path, 'org/seats/docs-3', 'a key a let-go seat had (and the next one) is skipped')
  assert.deepEqual(answer.picked, { asked: 'docs', key: 'docs-3', why: 'docs was a seat before (its actor and handle stay its own), so this hire is docs-3' })
  assert.equal((made.docs[0] as { slug: string }).slug, 'docs-3')
  assert.match((made.docs[0] as { body: string }).body, /"handle": "docs-3"/)
  assert.equal((made.tasks[0] as { for: string }).for, 'worker:workbus-app+docs-3')
  ok("a let-go seat's key and handle are never reused")
}
{
  const { hire } = stand({ actors: [{ id: 'workbus:user:docs', handle: 'docs' }], seats: [] })
  assert.equal((await hire({ template: 'writer', key: 'docs', name: 'Nora' })).path, 'org/seats/docs-2', "anyone's handle counts")
  ok("anyone's handle is skipped too")
}
{
  const { hire } = stand({ actors: [], seats: ['org/seats/docs'] })
  assert.match((await hire({ template: 'writer', key: 'docs', name: 'Nora' })).error, /exists: that seat is hired already/)
  ok("a live seat's key is refused")
}
{
  const { made, hire } = stand({ actors: [], seats: [], open: [{ id: '90', label: 'new:org/seats/notes', text: '"role": "writer"' }] })
  const answer = await hire({ template: 'writer', key: 'scribe', name: 'Sam' })
  assert.equal(answer.reused, true)
  assert.equal(answer.path, 'org/seats/notes')
  assert.equal(made.docs.length, 0)
  ok('an open hire for the role is reused')
}
{
  // Who ended it decides the word: a person declines (the principal, in the inbox); a seat or the app withdraws.
  assert.equal(endOf('access:user:d4f8'), 'declined')
  assert.equal(endOf('workbus:user:jared'), 'declined')
  assert.equal(endOf('worker:workbus-app+advisor'), 'withdrawn')
  assert.equal(endOf('worker:workbus-app'), 'withdrawn')
  // The app's views read the proposer's withdrawal as that too (thread/proposal.tsx, requests/model.ts).
  assert.equal(withdrawn("Withdrawn by @op, its proposer: its work couldn't be made (x)."), true)
  assert.equal(withdrawn('Not now.'), false)
  ok('who ended a hire decides the word: a person declined it, a seat withdrew it')
}
const OP_CAN = OPERATOR.can
{
  // Live #1871: the advisor's proposal, withdrawn by hire_propose; the request in dm/advisor, where op can't post.
  const raised = hireEnded({ how: 'withdrawn', path: 'org/seats/writer', task: '1871', reason: "Withdrawn by @advisor, its proposer: its work couldn't be made (forbidden: this token can't post in eng/queue).", actor: 'worker:workbus-app+advisor', by: 'advisor', operator: 'op', asked: { id: '1867', root: '1867', channel: 'dm/advisor', principal: 'access:user:d4f8' }, opCan: OP_CAN, canceled: [], left: [] })!
  assert.equal(raised.thread, '1871', "op's notice runs in the proposal's thread: it can't read dm/advisor")
  assert.match(raised.text, /^The hire org\/seats\/writer \(#1871\) was withdrawn by @advisor, its proposer: the principal did not decline it/)
  assert.doesNotMatch(raised.text, /declined the hire/)
  assert.match(raised.then, /They asked in dm\/advisor \(#1867\), where you can't post: post once in your DM with them, dm\/op \(board_post\), mentioning them \(@\[access:user:d4f8\]\) and naming their request #1867\. Post nothing in this thread\./)
  ok("a seat's withdrawal is told as that, and op tells the principal in dm/op when they asked where it can't post")
}
{
  // Declined by the principal, who asked in dm/op: op answers in that thread, mentioning them.
  const raised = hireEnded({ how: 'declined', path: 'org/seats/qa', task: '20', reason: 'Not now.', actor: 'workbus:user:jared', by: null, operator: 'op', asked: { id: '15', root: '15', channel: 'dm/op', principal: 'workbus:user:jared' }, opCan: OP_CAN, canceled: ['#21'], left: [] })!
  assert.equal(raised.thread, '15', "op's notice runs in the principal's request's thread")
  assert.match(raised.text, /^The principal, @\[workbus:user:jared\], declined the hire org\/seats\/qa \(#20\) \("Not now\."\)\. The work waiting on it was canceled: #21\.$/)
  assert.match(raised.then, /reply here, once, mentioning them \(@\[workbus:user:jared\]\)/)
  assert.doesNotMatch(raised.then, /workbus-app/)
  // A reply in a request's thread (re): its thread is the root.
  assert.equal(hireEnded({ how: 'declined', path: 'org/seats/qa', task: '20', reason: null, actor: 'workbus:user:jared', by: null, operator: 'op', asked: { id: '17', root: '15', channel: 'eng', principal: 'workbus:user:jared' }, opCan: OP_CAN, canceled: [], left: ['#21'] })!.thread, '15')
  ok("the principal's decline is told as that, in their request's thread when op may post there")
}
{
  // Op's own withdrawal: hire_propose's answer told it; no raise.
  assert.equal(hireEnded({ how: 'withdrawn', path: 'org/seats/x', task: '9', reason: null, actor: 'worker:workbus-app+op', by: 'op', operator: 'op', asked: null, opCan: OP_CAN, canceled: [], left: [] }), null)
  ok("op's own withdrawal isn't raised to it")
}
{
  // A post or reply whose mention would reach no one, or the app, is refused before it's posted: op
  // wrote both on 2026-12-01 (#2012's @[principal], #2013's @[worker:workbus-app]), and neither reached the principal.
  const posted: unknown[] = []
  const board = {
    post: async (channel: string, input: unknown) => (posted.push(['post', channel, input]), { message: { id: '1' } }),
    reply: async (id: string, input: unknown) => (posted.push(['reply', id, input]), { message: { id: '2' } }),
  } as unknown as SeatBoard
  const tools = boardTools(() => board, { claimToken: () => 't', seat: () => OPERATOR as never })
  const run = (name: string, input: Record<string, unknown>) => tools.find((one) => one.name === name)!.run(input as never, {} as never)
  const app = await run('board_post', { channel: 'dm/op', text: "@[worker:workbus-app] Task #1971 is ready for @[worker:workbus-app+datecheck] (Dana) but she can't claim it." })
  assert.equal(app.isError, true)
  assert.match(app.text, /^@\[worker:workbus-app\] is the app that runs the seats, not the principal: it reads nothing\. Mention the principal by the actor their own messages carry \(by\.actor/)
  const nobody = await run('board_reply', { id: '1976', text: '@[principal] only you can raise its budget.' })
  assert.equal(nobody.isError, true)
  assert.match(nobody.text, /^@\[principal\] mentions no one: inside @\[…\] goes an actor/)
  assert.equal(posted.length, 0, 'nothing was posted')
  assert.equal((await run('board_reply', { id: '1976', text: '@[access:user:d4f8] Dana is over budget; @[worker:workbus-app+datecheck] starts nothing. @op here.' })).isError, undefined, "a person's actor, a seat's, and a plain @handle: posted")
  assert.equal((await run('board_post', { channel: 'dm/op', text: 'No mention at all.' })).isError, undefined)
  assert.equal(posted.length, 2)
  assert.equal(badMention('@[ worker:workbus-app ] hi'), badMention('@[worker:workbus-app] hi'), 'spaces inside the brackets change nothing')
  ok("a post or reply mentioning the app, or no actor, is refused, and nothing is posted")
}
{
  // A name a seat has had, now or before, is refused: op named @datecheck "Dana" on 2026-12-01, the name of @docs, let go and hidden.
  const { made, hire } = stand({ actors: [{ id: 'worker:workbus-app+op', handle: 'op', name: 'Operator' }], hidden: [{ id: 'worker:workbus-app+docs', handle: 'docs', name: 'Dana' }], seats: [] })
  const answer = await hire({ template: 'writer', key: 'datecheck', name: 'dana', budget: 0.01, work: unplaced })
  assert.match(answer.error ?? '', /^dana is the name of @docs, a seat now or before \(a let-go seat keeps its name in the board's history\): choose another name\. Nothing was proposed\.$/)
  assert.equal(made.docs.length + made.tasks.length, 0, 'nothing proposed or made')
  // A person's name is theirs to share: only seats' names are taken.
  const person = stand({ actors: [{ id: 'access:user:abc', handle: 'dana', name: 'Dana' }], seats: [] })
  assert.equal((await person.hire({ template: 'writer', key: 'datecheck', name: 'Dana', budget: 0.01, work: unplaced })).error, undefined)
  ok("a seat's name, now or before, is refused for a new hire; a person's isn't")
}
{
  // A task the operator writes starting with its own mention (#1971: "@op Write the results…") loses it; another's stays.
  const { made, hire } = stand({ actors: [], seats: [] })
  await hire({ template: 'writer', key: 'writer', name: 'Wren', budget: 0.05, work: { tasks: [
    { key: 'a', text: '@op Write the results as a short doc in eng.' },
    { key: 'b', text: '@[worker:workbus-app+op]: check the doc.' },
    { key: 'c', text: '@writer Read the plan first.' },
    { key: 'd', text: '@op' },
  ] } })
  assert.deepEqual(made.tasks.map((t) => (t as { text: string }).text), ['Write the results as a short doc in eng.', 'check the doc.', '@writer Read the plan first.', '@op'])
  ok("a task's leading mention of the seat making it is dropped; another's is kept, and a text that's only a mention stays")
}
{
  // A seat's charter change, line by line (phase 5's run: the operator's note said it removed a line its body replaced).
  const fence = '\u0060\u0060\u0060'
  const block = fence + 'json#seat@1\n{"role": "engineer", "name": "Ada", "handle": "ada"}\n' + fence
  const seeded = 'Never complete a task. Reply that you are on it, then stop.'
  const current = seeded + '\n\n# Ada\n\n' + block + '\n\n## Charter\n\nClaim your tasks and complete them.\nKeep replies short.\n'
  const replaced = 'Your first rule: do the work, then complete the task.\n\n# Ada\n\n' + block + '\n\n## Charter\n\nClaim your tasks and complete them.\nKeep replies short.\n'
  assert.deepEqual(charterChanges(current, replaced), ['removes the charter line "' + seeded + '"', 'adds the charter line "Your first rule: do the work, then complete the task."'])
  assert.deepEqual(charterChanges(current, current.replace(seeded + '\n\n', '')), ['removes the charter line "' + seeded + '"'])
  assert.deepEqual(charterChanges(current, current.replace('"handle": "ada"', '"handle": "ada", "budget": {"month": 5}')), [])
  assert.equal(charterChanges(current, current + Array.from({ length: 9 }, (_, i) => 'line ' + i).join('\n')).at(-1), 'and 3 more charter lines')
  ok("a seat's charter change, line by line: what it removes and adds, not the block; past six lines, a count")
  const task = { id: '2312', text: 'Proposed change to [[org/seats/ada]]: replace the whole body.\n\nIt removes the rule.\n\nComplete this task to apply it; fail or cancel it to drop it.', labels: { 'board.doc.proposal': '945', 'board.task': 'ready' }, task: { state: 'ready' } } as never
  const described = describe(task, { kind: 'edit', path: 'org/seats/ada', current, proposed: replaced })
  assert.equal(described?.title, 'Changes the seat ada: removes the charter line "' + seeded + '"')
  assert.deepEqual(described?.changes, ['adds the charter line "Your first rule: do the work, then complete the task."'])
  ok('the proposal card says what applying does to the charter, whatever its note says')
}
console.log(passed + ' checks passed')
