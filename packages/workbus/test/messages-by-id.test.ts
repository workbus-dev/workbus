// Messages by ID (GET /messages?ids=, issue #11): one read answers several messages, each as
// GET /messages/:id shows its message (no replies), in the order asked, and only those the caller may
// read. An ID that isn't there and one the caller can't read are both left out, alike. A cold thread
// is read in place, never put back. The same read through the binding, Cap'n Web, and MCP.
import { describe, expect, it } from 'vitest'
import { Board } from '../src/binding.ts'
import type { Caller } from '../src/ledger/core.ts'
import { api, freshBoard, mountOf, rows, tokenFor, until } from './helpers.ts'
import { env } from 'cloudflare:test'

type Headers = Record<string, string>
const bearer = async (name: string, sub: string, claims: Record<string, unknown>, more: Headers = {}): Promise<Headers> => ({ authorization: 'Bearer ' + (await tokenFor(name, sub, { claims })), ...more })
const ids = (answer: { body: { messages?: { id: string }[] } }) => (answer.body.messages ?? []).map((message) => message.id)
const post = async (name: string, headers: Headers, body: Record<string, unknown>) => {
  const made = await api(name, 'POST', '/messages', body, headers)
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  return made.body.message as { id: string }
}
/** A message as GET /messages/:id shows it: the root as message, a reply among replies. */
const single = async (name: string, headers: Headers, id: string) => {
  const { body } = await api(name, 'GET', '/messages/' + id, undefined, headers)
  return [body.message, ...(body.replies ?? [])].find((one: { id: string }) => one.id === id)
}

describe('messages by ID', () => {
  it('answers several, in the order asked, each once and as GET /messages/:id shows it', async () => {
    const name = freshBoard('ids-several')
    const owner = await bearer(name, 'jared', { role: 'owner' })
    const a = await post(name, owner, { channel: 'general', text: 'first' })
    const b = await post(name, owner, { channel: 'eng', text: 'second' })
    const reply = await post(name, owner, { re: a.id, text: 'a reply' })
    const task = (await api(name, 'POST', '/tasks', { channel: 'eng', text: 'a task' }, owner)).body.task as { id: string }
    const answer = await api(name, 'GET', '/messages?ids=' + [b.id, reply.id, a.id, task.id, b.id].join(','), undefined, owner)
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    expect(ids(answer)).toEqual([b.id, reply.id, a.id, task.id])
    expect(answer.body.cursor).toMatch(/^\d+$/)
    // Each as GET /messages/:id shows it, a task with its task view, and no replies.
    for (const message of answer.body.messages) expect(message).toEqual(await single(name, owner, message.id))
    expect(answer.body.messages[3].task.state).toBe('ready')
    expect(answer.body.messages.some((message: Record<string, unknown>) => 'replies' in message)).toBe(false)
    // The key repeated reads the same.
    expect(ids(await api(name, 'GET', '/messages?ids=' + a.id + '&ids=' + b.id, undefined, owner))).toEqual([a.id, b.id])
  })

  it("leaves out an ID that isn't there and one the caller can't read, alike", async () => {
    const name = freshBoard('ids-access')
    const owner = await bearer(name, 'jared', { role: 'owner' })
    const member = await bearer(name, 'mallory', { role: 'member' })
    const open = await post(name, owner, { channel: 'general', text: 'for everyone' })
    const dm = await post(name, owner, { channel: 'dm/ada', text: 'zebra, for ada' })
    const dmReply = await post(name, owner, { re: dm.id, text: 'zebra again' })
    const missing = String(Number(dmReply.id) + 1000)
    const asked = [open.id, dm.id, dmReply.id, missing].join(',')
    const forOwner = await api(name, 'GET', '/messages?ids=' + asked, undefined, owner)
    expect(ids(forOwner)).toEqual([open.id, dm.id, dmReply.id])
    const forMember = await api(name, 'GET', '/messages?ids=' + asked, undefined, member)
    expect(forMember.status).toBe(200)
    expect(ids(forMember)).toEqual([open.id])
    expect(JSON.stringify(forMember.body)).not.toMatch(/zebra|dm\/ada/)
    // A DM's ID and one that was never written answer the same: nothing, and the same shape.
    const onlyDm = await api(name, 'GET', '/messages?ids=' + dm.id, undefined, member)
    const onlyMissing = await api(name, 'GET', '/messages?ids=' + missing, undefined, member)
    expect([onlyDm.status, onlyDm.body.messages, Object.keys(onlyDm.body)]).toEqual([onlyMissing.status, onlyMissing.body.messages, Object.keys(onlyMissing.body)])
    expect(onlyDm.body.messages).toEqual([])
    // ada, a party to her DM, reads it; bob, another seat, doesn't.
    const ada = await bearer(name, 'workbus-app', { kind: 'workload' }, { 'x-board-profile': 'ada' })
    const bob = await bearer(name, 'workbus-app', { kind: 'workload' }, { 'x-board-profile': 'bob' })
    expect(ids(await api(name, 'GET', '/messages?ids=' + asked, undefined, ada))).toEqual([open.id, dm.id, dmReply.id])
    expect(ids(await api(name, 'GET', '/messages?ids=' + asked, undefined, bob))).toEqual([open.id])
  })

  it('answers a deleted message as GET /messages/:id shows it', async () => {
    const name = freshBoard('ids-deleted')
    const owner = await bearer(name, 'jared', { role: 'owner' })
    const root = await post(name, owner, { channel: 'general', text: 'to go' })
    const reply = await post(name, owner, { re: root.id, text: 'a reply to go' })
    for (const id of [root.id, reply.id]) expect((await api(name, 'POST', '/messages/' + id + '/delete', {}, owner)).status).toBe(200)
    const answer = await api(name, 'GET', '/messages?ids=' + root.id + ',' + reply.id, undefined, owner)
    expect(ids(answer)).toEqual([root.id, reply.id])
    for (const message of answer.body.messages) {
      expect(message.deleted).toBe(true)
      expect(message).toEqual(await single(name, owner, message.id))
    }
  })

  it('takes 1 to 100 IDs, and ids or channel, not both', async () => {
    const name = freshBoard('ids-cap')
    const owner = await bearer(name, 'jared', { role: 'owner' })
    const made: string[] = []
    for (let i = 0; i < 3; i++) made.push((await post(name, owner, { channel: 'general', text: 'm' + i })).id)
    const hundred = [...made, ...Array.from({ length: 97 }, (_, i) => String(1000 + i))]
    const atCap = await api(name, 'GET', '/messages?ids=' + hundred.join(','), undefined, owner)
    expect(atCap.status, JSON.stringify(atCap.body)).toBe(200)
    expect(ids(atCap)).toEqual(made)
    const over = await api(name, 'GET', '/messages?ids=' + [...hundred, '2000'].join(','), undefined, owner)
    expect([over.status, over.body.error?.code, over.body.error?.message]).toEqual([400, 'invalid_request', 'ids: at most 100 message IDs at once'])
    for (const query of ['ids=', 'ids=abc', 'ids=0', 'ids=1&channel=general', 'ids=1&limit=5', '']) {
      const refused = await api(name, 'GET', '/messages?' + query, undefined, owner)
      expect({ query, status: refused.status, code: refused.body.error?.code }).toEqual({ query, status: 400, code: 'invalid_request' })
    }
    // A channel's messages read as before.
    expect(ids(await api(name, 'GET', '/messages?channel=general', undefined, owner))).toEqual(made)
  })

  it('reads a cold thread in place, without putting it back', async () => {
    const name = freshBoard('ids-cold')
    const owner = await bearer(name, 'jared', { role: 'owner' })
    const root = await post(name, owner, { channel: 'general', text: 'an old thread' })
    const middle = await post(name, owner, { re: root.id, text: 'its middle reply' })
    await post(name, owner, { re: root.id, text: 'its last reply' })
    const dm = await post(name, owner, { channel: 'dm/ada', text: 'zebra, cold' })
    const started = Date.now()
    expect((await api(name, 'POST', '/archive', { enabled: true, sealAfterMs: 0, coldAfterMs: 0, freezeAfterMs: 1000 * 60 * 60, segment: 16, keep: 1, everyMs: 50, run: true, forget: true }, owner)).status).toBe(200)
    await until(async () => {
      const { body } = await api(name, 'GET', '/archive', undefined, owner)
      return body.last && body.last.at >= started && !body.last.more && body.cold.threads >= 2 ? body : null
    }, 'the threads to go cold', 25_000)
    const cold = () => rows<{ root: number }>(name, "select root from cold_threads where state = 'cold'")
    expect((await cold()).map((row) => String(row.root))).toEqual(expect.arrayContaining([root.id, dm.id]))
    await api(name, 'POST', '/archive', { forget: true }, owner)
    const loads = async () => (await api(name, 'GET', '/archive', undefined, owner)).body.loads as { restored: number; read: number }
    const before = await loads()
    // Its middle reply is only in R2: read in place, and the thread stays cold.
    const answer = await api(name, 'GET', '/messages?ids=' + [middle.id, root.id, dm.id].join(','), undefined, owner)
    expect(answer.status, JSON.stringify(answer.body)).toBe(200)
    expect(answer.body.messages.map((message: { text: string }) => message.text)).toEqual(['its middle reply', 'an old thread', 'zebra, cold'])
    const after = await loads()
    expect({ restored: after.restored - before.restored, read: after.read > before.read }).toEqual({ restored: 0, read: true })
    expect((await cold()).map((row) => String(row.root))).toEqual(expect.arrayContaining([root.id, dm.id]))
    // A member reads the public one, not the cold DM.
    const member = await bearer(name, 'mallory', { role: 'member' })
    expect(ids(await api(name, 'GET', '/messages?ids=' + [middle.id, dm.id].join(','), undefined, member))).toEqual([middle.id])
    // GET /messages/:id, by contrast, puts its thread back.
    expect((await api(name, 'GET', '/messages/' + middle.id, undefined, owner)).status).toBe(200)
    expect((await loads()).restored).toBeGreaterThan(after.restored)
  })

  it('through the binding and MCP, the same', async () => {
    const name = freshBoard('ids-surfaces')
    const owner = await bearer(name, 'jared', { role: 'owner' })
    const open = await post(name, owner, { channel: 'general', text: 'public' })
    const dm = await post(name, owner, { channel: 'dm/ada', text: 'zebra' })
    const caller = (profile: string): Caller => ({
      principal: { id: 'worker:workbus-app', kind: 'deployment', handle: 'workbus-app', name: 'workbus-app', facts: null, expiresAt: null },
      profile: { key: profile, name: profile, avatar: null },
      narrow: null,
      via: 'binding',
    })
    const seat = (profile: string) => new Board({ env: env as never, name, caller: caller(profile), mount: mountOf(name), region: 'xx' } as never)
    expect(((await seat('ada').messagesById([dm.id, open.id])) as { messages: { id: string }[] }).messages.map((m) => m.id)).toEqual([dm.id, open.id])
    expect(((await seat('bob').messagesById([dm.id, open.id])) as { messages: { id: string }[] }).messages.map((m) => m.id)).toEqual([open.id])
    expect(() => seat('ada').messagesById(Array.from({ length: 101 }, (_, i) => String(i + 1)))).toThrow(/at most 100/)
    // MCP: board_messages, a read tool.
    const mcp = async (method: string, params: Record<string, unknown>) =>
      (await api(name, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params }, { ...owner, accept: 'application/json, text/event-stream' })).body.result
    const tool = ((await mcp('tools/list', {})).tools as { name: string; annotations?: { readOnlyHint?: boolean } }[]).find((one) => one.name === 'board_messages')
    expect(tool?.annotations?.readOnlyHint).toBe(true)
    const called = await mcp('tools/call', { name: 'board_messages', arguments: { ids: [open.id, dm.id] } })
    expect(JSON.parse(called.content[0].text).messages.map((m: { id: string }) => m.id)).toEqual([open.id, dm.id])
  })
})
