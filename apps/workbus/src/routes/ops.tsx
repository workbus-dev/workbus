// Ops (design/workbus.md §8.7, §9.3): how the org's seats are doing, over the last days. Runs, spend,
// and outcomes per seat by day (TanStack Charts), cost per completed task, failures and lapses, and
// each app's AI spend, and what search's embedding costs per board. Read from GET /api/ops (the board's owner alone): the Seats' runs, the Watch's
// outcomes and facts, and the AppHosts. Basin SQL is for analysis and the seats' telemetry tool.
import { useEffect, useMemo, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { barY, colorLegend, defineChart } from '@tanstack/charts'
import { scaleBand } from '@tanstack/charts/scales/band'
import { scaleLinear } from '@tanstack/charts/scales/linear'
import { tooltip } from '@tanstack/charts/tooltip'
import { Chart } from '@tanstack/charts/react'
import { ListPane } from '@/shell/list-pane'
import { toast } from '@/components/system'
import { useOpenThread } from '@/shell/open-thread'
import { usd } from '@/routes/seats.$key'
import type { Ops } from '@/ops/model'

export const Route = createFileRoute('/ops')({ component: OpsPage })

const SPANS = [7, 14, 30] as const
const short = (day: string) => day.slice(5)
const minutes = (ms: number | null) => (ms === null ? '—' : ms < 60_000 ? Math.round(ms / 1000) + 's' : Math.round(ms / 60_000) + 'm')

function useOps(days: number) {
  const [ops, setOps] = useState<Ops | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    const read = async () => {
      const response = await fetch('/api/ops?days=' + days)
      const body = (await response.json().catch(() => null)) as (Ops & { error?: string }) | null
      if (!live) return
      if (!response.ok || !body) return setError(body?.error ?? 'GET /api/ops answered ' + response.status)
      setError(null)
      setOps(body)
    }
    void read()
    const timer = setInterval(read, 30_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [days])
  return { ops, error }
}

type Bar = { day: string; series: string; value: number }

/** Every day once for each series, zeros where none: a day with nothing still has its place on the axis. */
const byDay = (days: readonly string[], rows: readonly Bar[]): Bar[] => {
  const series = [...new Set(rows.map((row) => row.series))]
  const total = new Map<string, number>()
  for (const row of rows) total.set(row.day + ' ' + row.series, (total.get(row.day + ' ' + row.series) ?? 0) + row.value)
  return days.flatMap((day) => series.map((one) => ({ day, series: one, value: total.get(day + ' ' + one) ?? 0 })))
}

function Bars({ rows, label, format }: { rows: readonly Bar[]; label: string; format?: (value: number) => string }) {
  const definition = useMemo(
    () =>
      defineChart({
        marks: [barY(rows.map((row) => ({ ...row, day: short(row.day) })), { x: 'day', y: 'value', color: 'series' })],
        scales: {
          x: { scale: () => scaleBand().padding(0.2) },
          y: { scale: scaleLinear, nice: true, grid: true, axis: { label, ...(format ? { ticks: { format } } : {}) } },
        },
        color: { legend: colorLegend({}) },
        tooltip,
      }),
    [rows, label, format],
  )
  return <Chart definition={definition} height={220} ariaLabel={label} />
}

function Section({ title, children, testid }: { title: string; children: React.ReactNode; testid?: string }) {
  return (
    <section data-testid={testid} className="flex flex-col gap-2">
      <h2 className="font-mono text-mono-label tracking-[0.07em] text-muted-foreground uppercase">{title}</h2>
      {children}
    </section>
  )
}

function OpsPage() {
  const [days, setDays] = useState<number>(14)
  const { ops, error } = useOps(days)
  const { open } = useOpenThread()
  const money = (value: number) => usd(value)
  return (
    <ListPane title="Ops" label="Ops" foot={false}>
      <div data-testid="ops" className="mx-auto flex max-w-[1080px] flex-col gap-6 px-6 py-6">
        <div className="flex items-center gap-2 font-mono text-mono-ui">
          <button type="button" data-testid="ops-weekly" className="mr-3 rounded border border-line px-2 py-0.5 text-text hover:bg-raised" onClick={() => {
            void fetch('/api/weekly', { method: 'POST' }).then(async (response) => {
              const body = (await response.json().catch(() => null)) as { thread?: string | null; error?: string } | null
              toast(response.ok && body?.thread ? { children: 'The weekly review started: the operator is reading the week in ops/weekly (#' + body.thread + ').' } : { children: 'Not started: ' + (body?.error ?? response.status), tone: 'danger' })
            })
          }}>
            Run the weekly review now
          </button>
          {SPANS.map((span) => (
            <button key={span} type="button" data-span={span} aria-pressed={days === span} onClick={() => setDays(span)} className={'rounded px-2 py-0.5 ' + (days === span ? 'bg-raised text-text' : 'text-muted-foreground hover:text-text')}>
              {span} days
            </button>
          ))}
        </div>
        {!ops ? (
          <p className="text-sm text-muted-foreground">{error ? "Couldn't read Ops: " + error : 'Reading…'}</p>
        ) : (
          <>
            <div data-testid="ops-totals" data-runs={ops.totals.runs} data-cost={ops.totals.cost} data-completed={ops.totals.completed} className="flex flex-wrap gap-x-5 gap-y-1 font-mono text-mono-ui text-muted-foreground">
              <span>{ops.totals.runs} runs</span>
              <span>{money(ops.totals.cost)} spent</span>
              <span>{ops.totals.completed} tasks done</span>
              <span>{ops.totals.failed} failed</span>
              <span>{ops.totals.lapsed} lapsed</span>
              <span>since {ops.since.slice(0, 10)}</span>
            </div>
            <Section title="Spend per seat, by day" testid="ops-spend">
              <Bars rows={ops.runs.map((row) => ({ day: row.day, series: row.seat, value: row.cost }))} label="USD" format={money} />
            </Section>
            <Section title="Runs per seat, by day" testid="ops-runs">
              <Bars rows={ops.runs.map((row) => ({ day: row.day, series: row.seat, value: row.runs }))} label="Runs" />
            </Section>
            <Section title="Outcomes, by day" testid="ops-outcomes">
              {ops.outcomes.length ? <Bars rows={byDay(ops.days, ops.outcomes.map((row) => ({ day: row.day, series: row.result, value: row.count })))} label="Outcomes" /> : <p className="text-[13px] text-muted-foreground">No outcomes in these days.</p>}
            </Section>
            <Section title="Cost per completed task" testid="ops-completed">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="text-left font-mono text-mono-label text-muted-foreground uppercase">
                    <th className="py-1 font-normal">Seat</th>
                    <th className="py-1 text-right font-normal">Tasks</th>
                    <th className="py-1 text-right font-normal">Cost</th>
                    <th className="py-1 text-right font-normal">Per task</th>
                    <th className="py-1 text-right font-normal">Time to done</th>
                  </tr>
                </thead>
                <tbody>
                  {ops.completed.map((row) => (
                    <tr key={row.seat} data-seat={row.seat} data-per-task={row.perTask ?? ''} className="border-t border-line">
                      <td className="py-1">
                        <Link to="/seats/$key" params={{ key: row.seat }} className="underline underline-offset-2">@{row.seat}</Link>
                      </td>
                      <td className="py-1 text-right font-mono tabular-nums">{row.tasks}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{money(row.cost)}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{row.perTask === null ? '—' : money(row.perTask)}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{minutes(row.meanMsToDone)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {ops.completed.length ? null : <p className="text-[13px] text-muted-foreground">No tasks completed in these days.</p>}
            </Section>
            <Section title="By charter: each seat before and after a change" testid="ops-charters">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="text-left font-mono text-mono-label text-muted-foreground uppercase">
                    <th className="py-1 font-normal">Seat</th>
                    <th className="py-1 font-normal">Charter</th>
                    <th className="py-1 font-normal">From</th>
                    <th className="py-1 text-right font-normal">Runs</th>
                    <th className="py-1 text-right font-normal">Completed</th>
                    <th className="py-1 text-right font-normal">Failed</th>
                    <th className="py-1 text-right font-normal">Per task</th>
                    <th className="py-1 text-right font-normal">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {ops.charters.map((row) => (
                    <tr key={row.seat + ' ' + row.charter} data-seat={row.seat} data-charter={row.charter ?? ''} data-runs={row.runs} data-completed={row.completed} className="border-t border-line">
                      <td className="py-1">@{row.seat}</td>
                      <td className="py-1 font-mono">rev {row.charter ?? '—'}</td>
                      <td className="py-1 font-mono text-mono-label text-muted-foreground">{row.first.slice(5, 16).replace('T', ' ')}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{row.runs}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{row.completed}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{row.failedTasks + row.failed}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{row.perTask === null ? '—' : money(row.perTask)}</td>
                      <td className="py-1 text-right font-mono tabular-nums">{money(row.cost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
            <Section title="Failures and lapses" testid="ops-failures">
              {ops.failures.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">None in these days.</p>
              ) : (
                <ul className="flex flex-col">
                  {ops.failures.slice(0, 50).map((failure, index) => (
                    <li key={index} data-kind={failure.kind} className="flex gap-2 border-b border-line py-1 text-[13px]">
                      <span className="w-28 flex-none font-mono text-mono-label text-muted-foreground">{new Date(failure.at).toISOString().slice(5, 16).replace('T', ' ')}</span>
                      <span className="w-20 flex-none font-mono text-mono-label">{failure.kind === 'expired' ? 'lapsed' : failure.kind === 'run_failed' ? 'run failed' : 'failed'}</span>
                      <span className="w-16 flex-none font-mono text-mono-label">{failure.seat ? '@' + failure.seat : ''}</span>
                      {failure.task ? (
                        <button type="button" className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => open(failure.task!)}>{failure.text}</button>
                      ) : (
                        <span className="min-w-0 flex-1 truncate">{failure.text}</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            <Section title="Search's embedding" testid="ops-search">
              {!ops.search?.length ? (
                <p className="text-[13px] text-muted-foreground">No boards are searched.</p>
              ) : (
                <table className="w-full text-[13px]">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th className="py-1 font-normal">Board</th>
                      <th className="py-1 text-right font-normal">Embedded</th>
                      <th className="py-1 text-right font-normal">Indexing</th>
                      <th className="py-1 text-right font-normal">Queries</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ops.search.map((board) => (
                      <tr key={board.board} data-board={board.board} className="border-t border-line">
                        <td className="py-1">
                          /b/{board.board}
                          {board.model ? <span className="ml-2 font-mono text-mono-ui text-muted-foreground">{board.model.replace(/^@cf\//, '')}</span> : null}
                        </td>
                        {board.error ? (
                          <td colSpan={3} className="py-1 text-right text-muted-foreground">couldn't be read: {board.error}</td>
                        ) : !board.on ? (
                          <td colSpan={3} className="py-1 text-right text-muted-foreground">by words only</td>
                        ) : (
                          <>
                            <td className="py-1 text-right font-mono tabular-nums">{board.embedded}{board.pending ? ' (+' + board.pending + ' to go)' : ''}</td>
                            <td className="py-1 text-right font-mono tabular-nums" data-testid="search-index-cost">{usd(board.index.usd)} · {board.index.tokens.toLocaleString()} tokens</td>
                            <td className="py-1 text-right font-mono tabular-nums" data-testid="search-query-cost">{usd(board.query.usd)} · {board.query.calls} {board.query.calls === 1 ? 'query' : 'queries'}</td>
                          </>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {ops.search?.some((board) => board.estimated) ? <p className="mt-1 text-[12px] text-muted-foreground">Some of it estimated: a model that reported no usage.</p> : null}
            </Section>
            <Section title="Ask and Summarize" testid="ops-assist">
              {!ops.assist ? (
                <p className="text-[13px] text-muted-foreground">Their spend couldn't be read.</p>
              ) : (
                <table className="w-full text-[13px]">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      <th className="py-1 font-normal"></th>
                      <th className="py-1 text-right font-normal">Today</th>
                      <th className="py-1 text-right font-normal">This month</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(['ask', 'summarize'] as const).map((kind) => (
                      <tr key={kind} data-assist={kind} className="border-t border-line">
                        <td className="py-1">{kind === 'ask' ? 'Ask' : 'Summarize'}</td>
                        <td className="py-1 text-right font-mono tabular-nums" data-testid={'assist-' + kind + '-today'}>{usd(ops.assist!.today[kind].cost)} · {ops.assist!.today[kind].calls} {ops.assist!.today[kind].calls === 1 ? 'call' : 'calls'}</td>
                        <td className="py-1 text-right font-mono tabular-nums" data-testid={'assist-' + kind + '-month'}>{usd(ops.assist!.thisMonth[kind].cost)} · {ops.assist!.thisMonth[kind].calls} {ops.assist!.thisMonth[kind].calls === 1 ? 'call' : 'calls'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
            <Section title="Apps' AI spend, this month" testid="ops-apps">
              {ops.apps.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">No apps.</p>
              ) : (
                <table className="w-full text-[13px]">
                  <tbody>
                    {ops.apps.map((app) => (
                      <tr key={app.name} data-app={app.name} className="border-t border-line">
                        <td className="py-1">
                          <Link to="/apps/$name" params={{ name: app.name }} className="underline underline-offset-2">{app.title}</Link>
                        </td>
                        <td className="py-1 text-right font-mono tabular-nums">{app.calls} calls</td>
                        <td className="py-1 text-right font-mono tabular-nums">{money(app.spent)}{app.month !== null ? ' of ' + money(app.month) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Section>
          </>
        )}
      </div>
    </ListPane>
  )
}
