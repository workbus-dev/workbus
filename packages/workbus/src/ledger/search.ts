// The search index's feed (search/index.ts, design/workbus.md §12 phase 6): the board's log read
// through the feed's own path (the events op: sealed segments loaded, cold threads read in place, never
// restored), each event with its message as it is now, and the channels archived now. Only the board's
// own code reads it: the Ledger's dispatch, and the index's backfill through the Ledger.
import { forbidden } from '../errors.ts'
import { archivedIn, archives } from './channels.ts'
import { OPS, op } from './ops.ts'
import './feed.ts'

op('searchFeed', (ctx, query: { after: string }) => {
  if (!ctx.caller.principal.own) throw forbidden("only the board's own code reads the search feed")
  const page = OPS.events!(ctx, { after: query.after, all: true }) as { events: unknown[]; cursor: string }
  const patterns = archives(ctx)
  const archived = patterns.size === 0 ? [] : ctx.sql.all<{ path: string }>('select path from channels').map((row) => row.path).filter((path) => archivedIn(ctx, patterns, path) !== null)
  return { events: page.events, cursor: page.cursor, head: String(ctx.board.head), archived }
}, { read: true })
