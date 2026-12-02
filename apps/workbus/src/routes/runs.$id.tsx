// A run's transcript (design/workbus.md §8.1, runs.get): what the seat was given and did in one
// operation, as its Session recorded it to K2 and the transcripts store kept it. The system prompt
// (when it changed), the wake-up, the model's text, each tool call with its arguments and each
// answer, and how it ended. Sessions can hold what private DMs said: GET /api/runs/<id> answers the
// board's owner alone.
import { useEffect, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ListPane } from '@/shell/list-pane'
import { useOpenThread } from '@/shell/open-thread'
import { usd } from '@/routes/seats.$key'
import type { TranscriptRecord } from '@/transcripts/record'

export const Route = createFileRoute('/runs/$id')({ component: RunPage })

type RunRecord = { id: string; seat: string; thread: string; task: string | null; model: string; charter: string | null; started: string; ended: string; outcome: string; steps: number; cost: number; error: string | null }

const LABEL: Record<TranscriptRecord['kind'], string> = { prompt: 'System prompt', user: 'Wake-up', assistant: 'Said', tool_call: 'Called', tool_result: 'Answer', end: 'Ended' }
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function RunPage() {
  const { id } = Route.useParams()
  const [state, setState] = useState<{ run: RunRecord | null; records: TranscriptRecord[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { open } = useOpenThread()
  useEffect(() => {
    let live = true
    void fetch('/api/runs/' + encodeURIComponent(id)).then(async (response) => {
      const body = (await response.json().catch(() => null)) as { run?: RunRecord | null; records?: TranscriptRecord[]; error?: string } | null
      if (!live) return
      if (!response.ok) return setError(body?.error ?? 'GET /api/runs answered ' + response.status)
      setState({ run: body?.run ?? null, records: body?.records ?? [] })
    })
    return () => {
      live = false
    }
  }, [id])
  const run = state?.run
  return (
    <ListPane title={'Run ' + id} label={'Run ' + id} foot={false}>
      <div data-testid="run" data-run={id} className="mx-auto flex max-w-[960px] flex-col gap-4 px-6 py-6">
        {!state ? (
          <p className="text-sm text-muted-foreground">{error ? "Couldn't read it: " + error : 'Reading its transcript…'}</p>
        ) : (
          <>
            {run ? (
              <div data-testid="run-facts" className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-mono-ui text-muted-foreground">
                <Link to="/seats/$key" params={{ key: run.seat }} className="underline underline-offset-2">@{run.seat}</Link>
                <button type="button" className="underline underline-offset-2" onClick={() => open(run.thread)}>#{run.thread}</button>
                <span>{run.outcome.replace('_', ' ')}</span>
                <span>{usd(run.cost)}</span>
                <span>{run.steps} steps</span>
                <span>{run.model}</span>
                {run.charter ? <span>charter rev {run.charter}</span> : null}
                <span>{time(run.started)} to {time(run.ended)}</span>
              </div>
            ) : null}
            {state.records.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">No transcript for this run: it ran before sessions were recorded, or it's more than 30 days old.</p>
            ) : (
              <ol data-testid="transcript" className="flex flex-col">
                {state.records.map((record) => (
                  <li key={record.session + '#' + record.seq} data-kind={record.kind} data-seq={record.seq} className="flex flex-col gap-1 border-b border-line py-2">
                    <div className="flex gap-2 font-mono text-mono-label text-muted-foreground">
                      <span>{time(record.at)}</span>
                      <span className="text-text">{LABEL[record.kind]}</span>
                      {record.tool ? <span>{record.tool.name}{record.tool.ok === false ? ' (error)' : ''}</span> : null}
                      {record.cut ? <span>cut from {record.cut} characters</span> : null}
                      {record.end ? <span>{usd(record.end.cost)} · {record.end.steps} steps</span> : null}
                    </div>
                    {record.kind === 'prompt' ? (
                      <details>
                        <summary className="cursor-default text-[13px] text-muted-foreground">{record.text.length} characters</summary>
                        <pre className="text-[12px] whitespace-pre-wrap">{record.text}</pre>
                      </details>
                    ) : (
                      <pre className="font-sans text-[13px] whitespace-pre-wrap text-body">{record.text}</pre>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </ListPane>
  )
}
