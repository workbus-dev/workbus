// Which actors are seats, for board-sweep.mjs: the seats are the docs in org/seats (one per seat,
// org/seats/<key>), not every worker:workbus-app+<profile> actor. An app's profile
// (worker:workbus-app+app-<name>) is an app, not a seat: it has no Seat to read or pause.
export const APP = 'worker:workbus-app'

/** The seats' keys from the board's threads: each live doc at org/seats/<key>, but those the plan deletes. */
export function seatKeys(threads, deleting = new Set()) {
  const keys = threads
    .filter((t) => t.channel === 'org/seats' && !t.deleted && !deleting.has(String(t.id)) && typeof t.doc?.path === 'string' && /^org\/seats\/[^/]+$/.test(t.doc.path))
    .map((t) => t.doc.path.slice('org/seats/'.length))
  return [...new Set(keys)].sort()
}

/** What an actor of the app's is: a seat (its doc is in org/seats), an app's profile, another profile, or not the app's. */
export function profileOf(id, seats) {
  if (!id.startsWith(APP + '+')) return { kind: null, key: null }
  const key = id.slice(APP.length + 1)
  if (seats.includes(key)) return { kind: 'seat', key }
  if (key.startsWith('app-')) return { kind: 'app', key }
  return { kind: 'profile', key }
}
