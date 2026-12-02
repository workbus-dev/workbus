// The Wake entrypoint: the bus's "wake" sink (design/registered-watchers.md). The bus's Mailbox
// calls wake(event, context) for each match, in order per thread, at least once. The reconciler's
// own wake (org/'s doc events) runs a reconcile; each seat's goes to its Seat, which dedupes on
// (wake, cursor). Nothing else is accepted: a delivery says which wake and actor it is, and they
// have to agree.
import { WorkerEntrypoint } from 'cloudflare:workers'

import { bus } from '../bus.ts'
import type { AppsLookup } from '../org/reconcile.ts'
import type { AppFacts } from '../org/rules.ts'
import { reconcile, ORG_WAKE, SEAT_PREFIX, WATCHDOG_WAKE, SCHEDULES_PREFIX, type SeatStub } from '../org/reconcile.ts'
import type { Delivered, DeliveredContext } from './seat.ts'
import { APPS_WAKE, appOfChannel, cardAnswerOf, reconcileApps, type AppHostStub } from '../apps/reconcile.ts'
import { POWERBOX_PREFIX } from '../apps/host.ts'
import { appActor } from '../apps/manifest.ts'

/**
 * The apps seats name as tools (§7.5), as the org's reconciler checks them: an app exists when its
 * spec doc applies (read again here, so an app applied a moment ago counts), and is live when a
 * version is at head.
 */
export const appsLookup = (env: Env): AppsLookup => async (names) => {
  const out = new Map<string, AppFacts>()
  for (const name of names) {
    const pass = await reconcileApps(bus(), appHostOf(env), { only: name }).catch(() => null)
    const exists = Boolean(pass?.checked[0]?.manifest)
    const head = exists ? ((await (env.APP_HOST.getByName(name) as unknown as { status(name: string): Promise<{ head: string | null }> }).status(name).catch(() => null))?.head ?? null) : null
    out.set(name, { exists, live: head !== null })
  }
  return out
}

export const appHostOf = (env: Env) => (name: string) => env.APP_HOST.getByName(name) as unknown as AppHostStub

const APP = 'worker:workbus-app'

export const seatOf = (env: Env) => (key: string) => env.SEAT.getByName(key) as unknown as SeatStub

export class Wake extends WorkerEntrypoint<Env> {
  async wake(event: Delivered, context: DeliveredContext): Promise<unknown> {
    if (context.principal !== APP) throw new Error('wake: a delivery for ' + context.principal + ", which isn't this app")
    if (context.wake === ORG_WAKE) {
      if (context.actor !== APP) throw new Error("wake: the org's wake is the app's own, not " + context.actor + "'s")
      const doc = event.message ? (event.message.re ?? event.message.id) : (event.payload?.id ?? undefined)
      const pass = await reconcile(bus(), seatOf(this.env), doc === undefined ? undefined : String(doc), appsLookup(this.env))
      console.log('wake: org ' + event.type + ' at ' + event.cursor + ': ' + pass.applied.map((seat) => seat.seat + ' ' + seat.wake).join(', ') + (pass.replies.length ? '; replied in ' + pass.replies.join(', ') : ''))
      return { reconciled: pass.applied, problems: pass.plan.problems.length, replies: pass.replies }
    }
    if (context.wake === APPS_WAKE) {
      if (context.actor !== APP) throw new Error("wake: the apps' wake is the app's own, not " + context.actor + "'s")
      const doc = event.message ? (event.message.re ?? event.message.id) : (event.payload?.id ?? undefined)
      const pass = await reconcileApps(bus(), appHostOf(this.env), { changed: doc === undefined ? undefined : String(doc) })
      console.log('wake: apps ' + event.type + ' at ' + event.cursor + ': ' + pass.checked.map((app) => app.name + (app.why ? ' refused' : ' applied')).join(', ') + (pass.replies.length ? '; replied in ' + pass.replies.join(', ') : ''))
      return { checked: pass.checked.length, replies: pass.replies }
    }
    if (context.wake.startsWith(POWERBOX_PREFIX)) {
      // An app's cards (apps/host.ts): its profile's own wake, on the tasks that profile made.
      const app = context.wake.slice(POWERBOX_PREFIX.length)
      if (context.actor !== appActor(app)) throw new Error('wake: ' + context.wake + ' is delivered as ' + context.actor + ', not the app ' + app)
      const found = cardAnswerOf(event)
      if (!found) return { ignored: true }
      const name = found.channel === null ? app : appOfChannel(found.channel)
      if (name !== app) return { ignored: true }
      const done = await appHostOf(this.env)(name).answer(name, found.task, found.decision, found.by)
      console.log('wake: card #' + found.task + ' for ' + name + ' ' + found.decision + ' by ' + found.by + (done.answered ? '' : ' (no open card)'))
      return done
    }
    if (context.wake === WATCHDOG_WAKE) {
      if (context.actor !== APP) throw new Error("wake: the watchdog's wake is the app's own, not " + context.actor + "'s")
      return (this.env.WATCH.getByName('bus') as unknown as { event(event: Delivered): Promise<unknown> }).event(event)
    }
    if (context.wake.startsWith(SCHEDULES_PREFIX)) {
      const key = context.wake.slice(SCHEDULES_PREFIX.length)
      if (context.actor !== APP + '+' + key) throw new Error('wake: ' + context.wake + ' is delivered as ' + context.actor + ', not the seat ' + key)
      return this.env.SEAT.getByName(key).wake(event, context)
    }
    if (context.wake.startsWith(SEAT_PREFIX)) {
      const key = context.wake.slice(SEAT_PREFIX.length)
      if (context.actor !== APP + '+' + key) throw new Error('wake: ' + context.wake + ' is delivered as ' + context.actor + ', not the seat ' + key)
      return this.env.SEAT.getByName(key).wake(event, context)
    }
    console.warn('wake: no one takes the wake ' + context.wake)
    return { ignored: true }
  }
}
