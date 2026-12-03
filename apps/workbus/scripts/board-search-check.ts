// A seat's board_search (src/harness/board.ts): the board's search index (GET /search, as the seat),
// by words and meaning, its hits as a seat reads them (kind, channel, thread, a plain snippet, a doc's
// path and section); and board_threads, the exact-filter listing board_search was, as it was.
//   node scripts/board-search-check.ts
import { boardTools, searchHits, type SeatBoard } from '../src/harness/board.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 400)))
}
const asked: unknown[] = []
const answer = {
  hits: [
    { id: '2161', kind: 'reply', channel: 'dm/builder', thread: '2160', by: 'worker:workbus-app+builder', at: '2026-12-02T05:41:00.000Z', snippet: { text: 'the  standup\napp, shipped', marks: [[5, 12]] } },
    { id: '2166', kind: 'doc', channel: 'apps', thread: '2166', by: 'access:user:jared', at: '2026-12-02T05:42:00.000Z', snippet: { text: 'Shows the newest messages', marks: [] }, path: 'apps/standup', section: 'standup', sectionTitle: 'Standup' },
  ],
  next: '2',
  mode: 'both',
  index: { cursor: '9', head: '9', backfill: null, meaning: { on: true, backfill: { running: false } } },
}
const board = {
  search: async (q: string, options: unknown) => (asked.push(['search', q, options]), answer),
  threads: async (query: unknown) => (asked.push(['threads', query]), { threads: [] }),
} as unknown as SeatBoard
const tools = boardTools(() => board, { claimToken: () => 't', seat: () => ({ key: 'ada' }) as never })
const search = tools.find((one) => one.name === 'board_search')!
const threads = tools.find((one) => one.name === 'board_threads')!

check(/by words and by meaning/.test(search.description) && /messages, replies, tasks/.test(search.description) && /doc sections/.test(search.description), 'board_search says it finds by words and meaning, across messages, tasks, and doc sections', search.description.slice(0, 160))
check(search.input.safeParse({ q: 'standup spec' }).success && search.input.safeParse({ q: 'x', mode: 'meaning', limit: 5, cursor: '10' }).success && !search.input.safeParse({ text: 'standup' }).success && !search.input.safeParse({ q: 'x', mode: 'fuzzy' }).success, 'its input: q, and mode (both, words, meaning), limit, cursor')
const found = JSON.parse((await search.run({ q: 'standup spec' } as never, {} as never)).text)
check(JSON.stringify(asked[0]) === JSON.stringify(['search', 'standup spec', { limit: 10 }]), 'it asks the board for q (both, ten at a time, by default)', asked[0])
check(JSON.stringify(found) === JSON.stringify(searchHits(answer)) && found.hits[0].snippet === 'the standup app, shipped' && !('marks' in found.hits[0]) && found.hits[1].path === 'apps/standup' && found.hits[1].section === 'standup' && !('path' in found.hits[0]) && !('index' in found) && found.next === '2', "its hits: kind, channel, thread, by, at, a plain snippet, a doc's path and section; next; no index", found)
await search.run({ q: 'x', mode: 'meaning', limit: 3, cursor: '20' } as never, {} as never)
check(JSON.stringify(asked[1]) === JSON.stringify(['search', 'x', { mode: 'meaning', limit: 3, cursor: '20' }]), 'mode, limit, and cursor go through', asked[1])
check(/exact filters/.test(threads.description) && threads.input.safeParse({ text: 'standup', channel: 'eng/', by: '@ada', mentions: '@op' }).success, 'board_threads keeps the exact filters board_search had')
await threads.run({ text: 'standup', channel: 'eng/' } as never, {} as never)
check(JSON.stringify(asked[2]) === JSON.stringify(['threads', { text: 'standup', channel: 'eng/', limit: 20 }]), 'and lists threads as board_search did', asked[2])
if (failures) {
  console.log(failures + ' failed')
  process.exit(1)
}
console.log('all passed')
