// An app's AI answer (apps/ai.ts): how much room a call gets, and its text, or an error that says why
// there's none. Its own module, so scripts/app-check.ts checks it in node.

/**
 * max_tokens counts the model's thinking too (Haiku 5.5 thinks first, by default): at 1,024 a planning
 * question thought to the end and answered nothing, or stopped mid-answer. 4,096 by default, up to 16,000.
 */
export const CHAT_MAX_TOKENS = 4096
export const CHAT_MAX_TOKENS_CAP = 16_000

/** The text of a model's answer, or an error that says why there's none (never an empty string). */
export function chatText(body: { content?: { type: string; text?: string }[]; stop_reason?: string }, maxTokens: number): string {
  const text = (body.content ?? []).filter((part) => part.type === 'text').map((part) => part.text ?? '').join('')
  if (text.trim()) return text
  throw new Error('no_answer: the model gave no answer' + (body.stop_reason ? ' (it stopped at ' + body.stop_reason + ')' : '') + (body.stop_reason === 'max_tokens' ? ': its thinking used all ' + maxTokens + ' max_tokens; ask with more (up to ' + CHAT_MAX_TOKENS_CAP + ')' : ''))
}
