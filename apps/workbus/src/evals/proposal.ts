// The eval behind a proposal to change a seat (design/workbus.md §8.5): when a proposal edits a seat
// doc (org/seats/<seat>), the app runs what it proposes against the seat's eval set before the
// principal decides, and says how it went in the proposal's thread. The app does it, not the seat
// that proposed it: it runs whoever proposed (the weekly loop, a seat changing its own charter), it
// can't be skipped or misreported, it takes minutes a seat's operation shouldn't hold, and replaying
// another seat's runs is the app's to do, not a seat's (a seat reads only its own transcripts).
// What a proposal changes and the reply are pure (scripts/eval-check.ts); the runner runs it (runner.ts).
import { prose } from '../org/rules.ts'

/** The seat block's model, if the body has one. */
const modelOf = (body: string): string | null => {
  const block = /```json#seat@\d+[^\n]*\n([\s\S]*?)\n```/.exec(body)?.[1]
  if (!block) return null
  try {
    const data = JSON.parse(block) as { occupant?: { model?: unknown } }
    return typeof data.occupant?.model === 'string' ? data.occupant.model : null
  } catch {
    return null
  }
}

const blockOf = (body: string) => /```json#seat@\d+[^\n]*\n([\s\S]*?)\n```/.exec(body)?.[1]?.trim() ?? ''

/** What a seat doc's proposal changes: its charter (the prose), its model, or something else in its block (a budget). */
export function candidateOf(current: string, proposed: string): { charter?: string; model?: string; other: boolean } {
  const out: { charter?: string; model?: string; other: boolean } = { other: false }
  if (prose(proposed) !== prose(current)) out.charter = prose(proposed)
  const [was, now] = [modelOf(current), modelOf(proposed)]
  if (now && now !== was) out.model = now
  // Anything else in the block (a budget, a tool, a wake): not something an eval tells apart.
  if (blockOf(proposed) !== blockOf(current) && !out.model) out.other = true
  return out
}

/**
 * A text with no mention left in it: a seat as its handle (ada), anyone else as what the mention
 * names, and a written @handle as the handle. The app's replies about a seat (an eval of a proposal
 * to change it) aren't messages to it: a mention would wake it, a turn for nothing.
 */
export const unmention = (text: string) =>
  text
    .replace(/@\[worker:workbus-app\+([a-z0-9-]+)\]/g, '$1')
    .replace(/@\[([^\]]+)\]/g, '$1')
    .replace(/(^|[^\w.@])@([a-z][a-z0-9-]*)/gi, '$1$2')

/** The reply in the proposal's thread: the eval's summary, the cases the candidate fails or fixes, and where to read it. It mentions no one (unmention). */
export function proposalReply(input: { seat: string; run: string; summary: string; cases: { ask: string; current: string; candidate: string }[]; calibrated: string | null; spent: number }): string {
  const lines = input.cases.map((one) => '- ' + unmention(one.ask).slice(0, 100) + ': current ' + one.current + ', proposed ' + one.candidate)
  return [
    '**The eval of this proposal** against ' + input.seat + "'s eval set (run " + input.run + ', $' + input.spent.toFixed(4) + '):',
    input.summary,
    ...(lines.length ? ['', ...lines] : []),
    '',
    (input.calibrated ? 'Its checks were proven first by ' + input.calibrated + '. ' : '') + 'A case passes when every check a seeded regression has failed passes; unproven means no check of it has failed one yet. The run: /evals?seat=' + input.seat + '.',
  ].join('\n')
}
