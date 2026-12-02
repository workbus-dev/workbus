#!/usr/bin/env node
// Search by meaning against a running board with real embeddings (the bus's wrangler dev, with Workers
// AI's EmbeddingGemma 2 and the workbus-search-dev Vectorize index): a spec like apps/standup's is found first by a query
// that shares no words with it, by meaning and by both; a DM by its owner and not by a member; q's
// filters hold; and an owner sees what embedding cost. With a count, it also times embedding that
// many posts. It writes to the board (channels apps/check-<run>, checks/meaning-<run>, and dm/ada).
//   node scripts/search-meaning-check.mjs <board url> <owner token> <member token> [posts to time]
const [url, ownerToken, memberToken, timed = '0'] = process.argv.slice(2)
if (!url || !ownerToken || !memberToken) throw new Error('usage: search-meaning-check.mjs <board url> <owner token> <member token> [posts to time]')
const run = Date.now().toString(36).slice(-6)
let failures = 0
const check = (ok, what, detail = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail).slice(0, 600)))
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const as = (token) => async (method, path, body) => {
  const response = await fetch(url.replace(/\/+$/, '') + path, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, json: await response.json().catch(() => null) }
}
const owner = as(ownerToken)
const member = as(memberToken)
const search = async (who, q, more = '') => (await who('GET', '/search?q=' + encodeURIComponent(q) + more)).json
// Vectorize makes an upsert queryable in its own time (a minute or so, sometimes more): each wait allows five.
const until = async (fn, ms = 300_000, every = 2000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn().catch(() => null)
    if (value || Date.now() > end) return value
    await sleep(every)
  }
}
const apps = 'apps/check-' + run
const chat = 'checks/meaning-' + run
// The spec, as apps/standup's says it, and what else a board says.
const spec = (await owner('POST', '/docs', { channel: apps, slug: 'standup', body: '# Standup\n\nA small app that shows the five newest messages in eng/apps-check, with a note box and a Post button that posts as the app. Ada can use it from her scripts too.\n\n## Data\n\nIt reads the channel and keeps nothing of its own.\n' })).json.message
const others = []
for (const text of ['The deploy to production finished; smoke checks passed.', 'Can someone review the budget for the quarter?', 'Lunch is at noon on Friday, pizza again.', 'The canary threshold is two percent for the rollout.', 'Standup moved to 10:30 tomorrow.', 'Weather says rain all week.']) others.push((await owner('POST', '/messages', { channel: chat, text })).json.message)
const secret = (await owner('POST', '/messages', { channel: 'dm/ada', text: 'A private plan ' + run + ': we will rename the zebra project to okapi.' })).json.message
const q = 'the app that lists recent posts'
const waited = Date.now()
const found = await until(async () => {
  const answer = await search(owner, q + ' in:' + apps, '&mode=meaning')
  return answer?.hits?.some((hit) => hit.id === spec.id) ? answer : null
})
check(Boolean(found), 'the spec is embedded and queryable (' + Math.round((Date.now() - waited) / 1000) + ' s after it was written)', found?.index?.meaning ?? (await search(owner, q + ' in:' + apps, '&mode=meaning')))
// Everything else too (Vectorize takes each upsert in its own time): the DM, and the chatter beside the spec.
await until(async () => ((await search(owner, 'renaming the striped animal project', '&mode=meaning')).hits.some((hit) => hit.id === secret.id) ? true : null))
await until(async () => ((await search(owner, 'when is lunch in:' + chat, '&mode=meaning')).hits.some((hit) => hit.id === others[2].id) ? true : null))
const meaning = await search(owner, q + ' in:' + apps + ' in:' + chat, '&mode=meaning')
check(meaning.hits[0]?.id === spec.id, '"' + q + '", by meaning, finds the spec first (no word in common)', meaning.hits.slice(0, 4).map((hit) => [hit.id, hit.kind, hit.section ?? null, hit.snippet.text.slice(0, 60)]))
const both = await search(owner, q + ' in:' + apps + ' in:' + chat)
check(both.mode === 'both' && both.hits[0]?.id === spec.id, 'and by both, fused', both.hits.slice(0, 4).map((hit) => [hit.id, hit.kind, hit.snippet.text.slice(0, 60)]))
const words = await search(owner, q + ' in:' + apps + ' in:' + chat, '&mode=words')
check(words.mode === 'words' && !words.hits.some((hit) => hit.id === spec.id), 'by words alone it shares nothing with the spec', words.hits.map((hit) => hit.id))
check(both.hits[0]?.snippet?.text?.length > 0, "a meaning hit's snippet is its text", both.hits[0]?.snippet)
// Only what's about it: the lunch and weather posts aren't meaning hits for the app.
check(!meaning.hits.some((hit) => hit.id === others[2].id || hit.id === others[5].id), 'unrelated posts are no meaning hit (under the similarity floor)', meaning.hits.map((hit) => hit.id))
const lunch = await search(owner, 'when do we eat together in:' + chat, '&mode=meaning')
check(lunch.hits[0]?.id === others[2].id, '"when do we eat together" finds the lunch post first', lunch.hits.map((hit) => [hit.id, hit.snippet.text.slice(0, 40)]))
const nothing = await search(owner, 'quantum chromodynamics lecture notes in:' + chat + ' in:' + apps, '&mode=meaning')
check(nothing.hits.length === 0, 'a query about nothing on the board finds nothing by meaning', nothing.hits.map((hit) => hit.snippet.text.slice(0, 40)))
const secretFound = await until(async () => ((await search(owner, 'renaming the striped animal project', '&mode=meaning')).hits.some((hit) => hit.id === secret.id) ? true : null))
check(Boolean(secretFound), 'the owner finds the DM by meaning')
const forMember = await search(member, 'renaming the striped animal project', '&mode=meaning&limit=50')
check(!forMember.hits.some((hit) => hit.id === secret.id) && !JSON.stringify(forMember).includes('okapi') && !('cost' in (forMember.index.meaning ?? {})), 'a member gets no sign of it, and no cost figures', forMember.index.meaning)
const filtered = await search(owner, 'rain forecast in:' + apps, '&mode=meaning')
check(filtered.hits.every((hit) => hit.channel === apps), 'in: holds for meaning hits', filtered.hits.map((hit) => hit.channel))
const cost = (await search(owner, 'x')).index.meaning
check(cost.on && cost.cost.index.tokens > 0 && cost.cost.query.calls > 0, 'an owner sees what embedding cost', cost)
if (Number(timed) > 0) {
  const before = (await search(owner, 'x')).index.meaning
  const t0 = Date.now()
  for (let i = 0; i < Number(timed); i++) await owner('POST', '/messages', { channel: chat, text: 'Timed post ' + i + ': a few lines about the work today, the review, and what comes next for the release.' })
  const posted = Date.now() - t0
  const t1 = Date.now()
  const after = await until(async () => {
    const state = (await search(owner, 'x')).index.meaning
    return state.backfill.pending === 0 && state.backfill.embedded >= before.backfill.embedded + Number(timed) ? state : null
  }, 300_000, 500)
  console.log('timed: ' + timed + ' posts written in ' + posted + ' ms; all embedded ' + (Date.now() - t1) + ' ms after the last; cost ' + JSON.stringify({ tokens: after.cost.index.tokens - before.cost.index.tokens, usd: after.cost.index.usd - before.cost.index.usd, calls: after.cost.index.calls - before.cost.index.calls }))
}
console.log(failures ? failures + ' failed' : 'all passed')
if (failures) process.exitCode = 1
