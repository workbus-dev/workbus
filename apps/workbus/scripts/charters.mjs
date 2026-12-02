// The seed's charters (src/org/seed.ts) on a board seeded before they changed: in each doc named,
// everything after its json#seat block is replaced with the seed's, and the block is kept as the
// board has it (its can, budget, and state are the principal's to tune). A dry run by default: it
// prints each doc's changed lines. --apply writes them, as the owner, each an edit at the revision it
// read (a doc changed since is refused, not overwritten).
//   TOKEN=<owner token> node scripts/charters.mjs <board url> [--apply] [path...]
//   ACCESS_TOKEN=$(cloudflared access token -app=https://workbus.dev) node scripts/charters.mjs https://workbus.dev/b/bus [--apply]
// With no paths: every seat and template the seed has (org/seats/*, org/templates/*): op, ada, advisor, builder, engineer, writer.
import { SEED } from '../src/org/seed.ts'

const args = process.argv.slice(2)
const url = args.find((arg) => /^https?:/.test(arg))
const apply = args.includes('--apply')
const paths = args.filter((arg) => arg !== url && arg !== '--apply')
if (!url) throw new Error('usage: node scripts/charters.mjs <board url> [--apply] [path...]')
const headers = process.env.ACCESS_TOKEN ? { 'cf-access-token': process.env.ACCESS_TOKEN } : { authorization: 'Bearer ' + process.env.TOKEN }
async function call(method, path, body) {
  const response = await fetch(url.replace(/\/+$/, '') + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const answer = await response.json()
  if (!response.ok) throw new Error(method + ' ' + path + ': ' + response.status + ' ' + JSON.stringify(answer))
  return answer
}

/** A body's head (through its seat block's closing fence) and its prose after it. */
function split(body) {
  const found = /\u0060\u0060\u0060json#seat@\d+[^\n]*\n[\s\S]*?\n\u0060\u0060\u0060\n?/.exec(body)
  if (!found) return null
  const end = found.index + found[0].length
  return { head: body.slice(0, end), prose: body.slice(end) }
}
/** The board settles @handle into @[actor] when it stores a doc: compare as written. */
const settled = (text) => text.replace(/@\[worker:workbus-app\+([a-z0-9-]+)\]/g, '@$1')

/** The lines of a that b drops (-) and the lines b adds (+), in order, by a longest common subsequence. */
function diff(a, b) {
  const x = a.split('\n')
  const y = b.split('\n')
  const n = x.length
  const m = y.length
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) (i++, j++)
    else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) out.push('+ ' + y[j++])
    else out.push('- ' + x[i++])
  }
  return out
}

// Every seed seat and template, from SEED itself: a seat the seed gains is in the list without naming it here.
const wanted = paths.length ? paths : SEED.filter((doc) => doc.channel === 'org/seats' || doc.channel === 'org/templates').map((doc) => doc.channel + '/' + doc.slug)
let changed = 0
for (const path of wanted) {
  const seed = SEED.find((one) => one.channel + '/' + one.slug === path)
  if (!seed) throw new Error(path + ' is no doc the seed makes')
  const ours = split(seed.body)
  const { doc, body } = await call('GET', '/docs?path=' + encodeURIComponent(path))
  const theirs = split(body)
  if (!ours || !theirs) throw new Error(path + ': no json#seat block')
  if (settled(theirs.prose) === ours.prose) {
    console.log(path + ': as the seed has it')
    continue
  }
  changed++
  console.log('\n' + path + ' (revision ' + doc.revision + '):')
  for (const line of diff(settled(theirs.prose), ours.prose)) console.log('  ' + line)
  if (apply) {
    const edited = await call('POST', '/docs/' + doc.id + '/edit', { revision: doc.revision, body: theirs.head + ours.prose })
    console.log('  applied: revision ' + edited.doc.revision)
  }
}
console.log('\n' + changed + ' of ' + wanted.length + ' differ from the seed' + (changed && !apply ? '; --apply writes them' : ''))
