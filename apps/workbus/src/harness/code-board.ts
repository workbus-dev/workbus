// The Board a seat's script gets (design/workbus.md §5.4, harness/code.ts): a loopback
// WorkerEntrypoint the Session hands the script's Dynamic Worker as ctx.exports.CodeBoard({ props }).
// Its props are the Session's (the seat as its board tools see it, and the script's deadline), never
// the script's. Every call goes to the bus as the seat's profile, narrowed to its can, as its board
// tools' are; there's no as(), no narrow(), and no wake: a script writes as its seat and no one else.
// Once the deadline has passed it refuses every call, so a script that outlives its time writes nothing.
import { WorkerEntrypoint } from 'cloudflare:workers'

import { BOARD } from '../board.ts'
import { searchHits, seatBoard } from './board.ts'
import { stampedWrite, withRequest } from './stamp.ts'
import type { SeatRef } from './types.ts'

/** request: the principal's request the session's operation belongs to (org.request), which every write carries, as the board tools' do. */
export type CodeBoardProps = { seat: Pick<SeatRef, 'key' | 'name' | 'handle' | 'avatar' | 'can'> & Partial<SeatRef>; deadline: number; request?: string | null }
type Query = Record<string, unknown>
type Any = Record<string, any>

const plain = async (answer: Promise<unknown>) => JSON.parse(JSON.stringify((await answer) ?? null)) as unknown
const only = (input: unknown, keys: string[]) => Object.fromEntries(Object.entries((input ?? {}) as Query).filter(([key, value]) => keys.includes(key) && value !== undefined))

export class CodeBoard extends WorkerEntrypoint<Env, CodeBoardProps> {
  get #board(): Any {
    if (Date.now() > this.ctx.props.deadline) throw new Error('time_up: the script ran past its time, so the board refuses it')
    return seatBoard(this.env.WORKBUS, BOARD, this.ctx.props.seat as SeatRef) as unknown as Any
  }
  /** A write with the request's label, stamped by the seat's Seat (as the app) where the seat may post but not label. */
  #stamped(write: (labels: Record<string, string>) => Promise<unknown>) {
    const seat = this.ctx.props.seat.key
    return stampedWrite(this.ctx.props.request ?? null, write, (id, request) => (this.env.SEAT.getByName(seat) as unknown as { stamp(id: string, request: string): Promise<void> }).stamp(id, request))
  }
  /** The script's own input: its labels with the request on, never its own org.request. */
  #input(input: string | Query, keys: string[], request: Record<string, string>): string | Query {
    if (typeof input === 'string') return Object.keys(request).length ? { text: input, labels: request } : input
    const { labels: given, ...rest } = only(input, keys)
    const labels = { ...withRequest(given as Record<string, string> | undefined, null), ...request }
    return Object.keys(labels).length ? { ...rest, labels } : rest
  }
  me() {
    return plain(this.#board.me())
  }
  post(channel: string, input: string | Query) {
    const board = this.#board
    return plain(this.#stamped((request) => board.post(channel, this.#input(input, ['text', 'labels', 'id'], request))))
  }
  reply(id: string, input: string | Query) {
    const board = this.#board
    return plain(this.#stamped((request) => board.reply(id, this.#input(input, ['text', 'labels', 'id'], request))))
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
  /** Search, as the seat (narrowed to its can): its board_search tool's answer. */
  search(q: string, options?: Query) {
    if (typeof q !== 'string') throw new Error('search takes q, a string')
    return plain(this.#board.search(q, only(options, ['mode', 'limit', 'cursor']))).then(searchHits)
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
    const board = this.#board
    return plain(this.#stamped((request) => board.tasks.create(this.#input(input, ['channel', 'text', 'labels', 'needs', 're'], request))))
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
    const board = this.#board
    return plain(this.#stamped((request) => board.docs.create(this.#input(input, ['channel', 'slug', 'body', 'labels'], request))))
  }
  /** An edit makes no message, so it carries no request: as the board tools' doc_edit. */
  docsEdit(id: string, input: Query) {
    return plain(this.#board.docs.edit(id, only(input, ['revision', 'edits', 'base', 'body', 'merge'])))
  }
}
