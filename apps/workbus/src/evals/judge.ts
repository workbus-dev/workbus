// The judge (design/workbus.md §8.4): a check a deterministic one can't decide, read by a model with
// the owner's rubric. It's a check like the others: it counts only once a seeded regression has failed
// it, so a judge that passes everything never passes a candidate. It reads what the case's run did
// (its replies, the task's result, the tools it called, what it said), never the board. Its prompt
// and its reading of the answer are pure (scripts/eval-check.ts); the call goes through the org's
// gateway as the apps' AI does (apps/ai.ts), with { seat: 'evals-judge' } in its metadata.
import { costOf } from '../apps/manifest.ts'
import type { Done } from './model.ts'

export const JUDGE_MODEL = 'anthropic/claude-haiku-5-5'
const GATEWAY = 'workbus'
const BYOK_ALIAS = 'workbus-anthropic'

const cut = (text: string, most: number) => (text.length > most ? text.slice(0, most) + ' …' : text)

/** What the judge reads: the rubric, what woke the seat, and what it did. */
export function judgePrompt(rubric: string, wake: string, done: Done): { system: string; user: string } {
  const system =
    "You grade one run of an AI teammate (a seat) against a rubric. Read what woke it and what it did, then decide whether the run meets the rubric. Judge only what's shown; don't assume work that isn't there. " +
    'Answer with one line of JSON and nothing else: {"pass": true or false, "why": "one sentence"}.'
  const user = [
    '## Rubric',
    rubric.trim(),
    '## What woke it',
    cut(wake, 6000),
    '## Its replies',
    done.replies.length ? done.replies.map((reply) => '- ' + cut(reply.text, 2000)).join('\n') : '(none)',
    "## The task's result",
    done.result ? cut(done.result, 2000) : '(none)',
    '## The tools it called',
    done.calls.length ? done.calls.map((call) => '- ' + call.name + ' ' + cut(call.args, 400)).join('\n') : '(none)',
    '## What it said',
    done.said ? cut(done.said, 4000) : '(nothing)',
  ].join('\n\n')
  return { system, user }
}

/** The judge's answer read: {"pass", "why"} (the first JSON object in it), else a fail that says it couldn't be read. */
export function readJudgement(text: string): { ok: boolean; why: string } {
  const json = /\{[\s\S]*\}/.exec(text)?.[0]
  if (json) {
    try {
      const parsed = JSON.parse(json) as { pass?: unknown; why?: unknown }
      if (typeof parsed.pass === 'boolean') return { ok: parsed.pass, why: 'the judge: ' + String(parsed.why ?? '').slice(0, 300) }
    } catch {
      // read below
    }
  }
  return { ok: false, why: "the judge's answer couldn't be read: " + text.slice(0, 200) }
}

/** One judgement through the gateway: its verdict and what it cost. */
export async function judge(ai: unknown, rubric: string, wake: string, done: Done): Promise<{ ok: boolean; why: string; cost: number }> {
  const { system, user } = judgePrompt(rubric, wake, done)
  const binding = ai as { fetch(url: string, init: RequestInit): Promise<Response> }
  const response = await binding.fetch('https://workers-binding.ai/ai-gateway/gateways/' + GATEWAY + '/anthropic/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'cf-aig-metadata': JSON.stringify({ seat: 'evals-judge' }), 'cf-aig-collect-log': 'true', 'cf-aig-byok-alias': BYOK_ALIAS },
    body: JSON.stringify({ model: JUDGE_MODEL.slice(JUDGE_MODEL.indexOf('/') + 1), max_tokens: 200, system, messages: [{ role: 'user', content: user }] }),
  })
  const text = await response.text()
  if (!response.ok) return { ok: false, why: 'the judge could not be asked: the gateway answered ' + response.status, cost: 0 }
  const body = JSON.parse(text) as { usage?: Parameters<typeof costOf>[1]; content?: { type: string; text?: string }[] }
  const answer = (body.content ?? []).map((part) => part.text ?? '').join('')
  return { ...readJudgement(answer), cost: costOf(JUDGE_MODEL, body.usage) }
}
