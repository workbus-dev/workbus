// An answer from Ask or Summarize, its citations as links (assist/model.ts): [#123] opens that
// message's thread at it, [path § section] the doc at its section. Only the citations the server kept
// (those among what the model was given) are links; nothing else in the text is.
import type { ReactNode } from 'react'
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
  const cite = (part: string, key: string) => (
    <a key={key} href={href(links.get(part)!)} data-cite={part} className="text-held underline underline-offset-2" onClick={(event) => (event.preventDefault(), open(links.get(part)!))}>
      {part}
    </a>
  )
  // The text in pieces: plain runs, each [cite, cite] with its parts linked, a bare #id it was given
  // linked the same, and **bold** (asked for plain text, a model still writes some) drawn as bold, its
  // cites linked inside it.
  const render = (text: string, at: string): ReactNode[] =>
    text.split(/(\[[^\]\n]+\]|\*\*[^*\n]+\*\*|(?<![\w&])#\d+\b)/g).map((piece, i) => {
      const key = at + '.' + i
      if (/^#\d+$/.test(piece)) return links.has(piece) ? cite(piece, key) : <span key={key}>{piece}</span>
      const bold = /^\*\*([^*]+)\*\*$/.exec(piece)?.[1]
      if (bold) return <strong key={key} className="font-medium">{render(bold, key)}</strong>
      const inner = /^\[([^\]]+)\]$/.exec(piece)?.[1]
      const parts = inner ? (links.has(inner) ? [inner] : inner.split(/\s*,\s*/)) : []
      if (!inner || !parts.every((part) => links.has(part))) return <span key={key}>{piece}</span>
      return (
        <span key={key}>
          [
          {parts.map((part, j) => (
            <span key={j}>
              {j > 0 ? ', ' : ''}
              {cite(part, key + '.' + j)}
            </span>
          ))}
          ]
        </span>
      )
    })
  return (
    <p className="whitespace-pre-wrap text-[13px] leading-relaxed" data-testid="assist-answer">
      {render(answer.text, 'a')}
    </p>
  )
}
