# apps/workbus

The Workbus app at https://workbus.dev (design/workbus.md §9, §10). Two Workers:

- `workbus-app` (this directory): TanStack Start on Workers through Cloudflare's Vite plugin. Its
  entry, `src/server.ts`, checks Access's JWT and hands the request to Start; it will export the
  app's Durable Objects and entrypoints. `WORKBUS` is a service binding to the bus's `Workbus`
  entrypoint, as the Worker `workbus-app`.
- `workbus-bus` (`bus/`): the framework, serving the org's board `bus`. It is
  `workbus.dev/b/*` (a route, which wins over the app's custom domain on the same hostname), and
  `api.workbus.dev` for the CLI and agents with bearer tokens. `BOARD_ORIGIN` is
  `https://workbus.dev` at both, so one token works at each.

workbus.dev is behind Access (the Cloudflare identity provider, the account's members); the
webhooks at `/b/*/webhooks/*` bypass it. api.workbus.dev is outside Access.

## The design system

The Workbus design system (`design/system/`) is the app's look: its tokens are in `src/styles.css`
(Tailwind v4 and shadcn/ui's variables), its components in `src/components/system`, imported from
`@/components/system`. The theme is `data-theme` on `<html>` (light or dark, from a setting that
defaults to the system's) and density is `data-density` (compact by default). `/dev/system` shows
every component in both themes and both densities, in `pnpm dev` only.

## Run it

```bash
cp ../../packages/workbus/.dev.vars bus/.dev.vars   # the issuer key; gitignored
pnpm dev:bus                                        # the bus on 127.0.0.1:8832
pnpm dev                                            # the app on 127.0.0.1:8831; /b/* goes to the bus
(cd ../../packages/workbus && node scripts/issuer.mjs token jared https://workbus.dev/b/bus)   # a token
pnpm typecheck && pnpm build
node scripts/sandbox-check.mjs              # the sandbox tier, with Docker running (GITHUB_REPO=owner/name for the private clone)
TOKEN=<that token> node scripts/session-check.mjs   # a seat's Session end to end, with real Haiku (a few cents' worth)
WORKBUS_OWNER_TOKEN=<that token> WORKBUS_OTHER_TOKEN=<a member's> node scripts/check/run.mjs --base http://127.0.0.1:8831   # the browser suite
#   --only seats: the seat views; --only org: the org views and the seat config form; --only seats-run: a seat's approval end to end, with Haiku (under a cent)
```

Both dev scripts set `CLOUDFLARE_DEV_REGISTRY_PATH=.wrangler/registry`: Wrangler and the Vite
plugin ship different Miniflare betas that look for each other in different places by default, and
without it the binding answers "Worker workbus-bus not found". A token's audience is
`https://workbus.dev/b/bus` locally too, since the bus's origin is pinned.

### Containers in development

The sandbox tier runs a Docker container per session under `pnpm dev` (workerd builds
`sandbox/Dockerfile`), and beside each a `cloudflare/proxy-everything` sidecar that carries its
HTTP and HTTPS to the egress. workerd publishes the sidecar's port with no host address, so Docker
binds it on every interface, IPv4 and IPv6: the container is on the local network while it runs.
workerd, Miniflare, wrangler, and the Vite plugin have no setting for the host address. So every
local check that starts containers runs through `scripts/with-containers.mjs`: it starts the dev
servers itself, gives them a Docker socket of its own (`WRANGLER_DOCKER_HOST`, which wrangler and
the Vite plugin both read) that binds published ports to 127.0.0.1, and on success, failure, or
Ctrl-C stops the servers and removes exactly the containers and volumes they created. Don't have
the dev servers running when you start it.

```bash
pnpm check:sandbox                       # the sandbox tier, no model (GITHUB_REPO=owner/name for a private clone)
TOKEN=<a board token> pnpm check:session # the Session, with Haiku (its sandbox part: ... sandbox)
```

(`--server "<command>" <ready-url>` runs other servers, such as the same two on other ports.) The
checks also tear down the containers they start, as a second layer. Docker's `"ip": "127.0.0.1"`
daemon setting is the other fix, the machine owner's to choose. Don't leave `pnpm dev` running with
containers: Ctrl-C removes them; `docker ps --filter label=dev.workerd.session` lists any left.

## The org

The org lives on the board in `org/` (design/workbus.md §4.4): the app seeds it on its first
boot, and its reconciler (`src/org/`) turns each change there into running seats (`src/seats/`).
An owner sets the board up for it once, before the app's first request:

```bash
node scripts/org-setup.ts <board url> <owner token>     # the seat and team schemas, and the app's grant
node scripts/org-check.ts                               # the reconciler's rules, in node
TOKEN=<owner token> node scripts/org-live-check.mjs <app> <bus> [boot,edit,bad,dedupe,dm,run]   # against dev servers
```

`dm` and `run` call Haiku through the gateway; `run` is the phase-2 run, the approval included.
`budget` (budgets and pauses, on a board where ada has no budget tasks this month) calls it once.

`TOKEN=<owner token> node scripts/hiring-check.mjs <app> <bus> [cantwork,ended,flow]` checks the
hiring path on dev servers (`ended` and `flow` call Haiku). `node scripts/charters.mjs <board url>
[--apply]` shows (and with `--apply` writes, as the owner) where a board's seat and template docs
differ from the seed's charters (`src/org/seed.ts`), keeping each doc's block as it is.

### The gateway's spend limit per seat

The backstop under each seat's budget (design/workbus.md §5.6) is a rule on the AI Gateway
`workbus`'s `spend_limits`: id `seat-<key>`, `limitType: cost`, `limit` a quarter above the
seat's `budget.month`, `window` 2678400 (31 days, sliding), and `metadata: { seat: { mode:
'filter', values: ['<key>'] } }` (every call carries the seat in its metadata). op and ada have
$25 each (budgets of $20). A new seat gets one when it's hired: read the gateway
(`GET /accounts/<account>/ai-gateway/gateways/workbus`), add its rule to `spend_limits.rules`, and
`PUT` the gateway back with every other field as it was (the PUT replaces the whole config). The
gateway also has `seat-any`: \$25 over a sliding 31 days with `metadata: { seat: { mode: 'partition'
} }`, so every seat, a new hire included, has its own backstop with no step at hire time. A
seat whose budget needs more (above \$20 a month) gets a named rule: the reconciler says so in its
doc's thread, and the limits it checks against are in `src/org/gateway.ts`. A gateway takes 20
rules.

### The code tier

A seat granted `code` (design/workbus.md §5.4) runs a short script against its own board, in a
Dynamic Worker with no network (`src/harness/code.ts`, `code-board.ts`):

```bash
node scripts/code-check.ts                                     # the script's module, its limits, and the Board it's told
TOKEN=<owner token> node scripts/code-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [model]   # model: Haiku, a few calls
```

## Apps

An app (design/workbus.md §7) is a spec doc `apps/<name>` whose `json#app@2` (or `@1`) block is its
manifest, and an `AppHost` Durable Object (`src/apps/host.ts`) that keeps its versions, head, and
wants, and runs head's class as a Facet of a Dynamic Worker; the Facet's SQLite is the app's data.

Its grants come from the Powerbox (`src/apps/powerbox.ts`). Each want in the manifest (each board
pattern with its permissions, `schedule`, `ai` with its monthly budget, each `egress` host) is a
card: a task held for the principal (kind `capability`) in `dm/app-<name>`, the app's private
channel, which only owners can read, so only an owner can answer one. It shows in the inbox as
"App access: Lets the app … ". Approve, and the app has it from its next request. Decline, and it
isn't asked again until the manifest changes that want. `/apps` lists each app with its head, its
wants and their cards, and its AI spend this month. It has Revoke on each grant, and Ask again for a
declined or revoked want. Its env comes from the approved wants alone:
- `BOARD` (`src/apps/board.ts`), as `worker:workbus-app+app-<name>`, narrowed.
- `AI` (`src/apps/ai.ts`): Haiku through the gateway, refused once the month's spend reaches its budget.
- Its network: the egress in mode `app`, to the approved hosts.

```bash
GET  /api/apps[/<name>]                              # the spec docs, checked, each AppHost's status, wants, and AI spend
POST /api/apps/<name>/versions {mainModule, modules, className?, ui?, methods?}   # install a version: its hash (ui: one HTML document; methods: what its UI may call)
POST /api/apps/<name>/releases {version, notes?}     # ask for a release (v3, or a hash): a card the principal applies, which moves head
GET  /api/apps/<name>/ui?preview=v3                  # a candidate's UI; /apps/<name>?preview=v3 shows it on a Facet the app seeded
POST /api/apps/<name>/revoke {want}                  # take a grant back (by its key: board:eng/, ai, egress:<host>, schedule)
POST /api/apps/<name>/ask {want}                     # ask again for a declined or revoked want, on a new card
GET  /api/apps/<name>/ui                             # head's UI and methods, drawn at /apps/<name> in a sandboxed frame (src/apps/frame.ts)
POST /api/apps/<name>/call {method, args}            # one call from that frame (Cap'n Web over a MessageChannel to the shell): data in, data out
ANY  /apps/<name>/api/<path>                         # the app's own HTTP, as /<path>: sandboxed (CSP sandbox, no cookies), no cross-site writes
node scripts/app-check.ts                            # the manifest, the egress's app mode, and serving, in node
node scripts/apptool-check.ts                        # apps as tools: app:<name>, a script's apps, their types, the run record
node scripts/builder-check.ts                        # the builder's seat, its app tools, and its starter
node scripts/release-check.ts                        # what a preview gets, naming versions, the release card's words
node scripts/ui-check.ts                             # the frame's document, sandbox, and CSP; the bootstrap over a real MessageChannel; callable methods
node scripts/powerbox-check.ts                       # the cards a manifest makes and closes, answers, revokes, the words, the AI's price
TOKEN=<owner token> MEMBER_TOKEN=<a member's> node scripts/app-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [ai]
TOKEN=<owner token> node scripts/with-containers.mjs --server "pnpm dev:bus" http://127.0.0.1:8832/ --server "pnpm dev" http://localhost:8831/ -- sh -c 'node scripts/org-setup.ts http://127.0.0.1:8832/b/bus $TOKEN && node scripts/builder-live-check.mjs http://localhost:8831'   # the builder end to end: Haiku, and its sandbox
TOKEN=<owner token> node scripts/with-containers.mjs … -- sh -c '… && node scripts/builder-names-check.mjs http://localhost:8831'   # a built app shows names and readable times (Haiku, the sandbox)
TOKEN=<owner token> node scripts/app-request-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [model]   # what an app writes in a seat's call carries its request
TOKEN=<owner token> node scripts/apptool-live-check.mjs http://localhost:8831 http://127.0.0.1:8832 [model]   # apps as tools, end to end
TOKEN=<owner token> node scripts/transcript-live-check.mjs http://localhost:8831 http://127.0.0.1:8832   # session transcripts, with Haiku (K2's stand-in in vite dev)
TOKEN=<owner token> node scripts/release-outcome-live-check.mjs http://localhost:8831 http://127.0.0.1:8832   # an app's releases as outcomes, no model
TOKEN=<owner token> node scripts/release-backfill-live-check.mjs setup|check <state.json>   # the release backfill on a live-shaped board (setup under #71's code)
TOKEN=<owner token> BASIN_LOG=<log> node scripts/ops-live-check.mjs http://localhost:8831 http://127.0.0.1:8832   # Ops and the telemetry tool, with Haiku (BASIN_SQL_URL and BASIN_SQL_TOKEN in .dev.vars point at a stand-in that logs to <log>)
TOKEN=<owner token> [EVALS_TOKEN=<owner token for /b/evals>] node scripts/eval-live-check.mjs http://localhost:8831 http://127.0.0.1:8832   # evals, with Haiku (org-setup.ts on /b/evals first)
TOKEN=… EVALS_TOKEN=… MEMBER_TOKEN=<ROLE=member token for /b/evals> node scripts/eval-dm-live-check.mjs   # a DM case: seeded by the seat, private on /b/evals
TOKEN=<owner token> [CHROME=<path>] node scripts/eval-judge-live-check.mjs   # the judge check and the evals page, with Haiku
TOKEN=<owner token> node scripts/weekly-live-check.mjs   # the weekly loop end to end in small, with Haiku (org-setup on /b/evals; BASIN_SQL_URL/TOKEN for a stand-in)
TOKEN=<owner token> node scripts/proposal-eval-live-check.mjs   # the app's eval behind a proposal to change a seat
TOKEN=<owner token> node scripts/brief-apps-live-check.mjs   # the brief's Apps: releases, posts (and the requests they served), AI, with one Haiku call
TOKEN=<owner token> node scripts/brief-cost-live-check.mjs   # a request's cost in the brief counts every run it caused, with Haiku
TOKEN=<owner token> node scripts/request-cost-live-check.mjs   # the request page's cost counts every run the request caused, with Haiku
TOKEN=<owner token> node scripts/brief-polish-live-check.mjs   # what a clean-up deleted reads as deleted, in the brief and on the request page, with Haiku
TOKEN=<owner token> MEMBER_TOKEN=<a member's> node scripts/inbox-roots-live-check.mjs   # the inbox titles every item by its root, read by ID (Chromium, no model)
TOKEN=<owner token> node scripts/brief-done-live-check.mjs   # the brief names what each done item was, and says why an ask can't be shown, with Haiku
node scripts/search-check.ts                     # search in the app: filters as q, where hits open, snippets, and that only the person searches (never the app)
node scripts/board-search-check.ts               # a seat's board_search (the index) and board_threads (the old listing)
TOKEN=<owner token> node scripts/search-seat-live-check.mjs   # Ada finds a decision by search and links it (Haiku); an app's BOARD.search finds only its grant's (a fresh local board)
node scripts/search-cold-check.mjs [bus] [board]   # search over cold history, on pnpm dev:bus (fresh state; Workers AI and workbus-search-dev): the same hits after archival freezes the board, a member never sees the DM, hits read by ID from R2, nothing restored
# the browser suite's search area: ⌘K's hits and where they open, /search's filters, a member's view (vite dev: x-dev-token), Ops' embedding cost
node scripts/ask-check.ts                        # Ask and Summarize: the prompts and their bounds, the citation filter, nothing found means no model call
# the browser suite's ask area (--only ask; Haiku, a few calls): Ask cites a differently-worded thread and opens it at the message, Summarize, Ops' spend, a member refused 403
TOKEN=<owner token> node scripts/outcome-live-check.mjs http://localhost:8831 http://127.0.0.1:8832   # outcomes, with Haiku (OUTCOMES_SETTLE_MS=15000 in .dev.vars)
TOKEN=<owner token> MEMBER_TOKEN=<a member's> node scripts/release-live-check.mjs http://localhost:8831 http://127.0.0.1:8832   # previews and releases, no model
TOKEN=<owner token> MEMBER_TOKEN=<a member's> node scripts/powerbox-live-check.mjs http://localhost:8831 http://127.0.0.1:8832   # three Haiku calls
```

The live checks need `.dev.vars` here with `WORKBUS_DEV_TOKEN` (an owner's token, which vite dev
reads with in place of Access), and the bus set up with `org-setup.ts`. That registers `json#app@1`
and `@2`, and gives the app Worker `apps/`. The browser suite's `app-ui` area checks the frame (its opaque origin, what it can't reach, its RPC, a head move), and its `apps` area answers cards in the
inbox and on `/apps`.

## Deploy

The Access applications exist first, so nothing at workbus.dev is ever public. Then:

```bash
# the bus, with its issuer key as a secret in the same upload (the key: apps/workbus/bus/.issuer.prod.json
# in the main checkout, gitignored; the secrets file is temporary, mode 600, and deleted after)
npx wrangler deploy -c bus/wrangler.jsonc --secrets-file <file with {"BOARD_ISSUER_KEY": "<the key's JSON>"}>
npx wrangler secret put ACCESS_OWNERS -c bus/wrangler.jsonc     # the owner's Access sub, never in code
pnpm deploy                                                     # the app, first: the bus binds its Wake
node scripts/org-setup.ts https://api.workbus.dev/b/bus <owner token>   # once, before the app's first request
```

After an app deploy, its Durable Objects can run the old code for a few minutes: the Watch, already running, took about 5 minutes to pick up #105's methods (a call to one it didn't have yet answered 1101 until then). If a new Watch, Seat or AppHost method answers 1101 straight after a deploy, wait before you read it as a bug.

A token for the CLI at api.workbus.dev: from packages/workbus,
`node scripts/issuer.mjs token <sub> https://workbus.dev/b/bus <path to .issuer.prod.json>`.