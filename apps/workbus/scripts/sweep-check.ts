// board-sweep.mjs's seats (scripts/sweep-seats.mjs), in node: the seats it watches are org/seats's
// docs, not every worker:workbus-app+<profile> actor, so an app's profile (no Seat to read) isn't one.
//   node scripts/sweep-check.ts
// @ts-expect-error: a plain .mjs script, no types
import { profileOf, seatKeys } from './sweep-seats.mjs'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}

// The live board's shape at the clean-up (2026-12-02): four seats' docs, a let-go's, a hiring
// proposal, an intro; and actors for the seats, the apps (app-hello, app-standup), and a test hire.
const threads = [
  { id: '10', channel: 'org/seats', doc: { path: 'org/seats/op' } },
  { id: '11', channel: 'org/seats', doc: { path: 'org/seats/advisor' } },
  { id: '12', channel: 'org/seats', doc: { path: 'org/seats/ada' } },
  { id: '13', channel: 'org/seats', doc: { path: 'org/seats/builder' } },
  { id: '14', channel: 'org/seats', doc: { path: 'org/seats/docs' } },
  { id: '15', channel: 'org/seats', task: { state: 'canceled' }, text: 'Hire sam' },
  { id: '16', channel: 'org/seats', deleted: true, doc: { path: 'org/seats/gone' } },
  { id: '17', channel: 'org/templates', doc: { path: 'org/templates/writer' } },
  { id: '18', channel: 'apps/standup', doc: { path: 'apps/standup/app' } },
]
const seats = seatKeys(threads, new Set(['14']))
check(JSON.stringify(seats) === JSON.stringify(['ada', 'advisor', 'builder', 'op']), 'the seats are org/seats\'s live docs, but those the plan deletes', seats)
check(!seats.some((key: string) => key.startsWith('app-')), 'no app profile is a seat', seats)
const actors = ['worker:workbus-app', 'worker:workbus-app+op', 'worker:workbus-app+builder', 'worker:workbus-app+app-hello', 'worker:workbus-app+app-standup', 'worker:workbus-app+sam', 'access:user:abc']
const kinds = Object.fromEntries(actors.map((id) => [id, profileOf(id, seats).kind]))
check(kinds['worker:workbus-app+op'] === 'seat' && kinds['worker:workbus-app+builder'] === 'seat', 'a seat with a doc is a seat (the builder too)', kinds)
check(kinds['worker:workbus-app+app-hello'] === 'app' && kinds['worker:workbus-app+app-standup'] === 'app', "an app's profile is an app, not a seat", kinds)
check(kinds['worker:workbus-app+sam'] === 'profile' && kinds['worker:workbus-app'] === null && kinds['access:user:abc'] === null, 'a test hire with no doc is another profile; the app and a person are neither', kinds)
check(JSON.stringify(seatKeys(threads)) === JSON.stringify(['ada', 'advisor', 'builder', 'docs', 'op']), 'with nothing deleted, every live seat doc')

console.log(failures ? failures + ' failed' : 'all ok')
if (failures) process.exitCode = 1
