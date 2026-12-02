// Evals (design/workbus.md §8.4): a seat's eval set and its runs, the board's owner alone (GET and
// POST /api/evals/<seat>). The set: each case, why it's there (completed, +1'd, added), its run's
// transcript, and its checks, each marked trusted once a seeded regression has failed it. Build the
// set, drop a case, add a check (a judge check with a rubric too), calibrate with a seeded
// regression, and run the seat as it is against a candidate charter or model, under a spend cap.
// A run's result: each case's verdict per variant, its checks, and the cost.
import { useCallback, useEffect, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { Button, toast } from '@/components/system'
import { ListPane } from '@/shell/list-pane'
import { useSeats } from '@/seats/use-seats'
import { usd } from '@/routes/seats.$key'
import type { Case, CaseResult } from '@/evals/model'

export const Route = createFileRoute('/evals')({
  component: EvalsPage,
  validateSearch: (search: Record<string, unknown>) => ({ seat: typeof search.seat === 'string' ? search.seat : undefined }),
})

type RunRow = { id: string; kind: 'calibrate' | 'compare'; state: string; spent: number; cap: number; created: string; finished: string | null; candidate: { charter?: string; model?: string } }
type RunResult = RunRow & { results: CaseResult[]; summary: { text: string } }
type Listed = { cases: (Case & { dropped: boolean })[]; runs: RunRow[] }

/** A case's ask, in a line: the wake-up's quoted message, its mentions by handle. */
const askOf = (wake: string) => (wake.split('\n').find((line) => line.startsWith('>'))?.slice(1).trim() ?? wake.slice(0, 120)).replace(/@\[worker:workbus-app\+([a-z0-9-]+)\]/g, '@$1')

const VERDICT_TONE: Record<string, string> = { pass: 'text-success', fail: 'text-danger', unproven: 'text-muted-foreground', skipped: 'text-muted-foreground', error: 'text-danger' }

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const answer = (await response.json().catch(() => null)) as any
  if (!response.ok) throw new Error(answer?.error ?? method + ' ' + path + ' answered ' + response.status)
  return answer
}

function EvalsPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const seats = useSeats().seats.filter((one) => one.state !== 'retired')
  const seat = search.seat ?? seats[0]?.key ?? null
  const [listed, setListed] = useState<Listed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [result, setResult] = useState<RunResult | null>(null)
  const [charter, setCharter] = useState('')
  const [model, setModel] = useState('')
  const [cap, setCap] = useState('0.5')
  const load = useCallback(async () => {
    if (!seat) return
    try {
      setListed(await call('GET', '/api/evals/' + seat))
      setError(null)
    } catch (failed) {
      setError(failed instanceof Error ? failed.message : String(failed))
    }
  }, [seat])
  useEffect(() => {
    void load()
    const timer = setInterval(load, 10_000)
    return () => clearInterval(timer)
  }, [load])
  useEffect(() => {
    if (!seat || !open) return setResult(null)
    let live = true
    const read = () => call('GET', '/api/evals/' + seat + '/runs/' + open).then((answer) => live && setResult(answer), () => undefined)
    void read()
    const timer = setInterval(read, 5_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [seat, open])
  const act = async (what: string, method: string, path: string, body?: unknown) => {
    try {
      const answer = await call(method, path, body)
      toast({ children: what })
      await load()
      return answer
    } catch (failed) {
      toast({ children: failed instanceof Error ? failed.message : String(failed), tone: 'danger' })
      return null
    }
  }
  const cases = listed?.cases.filter((one) => !one.dropped) ?? []
  return (
    <ListPane title="Evals" label="Evals" foot={false}>
      <div data-testid="evals" data-seat={seat ?? ''} className="mx-auto flex max-w-[1080px] flex-col gap-6 px-6 py-6">
        <div className="flex flex-wrap items-center gap-2 font-mono text-mono-ui">
          {seats.map((one) => (
            <button key={one.key} type="button" data-seat-key={one.key} aria-pressed={one.key === seat} onClick={() => void navigate({ search: { seat: one.key } })} className={'rounded px-2 py-0.5 ' + (one.key === seat ? 'bg-raised text-text' : 'text-muted-foreground hover:text-text')}>
              @{one.key}
            </button>
          ))}
        </div>
        {error ? <p className="text-sm text-muted-foreground">Couldn't read evals: {error}</p> : null}
        <section className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <h2 className="font-mono text-mono-label tracking-[0.07em] text-muted-foreground uppercase">The set ({cases.length})</h2>
            <Button data-testid="evals-build" size="sm" variant="secondary" onClick={() => void act('Built the set from what went well', 'POST', '/api/evals/' + seat + '/cases/build', {})}>
              Build from what went well
            </Button>
          </div>
          <table data-testid="evals-cases" className="w-full text-[13px]">
            <tbody>
              {cases.map((one) => (
                <tr key={one.id} data-case={one.id} className="border-t border-line align-top">
                  <td className="w-24 py-1.5 font-mono text-mono-label text-muted-foreground">{one.why}</td>
                  <td className="py-1.5">
                    <div className="truncate">{askOf(one.wake)}</div>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {one.checks.map((check) => (
                        <span key={check.id} data-check={check.id} data-trusted={check.trusted ? 'yes' : 'no'} title={check.trusted ? 'trusted: a seeded regression (' + check.trusted + ') failed it' : 'not trusted yet: no seeded regression has failed it'} className={'rounded border px-1.5 font-mono text-mono-label ' + (check.trusted ? 'border-line-strong text-text' : 'border-dashed border-line text-muted-foreground')}>
                          {check.kind === 'judge' ? 'judge: ' + check.rubric.slice(0, 40) : check.kind === 'contains' ? 'says ' + JSON.stringify(check.text) : 'tool' in check ? check.kind.replace('_', ' ') + ' ' + check.tool : check.kind.replace('_', ' ')}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="w-56 py-1.5 text-right font-mono text-mono-label">
                    <Link to="/runs/$id" params={{ id: one.run }} className="underline underline-offset-2">transcript</Link>
                    {' · '}
                    <button type="button" className="underline underline-offset-2" onClick={() => {
                      const rubric = window.prompt('A rubric for the judge: what a good run does here')
                      if (rubric) void act('Added a judge check', 'POST', '/api/evals/' + seat + '/cases/' + one.id + '/checks', { kind: 'judge', rubric })
                    }}>judge</button>
                    {' · '}
                    <button type="button" className="underline underline-offset-2" onClick={() => {
                      const text = window.prompt('The reply or result says:')
                      if (text) void act('Added a check', 'POST', '/api/evals/' + seat + '/cases/' + one.id + '/checks', { kind: 'contains', text })
                    }}>says</button>
                    {' · '}
                    <button type="button" className="underline underline-offset-2" onClick={() => void act('Dropped the case', 'POST', '/api/evals/' + seat + '/cases/' + one.id + '/drop')}>drop</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {cases.length === 0 ? <p className="text-[13px] text-muted-foreground">No cases yet. Build the set from the seat's work that went well (tasks completed and never reopened, messages +1'd).</p> : null}
        </section>
        <section className="flex flex-col gap-2">
          <h2 className="font-mono text-mono-label tracking-[0.07em] text-muted-foreground uppercase">Run</h2>
          <textarea data-testid="evals-charter" value={charter} onChange={(event) => setCharter(event.target.value)} placeholder="A candidate charter (the whole text), or for calibrate a seeded regression; empty: calibrate does nothing at all" className="h-28 w-full rounded border border-line bg-transparent p-2 font-mono text-[12px]" />
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <input data-testid="evals-model" value={model} onChange={(event) => setModel(event.target.value)} placeholder="model (optional), e.g. anthropic/claude-haiku-5.5" className="w-72 rounded border border-line bg-transparent px-2 py-1 font-mono text-[12px]" />
            <label className="flex items-center gap-1 font-mono text-mono-label text-muted-foreground">cap $<input data-testid="evals-cap" value={cap} onChange={(event) => setCap(event.target.value)} className="w-16 rounded border border-line bg-transparent px-1 py-1 text-[12px]" /></label>
            <Button data-testid="evals-calibrate" size="sm" variant="secondary" onClick={() => void act('Calibrating with a seeded regression', 'POST', '/api/evals/' + seat + '/calibrate', { ...(charter.trim() ? { charter } : {}), cap: Number(cap) }).then((run) => run?.id && setOpen(run.id))}>
              Calibrate
            </Button>
            <Button data-testid="evals-run" size="sm" onClick={() => void act('Running the candidate', 'POST', '/api/evals/' + seat + '/run', { ...(charter.trim() ? { charter } : {}), ...(model.trim() ? { model: model.trim() } : {}), cap: Number(cap) }).then((run) => run?.id && setOpen(run.id))}>
              Run against the current
            </Button>
          </div>
        </section>
        <section className="flex flex-col gap-2">
          <h2 className="font-mono text-mono-label tracking-[0.07em] text-muted-foreground uppercase">Runs</h2>
          <ul data-testid="evals-runs" className="flex flex-col">
            {(listed?.runs ?? []).map((run) => (
              <li key={run.id} data-run={run.id} data-state={run.state} className="flex gap-3 border-b border-line py-1 font-mono text-mono-label">
                <button type="button" className="underline underline-offset-2" onClick={() => setOpen(run.id === open ? null : run.id)}>{run.id}</button>
                <span>{run.kind}</span>
                <span className={run.state === 'failed' ? 'text-danger' : 'text-muted-foreground'}>{run.state}</span>
                <span>{usd(run.spent)} of {usd(run.cap)}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{run.candidate.model ?? ''} {run.candidate.charter ?? ''}</span>
              </li>
            ))}
          </ul>
        </section>
        {result ? (
          <section data-testid="evals-result" data-run={result.id} data-state={result.state} className="flex flex-col gap-2">
            <h2 className="font-mono text-mono-label tracking-[0.07em] text-muted-foreground uppercase">Run {result.id}</h2>
            <p data-testid="evals-summary" className="text-[13px]">{result.summary.text}</p>
            <table className="w-full text-[13px]">
              <tbody>
                {result.results.map((row) => {
                  const one = listed?.cases.find((item) => item.id === row.case)
                  return (
                    <tr key={row.case} data-result-case={row.case} className="border-t border-line align-top">
                      <td className="py-1.5">{one ? askOf(one.wake) : row.case}</td>
                      {row.variants.map((variant) => (
                        <td key={variant.label} data-variant={variant.label} data-verdict={variant.verdict} className="w-48 py-1.5">
                          <div className={'font-mono text-mono-label ' + (VERDICT_TONE[variant.verdict] ?? '')}>
                            {variant.label}: {variant.verdict} · {usd(variant.cost)}
                          </div>
                          {variant.checks.map((check) => (
                            <div key={check.id} className="text-[12px] text-muted-foreground" title={check.why}>
                              {check.ok ? '✓' : '✗'} {check.id}{check.trusted ? '' : ' (untrusted)'}
                            </div>
                          ))}
                          {variant.error ? <div className="text-[12px] text-danger">{variant.error}</div> : null}
                          {variant.thread ? <div className="text-[12px] text-muted-foreground">on /b/evals #{variant.thread}</div> : null}
                        </td>
                      ))}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </section>
        ) : null}
      </div>
    </ListPane>
  )
}
