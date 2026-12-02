// The telemetry tool's SQL (design/workbus.md §8.7): a seat's read-only Basin SQL over runs_v1 and
// outcomes_v1, checked before it runs. One SELECT (or WITH … SELECT), no comments, only the two
// tables, at most ROWS rows. What a seat may see: runs and outcomes name threads, tasks, requests,
// and channels, some in private DMs, and an error or a subject can quote what was said. So a query
// over everyone's rows (scope 'all') may name only the numbers and labels (seat, team, model,
// charter, times, counts, cost, outcome, kind, result, app), never those pointers, and never *; a
// query over the seat's own rows (scope 'mine') may name any column, since each table is read
// through a WHERE seat = '<its key>' the tool writes. Pure, so it's checked in node (telemetry-sql-check.ts).

export const TABLES = { runs: 'telemetry.runs_v1', outcomes: 'telemetry.outcomes_v1' } as const
/** The most rows a query answers: a LIMIT above it, or none, becomes this. */
export const ROWS = 200

/** Columns that point into the board (and may be private) or quote it: a scope 'all' query can't name them. */
export const PRIVATE_COLUMNS = ['id', 'thread', 'task', 'operation', 'request', 'channel', 'actor', 'subject', 'emoji', 'error', 'log_ids']

const WRITES = /\b(insert|update|delete|merge|drop|create|alter|truncate|copy|attach|detach|grant|revoke|call|execute|exec|set|pragma|vacuum|load|install|export|import)\b/i

export type Scope = 'all' | 'mine'
export type Checked = { ok: true; sql: string } | { ok: false; why: string }

/** The SQL with its string literals blanked (their content can't be taken for a table or a column). */
const blankStrings = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''")

/**
 * A seat's query, checked and made safe to run: its tables, its columns for the scope, its rows
 * bounded; for 'mine', each table read through the seat's own rows.
 */
export function checkSql(input: string, seat: string, scope: Scope = 'all'): Checked {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(seat)) return { ok: false, why: 'no seat' }
  let sql = input.trim().replace(/;\s*$/, '')
  if (!sql) return { ok: false, why: 'the query is empty' }
  if (sql.length > 4000) return { ok: false, why: 'the query is over 4000 characters' }
  if (/--|\/\*|\*\//.test(sql)) return { ok: false, why: 'no comments' }
  const bare = blankStrings(sql)
  if (bare.includes(';')) return { ok: false, why: 'one statement only' }
  if (!/^(select|with)\b/i.test(bare)) return { ok: false, why: 'a SELECT (or WITH … SELECT) only' }
  if (WRITES.test(bare)) return { ok: false, why: 'read-only: ' + WRITES.exec(bare)![0].toUpperCase() + " isn't allowed" }
  if (/"/.test(bare)) return { ok: false, why: 'no quoted identifiers' }
  // Tables: every schema.table named is one of the two, and every FROM or JOIN reads one of them or a WITH's name.
  const ctes = new Set([...bare.matchAll(/(?:\bwith|,)\s+([a-z_][a-z0-9_]*)\s+as\s*\(/gi)].map((m) => m[1]!.toLowerCase()))
  for (const [, schema, table] of bare.matchAll(/\b([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b/gi)) {
    const name = (schema + '.' + table).toLowerCase()
    if (schema!.toLowerCase() === 'telemetry' && !Object.values(TABLES).includes(name as never)) return { ok: false, why: name + " isn't a table you may read: " + Object.values(TABLES).join(', ') }
  }
  for (const [, target] of bare.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_.]*|\()/gi)) {
    const name = target!.toLowerCase()
    if (name === '(' || ctes.has(name) || Object.values(TABLES).includes(name as never)) continue
    return { ok: false, why: name + " isn't a table you may read: " + Object.values(TABLES).join(', ') }
  }
  if (!Object.values(TABLES).some((table) => bare.toLowerCase().includes(table))) return { ok: false, why: 'read ' + Object.values(TABLES).join(' or ') }
  if (scope === 'all') {
    // count(*) and count(DISTINCT id) (Basin may hold a row twice after a resend) are numbers, not pointers.
    const counted = bare.replace(/count\s*\(\s*\*\s*\)/gi, 'count(1)').replace(/count\s*\(\s*distinct\s+id\s*\)/gi, 'count(1)')
    if (/\*/.test(counted)) return { ok: false, why: "no *: over every seat's rows, name the columns (scope 'mine' reads your own rows whole)" }
    const words = new Set(counted.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? [])
    const named = PRIVATE_COLUMNS.filter((column) => words.has(column))
    if (named.length) return { ok: false, why: named.join(', ') + ": over every seat's rows these can't be read, since they point into threads (some private) or quote them. Use scope 'mine' for your own rows" }
  }
  // The seat's own rows: each table through a WHERE on seat (its key, a checked word: nothing to quote).
  if (scope === 'mine') for (const table of Object.values(TABLES)) sql = sql.replace(new RegExp('\\b' + table.replace('.', '\\.') + '\\b', 'gi'), '(SELECT * FROM ' + table + " WHERE seat = '" + seat + "')")
  // Its rows bounded: a final LIMIT above ROWS, or none, becomes ROWS.
  const limit = /\blimit\s+(\d+)\s*$/i.exec(sql)
  if (limit) {
    if (Number(limit[1]) > ROWS) sql = sql.slice(0, limit.index) + 'LIMIT ' + ROWS
  } else sql += ' LIMIT ' + ROWS
  return { ok: true, sql }
}

/** A query's answer as the model reads it: its rows as JSON lines, cut to most characters. */
export function answerOf(rows: readonly Record<string, unknown>[], ms: number, most = 16_000): string {
  const head = rows.length + (rows.length === 1 ? ' row' : ' rows') + ' in ' + ms + ' ms' + (rows.length >= ROWS ? ' (the most a query answers: aggregate, or narrow it)' : '')
  let out = head
  for (const row of rows) {
    const line = '\n' + JSON.stringify(row)
    if (out.length + line.length > most) return out + '\n… cut: ' + (rows.length - out.split('\n').length + 1) + ' more rows'
    out += line
  }
  return out
}
