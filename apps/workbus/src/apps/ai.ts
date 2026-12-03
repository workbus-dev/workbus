// An app's AI (design/workbus.md §7.2): a loopback WorkerEntrypoint the AppHost gives the app only
// when it was granted ai. Every call goes through the AI Gateway "workbus" on the provider's own
// path, as the seats' Sessions call models (the provider key is on the gateway, under the BYOK
// alias; the app never sees one), with the app in the gateway's metadata: { app, seat: 'app-<name>' },
// so the gateway's per-seat backstop (seat-any, a partition on seat) holds each app too. Each call's
// cost (from its usage, at the model's price) is recorded in the app's AppHost, and once the month's
// spend reaches the budget its card granted, calls are refused until the next month.
import { WorkerEntrypoint } from 'cloudflare:workers'

import { money } from './powerbox.ts'
import { appKey, costOf } from './manifest.ts'
import { CHAT_MAX_TOKENS, CHAT_MAX_TOKENS_CAP, chatText } from './answer.ts'

export type AppAIProps = { app: string; model: string; month: number }
type Spend = { period: string; spent: number; calls: number; month: number | null }
type Ledger = { aiSpend(name: string): Promise<Spend>; aiRecord(name: string, cost: number): Promise<Spend> }
export const APP_GATEWAY = 'workbus'
const BYOK_ALIAS = 'workbus-anthropic'

type Message = { role: 'user' | 'assistant'; content: string }
export class AppAI extends WorkerEntrypoint<Env, AppAIProps> {
  /** One message from the model granted: { system?, messages, max_tokens? } in Anthropic's shape; answers { text, model, usage, stop }. No text is an error (no_answer), never an empty string; stop says whether the answer was cut short (max_tokens). */
  async chat(input: { system?: string; messages: Message[]; max_tokens?: number }): Promise<{ text: string; model: string; usage: unknown; stop: string | null; cost: number; spent: number; month: number }> {
    const { app, model, month } = this.ctx.props
    const ledger = this.env.APP_HOST.getByName(app) as unknown as Ledger
    const before = await ledger.aiSpend(app)
    if (before.spent >= month) throw new Error('over_budget: the app ' + app + ' has spent ' + money(before.spent) + ' of its ' + money(month) + ' AI budget for ' + before.period + ', so its AI is refused until next month (or a card for a higher budget is approved)')
    if (!Array.isArray(input?.messages) || input.messages.length === 0) throw new Error('chat takes { system?, messages: [{ role, content }], max_tokens? }')
    const messages = input.messages.map((message) => ({ role: message.role === 'assistant' ? 'assistant' : 'user', content: String(message.content) }))
    const max_tokens = Math.min(Math.max(1, Math.floor(Number(input.max_tokens ?? CHAT_MAX_TOKENS)) || CHAT_MAX_TOKENS), CHAT_MAX_TOKENS_CAP)
    const [provider, id] = [model.slice(0, model.indexOf('/')), model.slice(model.indexOf('/') + 1)]
    const binding = this.env.AI as unknown as { fetch(url: string, init: RequestInit): Promise<Response> }
    const response = await binding.fetch('https://workers-binding.ai/ai-gateway/gateways/' + APP_GATEWAY + '/' + provider + '/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'cf-aig-metadata': JSON.stringify({ app, seat: appKey(app) }),
        'cf-aig-collect-log': 'true',
        'cf-aig-byok-alias': BYOK_ALIAS,
      },
      body: JSON.stringify({ model: id, max_tokens, messages, ...(typeof input.system === 'string' ? { system: input.system } : {}) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error('the gateway answered ' + response.status + ': ' + text.slice(0, 300))
    const body = JSON.parse(text) as { model?: string; usage?: Parameters<typeof costOf>[1]; content?: { type: string; text?: string }[]; stop_reason?: string }
    const cost = costOf(model, body.usage)
    // What it cost is recorded first: a call that answered nothing was still paid for.
    const after = await ledger.aiRecord(app, cost)
    return { text: chatText(body, max_tokens), model: body.model ?? model, usage: body.usage ?? null, stop: body.stop_reason ?? null, cost, spent: after.spent, month }
  }
}
