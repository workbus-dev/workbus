// An app's BOARD (design/workbus.md §7.2): a loopback WorkerEntrypoint the AppHost hands the app's
// Dynamic Worker as ctx.exports.AppBoard({ props: { app, name, can, schedule } }). Its props are the
// AppHost's, never the app's, and every call goes to the bus as the app Worker writing as the
// profile app-<name> (actor worker:workbus-app+app-<name>), narrowed to the app's grant: the bus
// refuses whatever the grant doesn't give. Only what an app needs is here; wakes and sinks aren't.
import { WorkerEntrypoint } from 'cloudflare:workers'

import { bus, type Board } from '../bus.ts'
import type { Permission } from '../org/rules.ts'
import { appKey } from './manifest.ts'
import { REQUEST } from '../harness/stamp.ts'
import { unrequested } from './request.ts'

/** handle: the one its profile claims (@app-<name>), when the AppHost found it free. */
export type AppBoardProps = { app: string; name: string; handle?: string; can: Record<string, Permission[]>; schedule: boolean }
type Query = Record<string, unknown>
/** What the bus's Board has beyond bus.ts's hand-written type, called here. */
type Full = Board & {
  messages(channel: string, range?: Query): Promise<unknown>
  channels(query?: Query): Promise<unknown>
  edit(id: string, text: string, opts?: { revision?: number }): Promise<unknown>
  react(id: string, emoji: string, opts?: { remove?: boolean }): Promise<unknown>
  cancelSchedule(id: string): Promise<unknown>
}

/** A plain copy: what crosses back to the app is data, never a stub of the bus's. */
const plain = async (answer: Promise<unknown>) => JSON.parse(JSON.stringify((await answer) ?? null)) as unknown

export class AppBoard extends WorkerEntrypoint<Env, AppBoardProps> {
  get #board(): Full {
    const { app, name, handle, can } = this.ctx.props
    return bus().as({ key: appKey(app), name, ...(handle ? { handle } : {}) }).narrow(can) as Full
  }

  #scheduling(): void {
    if (!this.ctx.props.schedule) throw new Error('forbidden: this app was not granted schedule')
  }

  me() {
    return plain(this.#board.me())
  }
  post(channel: string, input: string | Query) {
    return plain(this.#board.post(channel, unrequested(input)))
  }
  reply(id: string, input: string | Query) {
    return plain(this.#board.reply(id, unrequested(input)))
  }
  message(id: string, range?: { after?: string; limit?: number }) {
    return plain(this.#board.message(id, range))
  }
  messages(channel: string, range?: { after?: string; limit?: number }) {
    return plain(this.#board.messages(channel, range))
  }
  threads(query?: Query) {
    return plain(this.#board.threads(query))
  }
  /** Search (GET /search), as the app: only what its grant reads, by words and meaning. */
  search(q: string, options?: { mode?: 'words' | 'meaning' | 'both'; limit?: number; cursor?: string }) {
    return plain(this.#board.search(q, options))
  }
  channels(query?: Query) {
    return plain(this.#board.channels(query))
  }
  events(query?: Query) {
    return plain(this.#board.events(query))
  }
  edit(id: string, text: string, opts?: { revision?: number }) {
    return plain(this.#board.edit(id, text, opts))
  }
  react(id: string, emoji: string, opts?: { remove?: boolean }) {
    return plain(this.#board.react(id, emoji, opts))
  }
  label(id: string, change: { set?: Record<string, string>; unset?: string[] }) {
    const { [REQUEST]: _set, ...set } = change?.set ?? {}
    return plain(this.#board.label(id, { set, unset: (change?.unset ?? []).filter((key) => key !== REQUEST) }))
  }
  docAt(path: string) {
    return plain(this.#board.docs.at(path))
  }
  doc(id: string) {
    return plain(this.#board.docs.read(id))
  }
  /** Schedules a message in a channel the app may post in: the schedule grant. */
  schedule(input: Query) {
    this.#scheduling()
    return plain(this.#board.schedule(input))
  }
  schedules(query?: Query) {
    this.#scheduling()
    return plain(this.#board.schedules(query))
  }
  cancelSchedule(id: string) {
    this.#scheduling()
    return plain(this.#board.cancelSchedule(id))
  }
}
