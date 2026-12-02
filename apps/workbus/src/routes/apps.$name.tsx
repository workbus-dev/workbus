// An app's page (design/workbus.md §7.3): its UI, head's, in a frame with an opaque origin. The
// frame is srcdoc, sandbox="allow-scripts" only, with its own CSP giving it no network
// (apps/frame.ts); the shell's documents add frame-src 'none', so it can't navigate itself away
// either. Its one way out is Cap'n Web over a MessageChannel: the shell's end is AppPort, which
// takes data, sends each call to POST /api/apps/<name>/call (the owner's, same-site), and gives
// back data. The UI changes when head moves; the page asks again when it's shown.
import { useEffect, useMemo, useRef, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { newMessagePortRpcSession, RpcTarget } from 'capnweb'
import { ListPane } from '@/shell/list-pane'
import { FRAME_SANDBOX, isData, MAX_CALL_BYTES, srcdoc } from '@/apps/frame'
// The design system's tokens, so a plain app looks native in both themes; and Cap'n Web's browser
// build, inlined into the frame (it can load nothing).
import tokens from '../../../../design/system/tokens.css?raw'
import library from '../../node_modules/capnweb/dist/index.js?raw'

export const Route = createFileRoute('/apps/$name')({ component: AppPage, validateSearch: (search: Record<string, unknown>): { preview?: string } => (typeof search.preview === 'string' || typeof search.preview === 'number' ? { preview: String(search.preview) } : {}) })

type Ui = { head: string | null; ui: string | null; methods: string[]; version: { hash: string; n: number | null; preview: boolean } | null }

/** The shell's end of the frame's channel: data in, a same-origin POST, data out. Nothing of the shell or the bus crosses. */
class AppPort extends RpcTarget {
  readonly #name: string
  readonly #preview: string | null
  constructor(name: string, preview: string | null) {
    super()
    this.#name = name
    this.#preview = preview
  }
  async call(method: unknown, args: unknown): Promise<unknown> {
    if (typeof method !== 'string') throw new Error('a method is named by a string')
    if (!Array.isArray(args) || !isData(args) || JSON.stringify(args).length > MAX_CALL_BYTES) throw new Error('arguments are data (JSON)')
    const response = await fetch('/api/apps/' + this.#name + '/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, args, ...(this.#preview ? { preview: this.#preview } : {}) }) })
    const body = (await response.json().catch(() => null)) as { value?: unknown; error?: string } | null
    if (!response.ok) throw new Error(body?.error ?? 'the call answered ' + response.status)
    return body?.value ?? null
  }
}

function AppPage() {
  const { name } = Route.useParams()
  // ?preview=v3: a candidate version, in its own Facet on data it seeded itself (design/workbus.md §7.4).
  const preview = (Route.useSearch() as { preview?: string | number }).preview
  const previewing = preview === undefined || preview === '' ? null : String(preview)
  const [ui, setUi] = useState<Ui | null>(null)
  const [error, setError] = useState<string | null>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const theme = typeof document === 'undefined' ? 'light' : document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
  useEffect(() => {
    let live = true
    void fetch('/api/apps/' + name + '/ui' + (previewing ? '?preview=' + encodeURIComponent(previewing) : '')).then(async (response) => {
      const body = (await response.json().catch(() => null)) as (Ui & { error?: string }) | null
      if (!live) return
      if (!response.ok || !body) setError(body?.error ?? 'GET /api/apps/' + name + '/ui answered ' + response.status)
      else setUi(body)
    })
    return () => void (live = false)
  }, [name, previewing])
  const doc = useMemo(() => (ui?.ui ? srcdoc(ui.ui, { tokens, theme, library }) : null), [ui, theme])
  // One channel per document: handed over on its first load, and closed with it.
  useEffect(() => {
    const element = frame.current
    if (!element || !doc) return
    let given = false
    let channel: MessageChannel | null = null
    let session: { [Symbol.dispose]?: () => void } | null = null
    const give = () => {
      if (given || !element.contentWindow) return
      given = true
      channel = new MessageChannel()
      session = newMessagePortRpcSession(channel.port1, new AppPort(name, previewing)) as unknown as typeof session
      // An opaque origin can only be addressed as '*'; the port goes to this frame's window alone.
      element.contentWindow.postMessage('workbus:port', '*', [channel.port2])
    }
    element.addEventListener('load', give)
    return () => {
      element.removeEventListener('load', give)
      session?.[Symbol.dispose]?.()
      channel?.port1.close()
    }
  }, [doc, name, previewing])
  return (
    <ListPane title={name} foot={false}>
      <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 py-3" data-testid="app-page" data-app={name} data-head={ui?.head ?? ''}>
        <p className="font-mono text-mono-label text-muted-foreground">
          <Link to="/apps">Apps</Link> / {name} {ui?.version ? '· ' + (ui.version.n ? 'v' + ui.version.n : ui.version.hash.slice(0, 12)) + (ui.version.preview ? '' : ' (live)') : ''}
        </p>
        {ui?.version?.preview ? (
          <p data-testid="app-preview" className="rounded border border-line bg-raised px-3 py-2 text-body">
            Preview of {ui.version.n ? 'v' + ui.version.n : 'this version'}: on data the app seeded itself, never its live data. It reads the board but writes nothing, and reaches nothing outside.{' '}
            <Link to="/apps/$name" params={{ name }}>
              Back to the live app
            </Link>
          </p>
        ) : null}
        {error ? <p className="text-danger">{error}</p> : null}
        {ui && !ui.ui ? <p className="text-muted-foreground">{ui.version ? 'This version has no UI.' : ui.head ? 'Head has no UI.' : previewing ? 'No such version to preview.' : 'No version at head.'}</p> : null}
        {doc ? <iframe ref={frame} key={(ui!.version?.hash ?? '') + (ui!.version?.preview ? ':preview' : '')} data-testid="app-frame" title={name} sandbox={FRAME_SANDBOX} srcDoc={doc} className="min-h-[480px] w-full flex-1 rounded border border-line bg-bg" /> : null}
      </div>
    </ListPane>
  )
}
