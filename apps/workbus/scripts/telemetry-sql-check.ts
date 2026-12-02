// The telemetry tool (src/telemetry/sql.ts, src/harness/telemetry.ts), in node: which queries a seat
// may run and how they're made safe (read-only, the two tables, the scope's columns, the seat's own
// rows, bounded rows), what the tool sends Basin SQL and answers, and runs.get for a seat's own runs only.
//   node scripts/telemetry-sql-check.ts
import { checkSql, ROWS, answerOf } from '../src/telemetry/sql.ts'
import { telemetryTools } from '../src/harness/telemetry.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400))))
}
const ok = (sql: string, scope: 'all' | 'mine' = 'all') => checkSql(sql, 'op', scope)
const refused = (sql: string, scope: 'all' | 'mine' = 'all') => {
  const answer = ok(sql, scope)
  return answer.ok ? null : answer.why
}

// -- what runs, and how it's bounded ---------------------------------------------------------------------
const perSeat = ok('SELECT seat, count(DISTINCT id) AS runs, sum(cost) AS cost FROM telemetry.runs_v1 GROUP BY seat')
check(perSeat.ok && perSeat.sql.endsWith('LIMIT ' + ROWS), "an aggregate over everyone's runs runs, with LIMIT " + ROWS + ' added', perSeat)
check(ok('SELECT seat, count(*) AS n FROM telemetry.outcomes_v1 WHERE result = \'failed\' GROUP BY seat ORDER BY n DESC LIMIT 5').ok && (ok('SELECT seat FROM telemetry.runs_v1 LIMIT 5') as any).sql.endsWith('LIMIT 5'), 'a LIMIT under the most stays')
check((ok('SELECT seat FROM telemetry.runs_v1 LIMIT 5000') as any).sql.endsWith('LIMIT ' + ROWS), 'a LIMIT over it is cut to ' + ROWS)
check(ok('WITH days AS (SELECT seat, cost FROM telemetry.runs_v1) SELECT seat, sum(cost) FROM days GROUP BY seat').ok, 'WITH … SELECT, reading its own name')
check(ok('select charter, avg(ms_to_done) from telemetry.outcomes_v1 where seat = \'ada\' and kind = \'task\' group by charter;').ok, "a trailing ';' is fine")

// -- what doesn't --------------------------------------------------------------------------------------------
check(refused('DELETE FROM telemetry.runs_v1')?.includes('SELECT') === true, 'a DELETE', refused('DELETE FROM telemetry.runs_v1'))
check(refused('SELECT 1 FROM telemetry.runs_v1; DROP TABLE telemetry.runs_v1')?.includes('one statement') === true, 'two statements')
check(refused('WITH x AS (SELECT seat FROM telemetry.runs_v1) INSERT INTO y SELECT * FROM x')?.includes('read-only') === true, 'a write behind a WITH')
check(refused('SELECT seat FROM telemetry.runs_v1 -- hi')?.includes('comments') === true, 'a comment')
check(refused('SELECT seat FROM other.secrets')?.includes("isn't a table") === true, 'another table', refused('SELECT seat FROM other.secrets'))
check(refused('SELECT seat FROM telemetry.gateway_logs')?.includes("isn't a table") === true, 'another telemetry table')
check(refused('SELECT seat FROM runs_v1')?.includes("isn't a table") === true, 'a table without its namespace')
check(refused('SELECT 1') !== null, 'no table at all')
check(refused('SELECT * FROM telemetry.runs_v1')?.includes('no *') === true, "* over everyone's rows")
check(refused('SELECT thread, cost FROM telemetry.runs_v1')?.includes('thread') === true, "a thread over everyone's rows", refused('SELECT thread, cost FROM telemetry.runs_v1'))
for (const column of ['task', 'request', 'channel', 'actor', 'subject', 'emoji', 'error', 'id', 'operation']) check(refused('SELECT seat, ' + column + ' FROM telemetry.outcomes_v1') !== null, column + " over everyone's rows")
check(ok("SELECT seat FROM telemetry.runs_v1 WHERE model = 'thread task'").ok, 'a word in a string is only a string')
check(refused('SELECT "thread" FROM telemetry.runs_v1')?.includes('quoted') === true, 'a quoted identifier')
check(refused('SELECT seat FROM telemetry.runs_v1', 'all') === null && checkSql('SELECT seat FROM telemetry.runs_v1', "op' OR 1=1", 'mine').ok === false, 'a seat key that is not a key')

// -- the seat's own rows ----------------------------------------------------------------------------------
const mine = ok('SELECT id, thread, task, error FROM telemetry.runs_v1 WHERE outcome = \'failed\'', 'mine')
check(mine.ok && mine.sql.includes("FROM (SELECT * FROM telemetry.runs_v1 WHERE seat = 'op')") && !/FROM telemetry\.runs_v1 WHERE outcome/.test(mine.sql), "scope 'mine': any column, read through its own rows", mine)
const both = ok('SELECT r.id FROM telemetry.runs_v1 r JOIN telemetry.outcomes_v1 o ON o.thread = r.thread', 'mine')
check(both.ok && (both.sql.match(/WHERE seat = 'op'/g) ?? []).length === 2, 'both tables, each its own rows', both)

// -- the answer -------------------------------------------------------------------------------------------
const rows = Array.from({ length: ROWS }, (_, i) => ({ seat: 'ada', n: i, pad: 'x'.repeat(100) }))
const text = answerOf(rows, 1800)
check(text.startsWith(ROWS + ' rows in 1800 ms (the most') && text.length <= 16_100 && text.includes('cut'), 'an answer: its rows as JSON lines, cut to size, saying it was the most', text.slice(0, 80))

// -- the tool --------------------------------------------------------------------------------------------
const sent: { url: string; body: any; auth: string | null }[] = []
const fake = (async (url: string, init: RequestInit) => {
  sent.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get('authorization') })
  return new Response(JSON.stringify({ success: true, result: { rows: [{ seat: 'ada', runs: 3, cost: 0.004 }] } }))
}) as unknown as typeof fetch
const records = [{ seq: 1, kind: 'prompt', text: 'You are…' }, { seq: 2, kind: 'user', text: 'woke' }, { seq: 3, kind: 'end', text: 'done' }]
const asked: string[] = []
const [sqlTool, runTool] = telemetryTools({ seat: 'op', token: 'tok', account: 'a'.repeat(32), bucket: 'workbus-telemetry', fetch: fake, transcripts: { run: async (id) => (asked.push(id), records) } })
const ctx = { seat: {} as never, thread: '1', callId: 'c', signal: new AbortController().signal }
const answered = await sqlTool!.run({ sql: 'SELECT seat, count(DISTINCT id) AS runs, sum(cost) AS cost FROM telemetry.runs_v1 GROUP BY seat' }, ctx)
check(!answered.isError && answered.text.includes('"runs":3') && sent[0]!.url === 'https://api.sql.cloudflarestorage.com/api/v1/accounts/' + 'a'.repeat(32) + '/basin-sql/query/workbus-telemetry' && sent[0]!.auth === 'Bearer tok' && sent[0]!.body.query.endsWith('LIMIT ' + ROWS), "the tool runs the checked query on Basin SQL, with the app's token, and answers its rows", { text: answered.text, sent: sent[0] })
const blocked = await sqlTool!.run({ sql: 'SELECT thread FROM telemetry.runs_v1' }, ctx)
check(blocked.isError === true && blocked.text.startsWith('Not run') && sent.length === 1, 'a refused query never reaches Basin')
const unset = await telemetryTools({ seat: 'op', token: null, account: null, bucket: 'b', fetch: fake })[0]!.run({ sql: 'SELECT seat FROM telemetry.runs_v1' }, ctx)
check(unset.isError === true && unset.text.includes("isn't set up") && sent.length === 1, 'no token: says so, sends nothing')
// AbortSignal.timeout's timer doesn't keep node running: this one does, until the check is done.
const hold = setTimeout(() => undefined, 5_000)
const slow = (async (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('timed out'))))) as unknown as typeof fetch
const late = await telemetryTools({ seat: 'op', token: 't', account: 'a'.repeat(32), bucket: 'b', fetch: slow, timeoutMs: 50 })[0]!.run({ sql: 'SELECT seat FROM telemetry.runs_v1' }, ctx)
check(late.isError === true && /timed out|abort/i.test(late.text), 'a slow query is stopped', late.text)
const own = await runTool!.run({ run: 'op:seat.op:42' }, ctx)
check(!own.isError && own.text.includes('#2 user: woke') && !own.text.includes('You are') && asked[0] === 'op:seat.op:42', "runs.get: its own run's transcript (without the system prompt)", own.text)
const theirs = await runTool!.run({ run: 'ada:seat.ada:42' }, ctx)
check(theirs.isError === true && asked.length === 1, "another seat's run: refused, never read", theirs.text)

clearTimeout(hold)
console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
