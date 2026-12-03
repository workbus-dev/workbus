// An answer from Ask or Summarize, its citations as links (assist/model.ts): [#123] opens that
// message's thread at it, [path § section] the doc at its section. Only the citations the server kept
// (those among what the model was given) are links; nothing else in the text is.
import { useRouter } from '@tanstack/react-router'
import { usePlaces } from '@/command/places'
import type { Answer as AnswerData, Link } from './model'

export function AnswerText({ answer, onOpen }: { answer: AnswerData; onOpen?: () => void }) {
  const router = useRouter()
  const places = usePlaces()
  const links = new Map(answer.cites.map((one) => [one.cite, one.link]))
  const href = (link: Link) => (link.kind === 'doc' ? places.doc(link.id) + (link.section ? '#' + encodeURIComponent(link.section) : '') : places.message(link.thread, link.id))
  const open = (link: Link) => {
    onOpen?.()
    void router.navigate({ href: href(link) })
  }
  // The text in pieces: plain runs, and each [cite, cite] with its parts linked.
  const pieces = answer.text.split(/(\[[^\]\n]+\])/g)
  return (
    <p className="whitespace-pre-wrap text-[13px] leading-relaxed" data-testid="assist-answer">
      {pieces.map((piece, i) => {
        const inner = /^\[([^\]]+)\]$/.exec(piece)?.[1]
        const parts = inner?.split(/\s*,\s*/) ?? []
        if (!inner || !parts.every((part) => links.has(part))) return <span key={i}>{piece}</span>
        return (
          <span key={i}>
            [
            {parts.map((part, j) => (
              <span key={part}>
                {j > 0 ? ', ' : ''}
                <a href={href(links.get(part)!)} data-cite={part} className="text-held underline underline-offset-2" onClick={(event) => (event.preventDefault(), open(links.get(part)!))}>
                  {part}
                </a>
              </span>
            ))}
            ]
          </span>
        )
      })}
    </p>
  )
}
