// A seat's apps in its scripts (design/workbus.md §7.5): a loopback WorkerEntrypoint the Session
// hands the script's Dynamic Worker as ctx.exports.CodeApps({ props }), beside its CodeBoard. Its
// props are the Session's: the seat, the apps its doc names (app:<name>), and the script's deadline.
// Each call goes to the app's AppHost, on its live version (never a preview), to a method the version
// names (never seed), with data in and out; the app runs as itself, with its own grants, and is told
// who's calling (the seat's actor), as data it may read if its version asks for it (context).
import { WorkerEntrypoint } from 'cloudflare:workers'

import { isData, MAX_CALL_BYTES } from '../apps/frame.ts'

/** request: the principal's request the session's operation belongs to (org.request): what the app writes during the call carries it (apps/request.ts). */
export type CodeAppsProps = { seat: { key: string }; apps: string[]; deadline: number; request?: string | null }
type Host = { call(name: string, method: string, args: unknown[], preview: null, caller: { actor: string; kind: 'seat'; request: string | null }): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> }

export class CodeApps extends WorkerEntrypoint<Env, CodeAppsProps> {
  async call(app: unknown, method: unknown, args: unknown): Promise<unknown> {
    if (Date.now() > this.ctx.props.deadline) throw new Error('time_up: the script ran past its time, so its apps refuse it')
    if (typeof app !== 'string' || !this.ctx.props.apps.includes(app)) throw new Error('forbidden: this seat may not call the app ' + String(app) + ": its seat doc doesn't name app:" + String(app))
    if (typeof method !== 'string') throw new Error('a method is named by a string')
    if (!Array.isArray(args) || !isData(args) || JSON.stringify(args).length > MAX_CALL_BYTES) throw new Error('arguments are data (JSON)')
    const host = this.env.APP_HOST.getByName(app) as unknown as Host
    // Head only: a preview is the principal's to see, never a seat's to call.
    const answer = await host.call(app, method, args, null, { actor: 'worker:workbus-app+' + this.ctx.props.seat.key, kind: 'seat', request: this.ctx.props.request ?? null })
    if (!answer.ok) throw new Error(answer.error)
    return answer.value
  }
}
