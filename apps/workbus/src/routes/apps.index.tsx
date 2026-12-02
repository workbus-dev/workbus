// Apps (design/workbus.md §7): each app in apps/, with its head, what it was granted, the cards still
// open for it, and what its AI spent this month. A grant can be revoked here (the app restarts
// without it, and the same want comes back only on a new card: Ask again); a card opens in the
// thread pane, to approve or decline. The board's owner alone: GET /api/apps answers others 403.
// The app's own UI is step 3's.
import { useCallback, useEffect, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { Button, toast } from '@/components/system'
import { ListPane } from '@/shell/list-pane'
import { useOpenThread } from '@/shell/open-thread'
import { money } from '@/apps/powerbox'

export const Route = createFileRoute('/apps/')({ component: Apps })

type Want = { key: string; words: string; state: 'granted' | 'asked' | 'declined' | 'not asked'; card: string | null }
type App = {
  name: string
  problem: string | null
  manifest?: { title: string; revision: number } | null
  head?: string | null
  versions?: { hash: string; n: number | null; ui: boolean }[]
  release?: { hash: string; n: number | null; task: string | null } | null
  wants?: Want[]
  ai?: { period: string; spent: number; calls: number; month: number | null }
}

const STATE: Record<Want['state'], string> = { granted: 'Granted', asked: 'Asked', declined: 'Declined', 'not asked': 'Not asked' }

function Apps() {
  const [apps, setApps] = useState<App[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const thread = useOpenThread()
  const load = useCallback(async () => {
    const response = await fetch('/api/apps')
    const body = (await response.json().catch(() => null)) as { apps?: App[]; error?: string } | null
    if (!response.ok) return setError(body?.error ?? 'GET /api/apps answered ' + response.status)
    setError(null)
    setApps(body?.apps ?? [])
  }, [])
  useEffect(() => {
    void load()
    // Cards are answered elsewhere (the inbox): look again now and then, and when the tab comes back.
    const every = setInterval(() => void load(), 15_000)
    const back = () => document.visibilityState === 'visible' && void load()
    document.addEventListener('visibilitychange', back)
    return () => (clearInterval(every), document.removeEventListener('visibilitychange', back))
  }, [load])
  const act = async (app: string, what: 'revoke' | 'ask', want: Want) => {
    const response = await fetch('/api/apps/' + app + '/' + what, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ want: want.key }) })
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    if (!response.ok) toast({ children: (what === 'revoke' ? 'Not revoked: ' : 'Not asked: ') + (body?.error ?? response.status), tone: 'danger' })
    else toast({ children: what === 'revoke' ? 'Revoked. The app restarts without it.' : 'Asked again: a card is in your inbox.' })
    await load()
  }
  return (
    <ListPane title="Apps" foot={false}>
      <div data-testid="apps" className="flex flex-col gap-6 px-4 py-4">
        {error ? <p className="text-danger">{error}</p> : null}
        {apps && apps.length === 0 ? <p className="text-muted-foreground">No apps yet. An app is a doc in apps/ with a json#app block, its manifest.</p> : null}
        {(apps ?? []).map((app) => (
          <section key={app.name} data-app={app.name} className="flex flex-col gap-2">
            <header className="flex items-baseline gap-3">
              <h2 className="font-semibold text-text">
                <Link to="/apps/$name" params={{ name: app.name }} data-action="open-app">
                  {app.manifest?.title ?? app.name}
                </Link>
              </h2>
              <span className="font-mono text-mono-label text-muted-foreground">apps/{app.name}</span>
              <span data-testid="app-head" className="font-mono text-mono-label text-muted-foreground">
                {app.head ? 'head ' + app.head.slice(0, 12) + ' · ' + (app.versions?.length ?? 0) + ' versions' : 'no version at head'}
              </span>
            </header>
            {app.problem ? <p data-testid="app-problem" className="text-danger">Its manifest can't apply: {app.problem}</p> : null}
            {app.ai && app.ai.month !== null ? (
              <p data-testid="app-ai" className="font-mono text-mono-ui text-muted-foreground">
                AI {money(app.ai.spent)} of {money(app.ai.month)} in {app.ai.period} · {app.ai.calls} {app.ai.calls === 1 ? 'call' : 'calls'}
              </p>
            ) : null}
            {app.versions?.length ? (
              <p data-testid="app-versions" className="flex flex-wrap items-center gap-2 font-mono text-mono-ui text-muted-foreground">
                {app.versions.map((version) => {
                  const label = version.n ? 'v' + version.n : version.hash.slice(0, 8)
                  const live = version.hash === app.head
                  const asked = app.release?.hash === version.hash && app.release.task
                  return (
                    <span key={version.hash} data-version={label} data-live={live ? 'yes' : 'no'} className="inline-flex items-center gap-1">
                      <span className={live ? 'text-text' : undefined}>{label + (live ? ' (live)' : '')}</span>
                      {!live && version.ui ? (
                        <Link to="/apps/$name" params={{ name: app.name }} search={{ preview: label }} data-action="preview" className="underline">
                          preview
                        </Link>
                      ) : null}
                      {asked ? (
                        <button type="button" data-action="release" className="underline" onClick={() => thread.open(app.release!.task!)}>
                          release card #{app.release!.task}
                        </button>
                      ) : null}
                    </span>
                  )
                })}
              </p>
            ) : null}
            <ul className="flex flex-col divide-y divide-line rounded border border-line">
              {(app.wants ?? []).map((want) => (
                <li key={want.key} data-want={want.key} data-state={want.state} className="flex items-center gap-3 px-3 py-2">
                  <span className="w-20 shrink-0 font-mono text-mono-label text-muted-foreground">{STATE[want.state]}</span>
                  <span className="min-w-0 flex-1 text-text">{want.words}</span>
                  {want.state === 'granted' ? (
                    <Button size="sm" variant="secondary" data-action="revoke" onClick={() => void act(app.name, 'revoke', want)}>
                      Revoke
                    </Button>
                  ) : want.state === 'asked' && want.card ? (
                    <Button size="sm" variant="secondary" data-action="open" onClick={() => thread.open(want.card!)}>
                      Card #{want.card}
                    </Button>
                  ) : want.state === 'declined' ? (
                    <Button size="sm" variant="secondary" data-action="ask" onClick={() => void act(app.name, 'ask', want)}>
                      Ask again
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </ListPane>
  )
}
