// The telemetry tier (design/workbus.md §8.7): telemetry_sql, read-only Basin SQL over the org's run
// records and outcomes (telemetry.runs_v1, telemetry.outcomes_v1), checked first (telemetry/sql.ts):
// everyone's rows as numbers and labels only, or the seat's own rows whole. Bounded: ROWS rows, a
// timeout, and an answer cut to size. The token (BASIN_SQL_TOKEN: Basin SQL Read, Catalog Read, R2
// Read) is the app's; a seat never holds it.
import { z } from 'zod'

import { basinQuery } from '../telemetry/basin.ts'
import { answerOf, checkSql, PRIVATE_COLUMNS, ROWS, TABLES } from '../telemetry/sql.ts'
import type { Tool } from './types.ts'

export type TelemetryDeps = {
  seat: string
  token: string | null
  account: string | null
  bucket: string
  /** The transcripts store (runs.get): a seat reads its own runs' transcripts only. */
  transcripts?: { run(id: string): Promise<{ seq: number; kind: string; text: string; tool?: { name: string; ok?: boolean } }[]> }
  /** vite dev's stand-in for Basin SQL (BASIN_SQL_URL). */
  endpoint?: string | null
  timeoutMs?: number
  fetch?: typeof fetch
}

const Input = z.object({
  sql: z.string().min(1).max(4000),
  scope: z.enum(['all', 'mine']).optional(),
})

const RUNS_COLUMNS = 'seat, team, model, charter, started, ended, outcome (answered, ended, failed, aborted, over_budget), steps, tools (name, ms, ok), input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost (USD), cost_source'
const OUTCOMES_COLUMNS = 'at, kind (task, proposal, release, review, reaction), result (completed, failed, reopened, canceled, applied, declined, withdrawn, passed, sent_back, reacted, unreacted), seat, ms_to_done, cost, runs, charter, model, app'

export function telemetryTools(deps: TelemetryDeps): Tool<any>[] {
  const sql: Tool<z.infer<typeof Input>> = {
    name: 'telemetry_sql',
    description:
      "Run one read-only SQL query (Basin SQL, a SELECT) over the org's telemetry: " + TABLES.runs + ' (one row per harness operation: ' + RUNS_COLUMNS + ') and ' + TABLES.outcomes + ' (what happened to the work: ' + OUTCOMES_COLUMNS + '). ' +
      "scope 'all' (the default) reads every seat's rows as numbers and labels: it can't name " + PRIVATE_COLUMNS.join(', ') + " or use *. scope 'mine' reads only your own rows, any column. " +
      'At most ' + ROWS + ' rows come back: aggregate (GROUP BY seat, charter, day). A run can be in ' + TABLES.runs + ' twice after a resend: count(DISTINCT id) counts each once. Times are UTC timestamps.',
    input: Input,
    replay: 'safe',
    approval: 'never',
    async run(input, context) {
      const checked = checkSql(input.sql, deps.seat, input.scope ?? 'all')
      if (!checked.ok) return { text: 'Not run: ' + checked.why + '.', isError: true }
      if (!deps.token || (!deps.endpoint && !deps.account)) return { text: "Telemetry isn't set up on this deployment yet (no Basin SQL token or account).", isError: true }
      try {
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(deps.timeoutMs ?? 20_000)])
        const answer = await basinQuery({ account: deps.account ?? '', bucket: deps.bucket, token: deps.token, sql: checked.sql, endpoint: deps.endpoint ?? undefined, signal, fetch: deps.fetch })
        return { text: answerOf(answer.rows.slice(0, ROWS), answer.ms) }
      } catch (error) {
        return { text: (error instanceof Error ? error.message : String(error)).slice(0, 2000), isError: true }
      }
    },
  }
  // runs.get for a seat: its own runs' transcripts only. Another seat's transcript holds what that
  // seat read (its DMs, what its tools answered), which this seat's grants don't reach.
  const RunInput = z.object({ run: z.string().min(3).max(300) })
  const run: Tool<z.infer<typeof RunInput>> = {
    name: 'telemetry_run',
    description: "Read one of your own runs' transcripts (runs.get): its wake-up, what you said, each tool call and answer, and how it ended. run is a run's id, <your key>:<operation>, as " + TABLES.runs + "'s id has it (scope 'mine'). Only your own runs.",
    input: RunInput,
    replay: 'safe',
    approval: 'never',
    async run(input) {
      if (!input.run.startsWith(deps.seat + ':')) return { text: 'Not read: only your own runs (' + deps.seat + ':<operation>).', isError: true }
      if (!deps.transcripts) return { text: "Transcripts aren't kept on this deployment yet.", isError: true }
      const records = await deps.transcripts.run(input.run)
      if (!records.length) return { text: 'No transcript for ' + input.run + ': it ran before sessions were recorded, is more than 30 days old, or has no such id.' }
      let out = records.length + ' records'
      for (const record of records.filter((one) => one.kind !== 'prompt')) {
        const line = '\n#' + record.seq + ' ' + record.kind + (record.tool ? ' ' + record.tool.name + (record.tool.ok === false ? ' (error)' : '') : '') + ': ' + record.text.slice(0, 2000)
        if (out.length + line.length > 16_000) return { text: out + '\n… cut' }
        out += line
      }
      return { text: out }
    },
  }
  return [sql, run]
}
