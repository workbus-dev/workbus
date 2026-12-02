// The Powerbox (src/apps/powerbox.ts), in node: which cards a manifest's wants make or close, what an
// answer or a revoke leaves granted, the words on the cards, and the price an app's AI is held to.
//   node scripts/powerbox-check.ts
import { readFileSync } from 'node:fs'
import { APP_PRICES, costOf, wantsOf, type Manifest } from '../src/apps/manifest.ts'
import { answer, answerNote, answeredBy, appOfChannel, card, cardAnswerOf, cardChannel, closing, grantsOf, money, plan, revoke, sentence, type Want } from '../src/apps/powerbox.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}
const json = (value: unknown) => JSON.stringify(value)
/** One pass, as the AppHost runs it: the plan, and every card it opens made (task = key#n). */
function pass(manifest: Manifest, held: Want[]) {
  const next = plan(wantsOf(manifest), held)
  const made = next.wants.map((want) => (want.card && want.card.task === null ? { ...want, card: { ...want.card, task: want.key + '#' + want.card.n } } : want))
  return { ...next, wants: made }
}
const keys = (opens: { key: string }[]) => opens.map((open) => open.key).sort()
const of = (wants: Want[], key: string) => wants.find((want) => want.key === key)!

const three: Manifest = { board: { 'eng/': ['read', 'post'] }, ai: { month: 0.05 }, egress: ['api.example.com'] }
const first = pass(three, [])
check(json(keys(first.open)) === json(['ai', 'board:eng/', 'egress:api.example.com']) && first.close.length === 0, 'a manifest with three wants makes three cards', keys(first.open))
check(json(grantsOf(first.wants)) === '{}', 'and the app gets nothing until one is approved')
const again = pass(three, first.wants)
check(again.open.length === 0 && again.close.length === 0, 'the same manifest again makes no card twice')
const unmade = plan(wantsOf(three), first.wants.map((want) => ({ ...want, card: { ...want.card!, task: null } })))
check(unmade.open.length === 3 && unmade.open.every((open) => open.n === 1), 'a card whose task was never made is made on the next pass, under the same number (so the same client ID)', unmade.open)

let wants = first.wants
const approve = (key: string, yes: boolean) => {
  const want = of(wants, key)
  const next = answer(want, want.card!.task!, yes)!
  wants = wants.map((one) => (one.key === key ? next : one))
}
check(answer(of(wants, 'ai'), 'some other task', true) === null, 'an answer to a task that is not the card changes nothing')
approve('board:eng/', true)
approve('egress:api.example.com', true)
approve('ai', false)
check(json(grantsOf(wants)) === json({ board: { 'eng/': ['read', 'post'] }, egress: ['api.example.com'] }), 'approve two and decline one: the app gets exactly the two', grantsOf(wants))
const after = pass(three, wants)
check(after.open.length === 0, 'a declined want is not asked again while the manifest asks for it as it is')

const widened = pass({ ...three, board: { 'eng/': ['read', 'post', 'react'] } }, wants)
check(json(keys(widened.open)) === json(['board:eng/']) && json(grantsOf(widened.wants).board) === json({ 'eng/': ['read', 'post'] }), 'a want widened in a new revision gets a new card, and keeps what was granted until it is answered', [keys(widened.open), grantsOf(widened.wants)])
const twice = pass({ ...three, board: { 'eng/': ['read', 'post', 'react', 'edit'] } }, widened.wants)
check(twice.close.length === 1 && twice.close[0]!.why === 'changed' && twice.close[0]!.task === 'board:eng/#2' && twice.open[0]?.n === 3, 'widened again before that card is answered: the old card closes, a new one asks', [twice.close, twice.open])
const narrowed = pass({ ...three, board: { 'eng/': ['read'] } }, twice.wants)
check(narrowed.open.length === 0 && narrowed.close.some((close) => close.why === 'covered') && json(grantsOf(narrowed.wants).board) === json({ 'eng/': ['read'] }), 'a want narrowed within its grant needs no card, closes the one open, and the grant narrows with it', [narrowed.open, narrowed.close, grantsOf(narrowed.wants)])

const raised = pass({ ...three, ai: { month: 0.1 } }, wants)
check(json(keys(raised.open)) === json(['ai']), 'a declined want the manifest changes (a higher budget) is asked again', keys(raised.open))
const dropped = pass({ board: three.board, egress: three.egress }, raised.wants)
check(dropped.close.length === 1 && dropped.close[0]!.key === 'ai' && dropped.close[0]!.why === 'dropped' && !dropped.wants.some((want) => want.key === 'ai'), "a want dropped from the manifest closes its open card, and its record goes", dropped.close)
const noHost = pass({ board: three.board }, wants)
check(!grantsOf(noHost.wants).egress && noHost.close.length === 0, 'a granted want the manifest drops is no longer granted')
const back = pass(three, noHost.wants)
check(keys(back.open).includes('egress:api.example.com'), 'and asked for again on a new card if the manifest asks again')

const board = of(wants, 'board:eng/')
const gone = revoke(board, { kind: 'board', pattern: 'eng/', permissions: ['read', 'post'] })
const revoked = wants.map((one) => (one.key === gone.key ? gone : one))
check(!grantsOf(revoked).board && pass(three, revoked).open.length === 0, 'a revoke takes the grant away, and the same want is not asked again on its own')
check(keys(pass(three, revoked.map((one) => (one.key === gone.key ? { ...one, refused: null } : one))).open).includes('board:eng/'), 'asked again by the owner, it gets a new card')
check(keys(pass({ ...three, board: { 'eng/': ['read', 'post', 'react'] } }, revoked).open).includes('board:eng/'), 'or when the manifest changes the want')

// -- the words ----------------------------------------------------------------------------------------
check(sentence('hello', { kind: 'board', pattern: 'eng/', permissions: ['read', 'post'] }) === 'Lets the app hello read and post in eng/.', 'a board card says what it may do where', sentence('hello', { kind: 'board', pattern: 'eng/', permissions: ['read', 'post'] }))
check(sentence('hello', { kind: 'egress', host: 'api.example.com' }) === 'Lets the app hello reach api.example.com: any request, with whatever it sends.', 'a host card says it may send anything there')
check(sentence('hello', { kind: 'ai', model: 'anthropic/claude-haiku-5-5', month: 0.05 }) === 'Lets the app hello call claude-haiku-5-5, up to $0.05 a month.', 'an ai card says the model and its budget', sentence('hello', { kind: 'ai', model: 'anthropic/claude-haiku-5-5', month: 0.05 }))
check(sentence('hello', { kind: 'schedule' }) === 'Lets the app hello schedule messages in the channels it may post in.', 'a schedule card says what scheduling is')
check(/label and claim tasks, and edit messages and docs in ops\/x/.test(sentence('hello', { kind: 'board', pattern: 'ops/x', permissions: ['read', 'label', 'edit'] })), 'more permissions read as a list')
const one = card('hello', 'Hello', { kind: 'egress', host: 'api.example.com' }, 1, 'abcdef0123456789ffff')
check(one.reason === sentence('hello', { kind: 'egress', host: 'api.example.com' }) && /^Hello \(apps\/hello\) asks for access: lets the app hello reach/.test(one.text) && /revoked at \/apps/.test(one.text), 'the card: its hold is the sentence, its text who asks and what each answer does', one.text)
check(one.id === 'powerbox-hello-abcdef0123456789-1' && card('hello', 'Hello', { kind: 'egress', host: 'api.example.com' }, 2, 'abcdef0123456789ffff').id !== one.id, 'one client ID per want and ask')
check(/no longer asks/.test(closing('hello', 'dropped')) && /changed this want/.test(closing('hello', 'changed')), 'a closed card says why')

// -- who answered, in words ------------------------------------------------------------------------------
const RAW = /(access|workbus):user:|worker:|access:service:/
const egress = { kind: 'egress' as const, host: 'example.com' }
for (const by of ['access:user:d4f8a1b2c3', 'workbus:user:jared']) {
  const who = answeredBy(by, cardChannel('hello'), null)
  const notes = [answerNote('hello', egress, true, who), answerNote('hello', egress, false, who)]
  check(who === 'the principal' && notes.every((note) => /by the principal/.test(note) && !RAW.test(note)), 'a card answered by an owner (' + by.split(':')[0] + ') says "the principal", never the actor ID', notes)
}
check(answeredBy('workbus:user:mia', 'apps/hello', 'mia') === '@mia' && answeredBy('workbus:user:mia', 'apps/hello', null) === 'someone on the board', "someone answering outside the app's private channel is named by handle, or generically")
check(!RAW.test(answeredBy('worker:workbus-app+app-hello', cardChannel('hello'), null)), 'a Worker is never named by its ID either')
check(!RAW.test(card('hello', 'Hello', egress, 3, 'abcdef0123456789').text) && !RAW.test(closing('hello', 'dropped')) && !RAW.test(closing('hello', 'changed')) && !RAW.test(closing('hello', 'covered')), 'no card, Ask-again card, or closing note names an actor ID')

// -- answers by the wake ---------------------------------------------------------------------------------
check(json(cardAnswerOf({ type: 'task.unblocked', payload: { id: '41', decision: 'approved', by: { actor: 'workbus:user:jared' } }, message: { channel: 'dm/app-hello' } })) === json({ task: '41', decision: 'approved', by: 'workbus:user:jared', channel: 'dm/app-hello' }), 'a card answered, from its event')
check(cardAnswerOf({ type: 'task.unblocked', payload: { id: '41' } }) === null && cardAnswerOf({ type: 'task.completed', payload: { id: '41', decision: 'approved' } }) === null, 'an unblock without a decision, or another event, is no answer')
check(cardChannel('hello') === 'dm/app-hello' && appOfChannel('dm/app-hello') === 'hello' && appOfChannel('dm/app-hello/x') === null && appOfChannel('apps/hello') === null && appOfChannel('dm/hello') === null, "a card is in dm/app-<name>, the app's private channel")
check(money(0.000005) === '$0.000005' && money(0.0000076) === '$0.0000076' && money(0.05) === '$0.05' && money(0.0012) === '$0.0012' && money(0) === '$0.00', 'money under a cent keeps two significant digits', [money(0.000005), money(0.0000076), money(0.05), money(0.0012), money(0)])

// -- the AI's price ------------------------------------------------------------------------------------
const catalog = JSON.parse(readFileSync(new URL('../node_modules/@earendil-works/pi-ai/dist/providers/data/anthropic.json', import.meta.url), 'utf8'))
const find = (value: any, id: string): any => (value && typeof value === 'object' ? (value.id === id && value.cost ? value : Object.values(value).map((child) => find(child, id)).find(Boolean)) : undefined)
for (const [model, price] of Object.entries(APP_PRICES)) {
  const listed = find(catalog, model.slice(model.indexOf('/') + 1))?.cost
  check(listed && ['input', 'output', 'cacheRead', 'cacheWrite'].every((key) => listed[key] === (price as any)[key]) && json(listed.tiers ?? []) === json(price.tiers ?? []), model + "'s price is pi-ai's, as the seats' runs are priced", { listed, price })
}
const cost = costOf('anthropic/claude-haiku-5-5', { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 })
check(Math.abs(cost - 3.675) < 1e-12, 'a long prompt (over 100,000 tokens in) costs its tokens at the tier price', cost)
const small = costOf('anthropic/claude-haiku-5-5', { input_tokens: 18, output_tokens: 4 })
check(Math.abs(small - (18 * 0.1 + 4 * 0.5) / 1e6) < 1e-15, 'a short one at the base price', small)
check(costOf('anthropic/claude-haiku-5-5', null) === 0 && costOf('other/model', { input_tokens: 5 }) === 0, 'no usage, or no price, costs nothing recorded')

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
