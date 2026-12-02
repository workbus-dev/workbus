// The Powerbox (design/workbus.md §7.2), as pure functions: each want in an app's manifest is a
// card for the principal, approved or declined, and an approved want is a grant that can be revoked.
// The AppHost keeps one record per want key (its Want) and acts on what plan() says; the app is
// granted exactly the approved wants (grantsOf), cut to what the manifest still asks for. Kept
// apart from the Durable Object so scripts/app-check.ts runs it in node.
import { expand, type Permission } from '../org/rules.ts'
import { canonical, type AiGrant, type Grants } from './manifest.ts'
import { usd } from '../seats/budget.ts'

/** Money as the cards and the /apps page say it: cents as the budgets do, less than a cent to two significant digits. */
export const money = (cost: number) => (cost > 0 && cost < 0.01 ? '$' + Number(cost.toPrecision(2)).toFixed(Math.max(2, -Math.floor(Math.log10(cost)) + 1)).replace(/0+$/, '') : usd(cost))

/** One want: a board pattern with its permissions, schedule, ai with its budget, or one host. */
export type Spec =
  | { kind: 'board'; pattern: string; permissions: Permission[] }
  | { kind: 'schedule' }
  | ({ kind: 'ai' } & AiGrant)
  | { kind: 'egress'; host: string }

/**
 * What the AppHost holds for one want key: what's granted now, the card open for it (made, or
 * still to make: task null), and the spec last declined or revoked, which isn't asked again until
 * the manifest changes it. n counts the cards asked for this key: each gets its own client ID.
 */
export type Want = { key: string; granted: Spec | null; card: { spec: Spec; task: string | null; n: number } | null; refused: Spec | null; n: number }

export const keyOf = (spec: Spec) => (spec.kind === 'board' ? 'board:' + spec.pattern : spec.kind === 'egress' ? 'egress:' + spec.host : spec.kind)
export const same = (a: Spec | null, b: Spec | null) => canonical(a) === canonical(b)

/** The manifest's wants, one spec each, by key. */
export function specsOf(wants: Grants): Spec[] {
  const out: Spec[] = []
  for (const [pattern, permissions] of Object.entries(wants.board ?? {})) out.push({ kind: 'board', pattern, permissions: expand(permissions) })
  if (wants.schedule) out.push({ kind: 'schedule' })
  if (wants.ai) out.push({ kind: 'ai', model: wants.ai.model, month: wants.ai.month })
  for (const host of wants.egress ?? []) out.push({ kind: 'egress', host })
  return out
}

/** Whether a is no more than b: what approving b already gave covers a. */
export function within(a: Spec, b: Spec): boolean {
  if (a.kind !== b.kind || keyOf(a) !== keyOf(b)) return false
  if (a.kind === 'board' && b.kind === 'board') return a.permissions.every((permission) => b.permissions.includes(permission))
  if (a.kind === 'ai' && b.kind === 'ai') return a.model === b.model && a.month <= b.month
  return true
}

/** What of a grant a new want still allows: the board's common permissions, an ai budget no higher, or nothing. */
function cut(granted: Spec, want: Spec): Spec | null {
  if (granted.kind === 'board' && want.kind === 'board') {
    const permissions = granted.permissions.filter((permission) => want.permissions.includes(permission))
    return permissions.length ? { ...granted, permissions } : null
  }
  if (granted.kind === 'ai' && want.kind === 'ai') return granted.model === want.model ? { ...granted, month: Math.min(granted.month, want.month) } : null
  return within(granted, want) ? granted : null
}

export type Close = { key: string; task: string; why: 'changed' | 'dropped' | 'covered' }
export type Plan = { wants: Want[]; open: { key: string; spec: Spec; n: number }[]; close: Close[] }

/**
 * Where a manifest's wants leave the records: a want nobody decided, or one changed beyond what was
 * granted and not declined as it is, gets a card; a card for a want that changed, or that a
 * narrowed grant now covers, closes; a want the manifest dropped closes its card and loses its grant.
 * A grant narrowed by the manifest is kept, narrowed, with no card.
 */
export function plan(wants: Grants, held: Want[]): Plan {
  const byKey = new Map(held.map((want) => [want.key, want]))
  const out: Want[] = []
  const open: Plan['open'] = []
  const close: Close[] = []
  const specs = specsOf(wants)
  for (const spec of specs) {
    const key = keyOf(spec)
    const had = byKey.get(key) ?? { key, granted: null, card: null, refused: null, n: 0 }
    const want: Want = { ...had, granted: had.granted ? cut(had.granted, spec) : null }
    if (want.granted && within(spec, want.granted)) {
      want.granted = spec
      if (want.card) {
        if (want.card.task) close.push({ key, task: want.card.task, why: 'covered' })
        want.card = null
      }
    } else if (want.card && !same(want.card.spec, spec)) {
      if (want.card.task) close.push({ key, task: want.card.task, why: 'changed' })
      want.card = null
    }
    if (!want.card && !(want.granted && within(spec, want.granted)) && !same(want.refused, spec)) {
      want.n += 1
      want.card = { spec, task: null, n: want.n }
      open.push({ key, spec, n: want.n })
    } else if (want.card && want.card.task === null) open.push({ key, spec: want.card.spec, n: want.card.n })
    out.push(want)
  }
  const keys = new Set(specs.map(keyOf))
  for (const want of held) if (!keys.has(want.key) && want.card?.task) close.push({ key: want.key, task: want.card.task, why: 'dropped' })
  return { wants: out, open, close }
}

/** The principal's answer to a card: approved, it's the grant; declined, it isn't asked again as it is. */
export function answer(want: Want, task: string, approved: boolean): Want | null {
  if (!want.card || want.card.task !== task) return null
  return approved ? { ...want, granted: want.card.spec, card: null, refused: null } : { ...want, card: null, refused: want.card.spec }
}

/** A revoke: the grant goes, and the want isn't asked again until it changes (or the principal asks again). */
export function revoke(want: Want, current: Spec | null): Want {
  return { ...want, granted: null, refused: current ?? want.granted ?? want.refused }
}

/** What the app is granted: its approved wants. */
export function grantsOf(wants: Want[]): Grants {
  const out: Grants = {}
  for (const { granted } of wants) {
    if (!granted) continue
    if (granted.kind === 'board') (out.board ??= {})[granted.pattern] = granted.permissions
    else if (granted.kind === 'schedule') out.schedule = true
    else if (granted.kind === 'ai') out.ai = { model: granted.model, month: granted.month }
    else (out.egress ??= []).push(granted.host)
  }
  if (out.egress) out.egress.sort()
  return out
}

const VERBS: Record<Permission, string> = { read: 'read', post: 'post', react: 'react', label: 'label and claim tasks', edit: 'edit messages and docs', sync: 'sync', manage: 'manage' }
const and = (items: string[]) => (items.length <= 2 ? items.join(' and ') : items.slice(0, -1).join(', ') + ', and ' + items.at(-1))
const modelName = (model: string) => model.slice(model.indexOf('/') + 1)

/** What a want lets the app do, in plain words: the card's question, and the /apps page's line. */
export function sentence(app: string, spec: Spec): string {
  const the = 'Lets the app ' + app + ' '
  if (spec.kind === 'board') return the + and(spec.permissions.map((permission) => VERBS[permission])) + ' in ' + spec.pattern + '.'
  if (spec.kind === 'schedule') return the + 'schedule messages in the channels it may post in.'
  if (spec.kind === 'ai') return the + 'call ' + modelName(spec.model) + ', up to ' + money(spec.month) + ' a month.'
  return the + 'reach ' + spec.host + ': any request, with whatever it sends.'
}

/** The card: its text (the task), its reason (the hold), and its client ID, one per key and ask. */
export function card(app: string, title: string, spec: Spec, n: number, hash: string): { text: string; reason: string; id: string } {
  const reason = sentence(app, spec)
  const text = title + ' (apps/' + app + ') asks for access: ' + reason[0]!.toLowerCase() + reason.slice(1) + '\n\nApprove, and it has this from its next request. Decline, and it isn\'t asked again until its manifest changes this want. A grant can be revoked at /apps.'
  return { text, reason, id: 'powerbox-' + app + '-' + hash.slice(0, 16) + '-' + n }
}

/** Why a closed card closed, as its result says. */
export function closing(app: string, why: Close['why']): string {
  if (why === 'dropped') return 'The manifest of ' + app + ' no longer asks for this, so this card closes.'
  if (why === 'covered') return 'What ' + app + ' was granted already covers this want now, so this card closes.'
  return 'The manifest of ' + app + ' changed this want: a new card asks for it as it is now.'
}

/** A card's answer in a delivered event: the task, the decision, who gave it, and the channel when the event says. */
export function cardAnswerOf(event: { type: string; payload?: any; message?: any }): { task: string; decision: 'approved' | 'declined'; by: string; channel: string | null } | null {
  if (event.type !== 'task.unblocked') return null
  const decision = event.payload?.decision
  if (decision !== 'approved' && decision !== 'declined') return null
  const task = event.payload?.id ?? event.payload?.root ?? event.message?.id
  if (task === undefined || task === null) return null
  const by = event.payload?.by
  return { task: String(task), decision, by: typeof by === 'string' ? by : String(by?.actor ?? ''), channel: typeof event.message?.channel === 'string' ? event.message.channel : null }
}

/**
 * Where an app's cards are held: dm/app-<name>, a private channel (design/private-channels.md) that
 * only the board's owners and the app's own profile can read. So only an owner sees a card or
 * answers it: in apps/, any member could approve one. The app's profile is a party, but its BOARD
 * is narrowed away from dm/ and has no task methods; and an answer by any Worker is ignored.
 */
export const cardChannel = (name: string) => 'dm/app-' + name
/** The app a card's channel is for. */
export const appOfChannel = (channel: string) => /^dm\/app-([a-z][a-z0-9-]{0,27})$/.exec(channel)?.[1] ?? null

/**
 * Who answered a card, as its result says it (never a raw actor ID): a card is held in the app's
 * private channel, which only the board's owners read, so a person answering one there is the
 * principal, as the seats' approvals say ("Approved by the principal"). Anyone else is named by
 * handle; with no handle known, generically.
 */
export function answeredBy(by: string, channel: string, handle: string | null): string {
  if (appOfChannel(channel) !== null && !by.startsWith('worker:')) return 'the principal'
  return handle ? '@' + handle : 'someone on the board'
}

/** An answered card's result: who answered, and what it means now. */
export function answerNote(app: string, spec: Spec, approved: boolean, who: string): string {
  return approved ? 'Approved by ' + who + ': ' + sentence(app, spec).replace(/^Lets/, 'it lets') : 'Declined by ' + who + ": it isn't asked again until the manifest of " + app + ' changes this want.'
}
