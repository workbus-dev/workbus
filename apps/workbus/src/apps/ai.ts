// An app's AI (design/workbus.md §7.2): a loopback WorkerEntrypoint the AppHost gives the app only
// when it was granted ai. Every call goes through the AI Gateway "workbus" on the provider's own
// path, as the seats' Sessions call models (the provider key is on the gateway, under the BYOK
// alias; the app never sees one), with the app in the gateway's metadata: { app, seat: 'app-<name>' },
// so the gateway's per-seat backstop (seat-any, a partition on seat) holds each app too.
import { WorkerEntrypoint } from 'cloudflare:workers'

import { appKey } from './manifest.ts'

export type AppAIProps = { app: string; model: string }
export const APP_GATEWAY = 'workbus'
const BYOK_ALIAS = 'workbus-anthropic'

type Message = { role: 'user' | 'assistant'; content: string }

export class AppAI extends WorkerEntrypoint<Env, AppAIProps> {
  /** One message from the model granted: { system?, messages, max_tokens? } in Anthropic's shape; answers { text, model, usage }. */
  async chat(input: { system?: string; messages: Message[]; max_tokens?: number }): Promise<{ text: string; model: string; usage: unknown }> {
    const { app, model } = this.ctx.props
    if (!Array.isArray(input?.messages) || input.messages.length === 0) throw new Error('chat takes { system?, messages: [{ role, content }], max_tokens? }')
    const messages = input.messages.map((message) => ({ role: message.role === 'assistant' ? 'assistant' : 'user', content: String(message.content) }))
    const max_tokens = Math.min(Math.max(1, Math.floor(Number(input.max_tokens ?? 1024)) || 1024), 4096)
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
    const body = JSON.parse(text) as { model?: string; usage?: unknown; content?: { type: string; text?: string }[] }
    return { text: (body.content ?? []).map((part) => part.text ?? '').join(''), model: body.model ?? model, usage: body.usage ?? null }
  }
}
