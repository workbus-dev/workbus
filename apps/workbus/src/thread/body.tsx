// The thread pane's body face, for a doc: the doc view, by section (src/docs/DocView.tsx). Its
// doc-wide comments are the pane's conversation. It scrolls by itself, as the conversation does: the
// shell clips the page (h-svh, overflow hidden), so a long doc's end was out of reach (the 12-01 brief).
import { DocView } from '@/docs/DocView'
import type { Message } from '@/data'

export function Body({ root }: { root: Message }) {
  return (
    <section aria-label="Body" data-testid="body" data-pane-scroll className="min-h-0 flex-1 overflow-y-auto border-b">
      <DocView id={root.doc!.id} inPane />
    </section>
  )
}
