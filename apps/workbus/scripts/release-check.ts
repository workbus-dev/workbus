// Versions, previews, and releases (src/apps/release.ts), in node: what a preview gets, how a
// version is named, and the release card's words.
//   node scripts/release-check.ts
import { previewFacet, previewGrants, releaseCard, releaseNote, releaseProblem, resolveVersion, versionLabel } from '../src/apps/release.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}
const json = (value: unknown) => JSON.stringify(value)

// -- what a preview gets -------------------------------------------------------------------------------------
const gets = { board: { 'eng/': ['read', 'post'] as const, 'ops/': ['react'] as const }, schedule: true, ai: { model: 'anthropic/claude-haiku-5-5', month: 0.5 }, egress: ['example.com'] }
const preview = previewGrants(gets as never)
check(json(preview.board) === json({ 'eng/': ['read'], 'ops/': ['read'] }), 'a preview reads where the app may (react implies read), and writes nowhere', preview.board)
check(preview.egress === undefined && preview.schedule === undefined, 'it reaches nothing outside and schedules nothing')
check(json(preview.ai) === json(gets.ai), 'its AI is the app’s, counted against the same budget')
check(json(previewGrants({})) === '{}', 'an app granted nothing previews with nothing')
check(previewFacet('abcdef0123456789ffff') === 'preview:abcdef0123456789' && previewFacet('abcdef0123456789ffff') !== 'app', "a preview's Facet is its version's, never the app's own")

// -- naming a version ------------------------------------------------------------------------------------------
const versions = [{ hash: 'a'.repeat(64), n: 1 }, { hash: 'ab' + 'c'.repeat(62), n: 2 }, { hash: 'f'.repeat(64), n: 3 }]
check(resolveVersion('v2', versions) === versions[1]!.hash && resolveVersion(3, versions) === versions[2]!.hash && resolveVersion('1', versions) === versions[0]!.hash, 'a version by its number: v2, 3, "1"')
check(resolveVersion('f'.repeat(12), versions) === versions[2]!.hash && resolveVersion('f'.repeat(64), versions) === versions[2]!.hash, 'or its hash, or 12 of its first characters')
check(resolveVersion('a'.repeat(11), versions) === null && resolveVersion('v9', versions) === null && resolveVersion('../x', versions) === null && resolveVersion(null, versions) === null, 'nothing else: a short prefix, a missing number, junk')
check(resolveVersion('ab' + 'c'.repeat(10), versions) === versions[1]!.hash, 'a prefix that names one version names it')
check(versionLabel(3) === 'v3' && versionLabel(null) === 'a version', 'versions read as v3')

// -- the release card ---------------------------------------------------------------------------------------------
const one = releaseCard('tally', 'Tally', 3, 'f'.repeat(64), 'Counts   by\nchannel.', 1)
check(one.reason === 'Release v3 of Tally', 'the card asks "Release v3 of Tally"', one.reason)
check(one.text.startsWith('Release v3 of Tally (apps/tally, ffffffffffff): Counts by channel.') && /Apply, and it goes live/.test(one.text) && one.text.includes('[/apps/tally?preview=v3](/apps/tally?preview=v3)'), 'its text: the notes, what each answer does, and its preview as a link', one.text)
check(one.id === 'release-tally-ffffffffffffffff-1' && releaseCard('tally', 'Tally', 3, 'f'.repeat(64), '', 2).id !== one.id, 'one client ID per version and ask')
check(/no notes/.test(releaseCard('tally', 'Tally', 3, 'f'.repeat(64), '  ', 1).text), 'no notes says so')
check(releaseNote('tally', 3, true, 'the principal') === 'Applied by the principal: v3 of tally is live.' && /^Declined by the principal: v3 of tally isn't released/.test(releaseNote('tally', 3, false, 'the principal')), 'an answered card says who and what, never an actor ID')
check(releaseProblem(null, 'x') !== null && /already live/.test(releaseProblem('h', 'h') ?? '') && releaseProblem('h', 'g') === null, 'a release needs a version, and not the live one')

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
