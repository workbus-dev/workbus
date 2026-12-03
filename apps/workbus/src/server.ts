// The app Worker's entry: Start's handler behind an Access check, and the app's Durable Objects
// and entrypoints as named exports (design/workbus.md §9.1, §10.1): Seat and Session, the seats'
// runtime, and Wake, the bus's sink for their wakes and the reconciler's.
import type { EgressMode } from './egress/policy.ts'
import { installedRepositories } from './egress/github.ts'
import { webTools } from './harness/web.ts'
import { codeAnswer, runCode } from './harness/code.ts'
import handler from '@tanstack/react-start/server-entry'
import { getAgentByName } from 'agents'

import { checkAccess } from './access.ts'
import { BOARD } from './board.ts'
import { bus } from './bus.ts'
import { sessionName, type SessionStub } from './harness/pi.ts'
import { boot } from './org/boot.ts'
import { reconcile } from './org/reconcile.ts'
import { appHostOf, appsLookup, seatOf } from './seats/wake.ts'
import { reconcileApps } from './apps/reconcile.ts'
import type { AppStatus } from './apps/host.ts'
import type { AppCode, Grants } from './apps/manifest.ts'
import { SHELL_CSP } from './apps/frame.ts'
import { confine, crossSite, hostFailed, toApp, CROSS_SITE } from './apps/serve.ts'
import { OPERATOR } from './seats/watch.ts'
import { opsOf, type CharterRuns, type Lapse, type OutcomeRow, type RunDay } from './ops/model.ts'
import { searchCosts } from './ops/search-cost.ts'
import { ask as assistAsk, summarize as assistSummarize } from './assist/server.ts'
import type { AssistSpend } from './seats/watch.ts'
import { appNamesOf } from './outcomes/outcome.ts'
import { readOrg } from './org/reconcile.ts'

export { Seat } from './seats/seat.ts'
export { Session } from './seats/session.ts'
export { SeatWorkspace } from './seats/workspace.ts'
export { Wake } from './seats/wake.ts'
export { Egress } from './egress/egress.ts'
export { Watch } from './seats/watch.ts'
export { AppHost } from './apps/host.ts'
export { Transcripts } from './transcripts/store.ts'
export { Evals } from './evals/runner.ts'
export { AppBoard } from './apps/board.ts'
export { AppAI } from './apps/ai.ts'
export { CodeBoard } from './harness/code-board.ts'
export { CodeApps } from './harness/code-apps.ts'

/** Once per isolate: the org seeded, the reconciler's wake set, and a first pass (org/boot.ts). */
let booting: Promise<unknown> | null = null
function bootOnce(env: Env) {
  booting ??= boot(bus(), seatOf(env), appsLookup(env)).then(
    (booted) => console.log('org: seeded ' + (booted.seeded.join(', ') || 'nothing') + '; reconciler ' + booted.reconciler + '; ' + booted.pass.applied.map((seat) => seat.seat + ' ' + seat.wake).join(', ')),
    (error) => {
      booting = null
      console.error('org: boot failed', error)
    },
  )
  return booting
}

export default {
  async fetch(request, env, ctx) {
    const refused = await checkAccess(request, env)
    if (refused) return refused
    // The dev doors don't boot, so a check sees what the reconciler's wake does on its own.
    if (import.meta.env.DEV && new URL(request.url).pathname === '/dev/session') return devSession(request, env)
    if (import.meta.env.DEV && new URL(request.url).pathname === '/dev/seat') return devSeat(request, env)
    if (import.meta.env.DEV && new URL(request.url).pathname === '/dev/egress') return devEgress(request, ctx)
    if (import.meta.env.DEV && new URL(request.url).pathname === '/dev/web') return devWeb(request, env, ctx)
    if (import.meta.env.DEV && new URL(request.url).pathname === '/dev/code') return devCode(request, env, ctx)
    if (import.meta.env.DEV && new URL(request.url).pathname === '/dev/github') return Response.json(await installedRepositories(env as never))
    ctx.waitUntil(bootOnce(env))
    // An app's own HTTP (design/workbus.md §7.1), to its AppHost and its Facet: the board's owner alone.
    const served = /^\/apps\/([a-z][a-z0-9-]{0,27})\/api(\/.*)?$/.exec(new URL(request.url).pathname)
    if (served) return serveApp(env, request, served[1]!, served[2] ?? '/')
    // Apps: their versions, head, and grants (the owner sets grants here until the Powerbox, step 2).
    const apps = /^\/api\/apps(?:\/([a-z][a-z0-9-]{0,27})(?:\/(versions|releases|revoke|ask|ui|call))?)?$/.exec(new URL(request.url).pathname)
    if (apps) return appsApi(env, request, apps[1], apps[2])
    const seat = /^\/api\/seats\/([a-z][a-z0-9-]{0,31})$/.exec(new URL(request.url).pathname)?.[1]
    if (seat && request.method === 'GET') return seatStatus(env, seat, new URL(request.url).searchParams.get('file'))
    // Finishing a let-go (§5.7) for a seat whose doc is already gone: its sessions and workspace torn down. Behind Access.
    const leaving = /^\/api\/seats\/([a-z][a-z0-9-]{0,31})\/let-go$/.exec(new URL(request.url).pathname)?.[1]
    if (leaving && request.method === 'POST') return letGo(env, leaving, request)
    // The daily brief now, as the operator's schedule writes it at 07:00 UTC (seats/seat.ts): behind Access, like the rest.
    if (new URL(request.url).pathname === '/api/briefs' && request.method === 'POST') return Response.json(await (env.SEAT.getByName(OPERATOR) as unknown as { briefNow(): Promise<unknown> }).briefNow())
    // The weekly review now (seats/weekly.ts), as its Monday schedule would start it: the board's owner alone.
    if (new URL(request.url).pathname === '/api/weekly' && request.method === 'POST') {
      if (crossSite(request)) return Response.json(CROSS_SITE, { status: 403 })
      if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner starts the weekly review" }, { status: 403 })
      return Response.json(await (env.SEAT.getByName(OPERATOR) as unknown as { weeklyNow(): Promise<unknown> }).weeklyNow())
    }
    // What the brief would say now, not written (a date's brief is written once): the board's owner alone.
    if (new URL(request.url).pathname === '/api/briefs' && request.method === 'GET') return briefPreview(env, request)
    // Outcomes (outcomes/, seats/watch.ts): what happened to the work, for the Ops views; the board's owner alone.
    if (new URL(request.url).pathname === '/api/outcomes' && request.method === 'GET') return readOutcomes(env, request)
    // Evals (evals/, §8.4): a seat's eval set and its runs on the scratch board; the board's owner alone.
    const evalPath = /^\/api\/evals\/([a-z][a-z0-9-]{0,31})(\/.*)?$/.exec(new URL(request.url).pathname)
    if (evalPath) return evalsApi(env, request, evalPath[1]!, evalPath[2] ?? '')
    // The Ops views (ops/model.ts): runs, spend, and outcomes per seat over time, failures and lapses, apps' AI spend.
    if (new URL(request.url).pathname === '/api/ops' && request.method === 'GET') return readOps(env, request)
    // Ask and Summarize (assist/): the board's owner alone, as the bus has their role; everything read as them.
    if ((new URL(request.url).pathname === '/api/ask' || new URL(request.url).pathname === '/api/summarize') && request.method === 'POST') {
      if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner asks the board" }, { status: 403 })
      return new URL(request.url).pathname === '/api/ask' ? assistAsk(env, request) : assistSummarize(env, request)
    }
    if (new URL(request.url).pathname === '/api/outcomes/resend' && request.method === 'POST') return resendOutcomes(env, request)
    if (new URL(request.url).pathname === '/api/outcomes/cards' && request.method === 'POST') return readCards(env, request)
    // A run's transcript and a session's (transcripts/, §8.1): sessions can hold what private DMs said, so the board's owner alone.
    const runPath = /^\/api\/runs\/([^/]{1,300})$/.exec(new URL(request.url).pathname)?.[1]
    if (runPath && request.method === 'GET') return runTranscript(env, request, decodeURIComponent(runPath))
    const replayPath = /^\/api\/sessions\/([^/]{1,300})\/replay$/.exec(new URL(request.url).pathname)?.[1]
    if (replayPath && request.method === 'GET') return sessionReplay(env, request, decodeURIComponent(replayPath))
    const resend = /^\/api\/seats\/([a-z][a-z0-9-]{0,31})\/runs\/resend$/.exec(new URL(request.url).pathname)?.[1]
    if (resend && request.method === 'POST') return resendRuns(env, resend, new URL(request.url).searchParams.get('since'))
    // The shell's documents carry frame-src 'none' (apps/frame.ts SHELL_CSP): an app's frame can't navigate itself anywhere.
    return withShellCsp(await handler.fetch(request))
  },
} satisfies ExportedHandler<Env>



/**
 * /apps/<name>/api/<path>: the app's own HTTP, for the board's owner. The app sees /<path> on its
 * own origin, with only the headers serving it needs (serve.ts toApp): nothing about the person,
 * their credentials or what Access and Cloudflare add. Its AppHost loads head and forwards to the Facet.
 */
async function serveApp(env: Env, request: Request, name: string, rest: string): Promise<Response> {
  if (crossSite(request)) return confine(Response.json(CROSS_SITE, { status: 403 }))
  if ((await roleOf(env, request)) !== 'owner') return confine(Response.json({ error: "only the board's owner uses an app, until apps are shared" }, { status: 403 }))
  const url = new URL(request.url)
  const headers = toApp(request.headers, name)
  const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.arrayBuffer()
  const forwarded = new Request(new URL(rest + url.search, 'https://' + name + '.app.workbus.internal'), { method: request.method, headers, body, redirect: 'manual' })
  return confine(await env.APP_HOST.getByName(name).fetch(forwarded))
}

type HostStub = {
  status(name: string): Promise<AppStatus>
  install(name: string, code: AppCode): Promise<{ hash: string; created: boolean; n: number | null }>
  requestRelease(name: string, ref: string, notes?: string): Promise<{ task: string | null; n: number | null; hash: string }>
  revoke(name: string, key: string): Promise<{ revoked: boolean; effective: Grants }>
  ui(name: string, preview?: string | null): Promise<{ head: string | null; ui: string | null; methods: string[]; version: { hash: string; n: number | null; preview: boolean } | null }>
  call(name: string, method: string, args: unknown[], preview?: string | number | null, caller?: { actor: string | null; kind: 'seat' | 'person' }): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }>
  askAgain(name: string, key: string): Promise<{ opened: string[] }>
}

/**
 * The owner's API for apps (versions and head until the builder, step 5; grants are the Powerbox's cards):
 *   GET  /api/apps                  every spec doc in apps/, checked, with its AppHost's status
 *   GET  /api/apps/<name>           one
 *   POST /api/apps/<name>/versions  { mainModule, modules, className? }: installs a version (by hash)
 *   POST /api/apps/<name>/releases  { version, notes? }: asks the principal to release a version (v3, or its hash), on a card;
 *                                   applying it moves head. Nothing else moves head (design/workbus.md §7.4).
 *   POST /api/apps/<name>/revoke    { want }: a grant taken back (the /apps page's Revoke), by its key
 *   POST /api/apps/<name>/ask       { want }: a declined or revoked want asked again, on a new card
 *   GET  /api/apps/<name>/ui        head's UI and its methods (?preview=v3: that version's): what /apps/<name> draws in its sandboxed frame
 *   POST /api/apps/<name>/call      { method, args, preview? }: one call from that frame, to a method the version names (§7.3),
 *                                   on head's Facet, or the version's preview Facet, seeded by the app, never its live data
 * Each reads the spec doc first, so the AppHost has its manifest (and its cards) as the board has it now.
 * There's no route that grants: only an approved card does (design/workbus.md §7.2).
 */
async function appsApi(env: Env, request: Request, name: string | undefined, what: string | undefined): Promise<Response> {
  if (crossSite(request)) return Response.json(CROSS_SITE, { status: 403 })
  const me = await meOf(env, request)
  if (me?.role !== 'owner') return Response.json({ error: "only the board's owner manages apps" }, { status: 403 })
  const hostOf = (app: string) => env.APP_HOST.getByName(app) as unknown as HostStub
  // The frame's two routes go straight to the AppHost: no spec doc read on every call.
  try {
    if (name && what === 'ui' && request.method === 'GET') return Response.json(await hostOf(name).ui(name, new URL(request.url).searchParams.get('preview')), { headers: { 'cache-control': 'no-store' } })
    if (name && what === 'call' && request.method === 'POST') {
      const input = (await request.json().catch(() => null)) as { method?: unknown; args?: unknown; preview?: unknown } | null
      if (!input || typeof input.method !== 'string') return Response.json({ error: 'a call is { method, args, preview? }' }, { status: 400 })
      const preview = typeof input.preview === 'string' || typeof input.preview === 'number' ? input.preview : null
      const answer = await hostOf(name).call(name, input.method, (input.args ?? []) as unknown[], preview, { actor: me.actor ?? null, kind: 'person' })
      return answer.ok ? Response.json({ value: answer.value }) : Response.json({ error: answer.error }, { status: answer.status })
    }
  } catch (error) {
    return hostFailed(error)
  }
  const pass = await reconcileApps(bus(), appHostOf(env), name ? { only: name } : {})
  const describe = async (check: (typeof pass.checked)[number]) => ({ name: check.name, doc: check.doc, revision: check.revision, problem: check.why, ...(check.why ? {} : await hostOf(check.name).status(check.name)) })
  if (!name) {
    if (request.method !== 'GET') return Response.json({ error: 'GET /api/apps' }, { status: 405 })
    return Response.json({ apps: await Promise.all(pass.checked.map(describe)) })
  }
  const check = pass.checked[0]
  if (!check) return Response.json({ error: 'no spec doc apps/' + name }, { status: 404 })
  if (!what) return Response.json(await describe(check))
  if (check.why) return Response.json({ error: 'apps/' + name + " can't apply: " + check.why }, { status: 409 })
  const input = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!input || typeof input !== 'object') return Response.json({ error: 'a JSON body' }, { status: 400 })
  const host = hostOf(name)
  try {
    if (what === 'versions' && request.method === 'POST') return Response.json(await host.install(name, { mainModule: input.mainModule, modules: input.modules, className: input.className ?? check.manifest!.className, ...(input.ui !== undefined ? { ui: input.ui } : {}), ...(input.methods !== undefined ? { methods: input.methods } : {}), ...(input.types !== undefined ? { types: input.types } : {}), ...(input.context !== undefined ? { context: input.context } : {}) } as AppCode))
    if (what === 'releases' && request.method === 'POST') return Response.json(await host.requestRelease(name, String(input.version ?? input.hash ?? ''), typeof input.notes === 'string' ? input.notes : ''))
    if (what === 'revoke' && request.method === 'POST') return Response.json(await host.revoke(name, String(input.want)))
    if (what === 'ask' && request.method === 'POST') return Response.json(await host.askAgain(name, String(input.want)))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = /^([a-z_]+):/.exec(message)?.[1]
    return Response.json({ error: message }, { status: code === 'no_version' ? 404 : code ? 409 : 500 })
  }
  return Response.json({ error: request.method + ' ' + what + ' is not a route' }, { status: 405 })
}

/**
 * GET /api/briefs: the brief's body for the 24 hours to now, as the 07:00 schedule would write it,
 * without writing it. ?until=<ms> moves the window's end (within a day of now), so a check reads a
 * window that starts after something it did.
 */
async function briefPreview(env: Env, request: Request): Promise<Response> {
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner reads the brief before it's written" }, { status: 403 })
  const asked = new URL(request.url).searchParams.get('until')
  const now = asked === null ? Date.now() : Number(asked)
  if (!Number.isInteger(now) || Math.abs(now - Date.now()) > 24 * 60 * 60 * 1000) return Response.json({ error: 'until is a time in ms within a day of now' }, { status: 400 })
  const date = new Date(now).toISOString().slice(0, 10)
  const body = await (env.WATCH.getByName('bus') as unknown as { brief(until: number, date: string): Promise<string> }).brief(now, date)
  return new Response(body, { headers: { 'content-type': 'text/markdown; charset=utf-8' } })
}

/** POST /api/seats/<key>/let-go: a seat with no seat doc is let go (its Seat retired and torn down); one with a doc is refused, since deleting the doc is how a seat is let go. */
async function letGo(env: Env, key: string, request: Request): Promise<Response> {
  // The board's owner alone: the bus says who's asking (their Access assertion, forwarded), and their role.
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner lets a seat go" }, { status: 403 })
  const there = await bus().docs.at('org/seats/' + key).then(() => true, () => false)
  if (there) return Response.json({ error: 'org/seats/' + key + ' is a seat doc: delete it to let the seat go' }, { status: 409 })
  const stub = env.SEAT.getByName(key) as unknown as { configure(runtime: null, revision: number): Promise<unknown>; status(): Promise<{ retired: unknown; code: string }> }
  const before = await stub.status()
  // Once: a seat already torn down says so, and nothing changes.
  if (before.retired) return Response.json({ seat: key, already: true, retired: before.retired })
  await stub.configure(null, 0)
  return Response.json({ seat: key, already: false, retired: (await stub.status()).retired })
}

/** Every HTML document the shell serves gets SHELL_CSP, added to any policy it already has. */
function withShellCsp(response: Response): Response {
  if (!(response.headers.get('content-type') ?? '').includes('text/html') || response.status === 101) return response
  const headers = new Headers(response.headers)
  headers.append('content-security-policy', SHELL_CSP)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** The role the bus gives the person asking (GET /me as them): their Access assertion, or in vite dev the dev token. */
async function roleOf(env: Env, request: Request): Promise<string | null> {
  return (await meOf(env, request))?.role ?? null
}

/** Who's asking, as the bus has them (GET /me as them): their actor and role, or null. */
async function meOf(env: Env, request: Request): Promise<{ actor?: string; role?: string } | null> {
  const headers = new Headers()
  const assertion = request.headers.get('cf-access-jwt-assertion')
  if (assertion) headers.set('cf-access-jwt-assertion', assertion)
  else if (import.meta.env.DEV && (env as { WORKBUS_DEV_TOKEN?: string }).WORKBUS_DEV_TOKEN) headers.set('authorization', 'Bearer ' + (request.headers.get('x-dev-token') ?? (env as { WORKBUS_DEV_TOKEN?: string }).WORKBUS_DEV_TOKEN))
  else return null
  const response = await env.BUS.fetch(new Request('https://bus.internal/b/' + BOARD + '/me', { headers }))
  if (!response.ok) return null
  return (await response.json()) as { actor?: string; role?: string }
}

/**
 * GET /api/seats/<key>, behind Access: the Seat's status (its state, queue, holds, spend, and last
 * runs), for the app's views and the live checks. ?file=<path> reads a file in its workspace.
 */
async function seatStatus(env: Env, key: string, path: string | null): Promise<Response> {
  if (path !== null) {
    if (!/^\/workspace\/[^\0]{1,512}$/.test(path) || path.includes('..')) return Response.json({ error: 'file is a path under /workspace' }, { status: 400 })
    const space = env.WORKSPACE.getByName(key) as unknown as { execute(call: { id: string; name: string; arguments: unknown }): Promise<{ content: { type: string; text?: string }[]; isError?: boolean }> }
    const read = await space.execute({ id: 'status-read-' + crypto.randomUUID(), name: 'read', arguments: { path } })
    return Response.json({ path, text: read.content.map((part) => part.text ?? '').join(''), error: read.isError === true })
  }
  const status = (await (env.SEAT.getByName(key) as unknown as { status(): Promise<{ runtime: unknown; retired: unknown }> }).status())
  // A seat let go answers what's left of it: its retirement, its run records, and its workspace (empty).
  if (!status.runtime && status.retired) return Response.json({ ...status, workspace: { files: ((await (env.WORKSPACE.getByName(key) as unknown as { files(): Promise<unknown[]> }).files()) ?? []).length } })
  if (!status.runtime) return Response.json({ error: 'no seat ' + key }, { status: 404 })
  return Response.json(status)
}

type TranscriptStore = { run(id: string): Promise<unknown[]>; replay(session: string): Promise<unknown[]> }
const transcriptsOf = (env: Env) => env.TRANSCRIPT_STORE.getByName('bus') as unknown as TranscriptStore
const SEAT_KEY = /^[a-z][a-z0-9-]{0,31}$/

/**
 * GET /api/runs/<seat>:<operation> (runs.get), the board's owner alone: the run record from its
 * Seat, and its transcript (the operation's records) from the store the K2 subscription fills.
 */
async function runTranscript(env: Env, request: Request, id: string): Promise<Response> {
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner reads transcripts" }, { status: 403 })
  const seat = id.slice(0, id.indexOf(':'))
  if (!SEAT_KEY.test(seat) || id.length <= seat.length + 1) return Response.json({ error: 'a run is <seat>:<operation>' }, { status: 400 })
  const [run, records] = await Promise.all([(env.SEAT.getByName(seat) as unknown as { runById(id: string): Promise<unknown> }).runById(id).catch(() => null), transcriptsOf(env).run(id)])
  if (!run && !records.length) return Response.json({ error: 'no run ' + id }, { status: 404 })
  return Response.json({ run, records })
}

/** GET /api/sessions/<seat>:<thread>/replay (session.replay), the board's owner alone: a session's whole transcript, in order. */
async function sessionReplay(env: Env, request: Request, session: string): Promise<Response> {
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner reads transcripts" }, { status: 403 })
  const seat = session.slice(0, session.indexOf(':'))
  if (!SEAT_KEY.test(seat) || session.length <= seat.length + 1) return Response.json({ error: 'a session is <seat>:<thread>' }, { status: 400 })
  return Response.json({ session, records: await transcriptsOf(env).replay(session) })
}

type WatchOutcomes = {
  readOutcomes(query: { seat?: string | null; since?: number; until?: number; limit?: number }): Promise<unknown>
  resendOutcomes(since?: string): Promise<{ marked: number; sent: number }>
  readCards(fromStart?: boolean): Promise<unknown>
}
const watchOf = (env: Env) => env.WATCH.getByName('bus') as unknown as WatchOutcomes

/**
 * GET /api/outcomes[?seat=<key>&since=<ISO>&until=<ISO>&limit=<n>], the board's owner alone: the
 * outcomes kept (newest first, a week by default), the same by UTC day and seat, how many are
 * unsent to Basin, and the backfill's state (the first read starts it, if no event has).
 */
async function readOutcomes(env: Env, request: Request): Promise<Response> {
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner reads outcomes" }, { status: 403 })
  const params = new URL(request.url).searchParams
  const time = (name: string) => {
    const value = params.get(name)
    if (value === null) return { ok: true as const, value: undefined }
    const at = Date.parse(value)
    return Number.isFinite(at) ? { ok: true as const, value: at } : { ok: false as const }
  }
  const since = time('since')
  const until = time('until')
  if (!since.ok || !until.ok) return Response.json({ error: 'since and until are ISO times' }, { status: 400 })
  const seat = params.get('seat')
  if (seat !== null && !/^[a-z][a-z0-9-]{0,31}$/.test(seat)) return Response.json({ error: 'seat is a seat key' }, { status: 400 })
  const limit = params.get('limit') === null ? undefined : Number(params.get('limit'))
  return Response.json(await watchOf(env).readOutcomes({ seat, since: since.value, until: until.value, limit }))
}

/**
 * POST /api/outcomes/cards[?from=start], the board's owner alone: the apps' cards (their releases)
 * read again as each app's profile, from where each app's last read ended, or from the start of the
 * log. Answers what it read and kept, any error, and the cards' state (as GET /api/outcomes's cards).
 */
async function readCards(env: Env, request: Request): Promise<Response> {
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner reads the apps' cards" }, { status: 403 })
  const from = new URL(request.url).searchParams.get('from')
  if (from !== null && from !== 'start') return Response.json({ error: 'from is start, or absent' }, { status: 400 })
  return Response.json(await watchOf(env).readCards(from === 'start'))
}

/**
 * GET /api/ops[?days=14], the board's owner alone: the Ops views' numbers (ops/model.ts) for the
 * last days (1 to 90): each Seat's runs by day, the Watch's outcomes, failures and lapses, failed
 * runs, and each app's AI spend this month. The app's own data; Basin is the telemetry tool's.
 */
async function readOps(env: Env, request: Request): Promise<Response> {
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner reads Ops" }, { status: 403 })
  const days = Number(new URL(request.url).searchParams.get('days') ?? 14)
  if (!Number.isInteger(days) || days < 1 || days > 90) return Response.json({ error: 'days is 1 to 90' }, { status: 400 })
  const now = Date.now()
  const since = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) - (days - 1) * 24 * 60 * 60 * 1000
  const iso = new Date(since).toISOString()
  const app = bus()
  const [org, docs] = await Promise.all([readOrg(app), app.threads({ channel: 'apps/', limit: 200 }) as Promise<{ threads: { message: any }[] }>])
  const seats = org.filter((doc) => doc.channel === 'org/seats').map((doc) => doc.slug).sort()
  type SeatOps = { runsByDay(since: string): Promise<RunDay[]>; failedRuns(since: string): Promise<{ at: number; seat: string; text: string }[]>; runsByCharter(since: string): Promise<CharterRuns[]> }
  const watch = env.WATCH.getByName('bus') as unknown as { readOutcomes(query: { since: number; limit: number }): Promise<{ outcomes: OutcomeRow[] }>; lapses(since: number): Promise<Lapse[]> }
  const [runs, failedRuns, outcomes, lapses, apps, charters, search, assist] = await Promise.all([
    Promise.all(seats.map((key) => (env.SEAT.getByName(key) as unknown as SeatOps).runsByDay(iso).catch(() => []))).then((all) => all.flat()),
    Promise.all(seats.map((key) => (env.SEAT.getByName(key) as unknown as SeatOps).failedRuns(iso).catch(() => []))).then((all) => all.flat()),
    watch.readOutcomes({ since, limit: 2000 }).then((answer) => answer.outcomes),
    watch.lapses(since),
    Promise.all(
      appNamesOf(docs.threads.map(({ message }) => message)).map(async (name) => {
        const status = (await (env.APP_HOST.getByName(name) as unknown as { status(name: string): Promise<AppStatus> }).status(name).catch(() => null)) as (AppStatus & { ai?: { period: string; spent: number; calls: number; month: number | null } }) | null
        return { name, title: status?.manifest?.title ?? name, period: status?.ai?.period ?? '', spent: status?.ai?.spent ?? 0, calls: status?.ai?.calls ?? 0, month: status?.ai?.month ?? null }
      }),
    ),
    Promise.all(seats.map((key) => (env.SEAT.getByName(key) as unknown as SeatOps).runsByCharter(iso).catch(() => []))).then((all) => all.flat()),
    // Search's embedding cost, read as the person asking, alongside the rest.
    searchCosts(env, request),
    // Ask's and Summarize's spend, kept by the Watch (assist/server.ts).
    (env.WATCH.getByName('bus') as unknown as { assistSpend(): Promise<AssistSpend> }).assistSpend().catch(() => null),
  ])
  return Response.json({ ...opsOf({ since, now, seats, runs, outcomes, lapses, failedRuns, apps, charters }), search, assist })
}


type EvalsStub = {
  list(seat: string): Promise<unknown>
  build(seat: string, options: { since?: number; max?: number }): Promise<unknown>
  add(seat: string, run: string): Promise<{ case?: unknown; why?: string }>
  drop(seat: string, id: string): Promise<boolean>
  addCheck(seat: string, id: string, check: Record<string, unknown>): Promise<unknown>
  start(seat: string, kind: 'calibrate' | 'compare', candidate: { charter?: string; model?: string }, cap?: number): Promise<unknown>
  result(seat: string, id: string): Promise<unknown>
}

/**
 * Evals (evals/, design/workbus.md §8.4), the board's owner alone:
 *   GET  /api/evals/<seat>                         its eval set (cases, checks, which are trusted) and its runs
 *   POST /api/evals/<seat>/cases/build { max?, since? }   the set from what went well (completed and never reopened; +1'd)
 *   POST /api/evals/<seat>/cases { run }           one of its runs added as a case
 *   POST /api/evals/<seat>/cases/<id>/drop          a case dropped
 *   POST /api/evals/<seat>/cases/<id>/checks { kind, tool?, text?, rubric? }   a check added (counts once a seeded regression fails it); judge: a model reads the run against the rubric
 *   POST /api/evals/<seat>/calibrate { charter?, cap? }   a seeded regression: each check it fails is trusted
 *   POST /api/evals/<seat>/run { charter?, model?, cap? }   the seat as it is against a candidate
 *   GET  /api/evals/<seat>/runs/<id>                a run's result: each case's variants and checks, and its summary
 */
async function evalsApi(env: Env, request: Request, seat: string, rest: string): Promise<Response> {
  if (crossSite(request)) return Response.json(CROSS_SITE, { status: 403 })
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner runs evals" }, { status: 403 })
  const evals = env.EVALS.getByName('bus') as unknown as EvalsStub
  const body = request.method === 'POST' ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {}
  const text = (value: unknown, most: number) => (typeof value === 'string' && value.trim() && value.length <= most ? value : undefined)
  const cap = body.cap === undefined ? undefined : Number(body.cap)
  if (cap !== undefined && !(cap > 0 && cap <= 5)) return Response.json({ error: 'cap is USD, over 0 and at most 5' }, { status: 400 })
  if (request.method === 'GET' && rest === '') return Response.json(await evals.list(seat))
  const runId = /^\/runs\/([a-z0-9]{1,40})$/.exec(rest)?.[1]
  if (request.method === 'GET' && runId) {
    const result = await evals.result(seat, runId)
    return result ? Response.json(result) : Response.json({ error: 'no run ' + runId }, { status: 404 })
  }
  if (request.method !== 'POST') return Response.json({ error: 'no such route' }, { status: 404 })
  if (rest === '/cases/build') return Response.json(await evals.build(seat, { ...(typeof body.since === 'string' && Number.isFinite(Date.parse(body.since)) ? { since: Date.parse(body.since) } : {}), ...(Number.isInteger(body.max) ? { max: Math.min(Number(body.max), 50) } : {}) }))
  if (rest === '/cases') {
    const run = text(body.run, 300)
    if (!run) return Response.json({ error: 'a case is { run }: one of the seat\'s runs' }, { status: 400 })
    const added = await evals.add(seat, run)
    return added.case ? Response.json(added) : Response.json({ error: added.why }, { status: 422 })
  }
  const caseMatch = /^\/cases\/([a-z0-9-]{1,40})\/(drop|checks)$/.exec(rest)
  if (caseMatch) {
    if (caseMatch[2] === 'drop') return (await evals.drop(seat, caseMatch[1]!)) ? Response.json({ dropped: true }) : Response.json({ error: 'no case ' + caseMatch[1] }, { status: 404 })
    const kind = body.kind
    const check = kind === 'task_completed' || kind === 'replied' ? { kind } : (kind === 'used_tool' || kind === 'not_used_tool') && text(body.tool, 80) ? { kind, tool: body.tool } : kind === 'contains' && text(body.text, 500) ? { kind, text: body.text } : kind === 'judge' && text(body.rubric, 2000) ? { kind, rubric: body.rubric } : null
    if (!check) return Response.json({ error: 'a check is { kind: task_completed | replied | used_tool | not_used_tool | contains | judge, tool?, text?, rubric? }' }, { status: 400 })
    const changed = await evals.addCheck(seat, caseMatch[1]!, check)
    return changed ? Response.json(changed) : Response.json({ error: 'no case ' + caseMatch[1] }, { status: 404 })
  }
  if (rest === '/calibrate' || rest === '/run') {
    const charter = body.charter === undefined ? undefined : text(body.charter, 20_000)
    const model = body.model === undefined ? undefined : typeof body.model === 'string' && /^[a-z0-9-]+\/[a-z0-9.-]{1,80}$/.test(body.model) ? body.model : null
    if (charter === undefined && body.charter !== undefined) return Response.json({ error: 'charter is the charter text, under 20,000 characters' }, { status: 400 })
    if (model === null) return Response.json({ error: 'model is <provider>/<id>, like anthropic/claude-haiku-5.5' }, { status: 400 })
    const started = await evals.start(seat, rest === '/calibrate' ? 'calibrate' : 'compare', { ...(charter ? { charter } : {}), ...(model ? { model } : {}) }, cap)
    return Response.json(started, { status: (started as { error?: string }).error ? 422 : 202 })
  }
  return Response.json({ error: 'no such route' }, { status: 404 })
}

/** POST /api/outcomes/resend[?since=<ISO>], the board's owner alone: outcomes sent to Basin again (it counts each id once). */
async function resendOutcomes(env: Env, request: Request): Promise<Response> {
  if ((await roleOf(env, request)) !== 'owner') return Response.json({ error: "only the board's owner resends outcomes" }, { status: 403 })
  const since = new URL(request.url).searchParams.get('since')
  if (since !== null && !Number.isFinite(Date.parse(since))) return Response.json({ error: 'since is an ISO time' }, { status: 400 })
  return Response.json(await watchOf(env).resendOutcomes(since ?? undefined))
}

/**
 * POST /api/seats/<key>/runs/resend[?since=<ISO>], behind Access: the Seat sends its run records to
 * Basin again (telemetry/totals.ts resend()), for a backfill. Idempotent in effect: Basin counts each
 * run id once.
 */
async function resendRuns(env: Env, key: string, since: string | null): Promise<Response> {
  if (since !== null && Number.isNaN(Date.parse(since))) return Response.json({ error: 'since is an ISO time' }, { status: 400 })
  const stub = env.SEAT.getByName(key) as unknown as { status(): Promise<{ runtime: unknown }>; resendRuns(since?: string): Promise<{ marked: number; sent: number }> }
  if (!(await stub.status()).runtime) return Response.json({ error: 'no seat ' + key }, { status: 404 })
  return Response.json(await stub.resendRuns(since ?? undefined))
}

/** vite dev only: one request through the egress, as a seat would send it. POST { seat, mode, url, method?, headers? }. */
async function devEgress(request: Request, ctx: ExecutionContext): Promise<Response> {
  const { seat, mode, url, method = 'GET', headers = {} } = (await request.json()) as { seat: string; mode: EgressMode; url: string; method?: string; headers?: Record<string, string> }
  const response = await ctx.exports.Egress({ props: { seat, mode } }).fetch(url, { method, headers, redirect: 'manual' })
  const body = await response.text()
  return Response.json({ status: response.status, location: response.headers.get('location'), refused: response.headers.get('x-workbus-egress') === 'refused', body: body.slice(0, 300), bytes: body.length })
}

/** vite dev only: the code tool's run, as a seat's session runs it, without a model. POST { seat: { key, name, handle, can }, code, timeoutMs?, lingerMs?, request?, apps? }. */
async function devCode(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { seat, code, timeoutMs, lingerMs, request: asked, apps = [] } = (await request.json()) as { seat: { key: string; name: string; handle: string; can: Record<string, string[]> }; code: string; timeoutMs?: number; lingerMs?: number; request?: string; apps?: string[] }
  const started = Date.now()
  const outcome = await runCode({ loader: env.LOADER as never, board: (deadline) => ctx.exports.CodeBoard({ props: { seat, deadline, request: asked ?? null } }), ...(apps.length ? { apps: { names: apps, binding: (deadline: number) => ctx.exports.CodeApps({ props: { seat: { key: seat.key }, apps, deadline, request: asked ?? null } }) } } : {}), ...(timeoutMs ? { timeoutMs } : {}) }, code)
  // As a session does, the caller can live on after the script's time (a Session is a Durable Object): the script mustn't.
  if (lingerMs) await new Promise((resolve) => setTimeout(resolve, Math.min(lingerMs, 10_000)))
  return Response.json({ ms: Date.now() - started, ...outcome, answer: codeAnswer(outcome) })
}

/** vite dev only: a web tool's call, as a seat's session runs it. POST { seat, tool: 'web_fetch' | 'web_search', input }. */
async function devWeb(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { seat, tool, input } = (await request.json()) as { seat: string; tool: string; input: unknown }
  const tools = webTools({ seat, egress: ctx.exports.Egress({ props: { seat, mode: 'web' } }), ai: env.AI, browser: env.BROWSER as never, gateway: 'workbus' })
  const found = tools.find((candidate) => candidate.name === tool)
  if (!found) return Response.json({ error: 'no tool ' + tool }, { status: 404 })
  const started = Date.now()
  const result = await found.run(found.input.parse(input), { seat: { key: seat } as never, thread: 'dev', callId: 'dev-' + crypto.randomUUID(), signal: AbortSignal.timeout(60_000) })
  return Response.json({ ms: Date.now() - started, ...result })
}

/** vite dev only: a Seat's methods, a boot, or a reconcile pass, for checks. POST { seat, call: 'status', args }, or { call: 'boot' | 'reconcile' }. */
async function devSeat(request: Request, env: Env): Promise<Response> {
  const { seat, call, args = [] } = (await request.json()) as { seat?: string; call: string; args?: unknown[] }
  try {
    if (call === 'reconcile') return Response.json(await reconcile(bus(), seatOf(env), args[0] as string | undefined, appsLookup(env)))
    if (call === 'boot') return Response.json(await boot(bus(), seatOf(env), appsLookup(env)))
    if (call.startsWith('watch.')) return Response.json((await (env.WATCH.getByName(seat ?? 'bus') as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[call.slice('watch.'.length)]!(...args)) ?? null)
    const stub = env.SEAT.getByName(seat!) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    return Response.json((await stub[call]!(...args)) ?? null)
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 })
  }
}

/**
 * vite dev only: drive one Session by hand, as a Seat would, to check it against a local bus.
 * POST { seat, thread, call: 'configure' | 'submit' | 'wait' | 'abort' | 'inspect' | 'watch' | 'workspace.<method>', args }.
 */
async function devSession(request: Request, env: Env): Promise<Response> {
  const { seat, thread, call, args = [] } = (await request.json()) as { seat: string; thread: string; call: string; args?: unknown[] }
  try {
    // 'workspace.<method>': the seat's SeatWorkspace itself, as its sessions call it.
    if (call.startsWith('workspace.')) {
      const space = env.WORKSPACE.getByName(seat) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
      return Response.json((await space[call.slice('workspace.'.length)]!(...args)) ?? null)
    }
    const stub = (await getAgentByName(env.SESSION as any, sessionName(seat, thread))) as unknown as SessionStub & Record<string, (...args: unknown[]) => Promise<unknown>>
    if (call === 'watch') return new Response(await stub.watch(), { headers: { 'content-type': 'application/x-ndjson' } })
    return Response.json((await stub[call]!(...args)) ?? null)
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 })
  }
}
