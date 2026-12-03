// Summarize (the thread pane, design/workbus.md §9.4): what a thread came to (its decision or outcome,
// who's doing what, what's still open), from POST /api/summarize, which reads the thread as the board's
// owner and keeps the answer by its last message, so asking again costs nothing until it moves on.
// The owner's alone: the button and its key (S) show only to them, and the server refuses anyone else.
// It's shown here and never posted to the board.
import { useState } from 'react'
import { useHotkey } from '@tanstack/react-hotkeys'
import { useMe } from '@/task/me'
import { AnswerText } from './Answer'
import type { Answer } from './model'

type Summary = { answer: Answer; omitted: number; cached: boolean; last: string }

export function Summary({ threadId }: { threadId: string }) {
  const me = useMe()
  const [state, setState] = useState<{ thread: string; summary?: Summary; error?: string; pending: boolean } | null>(null)
  const owner = me?.role === 'owner'
  const run = () => {
    if (!owner) return
    setState({ thread: threadId, pending: true })
    void fetch('/api/summarize', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ thread: threadId }) })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as (Summary & { error?: string }) | null
        setState(response.ok && body?.answer ? { thread: threadId, summary: body, pending: false } : { thread: threadId, error: body?.error ?? 'Summarize answered ' + response.status, pending: false })
      })
      .catch((error: Error) => setState({ thread: threadId, error: error.message, pending: false }))
  }
  useHotkey('S', run, { enabled: owner, meta: { name: 'Summarize this thread', group: 'Thread' } })
  if (!owner) return null
  const shown = state?.thread === threadId ? state : null
  return (
    <section className="mx-4 mt-2 rounded-md border border-line px-3 py-2" data-testid="summary">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-medium text-muted-foreground">Summary</h2>
        <button type="button" onClick={run} disabled={shown?.pending} data-testid="summarize" className="ml-auto rounded-md border px-2 py-0.5 text-xs hover:bg-accent">
          {shown?.pending ? 'Reading…' : shown?.summary ? 'Again' : 'Summarize'} <kbd className="ml-1 font-mono text-[10px] text-muted-foreground">S</kbd>
        </button>
      </div>
      {shown?.error ? <p role="alert" className="mt-1 text-[13px] text-danger" data-testid="summary-error">{shown.error}</p> : null}
      {shown?.summary ? (
        <div className="mt-1">
          <AnswerText answer={shown.summary.answer} />
          {shown.summary.omitted ? <p className="mt-1 text-[12px] text-muted-foreground">It read the root and the latest replies; {shown.summary.omitted} earlier {shown.summary.omitted === 1 ? 'reply was' : 'replies were'} left out.</p> : null}
        </div>
      ) : null}
    </section>
  )
}
