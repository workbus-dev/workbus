// Why a request's ask has no words to show, said the same on its page and in the brief: a clean-up
// deleted its message (moderation; a deleted message reads back with its author but no text), or the
// message is only attachments, or it has no text. Pure, so scripts/brief-check.ts checks it in node.

/** unreadable: no reader (the app, nor any seat) could read the message. */
export type Untitled = 'deleted' | 'attachments' | 'empty' | 'unreadable'

/** Why a message has no first line to show, or null when it has one. */
export function untitledOf(message: { text?: unknown; deleted?: unknown; attachments?: unknown }): Untitled | null {
  if (String(message.text ?? '').trim()) return null
  if (message.deleted === true) return 'deleted'
  return Array.isArray(message.attachments) && message.attachments.length ? 'attachments' : 'empty'
}

/** The words for it: "its message was deleted". */
export const untitledWords = (why: Untitled | null | undefined): string =>
  why === 'deleted' ? 'its message was deleted' : why === 'unreadable' ? "its message couldn't be read" : why === 'attachments' ? 'its message is only attachments' : 'its message has no text'
