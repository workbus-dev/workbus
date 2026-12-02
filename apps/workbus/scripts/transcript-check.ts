// Session transcripts (src/transcripts/), in node: the records an operation adds (the prompt when it
// changed, each message by kind, the end), cut to size, numbered in the session's order; K2's encoding
// both ways (bytes to produce, standard base64 from consume); batches under K2's request size; each
// record once, in order, whatever K2 delivers twice; and the subscription's HTTP calls.
//   node scripts/transcript-check.ts
import { CUT, batches, decode, encode, inOrder, recordsOf, timeOf, type Message } from '../src/transcripts/record.ts'
import { WORKER, httpConsumer } from '../src/transcripts/k2.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400))))
}

const messages: Message[] = [
  { id: 'e1.0', role: 'user', text: 'The principal wrote in dm/ada: what is 6 times 7? Reply in the thread.' },
  { id: 'e1.1', role: 'assistant', text: 'Let me check.' },
  { id: 'e1.1.c1', role: 'tool', text: '{"id":"40","text":"42"}', tool: { name: 'board_reply', call: 'c1' } },
  { id: 'e1.2', role: 'tool', text: 'Replied: #41', tool: { name: 'board_reply', call: 'c1', ok: true } },
  { id: 'e1.3', role: 'assistant', text: 'Done.' },
]
const end = { status: 'done', model: 'anthropic/claude-haiku-5.5', steps: 2, cost: 0.0012, task: null, request: '40' }
const records = recordsOf({ session: 'ada:40', seat: 'ada', thread: '40', operation: '57', next: 11, at: '2026-12-02T08:00:00.000Z', prompt: 'You are Ada (@ada)…', messages, end })
check(records.map((r) => r.kind).join() === 'prompt,user,assistant,tool_call,tool_result,assistant,end', 'one operation: the prompt, the wake-up, what it said, the call, the answer, what it said, the end', records.map((r) => r.kind))
check(records.map((r) => r.seq).join() === '11,12,13,14,15,16,17', "numbered on from the session's last record", records.map((r) => r.seq))
check(records.every((r) => r.run === 'ada:57' && r.session === 'ada:40' && r.operation === '57' && r.thread === '40'), "each with its run's id (joins runs_v1) and its session")
check(records[3]!.tool?.name === 'board_reply' && records[3]!.text.includes('"42"') && records[4]!.tool?.ok === true && records[4]!.text === 'Replied: #41', 'the call with its arguments, the answer with its result')
check(records[6]!.end?.cost === 0.0012 && records[6]!.end?.request === '40', 'the end: its cost and request')
check(recordsOf({ session: 's', seat: 'ada', thread: '40', operation: '58', next: 18, at: records[0]!.at, prompt: null, messages: [], end: null }).length === 0, 'nothing new: no records')
check(recordsOf({ session: 's', seat: 'ada', thread: '40', operation: '58', next: 18, at: records[0]!.at, messages: [messages[0]!] })[0]!.kind === 'user', 'the prompt unchanged: not again')
const long = recordsOf({ session: 's', seat: 'ada', thread: '40', operation: '59', next: 1, at: records[0]!.at, messages: [{ id: 'x', role: 'tool', text: 'y'.repeat(50_000), tool: { name: 'read', call: 'c9', ok: true } }] })[0]!
check(long.text.length === CUT.tool_result && long.cut === 50_000, "a long tool answer is cut, saying how long it was", { length: long.text.length, cut: long.cut })

// Each record at its own time (phase 5's run: every record of a run read the time it was recorded, so /runs showed one time for every step).
const timed: Message[] = messages.map((message, index) => ({ ...message, at: new Date(Date.parse('2026-12-02T07:59:50.000Z') + index * 1000).toISOString() }))
const timedRecords = recordsOf({ session: 'ada:40', seat: 'ada', thread: '40', operation: '61', next: 1, at: '2026-12-02T08:00:00.000Z', prompt: 'You are Ada (@ada)…', messages: [...timed.slice(0, 2), { id: 'e1.9', role: 'assistant', text: 'no time' }], end })
check(timedRecords.map((r) => r.at).join() === ['2026-12-02T07:59:50.000Z', '2026-12-02T07:59:50.000Z', '2026-12-02T07:59:51.000Z', '2026-12-02T08:00:00.000Z', '2026-12-02T08:00:00.000Z'].join(), "each record at its message's time: the prompt at the first message's, one with no time and the end at the operation's end", timedRecords.map((r) => r.at))
const ms = Date.parse('2026-12-02T05:13:47.000Z')
check(timeOf(ms) === '2026-12-02T05:13:47.000Z' && timeOf(ms, 4000) === '2026-12-02T05:13:51.000Z' && timeOf(undefined) === undefined && timeOf(0) === undefined && timeOf(String(ms)) === undefined && timeOf(ms, -5) === '2026-12-02T05:13:47.000Z', "a harness's time: Unix ms as ISO, plus a duration (a response's end); nothing for what isn't one")

const encoded = records.map(encode)
check(encoded[0]!.headers.session === 'ada:40' && encoded[0]!.headers.run === 'ada:57' && encoded[0]!.headers.kind === 'prompt', 'headers: session, run, kind')
check(encoded.every((r) => r.content instanceof Uint8Array), "content is bytes, as K2's binding takes it")
const asBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
check(JSON.stringify(decode(asBase64(encoded[3]!.content))) === JSON.stringify(records[3]) && JSON.stringify(decode(encoded[3]!.content)) === JSON.stringify(records[3]), 'read back from base64 (consume) and from bytes, the same')
check(decode(asBase64(new TextEncoder().encode('{"order":1}'))) === null && decode('not base64!') === null, "something not ours: null")
const unicode = recordsOf({ session: 's', seat: 'ada', thread: '40', operation: '60', next: 1, at: records[0]!.at, messages: [{ id: 'u', role: 'assistant', text: 'Fertig ✓ — 你好' }] })[0]!
check(decode(asBase64(encode(unicode).content))?.text === 'Fertig ✓ — 你好', 'any text survives the trip')

const big = Array.from({ length: 10 }, (_, i) => ({ content: new Uint8Array(1_000_000), headers: { session: 's', seq: String(i) } }))
const split = batches(big)
check(split.length === 4 && split.every((batch) => batch.reduce((sum, r) => sum + r.content.byteLength, 0) <= 4_000_000) && split.flat().length === 10, 'batches under 4 MB (K2 takes 5 MB a request), every record once, in order', split.map((b) => b.length))

const twice = inOrder([records[2]!, records[0]!, records[2]!, records[1]!, { ...records[0]!, session: 'ada:39', seq: 99 }])
check(twice.length === 4 && twice.map((r) => r.session + '#' + r.seq).join() === 'ada:39#99,ada:40#11,ada:40#12,ada:40#13', 'each record once, in order, though K2 delivered one twice', twice.map((r) => r.seq))

const calls: { url: string; init: RequestInit }[] = []
const fake = (async (url: string, init: RequestInit) => {
  calls.push({ url, init })
  if (url.endsWith('/consume')) return new Response(JSON.stringify({ success: true, result: { batch_id: 'b1', leased_until_ms: 1, records: [{ timestamp_ms: 1, content: asBase64(encoded[1]!.content), headers: encoded[1]!.headers }] } }))
  if (url.includes('/batches/b1/ack')) return new Response(JSON.stringify({ success: true, result: {} }))
  return new Response(JSON.stringify({ success: false, errors: [{ code: 10215, message: 'no subscription' }] }), { status: 404 })
}) as unknown as typeof fetch
const consumer = httpConsumer({ stream: 'a'.repeat(32), subscription: 'sub1', token: 'tok', fetch: fake })
const batch = await consumer.consume(500)
await consumer.ack(batch.batch!)
const first = calls[0]!
check(first.url === 'https://' + 'a'.repeat(32) + '.k2.cloudflarestorage.com/subscriptions/sub1/consume' && (first.init.headers as Record<string, string>).authorization === 'Bearer tok' && JSON.parse(String(first.init.body)).worker_id === WORKER && JSON.parse(String(first.init.body)).max_records === 500, "consume: the subscription's endpoint, the token, one worker", first.url)
check(batch.batch === 'b1' && decode(batch.records[0]!.content)?.kind === 'user', 'its batch read back')
check(calls[1]!.url.endsWith('/subscriptions/sub1/batches/b1/ack') && JSON.parse(String(calls[1]!.init.body)).worker_id === WORKER, 'ack: that batch, as that worker')
const refused = await httpConsumer({ stream: 'a'.repeat(32), subscription: 'gone', token: 'tok', fetch: async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10215, message: 'no subscription' }] }), { status: 404 }) }).consume(1).then(() => null, (error: Error) => error.message)
check(Boolean(refused?.includes('10215')), "K2's refusal throws, with its code", refused)

console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
