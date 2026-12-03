// Ask (⌘K's "Ask: …", design/workbus.md §9.4): the board's owner asks a question; POST /api/ask finds
// what on the board answers it, as them, and Haiku answers citing it. Shown in a dialog, no streaming.
import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { AnswerText } from './Answer'
import type { Answer } from './model'

export function AskPanel({ question, onClose }: { question: string | null; onClose: () => void }) {
  const [state, setState] = useState<{ q: string; answer?: Answer; error?: string } | null>(null)
  useEffect(() => {
    if (!question) return setState(null)
    let live = true
    setState({ q: question })
    void fetch('/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: question }) })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as { answer?: Answer; error?: string } | null
        if (!live) return
        setState(response.ok && body?.answer ? { q: question, answer: body.answer } : { q: question, error: body?.error ?? 'Ask answered ' + response.status })
      })
      .catch((error: Error) => live && setState({ q: question, error: error.message }))
    return () => void (live = false)
  }, [question])
  return (
    <Dialog open={question !== null} onOpenChange={(open) => open || onClose()}>
      <DialogContent data-testid="ask-panel" className="max-w-[560px] gap-3 p-5">
        <DialogTitle className="text-[14px]">{question}</DialogTitle>
        <DialogDescription className="sr-only">An answer from what the board says</DialogDescription>
        {!state || (!state.answer && !state.error) ? (
          <p className="text-[13px] text-muted-foreground" data-testid="ask-pending">Reading the board…</p>
        ) : state.error ? (
          <p role="alert" className="text-[13px] text-danger" data-testid="ask-error">{state.error}</p>
        ) : (
          <AnswerText answer={state.answer!} onOpen={onClose} />
        )}
      </DialogContent>
    </Dialog>
  )
}
