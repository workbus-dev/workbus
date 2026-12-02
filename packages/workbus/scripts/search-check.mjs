#!/usr/bin/env node
// GET /search against a running board (wrangler dev, or a deployment that searches it): a post found
// within moments, an edit by its new text, a delete gone, a doc's section, a DM found by the owner and
// by a member not at all (no hit, no snippet, no next page), and hostile q that neither errors nor
// injects. It writes to the board (channel checks/search-<run> and dm/ada).
//   node scripts/search-check.mjs <board url> <owner token> <member token>
const [url, ownerToken, memberToken] = process.argv.slice(2)
if (!url || !ownerToken || !memberToken) throw new Error('usage: search-check.mjs <board url> <owner token> <member token>')
const run = Date.now().toString(36).slice(-6)
const channel = 'checks/search-' + run
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 500)))
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const as = (token) => async (method, path, body) => {
  const response = await fetch(url.replace(/\/+$/, '') + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const owner = as(ownerToken)
const member = as(memberToken)
const search = async (who, q, more = '') => (await who('GET', '/search?q=' + encodeURIComponent(q) + more)).json
const ids = (answer) => (answer?.hits ?? []).map((hit) => hit.id)
const until = async (fn, ms = 15_000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(250)
  }
}
const word = 'quokka' + run
const t0 = Date.now()
const posted = (await owner('POST', '/messages', { channel, text: 'The ' + word + ' threshold is two percent' })).json.message
const found = await until(async () => (ids(await search(owner, word)).includes(posted.id) ? Date.now() - t0 : null))
check(found !== null, 'a post is found (' + found + ' ms after it was written)')
await owner('POST', '/messages/' + posted.id + '/edit', { text: 'The ' + word + ' threshold is three percent' })
const edited = await until(async () => (ids(await search(owner, word + ' three')).includes(posted.id) ? true : null))
check(Boolean(edited) && ids(await search(owner, word + ' two')).length === 0, 'an edit is found by its new text, not its old')
const gone = (await owner('POST', '/messages', { channel, text: 'a ' + word + ' note to delete' })).json.message
await until(async () => (ids(await search(owner, word + ' delete')).includes(gone.id) ? true : null))
await owner('POST', '/messages/' + gone.id + '/delete', {})
check(Boolean(await until(async () => (ids(await search(owner, word + ' delete')).length === 0 ? true : null))), 'a delete is gone')
const doc = (await owner('POST', '/docs', { channel, slug: 'runbook', body: '# Runbook\n\nIntro.\n\n## Rollback ' + word + '\n\nRevert within five minutes.\n' })).json.message
const section = await until(async () => (await search(owner, 'revert ' + word)).hits?.find((hit) => hit.id === doc.id))
check(section?.kind === 'doc' && section.section === 'runbook/rollback-' + word && section.path === channel + '/runbook', "a doc's hit names its section", section)
const dm = (await owner('POST', '/messages', { channel: 'dm/ada', text: 'secret ' + word + ' stripes' })).json.message
await until(async () => (ids(await search(owner, 'stripes ' + word)).includes(dm.id) ? true : null))
check(ids(await search(owner, 'stripes ' + word)).includes(dm.id), 'the owner finds a DM')
const forMember = await search(member, 'stripes ' + word, '&limit=1')
check(forMember && forMember.hits.length === 0 && forMember.next === null && !JSON.stringify(forMember).includes('stripes'), 'a member finds nothing of it: no hit, no snippet, no next page', forMember)
let errors = 0
for (const q of ['"', '(', 'NEAR(' + word + ' threshold)', 'body:' + word, word + ' OR nothing', '*', '\\', "'", 'from:', 'in:']) {
  const answer = await owner('GET', '/search?q=' + encodeURIComponent(q))
  if (answer.status !== 200) errors++
}
check(errors === 0, 'hostile q: every one answered 200')
// The post says neither "or" nor "near": as words, they find nothing; as syntax, they'd find it.
check(ids(await search(owner, word + ' OR nothing')).length === 0 && ids(await search(owner, 'NEAR(' + word + ' threshold)')).length === 0 && ids(await search(owner, word + ' threshold')).includes(posted.id), 'OR and NEAR are words, not syntax')
const index = (await search(owner, word)).index
check(index && Number(index.cursor) >= Number(index.head) - 5, 'the index is at the head', index)
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
