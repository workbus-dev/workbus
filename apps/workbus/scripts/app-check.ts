// Apps' rules (src/apps/manifest.ts), the app mode of the egress policy (src/egress/policy.ts), and
// the json#app@1 schema, in node: what a manifest may want, what may be granted from it, what the
// app then gets, and where its requests may go.
//   node scripts/app-check.ts
import { APP_MODELS, canonical, checkApp, codeProblem, effective, grantsProblem, manifestProblem, wantsOf, appActor, type Grants, type Manifest } from '../src/apps/manifest.ts'
import { confine, crossSite, hostFailed, toApp } from '../src/apps/serve.ts'
import { CHAT_MAX_TOKENS, CHAT_MAX_TOKENS_CAP, chatText } from '../src/apps/answer.ts'
import { decide, type EgressProps } from '../src/egress/policy.ts'
import { APP_CAN } from '../src/org/grant.ts'
import { plan, type Permission } from '../src/org/rules.ts'
import { check as schemaCheck } from '../src/org/schema-check.ts'
import { APP_SCHEMA, ORG_SCHEMAS } from '../src/org/schemas.ts'

let failures = 0
const check = (ok: boolean, what: string, detail: unknown = '') => {
  if (!ok) failures++
  console.log((ok ? 'ok   ' : 'FAIL ') + what + (detail === '' ? '' : '  ' + JSON.stringify(detail)))
}
const holds = APP_CAN as Record<string, Permission[]>
const good: Manifest = { board: { 'eng/': ['read'], 'ops/': ['read', 'post'] }, schedule: true, ai: true, egress: ['API.Stripe.com', 'example.com'] }

// -- the manifest ---------------------------------------------------------------------------------
check(manifestProblem('tally', good, holds) === null, 'the design’s manifest applies', manifestProblem('tally', good, holds))
check(/slug is its name/.test(manifestProblem('Tally', good, holds) ?? ''), 'an app’s name is a lowercase slug')
check(manifestProblem('a'.repeat(28), {}, holds) === null && /slug/.test(manifestProblem('a'.repeat(29), {}, holds) ?? ''), 'a name is at most 28 characters, so app-<name> is a profile key')
check(/class name/.test(manifestProblem('tally', { class: 'not-a-class' }, holds) ?? ''), 'its class is a class name')
for (const pattern of ['org/', 'org/seats', 'apps/', 'apps/tally', 'dm/', 'dm/op', '*'])
  check(/nothing in org\/, apps\/, or dm\//.test(manifestProblem('tally', { board: { [pattern]: ['read'] } }, holds) ?? ''), 'an app is given nothing at ' + pattern)
check(/sync/.test(manifestProblem('tally', { board: { 'eng/': ['read', 'sync'] as Permission[] } }, holds) ?? ''), 'an app may not ask for sync')
check(/manage/.test(manifestProblem('tally', { board: { 'eng/': ['manage'] as Permission[] } }, holds) ?? ''), 'or manage')
check(/more than the app holds/.test(manifestProblem('tally', { board: { 'sales/': ['read'] } }, holds) ?? ''), 'an app may want no more than the app Worker holds', manifestProblem('tally', { board: { 'sales/': ['read'] } }, holds))
check(/neither a channel/.test(manifestProblem('tally', { board: { 'Eng Stuff/': ['read'] } }, holds) ?? ''), 'its board names channel patterns')
check(/claude-haiku-5-5/.test(manifestProblem('tally', { ai: 'dynamic/apps' }, holds) ?? ''), 'its ai is a model the app calls', manifestProblem('tally', { ai: 'dynamic/apps' }, holds))
check(manifestProblem('tally', { ai: APP_MODELS[0] }, holds) === null, 'or names it')
for (const host of ['https://api.stripe.com', 'api.stripe.com:8443', '*.stripe.com', 'api.stripe.com/v1', 'localhost', 'box.internal', '127.0.0.1', '10.0.0.5', 'metadata.google.internal'])
  check(manifestProblem('tally', { egress: [host] }, holds) !== null, 'its egress refuses ' + host, manifestProblem('tally', { egress: [host] }, holds))
const wants = wantsOf(good)
check(canonical(wants) === canonical({ board: { 'eng/': ['read'], 'ops/': ['read', 'post'] }, schedule: true, ai: { model: 'anthropic/claude-haiku-5-5', month: 1 }, egress: ['api.stripe.com', 'example.com'] }), 'wants: ai true is the default model and a $1 budget, hosts lowercased and sorted', wants)
check(canonical(wantsOf({ board: { 'eng/': ['edit'] } }).board) === canonical({ 'eng/': ['read', 'edit'] }), 'wants: edit implies read, as the board reads it')

// -- the doc --------------------------------------------------------------------------------------
const doc = (blocks: { schema: string; version: number; data: unknown }[], slug = 'tally') => ({ id: '40', slug, title: 'Tally', revision: 41, blocks })
const ok = checkApp(doc([{ schema: 'app', version: 1, data: good }]), holds)
check(ok.why === null && ok.manifest?.className === 'App' && ok.manifest.title === 'Tally' && ok.manifest.revision === 41, 'a spec doc with a manifest applies, its class App by default', ok)
check(/no json#app@2 \(or @1\) block/.test(checkApp(doc([]), holds).why ?? ''), 'a spec doc without a manifest does not apply')
check(/2 json#app blocks/.test(checkApp(doc([{ schema: 'app', version: 1, data: {} }, { schema: 'app', version: 1, data: {} }]), holds).why ?? ''), 'nor one with two')
check(/more than the app holds/.test(checkApp(doc([{ schema: 'app', version: 1, data: { board: { 'sales/': ['read'] } } }]), holds).why ?? ''), 'nor one that wants what the app Worker does not hold')

// -- grants within wants, and what the app gets -----------------------------------------------------
const within = (grants: Grants) => grantsProblem(grants, wants)
check(within({}) === null, 'granting nothing is within any wants')
check(within({ board: { 'ops/': ['post'] }, ai: { model: 'anthropic/claude-haiku-5-5', month: 0.5 }, egress: ['Example.com'] }) === null, 'some of what is wanted', within({ board: { 'ops/': ['post'] }, ai: { model: 'anthropic/claude-haiku-5-5', month: 0.5 }, egress: ['Example.com'] }))
check(/nothing at eng\/x/.test(within({ board: { 'eng/x': ['read'] } }) ?? ''), 'a grant at a pattern the manifest does not name is refused (a pattern is granted as asked)')
check(/post at eng\//.test(within({ board: { 'eng/': ['post'] } }) ?? ''), 'more at a pattern than it asks for is refused')
check(/react at ops\//.test(within({ board: { 'ops/': ['react'] } }) ?? '') , 'react implies read, but read does not give react')
check(/schedule/.test(grantsProblem({ schedule: true }, wantsOf({})) ?? ''), 'schedule only if asked for')
check(/doesn't ask for ai/.test(grantsProblem({ ai: { model: 'anthropic/claude-haiku-5-5', month: 1 } }, wantsOf({})) ?? ''), 'ai only if asked for')
check(/more than the manifest asks for/.test(grantsProblem({ ai: { model: 'anthropic/claude-haiku-5-5', month: 2 } }, wants) ?? ''), 'and a budget no higher than it asks for')
check(/no egress to evil.example/.test(within({ egress: ['evil.example'] }) ?? ''), 'egress only to the hosts asked for')
const all: Grants = { board: { 'eng/': ['read'], 'ops/': ['read', 'post'] }, schedule: true, ai: { model: 'anthropic/claude-haiku-5-5', month: 1 }, egress: ['api.stripe.com', 'example.com'] }
check(canonical(effective(all, wants)) === canonical(all), 'the app gets what is granted and wanted')
const less = wantsOf({ board: { 'ops/': ['read'] }, egress: ['example.com'] })
check(canonical(effective(all, less)) === canonical({ board: { 'ops/': ['read'] }, egress: ['example.com'] }), 'a manifest that asks for less takes the rest away', effective(all, less))
check(canonical(effective({}, wants)) === '{}', 'and nothing granted is nothing')
check(canonical({ b: [1, { d: 1, c: 2 }], a: undefined }) === canonical({ b: [1, { c: 2, d: 1 }] }), 'canonical: key order and undefined do not matter')
check(appActor('tally') === 'worker:workbus-app+app-tally', 'the app writes as worker:workbus-app+app-<name>')

// -- code -------------------------------------------------------------------------------------------
const code = { mainModule: 'app.js', modules: { 'app.js': 'export class App {}' }, className: 'App' }
check(codeProblem(code) === null, 'a module set installs')
check(/isn't one of the modules/.test(codeProblem({ ...code, mainModule: 'main.js' }) ?? ''), 'its main module is one of its modules')
check(/module path/.test(codeProblem({ ...code, modules: { ...code.modules, '../x.js': '' } }) ?? ''), 'module paths stay inside')
check(/named \.js/.test(codeProblem({ ...code, modules: { ...code.modules, 'x.txt': '' } }) ?? ''), 'a string module is JavaScript')
check(/over/.test(codeProblem({ ...code, modules: { ...code.modules, 'big.js': 'x'.repeat(1_000_001) } }) ?? ''), 'code is at most a megabyte')

// -- the egress, mode app -----------------------------------------------------------------------------
const app: EgressProps = { seat: 'app-tally', mode: 'app', hosts: ['example.com'] }
const status = (d: ReturnType<typeof decide>) => (d.ok ? 200 : d.status)
for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
  const d = decide(method, 'https://example.com/v1/things', app)
  check(d.ok && d.credential === null, 'an app ' + method + 's a granted host, with no credential added', d)
}
check(status(decide('GET', 'https://EXAMPLE.com/', app)) === 200, 'hosts match whatever their case')
for (const url of ['https://example.org/', 'https://www.example.com/', 'https://example.com.evil.net/', 'https://api.github.com/', 'http://127.0.0.1/', 'http://localhost/'])
  check(status(decide('GET', url, app)) === 403, 'an app is refused ' + url)
check(status(decide('GET', 'http://example.com/', app)) === 403, 'an app reaches a granted host over https only')
check(status(decide('GET', 'https://example.com:8443/', app)) === 403, 'on 443 only')
check(status(decide('GET', 'https://example.com/', { seat: 'app-tally', mode: 'app' })) === 403, 'an app granted no hosts reaches none')

// -- the schema, and the seats ------------------------------------------------------------------------
check(ORG_SCHEMAS.includes(APP_SCHEMA), 'org-setup registers json#app@1 with the org’s schemas')
check(schemaCheck(APP_SCHEMA.schema, good).length === 0, 'the design’s manifest fits json#app@1', schemaCheck(APP_SCHEMA.schema, good))
check(schemaCheck(APP_SCHEMA.schema, { board: { 'eng/': ['manage'] } }).length > 0, 'json#app@1 refuses manage itself')
check(schemaCheck(APP_SCHEMA.schema, { wants: {} }).length > 0, 'and fields it does not know')
const seatDoc = { id: '9', channel: 'org/seats', slug: 'app-tally', title: 'Tally', revision: 9, text: '', blocks: [{ schema: 'seat', version: 1, data: { tools: ['board'], can: {}, wakes: [] } }] }
check(plan([seatDoc], holds).problems.some((problem) => /can't start with app-/.test(problem.why)), 'no seat may be named app-<x>, an app’s profile', plan([seatDoc], holds).problems)
check('apps/' in APP_CAN, 'the app Worker holds apps/, to read manifests and reply in their threads')

// -- serving: the app's answers on the shell's origin, and writes from other sites ----------------------
const hostile = new Response('<script>alert(1)</script>', { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 'CF_Authorization=x; Path=/', 'clear-site-data': '"*"', 'service-worker-allowed': '/', 'content-security-policy': 'default-src *', 'x-content-type-options': 'off', 'x-app': 'kept' } })
const held = confine(hostile)
check(['set-cookie', 'clear-site-data', 'service-worker-allowed'].every((name) => !held.headers.has(name)), 'an app may set no cookie, clear no site data, scope no service worker', [...held.headers])
check(held.headers.get('content-security-policy') === "sandbox; default-src 'none'" && held.headers.get('x-content-type-options') === 'nosniff' && held.headers.get('cross-origin-resource-policy') === 'same-origin', 'its answer is sandboxed, whatever CSP it sent', [...held.headers])
check(held.status === 200 && held.headers.get('x-app') === 'kept' && (await held.text()) === '<script>alert(1)</script>', 'and is otherwise as it sent it')
const at = (method: string, headers: Record<string, string>) => new Request('https://workbus.dev/apps/tally/api/x', { method, headers })
check(!crossSite(at('POST', {})), 'a write with neither header (a script, curl) is let through')
check(!crossSite(at('POST', { 'sec-fetch-site': 'same-origin' })) && !crossSite(at('POST', { origin: 'https://workbus.dev' })), 'a write from the shell itself is let through')
for (const site of ['cross-site', 'same-site', 'none']) check(crossSite(at('POST', { 'sec-fetch-site': site, origin: 'https://workbus.dev' })), 'a write with Sec-Fetch-Site ' + site + ' is refused, Origin or not')
check(crossSite(at('PUT', { origin: 'https://evil.example' })) && crossSite(at('DELETE', { origin: 'null' })), 'without Sec-Fetch-Site, an Origin of another site (or null) is refused')
check(!crossSite(at('GET', { 'sec-fetch-site': 'cross-site' })) && !crossSite(at('HEAD', { origin: 'https://evil.example' })), 'reads are not writes')

// -- what an app's request carries (serve.ts toApp): nothing about the person ------------------------
// What a request to workbus.dev carries once Access and Cloudflare have seen it (the live run of
// 2026-12-02 found the email, the IP, and the country reaching the app through a denylist).
const incoming = new Headers({
  accept: 'application/json', 'accept-language': 'en', 'content-type': 'application/json', 'if-none-match': '"v1"', range: 'bytes=0-9',
  cookie: 'CF_Authorization=x', authorization: 'Bearer x', 'cf-access-jwt-assertion': 'x', 'cf-access-token': 'x', 'cf-access-client-id': 'x', 'cf-access-client-secret': 'x',
  'cf-access-authenticated-user-email': 'someone@example.com', 'cf-connecting-ip': '203.0.113.7', 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7', 'cf-ipcountry': 'US', 'cf-ray': 'x', 'cf-visitor': '{}',
  'user-agent': 'x', 'x-dev-token': 'x', 'x-workbus-app': 'other', 'x-workbus-base': '/elsewhere', 'x-something-new': 'x',
})
const given = toApp(incoming, 'tally')
const kept = [...given.keys()].sort()
check(JSON.stringify(kept) === JSON.stringify(['accept', 'accept-language', 'content-type', 'if-none-match', 'range', 'x-workbus-app', 'x-workbus-base']), 'an app is given only what serving needs: accept, content-type, the conditionals, range, and its routing', kept)
check(!given.has('cf-access-authenticated-user-email') && !given.has('cf-connecting-ip') && !given.has('x-real-ip') && !given.has('x-forwarded-for') && !given.has('cf-ipcountry'), "never the person's email, IP, or country", kept)
check(!given.has('cookie') && !given.has('authorization') && !given.has('cf-access-jwt-assertion') && !given.has('cf-access-token') && !given.has('x-dev-token'), 'never their credentials')
check(!given.has('x-something-new'), 'a header added upstream later stays behind too')
check(given.get('x-workbus-app') === 'tally' && given.get('x-workbus-base') === '/apps/tally/api', 'its routing is its own, whatever the request said')

// -- an AppHost still on the previous code (just after a deploy) ------------------------------------------
const starting = hostFailed(new Error('The RPC receiver does not implement the method "ui".'))
check(starting.status === 503 && starting.headers.get('retry-after') === '60' && /still starting on the new version/.test(JSON.stringify(await starting.json())), 'a method the AppHost doesn\'t have yet answers 503, try again in a minute, as JSON')
const broken = hostFailed(new Error('boom'))
check(broken.status === 500 && (await broken.json()).error === "the app's host failed: boom", 'any other failure answers 500, as JSON')

// An app's AI answer: its text, or an error that says why there's none (Haiku 5.5's thinking counts toward max_tokens).
const thought = { content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' }
let noAnswer = ''
try { chatText(thought, 1024) } catch (error) { noAnswer = (error as Error).message }
check(noAnswer.startsWith('no_answer: the model gave no answer (it stopped at max_tokens)') && noAnswer.includes('1024'), 'an answer that is all thinking is a no_answer error that says so, never an empty string', noAnswer)
check(chatText({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Four.' }], stop_reason: 'end_turn' }, 4096) === 'Four.', "an answer's text, its thinking left out")
check(CHAT_MAX_TOKENS === 4096 && CHAT_MAX_TOKENS_CAP === 16_000, 'a call gets 4,096 tokens by default (thinking and answer), up to 16,000')

console.log(failures ? failures + ' failed' : 'all passed')
process.exit(failures ? 1 : 0)
