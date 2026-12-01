// What the watchdog tells the operator when a hire's proposal ends unapplied (watch.ts): declined
// (a person ended it: the principal) or withdrawn (a seat did: its proposer, as hire_propose does when
// its work couldn't be made), never one for the other; what became of the work waiting on it; and
// where to tell the principal: their request's thread when the operator may post there, else its DM
// with them. Pure, so it's checked in node (scripts/hire-check.ts).
import { permits, type Can } from '../org/rules.ts'
import { personOf, type Asked } from './asker.ts'

export type HireEnd = 'declined' | 'withdrawn'

/** A proposal canceled or failed by a person is the principal's decline; by a seat or the app, a withdrawal. */
export const endOf = (actor: string | null): HireEnd => (personOf(actor) ? 'declined' : 'withdrawn')

const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + '…' : text)

/**
 * The raise for the operator, or null when there's none to make: the operator's own withdrawal
 * (hire_propose's answer told it already). thread: where its notice runs; then: what it does.
 */
export function hireEnded(input: {
  how: HireEnd
  path: string
  task: string
  reason: string | null
  /** Who ended it: their actor, and their seat's key when a seat did. */
  actor: string | null
  by: string | null
  operator: string
  /** The request it came from (org.request), as askedOf read it. */
  asked: Asked | null
  /** The operator's can, to say whether it may post where the principal asked. */
  opCan: Can | string | null
  canceled: string[]
  left: string[]
}): { thread: string; text: string; then: string } | null {
  const { how, path, task, asked } = input
  if (how === 'withdrawn' && input.by === input.operator) return null
  const why = input.reason ? ' ("' + cut(input.reason, 160) + '")' : ''
  const principal = how === 'declined' ? personOf(input.actor) : (asked?.principal ?? null)
  const whom = principal ? '@[' + principal + ']' : 'the principal'
  const what =
    how === 'declined'
      ? (principal ? 'The principal, ' + whom + ',' : 'The principal') + ' declined the hire ' + path + ' (#' + task + ')' + why + '.'
      : 'The hire ' + path + ' (#' + task + ') was withdrawn by ' + (input.by ? '@' + input.by : (input.actor ?? 'its proposer')) + ', its proposer: the principal did not decline it' + why + '.'
  const { canceled, left } = input
  const work = (canceled.length ? ' The work waiting on it was canceled: ' + canceled.join(', ') + '.' : '') + (left.length ? ' Still waiting on it (the app may not cancel it): ' + left.join(', ') + '.' : '') + (canceled.length + left.length ? '' : ' No work was waiting on it.')
  const reachable = Boolean(asked && permits(input.opCan, asked.channel, 'post'))
  const where = reachable
    ? 'They asked in ' + asked!.channel + ', in this thread (#' + asked!.root + '): reply here, once, mentioning them (' + whom + ').'
    : (asked ? 'They asked in ' + asked.channel + ' (#' + asked.root + "), where you can't post: " : '') + 'post once in your DM with them, dm/' + input.operator + ' (board_post), mentioning them (' + whom + ')' + (asked ? ' and naming their request #' + asked.root : '') + '. Post nothing in this thread.'
  return { thread: reachable ? asked!.root : task, text: what + work, then: 'Tell the principal what happened in a sentence, and ask how to proceed. ' + where }
}
