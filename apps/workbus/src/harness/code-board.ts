// The Board a seat's script gets (design/workbus.md §5.4, harness/code.ts): a loopback
// WorkerEntrypoint the Session hands the script's Dynamic Worker as ctx.exports.CodeBoard({ props }).
// Its props are the Session's (the seat as its board tools see it, and the script's deadline), never
// the script's. Every call goes to the bus as the seat's profile, narrowed to its can, as its board
// tools' are; there's no as(), no narrow(), and no wake: a script writes as its seat and no one else.
// Once the deadline has passed it refuses every call, so a script that outlives its time writes nothing.
import { WorkerEntrypoint } from 'cloudflare:workers'

import { BOARD } from '../board.ts'
import { seatBoard } from './board.ts'
import type { SeatRef } from './types.ts'

export type CodeBoardProps = { seat: Pick<SeatRef, 'key' | 'name' | 'handle' | 'avatar' | 'can'> & Partial<SeatRef>; deadline: number }
type Query = Record<string, unknown>
type Any = Record<string, any>

const plain = async (answer: Promise<unknown>) => JSON.parse(JSON.stringify((await answer) ?? null)) as unknown
const only = (input: unknown, keys: string[]) => Object.fromEntries(Object.entries((input ?? {}) as Query).filter(([key, value]) => keys.includes(key) && value !== undefined))

export class CodeBoard extends WorkerEntrypoint<Env, CodeBoardProps> {
  get #board(): Any {
    if (Date.now() > this.ctx.props.deadline) throw new Error('time_up: the script ran past its time, so the board refuses it')
    return seatBoard(this.env.WORKBUS, BOARD, this.ctx.props.seat as SeatRef) as unknown as Any
  }
  me() {
    return plain(this.#board.me())
  }
  post(channel: string, input: string | Query) {
    return plain(this.#board.post(channel, typeof input === 'string' ? input : only(input, ['text', 'labels', 'id'])))
  }
  reply(id: string, input: string | Query) {
    return plain(this.#board.reply(id, typeof input === 'string' ? input : only(input, ['text', 'labels', 'id'])))
  }
  read(id: string, options?: Query) {
    return plain(this.#board.message(id, only(options, ['after', 'limit'])))
  }
  messages(channel: string, options?: Query) {
    return plain(this.#board.messages(channel, only(options, ['after', 'limit'])))
  }
  threads(query?: Query) {
    return plain(this.#board.threads(only(query, ['channel', 'by', 'text', 'label', 'limit', 'before', 'mentions'])))
  }
  edit(id: string, text: string) {
    return plain(this.#board.edit(id, text))
  }
  react(id: string, emoji: string, options?: Query) {
    return plain(this.#board.react(id, emoji, only(options, ['remove'])))
  }
  label(id: string, change: Query) {
    return plain(this.#board.label(id, only(change, ['set', 'unset'])))
  }
  unread(query?: Query) {
    return plain(this.#board.unread(only(query, ['channel'])))
  }
  /** A task, unassigned and unclaimed: assigning and claiming are the seat's board tools' (who it may assign to is the seat's rule). */
  tasksCreate(input: Query) {
    return plain(this.#board.tasks.create(only(input, ['channel', 'text', 'labels', 'needs', 're'])))
  }
  tasksList(query?: Query) {
    return plain(this.#board.tasks.list(only(query, ['channel', 'state', 'limit', 'label', 'latest'])))
  }
  docsAt(path: string, query?: Query) {
    return plain(this.#board.docs.at(path, only(query, ['section', 'revision', 'depth'])))
  }
  docsRead(id: string, query?: Query) {
    return plain(this.#board.docs.read(id, only(query, ['section', 'revision', 'depth'])))
  }
  docsCreate(input: Query) {
    return plain(this.#board.docs.create(only(input, ['channel', 'slug', 'body'])))
  }
  docsEdit(id: string, input: Query) {
    return plain(this.#board.docs.edit(id, only(input, ['revision', 'edits', 'base', 'body', 'merge'])))
  }
}
