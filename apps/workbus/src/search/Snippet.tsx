// A hit's snippet, its matched words marked (search/model.ts piecesOf), mentions shown as @handle.
import { piecesOf, type Snippet as SnippetData } from './model'

const MENTION = /@\[([^\]\s]{1,256})\]/g

export function Snippet({ snippet, handle, className }: { snippet: SnippetData; handle?: (id: string) => string; className?: string }) {
  const shown = (text: string) => (handle ? text.replace(MENTION, (_all, id: string) => '@' + handle(id)) : text)
  return (
    <span className={className} data-testid="hit-snippet">
      {piecesOf(snippet).map((piece, i) =>
        piece.mark ? (
          <mark key={i} className="rounded-sm bg-held-soft px-0.5 text-foreground">
            {shown(piece.text)}
          </mark>
        ) : (
          <span key={i}>{shown(piece.text)}</span>
        ),
      )}
    </span>
  )
}
