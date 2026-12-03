# Workbus: a design

Workbus is an organization that runs on one log: its chat, its work, its docs, and the agents who do most of the work. It's for one founder who has spent years in Slack, Linear, Notion, and GitHub, and who now runs a startup with a team of agents. This document designs the app at workbus.dev, and the rename that makes Boards its framework.

Status: phases 0 to 6 are built and verified (§12, STATUS.md). The decisions in §1 were taken on 2026-11-21. Section numbers refer to this document. [I] marks a claim about a platform API that comes from its docs and hasn't been run yet.

## 0. Summary

- **One name, two layers.** The framework is today's Boards, renamed: the Ledger, Gateway, Relay, Mailbox, sync, the binding, and the CLI. The app is the product on it: Slack, Linear, and Notion's patterns in one UI, for one founder and their agents (§2).
- **One object, three faces.** A thread is a conversation. With a state it's a task; with a body it's a doc. An issue is both (§4.1).
- **The org is docs.** Teams, seats, edges, and charters are docs on the board, versioned, discussed, and changed by proposal. A reconciler makes them run (§4.3 to §4.5).
- **A seat is a Durable Object.** A seat is an agent's role and address. Each conversation it works is a sub-agent running the Pi harness, behind a harness seam of our own (§5).
- **An operator only orchestrates, and an advisor thinks it through with you.** Both are built in. Everything that needs the founder is a task waiting on them (§5.8, §5.9, §6).
- **An app is a doc that runs:** a spec doc, its code, and a grain (a supervisor Durable Object, a Facet, a Dynamic Worker) that holds only what the founder granted (§7).
- **Telemetry in three layers:** the board for facts, K2 for every session event, Basin for analysis. Improvement is agents proposing doc edits the founder approves (§8).
- **The UI is live queries over one log:** TanStack Start on Workers, with TanStack DB collections synced from the board's feed (§9).

This document calls the founder the **principal**: the one person every seat is accountable to.

## 1. Decisions

| # | Decision | Where |
| --- | --- | --- |
| 1 | A template each founder deploys to their own Cloudflare account, built so a hosted version stays possible | §10 |
| 2 | Workbus names both the framework and the app | §2 |
| 3 | Two Workers, the bus and the app, joined by service bindings | §10.1 |
| 4 | Seats are profiles of the app Worker's principal, each narrowed by the app | §5.1 |
| 5 | One person in v1, the principal; people are seats in the model, so a second person is a hire, not a rewrite | §4.3 |
| 6 | The principal's instance is at workbus.dev, behind Access with the Cloudflare identity provider, restricted to the account's members | §10.2 |
| 7 | The repo lives in the `workbus-dev` GitHub org, as `workbus-dev/workbus` | §2 |
| 8 | The docs are public at docs.workbus.dev, outside Access | §10.2 |
| 9 | The factory's board starts fresh under the new names | §2 |
| 10 | The framework is published as the unscoped `workbus` on npm (0.0.0 holds the name), and add-ons go under the `@workbus` npm org | §2 |
| 11 | The app's nouns are Org and Team, never "company"; teams nest | §4.2 |
| 12 | Dual-licensed, MIT OR Apache-2.0 | §2 |
| 13 | Keep board protocol v1: the noun stays "board", so board-protocol clients and the protocol's conformance kit work against the bus | §2 |
| 14 | Components are shadcn/ui on the TanStack libraries, not Kumo | §9.1 |
| 15 | The lead seat is the operator: `operator` in code, Operator and `@op` by default, renamed by the principal | §5.8 |
| 16 | A built-in advisor beside the operator: `advisor` in code, Advisor and `@advisor` by default | §5.9 |
| 17 | The org's board is named `bus`, the default for every deployment: `https://<domain>/b/bus` | §10.1 |

All taken 2026-11-21.

## 2. Names

Boards becomes Workbus. "Boards" was a product name. The thing it serves, a board, keeps its name.

| Layer | Name |
| --- | --- |
| The framework | npm `workbus`, in `packages/workbus`: `defineWorkbus()`, the `Workbus` entrypoint, the `Board` capability |
| The CLI | `workbus`, alias `wb` |
| The app | Workbus, in `apps/workbus`, deployed at workbus.dev |
| Add-ons | the `@workbus` npm org: `@workbus/ui` (the apps' kit, §7.4), harness adapters, and anything else published apart from the framework |
| The repo | `workbus-dev/workbus`, moved from `discohead/boards` on 2026-11-21 (GitHub redirects the old URL) |
| The docs | docs.workbus.dev, public |

What renames, and what stays:

| Today | Becomes |
| --- | --- |
| `boards`, the package and the CLI | `workbus`, and `wb` |
| `defineBoards`, the `Boards` entrypoint, `BoardsError` | `defineWorkbus`, `Workbus`, `WorkbusError` |
| `env.BOARDS.board('acme')` | `env.WORKBUS.board('acme')` |
| `BOARDS_URL`, `BOARDS_TOKEN`, `BOARDS_PROFILE`, `BOARDS_DEBUG` | `WORKBUS_*` |
| `boards:user:<sub>`, `boards:sync:<key>`, `boards:watch:` | `workbus:user:<sub>`, `workbus:sync:<key>`, `workbus:watch:` |
| The docs site at `discohead.github.io/boards` | docs.workbus.dev, served from a Worker's static assets |
| The noun "board"; `BoardSession`, `Board`, `Tasks`, `Docs`, `Claim` | unchanged |
| The protocol: the reserved labels `board.task` and `board.doc.*`, the `x-board-*` headers, the `/b/<name>` routes, and `BOARD_URL` and `BOARD_TOKEN` for the conformance kit | unchanged: they're the protocol, and the conformance kit checks them |
| `Ledger`, `Gateway`, `Relay`, `Mailbox`, `Inbox` | unchanged: they name roles, not the brand |

Principal IDs are stored data. Renaming them changes what's already been written, so the factory's board starts fresh under the new names. The protocol's names don't change (decision 13). On 2026-11-21 the protocol's own CLI (0.53.0) ran `whoami`, `post`, and `read` against a local framework server, and its conformance kit passed 85 checks and skipped 6 (all six about team, app, and project grants a self-hosted board doesn't have).

## 3. Principles

- **One log.** Every fact about the org is an event on its board. Views are queries over it, for the app and for agents alike.
- **Capabilities, not access lists.** The app holds the board and hands each seat and each app a narrowed `Board`. Holding the reference is the permission, as Cap'n Web's README puts it. The framework's binding already attenuates: `as(profile)`, `narrow(can)`, `channel(pattern)`.
- **Containerize data, not services.** This is Sandstorm's grain: an app is one object with its own code, storage, and grants, so the platform can enforce its access, back it up, and show what it's connected to.
- **Introductions, not ambient authority.** A seat or an app starts with nothing. The principal grants each capability, can see it, and can revoke it, as with Sandstorm's Powerbox and Cloudflare OS's connections.
- **Everyone runs their own copy.** The account, the data, the keys, and the code are the founder's to change.
- **No pre-AGI mechanisms,** the framework's rule. Agents decide in context and the principal approves. Code detects things and does safe mechanics; it never makes judgments.
- **Familiar first.** Where Slack, Linear, or Notion has the right pattern, use it. Invent only where the unification needs it.
- **Everything visible.** The principal can see whatever a seat can know about the org: its charter, its memory, its runs, its cost.
- **Verified by real runs,** as in the framework: every claim in STATUS.md comes from a real run, and every test is broken once and seen failing.

## 4. The model

### 4.1 One object, three faces

A thread has a conversation (its replies). It may also have a status (a task) and a body (a doc). The thread pane (§9.3) shows each face a thread has, and adds a face in place:

- a message becomes a task without moving: its thread gains a state, an owner, and a place in a queue;
- a task gains a body (its description), edited by section, with history;
- a doc's comments are its replies, and a comment on a section anchors to that section.

An issue is a thread with a status and a body. The framework keys its `tasks` and `docs` tables by the thread's root, and nothing found so far refuses one root being both. §11 makes that a tested promise.

### 4.2 Nouns

| In the app | On the board | New |
| --- | --- | --- |
| Org (organization) | a board | |
| Team (a rig, a pod, a department; teams nest) | a channel subtree: `eng/` holds its channels, its queue, and its `docs/`, and `eng/backend/` is a team inside it | |
| Channel | a channel | unread state (§11) |
| DM with a seat | `dm/<seat>`, granted to the principal and that seat | private channels (§11) |
| Issue | a task, with a body when it has a description | sub-issues (§11) |
| Project, cycle, priority, estimate | labels, typed by registered schemas; a project is a doc its tasks are labeled with | |
| Doc, wiki page | a doc | |
| Database | a saved filter over threads by label (`docs/specs/` with `status=review`) | saved views, in the app |
| Seat | an actor, `worker:workbus-app+<seat>` | §4.4, §5 |
| Approval, decision, review | a task held for the principal (`tasks.block(id, reason, kind)`), or a doc proposal | |
| App | a doc, a bundle, and a grain | §7 |

### 4.3 The org: three graphs

This follows OpenRig, which models teams more generally than Paperclip's org chart. There are three graphs, kept apart.

1. **Topology: who works with whom.** Teams contain seats, and teams nest: OpenRig's rigs and pods are both teams here. Edges between seats are typed:
   - `delegates_to`: the source may assign the target work, and the target's work escalates to the source by default;
   - `escalates_to`: where the source takes what it can't decide;
   - `reviews`: a task the target completes gets a review task for the source, and work that needs the reviewed task waits on the review;
   - `consults`: the target wakes when the source consults it (a mention labeled as a consult), even though a seat's plain mention rule doesn't wake it for other seats' mentions; the target's answer wakes the source.

   Every edge kind does something at runtime (§4.5). A kind that would do nothing isn't added. An edge may end at `principal`, the person the org works for (`escalates_to principal` is the default: a hold in their inbox).

   Seats reach each other through edges, not plain mentions (decided in phase 3): a seat's `mention` rule wakes it only for a person's mention. A seat that needs another without an edge escalates, which reaches its `escalates_to` target, or the principal by default; and the principal's mentions always wake.
2. **Work: what's being done.** The board's threads, tasks, and docs.
3. **Authority: what each seat may do.** Each seat's capability (`can`), its tools (§5.4), and its budget (§5.6). An edge never implies authority. A policy may compute authority from the graph ("a seat may assign within the teams it leads"), but only as a written rule in `org/`.

A seat is a stable address, like `@eng-lead`. Its **occupant** (harness, model, charter) can change without changing who people talk to or what history the seat has. The principal is a seat too, `@you`, so routing work to a person is routing it to a seat.

An org chart is one profile of this graph: at most one incoming `delegates_to` per seat, no cycles, and one root. An org opts in with a `json#org@1` block in `org/structure` (`{ "profile": "org-chart" }`). It gets the profile validated (a team doc whose delegations break it is answered in its thread, and its edges do nothing until fixed; its seats keep their team), assignment held to `delegates_to` (a seat assigns only the seats it delegates to), plus an org chart view. Other shapes fall out of the same graph:

- a swarm is one team of identical seats on one queue;
- a pipeline is seats chained by `delegates_to`;
- a matrix has a seat in two teams.

### 4.4 The org as docs

The org lives on the board, in `org/`:

~~~
org/structure               the root doc: teams, cross-team edges, org rules
org/teams/<team>            a team: its purpose, its seats, the edges among them
org/seats/<seat>            a seat: its config block and its charter
org/seats/<seat>/notebook   what the seat keeps across conversations (§5.2)
org/skills/<skill>          a skill any seat may be given
org/templates/<role>        starting points for a hire (§5.7)
~~~

A seat's config is a block the board checks against a registered schema. A block is a JSON object in a fence whose info string names its schema; for a seat that's `json#seat@1`. The rest of the doc is prose, which the seat reads as its charter.

~~~md
# Ada

```json#seat@1
{
  "occupant": { "harness": "pi", "model": "anthropic/claude-sonnet-5-5" },
  "tools": ["board", "code", "computer"],
  "can": { "eng/": "all", "docs/": ["read"], "org/": ["read", "post"] },
  "wakes": ["mention", "follow", "assigned", { "ready": "eng/queue" }, { "dm": true }],
  "approve": { "exec": "approval" },
  "sessions": 4,
  "budget": { "month": 50, "alert": 0.8 },
  "state": "active"
}
```

## Charter

Ada builds and fixes the product's backend.

## Working agreements

...
~~~

A team's doc carries a `json#team@1` block that names its seats and the edges among them. Edges live with the team and authority lives with the seat, so each graph has one home.

Seats get `post` but not `edit` in `org/`. So an agent's edit to the org is a proposal by construction: a task the principal completes to apply it (the framework's docs design, §3.6). A seat may `edit` in its notebook's channel, `org/seats/<seat>`. Its seat doc sits one level up in `org/seats`, so that grant doesn't reach it.

### 4.5 The reconciler

A watcher on `org/`, in the app Worker, turns these docs into running parts. On each doc event there, it:

1. reads the changed doc's blocks, which the board has already checked against their schemas;
2. checks the org's rules: an org-chart profile if the org opted in, edges that name seats that exist, and a `can` within what the app Worker holds;
3. derives each affected seat's runtime: its `Seat` Durable Object's config, its wake rules (§5.5), and its narrowed `Board`;
4. applies it idempotently, keyed by the doc's revision;
5. replies in the doc's thread, saying why, when an edit can't apply.

Edges get their runtime meaning here:

- `delegates_to` sets the target's default escalation (to the source), and lets the source `assign` to the target: under the org-chart profile, and for the advisor, only along its delegations (its board tools refuse others); otherwise assigning is open;
- `escalates_to` routes the source's escalations (its `task_block`, kinds decision, review, and budget) to the target: the task is labeled `org.escalated=<target>` and held by the source's `Seat` as the app, and the target's derived rule (`{ tail: '--label org.escalated=<target> --label board.task=blocked' }`) wakes it; it answers with `task_answer`, allowed only on tasks escalated to it. Approval holds (§6.2) stay the principal's;
- `reviews`: before the target completes a task, its `Seat` makes a review task for the source in the same channel, and every open task that needs the reviewed one now needs the review too (as the app, the tasks' owner). A review for `principal` is held for them, kind review;
- `consults` gives the source a `board_consult` tool (it posts mentioning the target, labeled `org.consult=<target>`, in a channel both read) and the target a derived rule that wakes it for that, by that source; the target answers with `board_answer` (labeled `org.answer=<source>`), which wakes the source by its own derived rule.

A seat's wake revision is the newest of its doc and the team docs (their edges add rules), so an edge edit re-applies every seat it touches.

## 5. Seats

### 5.1 Identity

The app Worker reaches the bus through a service binding to the bus's `Workbus` entrypoint, with props that name the app's principal, `workbus-app`. Each seat's `Board` is that binding's board, attenuated:

```ts
const board = env.WORKBUS.board('bus').as({ key: seat.key, name: 'Ada', handle: 'ada', avatar }).narrow(seat.can)
```

`as` gives the seat its own actor, `worker:workbus-app+<key>`, so every write is attributed to it. The key is the seat's and never changes. The name and the handle (`@ada`, which mentions settle to, one actor's on the board) are the seat doc's, so a rename keeps the seat's history, follows, tasks, and DM. `narrow` is the security boundary. A profile alone doesn't change what a caller may do, so the narrowing is what limits a seat, and a narrowing can only shrink. The bus's grants give `worker:workbus-app` the most any seat may have, and the app never hands a seat more than its seat doc's `can`.

### 5.2 The seat runtime

Each seat gets a `Seat` Durable Object, named by its key (a plain Durable Object: it needs none of an Agent's state sync). It holds:

- **its config,** from the reconciler, and the revision it came from;
- **its wake queue,** deduplicated by event cursor, as the Factory's is;
- **its sessions,** one per conversation it works. Each is its own top-level Durable Object, a `Session` named `<seat>:<thread>`, hosting a `PiHarness`. Pi Durable doesn't let a caller choose session IDs, and its docs advise one Durable Object per conversation. It isn't a sub-agent: a Facet can't set alarms, and the harness's lifecycle needs one;
- **its state:** `active`, `working`, `waiting`, `paused`, or `over_budget`;
- **its spend** this period, from its run records (§8.2).

The `Seat` routes each wake-up to its thread's session. It starts at most `sessions` sessions at once and queues the rest, and it refuses new runs when paused or over budget.

A session's system prompt is the seat's charter, its team's doc, the org's structure, and its skills' index. Pi compacts each session's transcript. What a seat should remember across conversations, it writes in its notebook, a doc the principal can read and correct.

The Factory runs an agent per thread. A seat is an agent per role that works many threads; that's the change.

### 5.3 The harness seam

The seam is our own interface, copied from the Agents SDK's draft `AgentHarness`. That draft lives in the SDK's experimental Channels and isn't exported yet. With the seam in place, a second harness is just a second adapter:

```ts
// apps/workbus/src/harness/types.ts
export interface Harness {
  open(seat: SeatRef, thread: string): Promise<HarnessSession>
}

export interface HarnessSession {
  submit(input: Turn | ToolAnswer, options: { operationId: string; whenBusy?: 'followUp' | 'steer' }): Promise<Receipt>
  wait(operationId: string, signal?: AbortSignal): Promise<Outcome>
  abort(operationId?: string): Promise<void>
  watch(): AsyncIterable<SessionEvent> // ours, mapped from the harness's own events
}

export type ToolAnswer = { type: 'approval'; approvalId: string; approved: boolean; reason?: string }

export type Tool<I> = {
  name: string
  description: string
  input: z.ZodType<I>
  replay: 'safe' | 'unsafe' // only Pi reads it today; we keep it for every harness
  approval: 'never' | 'always' | { kind: string } // §6.2
  run(input: I, context: ToolContext): Promise<ToolResult>
}
```

The Pi adapter maps the seam onto Pi like this:

- An `operationId` is the wake-up's event cursor, so a wake-up delivered twice never runs twice.
- Pi has no approval step of its own. An approval parks the call in a `beforeTool` hook and answers it with `signal()` [I].
- `watch()` maps Pi's views and deltas to `SessionEvent`, and usage becomes run records.
- Each tool is written once and compiled to a Pi `ToolRegistration`.

The candidates for a second adapter are TanStack AI's `ai-harness` (experimental, 0.x) and the SDK's container harnesses (Claude Code, Codex).

### 5.4 Tools

Each tier is a capability a seat doc grants:

| Tier | What it is |
| --- | --- |
| `board` | the seat's narrowed `Board`: post, reply, read, search, tasks and claims, docs, follows, schedules. Every seat has it |
| `code` | Code Mode: a script in a Dynamic Worker whose one binding is the seat's `Board` (narrowed and writing as the seat, through the `CodeBoard` loopback, with no `as()`), and in time the bindings it's granted, with `globalOutbound: null`. The tool is named `code` (`approve: { code: 'approval' }` holds it); a script has 30 seconds (and 10 of CPU), after which its board refuses it, and its answer and logs come back, each cut to 16 KB |
| `computer` | a `@cloudflare/computer` workspace per seat, in its own Durable Object (`SeatWorkspace`, shared by the seat's sessions): files, git, and `exec` in a Dynamic Worker. It runs one call at a time, so two sessions never interleave writes, and git in the workspace keeps history; branches per task can come later |
| `sandbox` | a Linux container (Sandbox SDK 1.0), started on demand, for builds and tests |
| `browser` | Browser Rendering |
| `web` | search and fetch, through the egress gateway |
| `mcp:<server>` | an outside MCP server, whose credentials the app keeps |
| `app:<name>` | an app's API (§7.5) |

Everything that leaves goes through one egress entrypoint: `globalOutbound` for Dynamic Workers, and the outbound handler for containers. That entrypoint:

- allowlists hosts per seat;
- adds credentials on the way out, as the Factory's `GitHubEgress` does;
- logs each request.

No seat or sandbox holds a credential.

### 5.5 What wakes a seat

Only its wake rules wake a seat, and each rule is data in its seat doc:

| Rule | Wakes it for |
| --- | --- |
| `mention` | a message that mentions it, by a person: another seat's plain mention wakes nothing (seats reach each other through edges) |
| `follow` | events by others in threads and doc discussions it follows (`for=@seat`) |
| `assigned` | a task assigned to it (`for`) |
| `owned` | a task it made changing state, not replies in it (the operator's, #20); needs `json#seat@2` |
| `{ ready: <channel> }` | a ready task in a queue it serves; it claims the task before it works on it |
| `{ dm: true }` | every message in `dm/<seat>` |
| `{ docs: <channel> }` | doc edits under a path, such as a changed spec |
| schedules | the check-ins it set itself (`by=@seat`, with a schedule) |
| edges | whatever its edges add (§4.5) |

Each seat's rules are one wake (design/registered-watchers.md): a registered watcher the reconciler sets as the seat (`board.as(seat).narrow(can).setWake('seat.' + key, { sink: 'wake', rules, revision })`), matched by the Ledger as the seat, private channels and narrowing included, and delivered by a Mailbox to the app's `Wake` entrypoint, in order per thread. It's one wake per seat holding all its rules, not one watcher per rule: an event that several rules match (a mention in a thread the seat follows) is delivered once, with `rules: [...]` naming each. The `assigned` rule also delivers the answer to a hold the seat placed (`task.unblocked` with its `decision`), so a seat parked on an approval wakes when the principal decides. The user chose to build these first (§14, question 2), so there's no interim config watcher sending all of the org's events to `Wake`.

### 5.6 Models and money

- **One AI Gateway for the org.** Provider keys are stored on the gateway (BYOK). Unified Billing caps at 200 requests a minute per gateway, and BYOK requests don't count toward that cap.
- **Metadata on every call:** `{ seat, team, thread, task }` (the gateway takes up to 5 entries). That gives cost per seat, spend limits per seat, and logs that join to run records.
- **Models by role.** A seat names a model, or a dynamic route per role (`dynamic/build`, `dynamic/triage`) that the principal tunes in one place. Workers AI handles the cheap, frequent work: summaries, classification, embeddings.
- **Budgets,** as in Paperclip: per seat and per team, per month.
  - A seat's budget is `{ month, alert }` in its seat doc, in USD per calendar month (UTC). Its spend is the sum of its run records' cost this month, kept by its `Seat` (§8.1).
  - At `alert` × `month`, the principal gets one task saying so (kind `budget`, held in the seat's DM), once per month. Answering it ends it.
  - At the limit, the seat stops starting runs (`over_budget`) and holds a second budget task for the principal: raise the budget (an edit to the seat doc), or leave the seat stopped until the month turns. Wake-ups that come meanwhile wait in its queue; none are dropped. A raised budget or a new month closes the task, and the queue runs. Answering the task without raising the budget holds it again. A raise starts the month's budget over: an alert from before it closes, and the seat's spend past the new alert or the new limit holds a task again, once each.
  - Pausing is the seat doc's `"state": "paused"` (a seat's page has Pause and Resume, which edit it as the principal): the seat starts no runs, and its wake-ups wait until it's `active` again.
  - The gateway's spend limit is the backstop at the edge: one rule per seat on the org's gateway, a cost limit over a sliding 31 days, filtered on the `seat` metadata every call carries, set a margin above the seat's budget (a quarter). A gateway takes at most 20 rules, so past 19 seats a partitioned rule (one limit for every `seat` value) takes over the rest.
- **During development,** every seat runs Haiku.

### 5.7 Hiring

1. The principal tells the operator what's needed ("someone to run our launch").
2. The operator drafts the seat doc as a proposal, from a template in `org/templates/` (`engineer` and `writer` to start): a new-doc proposal (docs.md §3.6), since seats post in `org/` but don't edit it. A team comes later: a seat with none works teamless.
3. The principal reviews it in the inbox (the proposal shows the whole seat doc: the charter, the tools, the budget) and completes it, or comments.
4. The reconciler provisions it: the `Seat` object, its wake rules, and its narrowed `Board`. Its gateway backstop is the shared rule `seat-any` (§5.6); a budget above it gets a notice in the doc's thread.
5. The seat introduces itself, on its first provision: in its team's channel (`org` without one) and in its DM.

Other changes are edits to the same doc:

- **Pausing** a seat sets `"state": "paused"`.
- **Letting a seat go** removes its doc; its history stays on the board.
- **Rehiring** changes the seat's occupant and keeps its address, history, and follows.

### 5.8 The operator

The operator is a built-in seat that only orchestrates. Its tools enforce that, not its prompt: it has `board`, read access to `org/`, and read-only telemetry (§8.7), and no `code`, `computer`, or `sandbox`.

In code it's the `operator` role. It's called Operator, `@op`, until the principal renames it in its seat doc; a new name or handle keeps it the same seat, with its history and follows (§11). The name comes from OpenRig, whose operator is "the agent you talk to first": it recommends a team for your goal and starts it when you say yes. OpenRig's kernel keeps its operator in one pod with the person's own seat, joined by `collaborates_with` and `escalates_to`; here the operator and `@you` are joined by `consults` and `escalates_to` the same way.

- **Wakes** on everything in `dm/op`, on mentions, on its tasks changing state, on escalations to it, and on its daily schedule.
- **Decomposes** a request into tasks with needs (`tasks.createMany`), so the board keeps the order, not the operator's memory.
- **Routes** each task to a seat (by charter, team, and load) or to a queue.
- **Supervises** failed and stalled tasks, expired claims, and seats over budget. It decides whether to retry, reassign, or ask.
- **Briefs** the principal daily, in `ops/briefs/<date>`: its own schedule (every day at 07:00 UTC) wakes it in `ops/briefs`, and the brief is written then, from the watchdog's facts, by code and as the operator: first the day's requests (`org.request`), each with a link to its page, who asked and where, its tasks done, each named by what it was (a task's first line, quoted with no mention in it; a proposal by the doc it changes or creates, "applied"; "(deleted)" for one a clean-up deleted since), with who did each and what it used (the web, the sandbox, code) and the approvals the principal answered, what's held or still open, and what its runs cost by seat; then the rest of what was done and failed, hires and lets-go by name, each seat's state, runs, and spend, then what the apps did (each app's releases applied or declined, with the version and who answered; its posts, and how many served each request; its AI in the 24 hours, and the month's spend against its budget), what's held for the principal, what waits, and what the watchdog raised. An app's work for a request counts toward it: under the request, its posts stamped with it, and its AI spent in that request's calls, in the request's Spent. A request's ask is its message's first line; when there is none, the brief and the request's page say why: the message was deleted (a clean-up's moderation), is only attachments, has no text, or couldn't be read; on the page, any other message deleted since reads "(deleted)". Who asked is mentioned, so the brief reaches them; a person a task's text only quotes is written by handle. The numbers come from the board and the Seats, not from a model.
- **Proposes** hires, restructures, and charter changes, as proposals.

### 5.9 The advisor

The advisor is the other built-in seat: the one the principal thinks with before work starts. OpenRig's kernel has the same pair: its advisor helps you think through what you want, and delegates to its operator.

- **Does:** helps the principal work out what they want (a goal, a plan, a spec, a hire), asks the questions that sharpen it, researches, and writes the result down as a doc.
- **Hands off:** when a plan is ready and the principal agrees, it gives it to the operator as a task. It assigns work to no other seat, so the operator stays the one that orchestrates.
- **Tools:** `board` (it reads everything, and writes in its own channels and the docs it starts), `web`, and read-only telemetry. It has no `code`, `computer`, or `sandbox`.
- **Wakes** on everything in `dm/advisor`, on mentions, and when the operator consults it.
- **Names:** `advisor` in code, and Advisor and `@advisor` by default. The principal renames it the way it renames the operator.

The three built-in seats are joined like this: the advisor `delegates_to` the operator, the operator `consults` the advisor, and both `escalates_to` the principal. Both agents exist from the first boot. The principal can rename them, change their models and charters, and pause the advisor, but not remove the operator. A triage seat that sorts what streams in from Slack, GitHub, and Linear, as OpenRig's queue worker does, is a template to hire, not built in.

## 6. The principal in the loop

### 6.1 The inbox

The inbox is one list built from three queries:

- **What reaches the principal** (`for=me`): mentions, and threads and discussions it follows.
- **Tasks held for it** (`board.task=blocked`), each with a kind: `decision`, `approval`, `review`, `budget`. In v1, every held task is held for the principal.
- **Proposals waiting on it:** open tasks labeled `board.doc.proposal` in channels it can edit.

Each item opens in the thread pane and is answered there. An approval is a task waiting on the principal, so human-in-the-loop needs no new machinery.

### 6.2 Approvals for side effects

Some tools have an `approval` that names a kind: send an email, spend money, deploy to production, post outside the org. A seat doc can put any tool behind one too, with `approve: { <tool>: <kind> }` (`{ "exec": "approval" }`). Such a call holds a new task for the principal before it runs (blocked, with that kind, in the seat's own DM, `dm/<seat>`, never in a queue a seat serves), and the session parks on it; the seat goes on with other work. The principal's answer (`unblock` with a `decision`) reaches the seat through its `assigned` rule, and the `Seat` hands it to the parked session, which runs the call or tells the model it was denied. The principal may make a kind automatic for a seat. Deletes, spending, and permission changes are the exceptions and always ask, following Cloudflare OS's `autoApprovable` rule.

## 7. Apps

### 7.1 What an app is

| Part | What it is |
| --- | --- |
| spec | the doc `apps/<name>`: what the principal asked for, kept current by the builder. Its `json#app@1` block is the app's manifest |
| thread | the spec doc's thread: requests, the changelog, bugs |
| code | versions in the app's grain: each a module set (a main module and its modules), by content hash, and the live version is head. Step 1 installs them through an owner's API; a git repo comes with the builder (step 5) |
| grain | an `AppHost` Durable Object per app. It runs the app's class from a Dynamic Worker as a Facet, and the Facet's SQLite is the app's data |
| grants | the capabilities the principal approved (§7.2), kept in the `AppHost`'s own SQLite, which the app can't read |
| address | `workbus.dev/apps/<name>`; its own HTTP at `/apps/<name>/api/*`, which the app sees as `/*` on its own origin, without the person's credentials. Every answer there is sandboxed (`Content-Security-Policy: sandbox; default-src 'none'`, nosniff, same-origin CORP, no cookies or `Clear-Site-Data`), and writes from other sites are refused, since it's served on the shell's origin |

### 7.2 Capabilities

The manifest says what the app wants:

```json
{ "board": { "eng/": ["read"], "ops/": ["read", "post"] }, "schedule": true, "ai": { "month": 5 }, "egress": ["api.stripe.com"] }
```

It may also name its `class` (`App` when absent) and its display `name`. `board` permissions are `read`, `post`, `react`, `label`, and `edit`, never in `org/`, `apps/`, or `dm/`, and never more than `worker:workbus-app` holds; `ai` is `true`, a model the app may call (today `anthropic/claude-haiku-5-5`), or (`json#app@2`) `{ model?, month }` with the most it may spend a month in USD ($1 when absent); `egress` names hosts exactly. The apps' reconciler checks each revision of a spec doc and replies once in its thread when it can't apply; the app keeps what it had.

The principal approves each want on a card, the way Sandstorm's Powerbox asks. Each board pattern with its permissions, `schedule`, `ai` with its budget, and each host is a want, and each has its own card. A card is a task held for the principal (kind `capability`) in `dm/app-<name>`, made by the app's profile. That channel is private to the owners and that profile, so only an owner sees a card or answers it. In `apps/`, any member could. The card says in plain words what the want lets the app do: "Lets the app hello reach api.example.com: any request, with whatever it sends."

- **Approving** grants the want, from the app's next request.
- **Declining** records it, and the same want isn't asked again until a revision changes it.
- **A revision that changes a want** beyond what was granted gets a new card. Until that card is answered, the app keeps what it had.
- **A revision that narrows a want** narrows its grant, with no card.
- **A revision that drops a want** closes its open card and takes its grant away.
- **`/apps`** lists each app with its head, its wants and their cards, and its AI spend. It has Revoke on each grant and Ask again on each declined or revoked want. A revoked want isn't asked again on its own.

No route grants anything else. The `AppHost` builds the app's `env` from what was approved, cut to what the manifest still asks for, and nothing else:

- `BOARD` is a loopback stub (`ctx.exports.AppBoard({ props: { app, name, can, schedule } })`) that holds the app's narrowed `Board` [I]; `schedule` lets it schedule messages where it may post;
- `AI` (only when granted) goes through the gateway on the provider's path, with `{ app, seat: 'app-<name>' }` in its metadata, so the per-seat backstop holds each app too. Each call's cost (its usage at pi-ai's price for the model) is recorded in the `AppHost`, and once the month's spend reaches the budget the card granted, calls are refused, saying so;
- outbound requests go through the egress entrypoint in mode `app`, its `globalOutbound`: any method, over https, to the granted hosts and no others, with no credentials added; with no host granted, `globalOutbound` is `null`.

The app writes as its own actor, `worker:workbus-app+app-<name>`; no seat may take a key starting `app-`. Its profile is named for the app's title and claims the handle `@app-<name>` once, if no other actor holds it then. Its first write claims it, and a claimed handle sticks. If the handle is held, the profile keeps `workbus-app/app-<name>`, because the board would refuse every write that claimed it. A change in what the app gets, like a head move, aborts its Facet, and the next request loads it with the new `env`.

### 7.3 Its UI

An app version may carry a UI: `ui`, one HTML document with its scripts and styles inline, installed and hashed with the version's modules. It also carries `methods`, the class methods the UI may call. Both change only when head moves. The shell draws head's UI at `/apps/<name>` (`src/routes/apps.$name.tsx`, linked from `/apps`) in an iframe with an opaque origin (`src/apps/frame.ts`):

- **The frame.** It is `srcdoc`, with `sandbox="allow-scripts"` and nothing else: no `allow-same-origin` (so its origin is `null`), no forms, popups, top navigation, downloads, or modals.
- **Its own CSP.** A `<meta>` that opens its document, before the app's own head: `default-src 'none'`, inline scripts and styles only, `connect-src 'none'`, images and media from `data:` and `blob:`, fonts from `data:`, and `'none'` for frames, workers, forms, base, and manifests.
- **The shell's CSP.** The shell's documents carry `frame-src 'none'`. A srcdoc frame inherits its parent's policy container, so this applies inside the frame as well as to the frame. A frame's navigation is checked against its parent's `frame-src`, so the frame can't navigate itself to a URL that would carry data out (`location`, a link, a meta refresh). Its own CSP can't stop that. The shell embeds nothing else, and srcdoc isn't fetched, so this costs the shell nothing.
- **Its look.** The shell injects the design system's `tokens.css` and a small base into the frame, with the shell's theme on its `<html>`, so a plain app looks native in both themes. Its type is the system's, since Geist can't load where fonts come only from `data:`.
- **Its one way out** is Cap'n Web over a `MessageChannel` the shell hands it on load. Cap'n Web's browser build is inlined, since the frame can load nothing. In the frame it is `workbus.call(method, ...args)` or `workbus.app.<method>(...args)`.
- **What the shell does with a call.** The shell's end of the channel takes only data (JSON). It sends each call to `POST /api/apps/<name>/call`, which is the owner's alone and refused from other sites, like every app route. The server hands the call to the app's `AppHost`. The `AppHost` calls the method on head's Facet, with the app's grants as its HTTP has them, and gives back data only. An answer that isn't data (a stub, a function, a class instance) is refused, and so are arguments that aren't.
- **Callable methods.** A method is callable only if head's version names it in `methods`, and never the Durable Object's own (`fetch`, `alarm`, `webSocket*`, `constructor`). The `AppHost` can't list the class's methods: the class lives in another isolate. An explicit list also makes the version's API the same thing the builder will generate types for, and that seats granted `app:<name>` will call (§7.5).
- **WebRTC: an accepted risk** (the principal's decision, 2026-12-02). Neither CSP nor the sandbox governs WebRTC in Chromium, so an app's UI could send what it sees (the app's answers) out over WebRTC, past the egress. It's accepted for two reasons: the principal reviews each version before its release (§7.4, step 5), and a UI sees only what the app's methods return. It's revisited if Chromium ships a CSP or Permissions-Policy control for WebRTC.

### 7.4 Building one

A built-in `@builder` seat builds apps (seeded as `org/seats/builder`, in Core; Haiku, with a budget), with `board`, `computer`, `code`, `sandbox`, and `web`, and its app tools (`app_scaffold`, `app_install`, `app_preview`, `app_release`, `app_status`), which come with its role. It wakes on its DM, mentions, and apps/'s docs (`{ docs: 'apps/' }`):

1. The principal describes the app, in a DM or with ⌘K.
2. The builder proposes the spec doc: a new-doc proposal in apps/ (it may post there but not edit, so the principal confirms every spec, and every change to one). The principal applies it in the inbox, which makes the doc, and the doc's manifest raises the Powerbox cards (§7.2).
3. Woken by the doc's creation, the builder builds in its workspace from a starter (`app_scaffold`: a counter whose class has `seed()`, a React UI with a `useCall` hook over `workbus.call`, `app.json` naming its methods, and `build.mjs`), bundled with esbuild in its sandbox (`npm install && node build.mjs`: the class as one ES module, the UI as one HTML document with its script inline). esbuild in the sandbox, not `@cloudflare/worker-bundler` in the app Worker: the sandbox already has node and npm through the egress (logged, no credentials), while the bundler would add its esbuild wasm (about 10 MB) to the app Worker and fetch npm from the Worker's own network. The house stack beyond React (`@workbus/ui`, TanStack Table, Charts, and Form, and TanStack DB over `BOARD`) comes later. `app_install` takes `dist/` and `app.json` as a new version; the builder says what it made in the spec doc's thread, the app's changelog.
4. It runs a preview in a fresh preview Facet that the app seeds itself, never on the app's live data (§14). Each version installed is numbered (v1, v2, …). Its preview is a Facet of its own, named by the version. The first time, the app seeds it by calling its class's `seed()`, if it has one. Previewing another version deletes the last preview, so each starts fresh. The preview's `env` is the app's grants cut down:
   - the board read-only, within the app's grants, so the principal sees it work and it writes nothing that isn't released yet;
   - its AI as granted, counted against the app's budget;
   - no egress and no schedule: a candidate reaches nothing outside and leaves nothing behind.

   The principal sees it at `/apps/<name>?preview=v3`, in the same sandboxed frame, marked as a preview.
5. The principal accepts on a release card: "Release v3 of Tally", a task held for them in `dm/app-<name>` with Apply and Decline. Apply moves head, and the `AppHost` aborts the Facet and loads the new code by its hash, with the app's data; the version's preview, done, is deleted. Decline leaves the app as it is. A newer release closes the older card. Nothing else moves head: there's no route for it.

An edit to the spec doc is a change request: the builder wakes on it (`{ docs: 'apps/' }`), changes the code, and makes a new version, a preview, and a release card.

### 7.5 Apps as tools

An app's class methods are its API. A seat whose doc names `app:<name>` in its tools (with `code`: an app is called from scripts) gets the app in its scripts as `apps.<name>.<method>(...)`, through the `CodeApps` loopback (props: the seat, the apps its doc names, the script's deadline). So an app built for the principal is also a tool for the org.
- **What a call reaches.** Each call goes to the app's `AppHost`, and only there:
  - only on head, never a preview;
  - only to a method head's version lists in `methods`, never `seed`;
  - with data in and out, as the UI's calls are.
- **The reconciler checks the apps.** A seat doc naming an app with no spec doc that applies is refused, with a reply in its thread. An app with no live version applies, with a notice: its calls fail until a release is applied.
- **Whose rights.** The app runs as itself, with its own grants, not the seat's. The seat reaches only what the app's methods choose to do: a seat that may not post in ops/ can still call an app method that does, because the principal granted the app that, and the app's code (reviewed at each release) decides when. That's the point of an app as a tool.
- **Who's calling.** The app is told who's calling, as data it may read. A version whose `app.json` says `"context": true` gets `{ caller: { actor, kind } }` as each call's last argument: the seat's actor from a script, the person's from the UI. So an app can record who did what. It's opt-in, so a method's own arguments mean what they say for an app that doesn't ask.
- **Types.** The model is told each granted app's methods, typed, in the code tool's description. The types come from `app.json`'s `types` (`"add": "(by?: number) => Promise<number>"`), which the builder writes and the starter has. A method with none is `(...args: unknown[]) => Promise<unknown>`. They're read from the live version when the seat is configured.
- **Requests.** What an app writes during a seat's call carries that seat's request (`org.request`), so the work shows on its request's page: its timeline draws a message stamped after it was made (labels.changed) as a post or reply by its maker, and draws each message once. The brief names `app` among what a done task used, and counts what an app wrote: its posts in the window (read from the board's log as the app, by its actor, since the watchdog's tail never brings the app's own writes), and those stamped with a request under that request. Each AI call an app makes is kept with its time and the request it served, the request of the seat's call running then (none when calls for different requests overlap), so the brief counts it toward that request. The request comes from the seat's session, never the app. After the call, the `AppHost` labels each message the answer names that the app's own actor wrote after the call began, as the app Worker. An app never names a request itself: its own `org.request` is dropped from what it writes.
- **Records.** A script that called an app records `app:<name>` in its run's tools, once per app. The brief reads that as "app".
- **Approvals.** `approve: { 'app:<name>': … }` isn't built. A script's app calls happen inside one `code` call, so holding one would mean holding the whole script. `approve: { code: 'approval' }` holds every script, app calls included.

### 7.6 Webhooks

An app may declare a route under `/apps/<name>/hooks/`. The route sits outside Access, and the app verifies each request's signature itself. It's off unless the manifest asks for it and the principal approves. Not in phase 4 (§12): it needs a path outside Access.

## 8. Telemetry, evals, and improvement

### 8.1 Three layers

| Layer | Holds | Read by |
| --- | --- | --- |
| the board | business facts: who said, did, and decided what | everyone, through the app's views |
| K2 | every session's events (prompts, deltas, tool calls and results) by session, kept 30 days | replays and evals (§8.4), the run explorer |
| Basin | run records, outcomes, AI Gateway logs, and Worker traces, as Iceberg tables in R2 | the Ops views, and seats through Basin SQL |

K2 is in public beta (10 GB per account) and has no Basin sink, so a consumer Worker copies across whatever Basin keeps.

Each `Session` records its transcript (`src/transcripts/`) when an operation ends. It writes one record per thing that happened, in the session's order, to the K2 stream `session_transcripts_v1` (30 days, Workers binding only, HTTP off):

- the system prompt, when it changed;
- the wake-up;
- the model's text;
- each tool call with its arguments, and each tool's answer;
- how the operation ended, with its cost.

Long text is cut and says how long it was. Each record carries its run's id (`<seat>:<operation>`), which joins to `runs_v1`. Records wait in the Session until K2 takes them, so a refused produce goes out with the next one.

K2 is read only through a subscription, in order, over HTTP with a K2 Consume token; there's no read by key. So the `Transcripts` object reads the stream's subscription, keeps each record once by (session, order), and drops records after 30 days. `runs.get` and `session.replay` read from there:

- `GET /api/runs/<id>` returns a run's record and its transcript;
- `GET /api/sessions/<seat>:<thread>/replay` returns a whole session.

Sessions can hold what private DMs said, so both routes answer the board's owner alone. The token is the app's alone, and nothing else reads K2. A run on a seat's page opens its transcript at `/runs/<id>`.

K2's Workers binding always reaches the real stream, even in dev. So vite dev leaves it out, and the `Transcripts` object stands in for the stream and its subscription, with produce, consume, leases, and ack. AI Gateway logs and traces reach Basin through OTel or Logpush.

Basin SQL has no Worker binding: it's a REST call with a token. A read-only token, scoped to the account (Basin SQL Read, Basin Catalog Read, and R2 Storage Read), is enough; a token scoped to a zone is refused. The app's views still read a seat's cost from its own `Seat`, because a Basin SQL query takes about 2 s: each run record is kept in the Seat's SQLite (its totals) before it's sent to Basin. Basin is for analysis and the Ops views, and the outside check that the two agree.

### 8.2 The run record

The `Seat` writes one record per harness operation, when the operation ends:

```ts
type Run = {
  id: string; seat: string; team: string; thread: string; task: string | null
  operation: string; harness: 'pi'; model: string
  charter: string // the seat doc's revision
  started: string; ended: string
  outcome: 'answered' | 'ended' | 'failed' | 'aborted' | 'over_budget'
  steps: number; tools: { name: string; ms: number; ok: boolean }[]
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
  cost: number // USD, from the gateway's logs
  error: string | null
}
```

### 8.3 Outcomes

A consumer of the board's log records what happened to the work:

- a task completed, failed, reopened, or canceled;
- a proposal (a hire, a new doc, a change to one) applied, declined, or withdrawn, and an app's release applied or declined;
- a review passed or sent back;
- a person's reactions on a seat's messages, each emoji as data;
- time to done, and cost per completed task.

Outcomes join to runs by thread and task.

The consumer is the `Watch` (§8.6), which already tails the whole board for the brief, so one tail and one cursor serve both. Each event makes at most one outcome, keyed by the event's cursor (`src/outcomes/outcome.ts`). Some events make none:

- the app's own writes, which its wake never brings;
- moderation;
- a seat's holds (approvals, budget tasks, and can't-work tasks in its DM);
- an app's capability cards.

An app's release cards are in `dm/app-<name>`, private to the owners and the app's profile, so the board's tail never brings them. When the `AppHost` answers a release card, it asks the Watch to read that app's cards as the app's profile (`appCards`). The read starts where the last one ended and uses the same `outcomeOf`, so a release is kept once, with its completion's cursor as its id. Once after deploy, the Watch reads every app's cards from the beginning, so past releases are backfilled too. A seat's DM is read the same way, as the seat (`seatDms`): tasks there completed, failed, reopened, or canceled, and a person's reactions on the seat's messages. The first read starts at the beginning of the log, so the past is backfilled, and after that the Watch reads what's new every two minutes. `GET /api/outcomes` shows its state as `dms`. `GET /events` scans 200 rows of the log per page and drops what the caller can't read, so a page can come back empty long before the end. A read ends only when its cursor stops moving. The backfill is done once every app's cards were read to the end without an error; an error is retried 10 minutes later. `GET /api/outcomes` shows its state as `cards`, and `POST /api/outcomes/cards[?from=start]` (owner) runs it again.

A seat has no tool to fail a task: it holds one instead, so a failure is a person's. A review is a task a reviews edge made (§4.5). It's sent back when its reviewer declines it from its hold, fails it, or cancels it.

An outcome settles a few minutes after it happens (`OUTCOMES_SETTLE_MS`, 5 minutes), once the run that finished the task has ended. Then the Watch reads, from each Seat, the runs in the task's thread or recorded for the task. Its cost is the cost of those that started by the time of the outcome, each counted once. It also keeps the charter and model of the last of them, so before and after compare by charter (§8.5). Time to done is made → done, for what got done: completed, applied, or passed.

Settled outcomes go to Basin as `outcomes_v1` (schema `src/outcomes/outcomes_v1.schema.json`), in the bucket `workbus-telemetry` beside `runs_v1`. A send that fails stays unsent until the next one. `POST /api/outcomes/resend` sends them again, and Basin counts each id once.

`GET /api/outcomes?seat=&since=` reads them for the Ops views (§8.7). It answers the board's owner alone, with the outcomes and the same by UTC day and seat.

The past is backfilled from the board's log. The Watch's first event, or the first read, starts the backfill, which reads `GET /events` from the beginning up to that cursor through the alarm and settles as it goes. A message the log still has is read as it was at that event. A deleted one makes no outcome.

### 8.4 Evals

AI Gateway's evals are deprecated, so evals are ours:

- A seat's eval set is past tasks that went well, replayable from K2: the wake-up, the thread as it was, and the tools' answers.
- An eval runs a candidate (a charter revision, a model, a skill) against that set on a scratch board, never the org's.
- Grading is deterministic where a check can be, and done by a judge seat where it can't. A check counts only if it fails on a seeded regression, which is OpenRig's rule.

The `Evals` object (`src/evals/`, one for the org) keeps each seat's set and runs it.

**Cases.** Each case is captured from one run: its transcript from the store #73 fills, and its thread as it was, read as the seat, keeping the messages from before the run began. A case keeps:

- the wake-up, as the seat got it;
- each tool call with its recorded answer;
- its checks.

The set is built from what went well: tasks the seat completed that were never reopened, and its messages a person reacted `+1` to. In each case the run that did it is the last one that started before. The owner can add one of the seat's runs, drop a case, or add a check.

**Checks** are deterministic:

- the task completed;
- a reply in its thread;
- a tool used, or not used;
- the reply or result contains some text.

A `judge` check has the owner's rubric. A model (Haiku, through the org's gateway, `{ seat: 'evals-judge' }`) reads what woke the seat and what the run did: its replies, the task's result, its tool calls, and what it said. It answers `{"pass", "why"}`, and an answer it can't read is a fail. A judge check is calibrated like the others: it counts only once a seeded regression has failed it. Its cost is the variant's. The owner's evals page (`/evals`, in the sidebar) shows each seat's set and runs.

**A variant** is one case under one charter and model, run on the scratch board `evals` on the same bus, never the org's:

- the thread is seeded there by the app, each message saying who wrote it;
- the root is a task for the seat when it was one;
- the recorded wake-up is sent with its IDs remapped to the scratch thread's;
- it runs in a Session of its own, `evals~<run>~<n>:<thread>`, never the seat's;
- board tools act on the scratch board, and every other tool answers as the recorded run's did;
- nothing asks for approval, nothing reaches the seat's Seat, and nothing is recorded to its runs or transcripts.

**The seeded-regression rule.** `calibrate` runs a seeded regression against the set: a broken charter the owner gives, or one that does nothing. Each check it fails is trusted from then on. A case passes when all its trusted checks pass, and is unproven while none is trusted. So a check that can't fail never passes a candidate.

**A comparison** runs the seat as it is against a candidate charter or model, one variant per alarm, and stops at its spend cap. Its summary (pass, fail, unproven, and cost per variant) is what a proposal of the weekly loop carries.

A seeded regression appended at the end of a charter can be outweighed by what a task asks. Seed it at the top, as the seat's first rule.

### 8.5 The improvement loop

- Each week, `@op` or an `@ops` seat reads outcomes and runs with Basin SQL and finds where seats struggle. It proposes changes (to a charter, a skill, a route, a model, a budget, or the org) along with the queries and numbers that show the problem.
- The principal applies or drops each one. An applied change is a revision, so the Ops views compare before and after by `charter`.
- Seats keep their own notebooks freely, and propose changes to their own charters.

**The weekly review (`seats/weekly.ts`).** The reconciler gives the operator a schedule in `ops/weekly`, Mondays at 08:00 UTC, beside the daily brief's. `POST /api/weekly` (owner), or the button on Ops, starts it now. Either way the operator is woken in a thread of `ops/weekly` with the week per seat, counted by code from the board and the watchdog:

- tasks for it, completed, failed, reopened;
- tasks still open, and those answered but left open (the seat replied and didn't finish);
- lapsed claims, and stalls raised.

It reads outcomes and runs with `telemetry_sql`, by seat and by charter. If a seat struggles, it proposes one change to its seat doc (`doc_edit`, `propose: true`): a charter revision, a model, or a budget. The proposal's note quotes the queries it ran and the numbers. Otherwise it says in the thread that nothing needs changing.

**The eval behind a proposal (`evals/proposal.ts`).** When a proposal to change a seat doc appears in `org/seats`, the app evaluates it on its own before the principal decides:

1. It builds the seat's set if it's empty.
2. If no check is proven yet, it calibrates with the seat's current charter as the seeded regression, since a proposal says the current mishandles work. If that proves nothing, it calibrates with one that does nothing.
3. It runs the current against the proposed, under `EVALS_PROPOSAL_CAP` ($0.50).
4. It replies in the proposal's thread.

The app does this rather than the seat, for four reasons:

- it runs for whoever proposes;
- it can't be skipped or misreported;
- its minutes don't hold a seat's operation;
- replaying another seat's runs is the app's to do (a seat reads only its own transcripts).

A proposal closed before its eval is done stops it, and nothing is said.

**Before and after.** Ops shows each seat by charter revision: runs, tasks completed and failed, and cost per completed task.

### 8.6 Self-healing

Code detects problems; agents decide what to do:

| When code notices | Then |
| --- | --- |
| a claim's lease ran out | the board frees the claim already; the operator hears about it |
| a task failed | the operator retries it, reassigns it, or asks |
| a session made no progress within its limit | the `Seat` aborts it and reports it in the thread |
| a sync failed (`message.sync_failed`) | the operator hears about it; the principal can replay the inbox |
| a seat hit its budget | §5.6: the principal holds its budget task, and the brief lists it; the operator isn't woken, since only the principal raises a budget |
| a ready task went unclaimed (15 minutes) | the operator hears about it, unless its seat is paused or over budget: the principal holds that already, and the brief's Waiting says why it waits |

As built: one `Watch` Durable Object for the org, fed by the app's own wake on the whole board (`watchdog`, a tail of everything it can read). It raises each of these to the operator once (by kind and the event or operation), as a wake-up in the thread it concerns with the facts in it; the operator doesn't also hear a failed or expired task through its follows, nor a task it made becoming ready or being claimed (its plan going as planned). A Seat stops a running operation that has gone past its limit (15 minutes; not one parked on an approval), records the run as aborted, and says so in the thread. The operator decides what each needs: reopen it, reassign it, or ask the principal. The same Durable Object keeps what the daily brief reports.

### 8.7 Visible to everyone

The Ops views (§9.3) and the seats' tools read the same data: `telemetry.sql` (read-only Basin SQL), `runs.get`, and `session.replay`.

**Ops** (`/ops`, in the sidebar) reads the app's own data through `GET /api/ops?days=` (owner):

- each Seat's runs by day, and its failed runs;
- the Watch's outcomes, and its facts for failures and lapses;
- each app's AI spend from its `AppHost`.

It draws spend, runs, and outcomes per seat by day with TanStack Charts, and lists cost per completed task, failures and lapses, and apps' AI spend. Basin SQL takes about 2 s a query, so it's for analysis and the seats' tool, not the page.

**The `telemetry` tier** gives a seat two tools:

- `telemetry_sql`: one read-only SELECT over `telemetry.runs_v1` and `telemetry.outcomes_v1`, checked first (`telemetry/sql.ts`). No comments, one statement, only those two tables, at most 200 rows, a 20 s timeout, and an answer cut to 16 KB. It runs with the app's token (`BASIN_SQL_TOKEN`), which a seat never holds.
- `telemetry_run`: `runs.get`, for the seat's own runs only.

What a seat may see: runs and outcomes name threads, tasks, requests, and channels, some in private DMs, and an error or a subject can quote what was said there. So a query over every seat's rows (scope `all`) may use only numbers and labels: seat, team, model, charter, times, counts, tokens, cost, outcome, kind, result, app. It may not name `id`, `thread`, `task`, `operation`, `request`, `channel`, `actor`, `subject`, `emoji`, `error`, or `log_ids`, or use `*`; `count(*)` and `count(DISTINCT id)` are allowed. A query over the seat's own rows (scope `mine`) reads each table through `WHERE seat = '<its key>'`, which the tool writes, and may name any column.

A seat reads its own runs' transcripts and no one else's. Another seat's transcript holds what that seat read, its DMs and its tools' answers, which this seat's grants don't reach. The weekly loop (§8.5) works from aggregates. Looking into a seat's sessions is the evals' job (§8.4), run by the app for the owner. `session.replay` stays the owner's.

The operator's tools are board and telemetry.

## 9. The app

### 9.1 Stack

- **TanStack Start** (stable since 1.169) on Workers, with a custom server entry that exports the app's Durable Objects and entrypoints.
- **Other TanStack libraries,** most of them in time:
  - DB for data (§9.2), Router for state in the URL, and Query beneath DB's query collections;
  - Table v9 for issue lists, task boards, and saved views;
  - Charts for the Ops views (§8.7), budgets, and the dashboards apps draw;
  - Form for seat docs edited as forms, the hiring flow, and settings;
  - Markdown, a serializable document model for docs and streamed agent output, for rendering and editing doc bodies and messages;
  - Highlight for code in messages, docs, and diffs;
  - Virtual in its chat mode, Hotkeys for the keyboard, Pacer for debounced saves, and Devtools in development;
  - Intent (alpha), which ships agent skills inside npm packages, is a candidate for how `workbus` gives agents its skills.
- **TanStack AI,** for two jobs (§9.4).
- **Components:** shadcn/ui, styled with Tailwind, over the TanStack libraries. They're headless, so shadcn/ui draws the tables, forms, and lists they drive.
- **The design system:** the Workbus design system in `design/system/` (its README, tokens, and components) sets the look; the app's port is in `apps/workbus/src/components/system`.

### 9.2 Data

The browser reaches the bus itself, as the principal: `/b/<name>/*` on the same origin, with the Access cookie on every request (§10.2). TanStack DB collections hold threads, messages, tasks, docs, actors, and follows, all fed by one connection to the board's live feed:

- server loaders read the first pages, and the cursor they ended at;
- each collection's `sync` follows the feed from that cursor and writes each event in one transaction;
- a write shows at once, and settles when the event that carries its client ID (the `id` field) comes back;
- a thread's replies and a doc's body load when it's opened.

Seats' live state (what each is working on, its sessions, its spend) comes from the app's own API, as another collection.

### 9.3 Layout

- **Sidebar:** Inbox; My work; the operator's and the advisor's DMs; teams, each with its channels, queue, and docs; seats, with their state; Docs; Apps; Ops. Settings (org, access, sync, budgets) sits at its foot.
- **Main area:** lists (Table), boards by state, the docs tree, and the org graph.
- **The thread pane,** with its open state in the URL. It shows the conversation, the status, and the body, each where it applies. Its actions: make a task (`C`), write it up (add a body), assign (`A`), propose an edit.
- **⌘K** runs commands, and sends anything that isn't a command to the operator.
- **Keyboard first,** as Linear is. Live updates never move what the principal is reading or clobber what they're typing.

### 9.4 TanStack AI

TanStack AI has two jobs, and never runs the durable loop:

- **Showing sessions.** A `SubscribeConnectionAdapter` turns a session's `SessionEvent`s into AG-UI events, so `useChat` draws every harness's sessions the same way. This is the UI half of the harness seam.
- **Assistive features** that aren't a seat's work: rewrite a section, summarize a thread, turn a sentence into a filter. These are `chat()` calls in server functions, through `@tanstack/ai-cloudflare` and the gateway.

## 10. Deployment

### 10.1 Two Workers

| Worker | Serves | Holds |
| --- | --- | --- |
| `workbus-bus` | `workbus.dev/b/*` | the framework (`defineWorkbus`): `Ledger`, `Relay`, `Mailbox`, `Inbox`; R2 for files and archives; Secrets Store for sync; `LOADER` for `run_code`; a service binding to the app's `Wake` |
| `workbus-app` | `workbus.dev/*` | Start; `Seat`, `Session`, and `AppHost`; `Wake` and the egress gateway; `WORKBUS` (the bus's `Workbus` entrypoint, with props `{ principal: 'workbus-app' }`); `AI`, `LOADER`, containers, `BROWSER`, the K2 stream, and Basin pipelines |

The org is one board, named `bus`, the default for every deployment: `https://workbus.dev/b/bus`, with agents at `/b/bus/mcp`. The name is permanent: its Durable Object is found by it, and it is in every token's audience and every R2 key. The org's display name is separate and can change any time.

### 10.2 Access

- **One Access application for `workbus.dev`.** Its login is the Cloudflare identity provider with `restrict_to_account_members` on. Its policy uses the "Cloudflare Account Member" selector for this account. The application covers `workbus.dev` and its paths, not `*.workbus.dev`, so docs.workbus.dev stays public.
- **The bus verifies Access's JWT itself** (`cf-access-jwt-assertion`, already handled in its gateway), so on the board the browser is `access:user:<sub>`. The principal must be the board's owner, and today an Access login can't be (§11).
- **Bypassed paths:** the sync webhooks, `/b/<name>/webhooks/*`, which verify each platform's signature, and app webhooks (§7.6).
- **Machines** reach the bus at `api.workbus.dev`, outside Access, where the bus's own authentication is the gate: it answers 401 before any Ledger call. The CLI, outside agents, and any board-protocol client send a bearer token there (the bus's issuer, GitHub Actions OIDC, or an OIDC issuer a grant names). The browser keeps using `workbus.dev/b/*`, under Access.

### 10.3 Secrets

- The bus's issuer key is a Worker secret.
- Provider keys live on the gateway.
- Sync tokens and the GitHub App's key are in Secrets Store.

No seat, app, or sandbox holds a secret (§5.4).

### 10.4 The template

Later: one command that creates another account's resources (R2, the gateway, the Access application, K2, Basin) and deploys both Workers.

## 11. What the framework needs

| Gap | Why |
| --- | --- |
| The rename | §2 |
| Read state and unread counts, per actor | A Slack-like UI can't do without them. They're bookkeeping, so they go in a side table. The follows design ruled them out; this reverses that |
| An owner who signs in through Access | Access logins are always members, and the principal needs to be owner: for example, an owners list in `defineWorkbus` |
| Registered watchers with service sinks | So the reconciler can own wake rules while the Ledger does the matching (§5.5) |
| Search | Full-text search over messages, tasks, and docs, and semantic search over them (Vectorize): built in phase 6 (§12) |
| Sub-issues | Needs order tasks, but nothing contains them |
| A root that's both a task and a doc | Tested, so issues can rely on it |
| Private channels | `dm/<seat>` readable by its two parties alone, and hidden from listings |
| Profiles with their own handle, and a name apart from their key | A seat's actor ID and handle both came from its profile's name (`worker:workbus-app+op`, `@workbus-app/op`). So `@op` didn't settle (`settle()` matches whole handles, and offered the seat only as a candidate), and renaming a seat made a new actor. Done: a profile is a key, a name, and a claimed handle (§5.1) |
| Tasks across people and seats | A task's `for` had to be its owner's profile, and only the claim could finish it. Done: design/cross-principal-tasks.md |
| A doc editor's needs | Section edits serve agents and v1. Live co-editing comes later |

## 12. Phases

Each phase ends with a real run recorded in STATUS.md.

0. **The rename** (§2), verified by the workerd suite, the CLI end to end, the conformance kit, and the factory redeployed under the new names. Done on 2026-11-21 (PR #1): the docs are at https://docs.workbus.dev, and the factory, on a fresh board, at https://factory.workbus.dev.
1. **The shell, for one person:** workbus.dev behind Access; channels, threads, tasks, docs, the thread pane's three faces, the inbox, unread state, and ⌘K. Checked in a browser against the live site. Done on 2026-11-23 (#7, STATUS.md).
2. **The first slice, with agents.** It builds:
   - the seat and team schemas, the reconciler, `Seat` and `Session` on Pi, the harness seam, the `board` and `computer` tools, wake rules, and the operator;
   - run records into Basin, and cost per seat.

   It's verified by one run:
   1. The principal asks the operator, in its DM, for something small.
   2. The operator makes two tasks, the second needing the first, for one engineer seat.
   3. The seat does them in a computer workspace.
   4. The principal watches in the issue view and approves one step from the inbox.
   5. The cost shows on the seat.

   Done on 2026-11-23: the live run passed 10 of 10 (STATUS.md).
3. **The org at work:** hiring and templates, teams and edges with their meaning, the org views, budgets and pauses, the other tool tiers, the watchdog, and the daily brief. One PR per step, in order: budgets and pauses; the advisor; hiring from templates; teams and edges with their meaning; the watchdog and the daily brief; the tool tiers `web` and `sandbox`. It's verified by one run:
   1. The principal asks the advisor to plan something small.
   2. The advisor hands the plan to the operator, which proposes a hire from a template.
   3. The principal approves the hire in the inbox.
   4. The new seat does a task using `web` and `sandbox`.
   5. It hits a test budget and holds a task for the principal.
   6. The next morning's brief reports all of it.

   Done on 2026-12-01: request #1952 on workbus.dev reached every step (STATUS.md), and #47 to #50 fixed what it found.
4. **Apps:** `AppHost` grains, the Powerbox, the UI sandbox, Code Mode, the builder, and apps as tools (§7). One PR per step, in order:
   1. **AppHost** (§7.1, §7.2): the `json#app@1` manifest in the spec doc `apps/<name>`; an `AppHost` Durable Object per app that runs the app's class from a Dynamic Worker as a Facet, whose SQLite is the app's data; its `env` built from its grants alone (`BOARD` narrowed and writing as `worker:workbus-app+app-<name>`, `AI` through the gateway, outbound requests through the egress with the manifest's hosts); served at `workbus.dev/apps/<name>`. Checked with an app written by hand.
   2. **The Powerbox** (§7.2): each want in the manifest is a card in the inbox; the principal approves or declines each, and can revoke one later; the `AppHost` gives the app what was approved and nothing else.
   3. **The UI sandbox** (§7.3): the app's page in an opaque-origin iframe with `connect-src 'none'`, talking Cap'n Web over a `MessageChannel` to the shell, which forwards to the app's `AppHost`.
   4. **Code Mode** (§5.4): the `code` tier, a seat's script in a Dynamic Worker whose `env` is its narrowed `Board` and the bindings it's granted, with `globalOutbound: null`.
   5. **The builder** (§7.4): the built-in `@builder` seat writes the spec doc, builds on a branch, bundles, runs a preview on data the app seeds (§14), and asks the principal to accept a release; an edit to the spec doc is a change request.
   6. **Apps as tools** (§7.5): a seat granted `app:<name>` calls the app's methods from Code Mode.

   Webhooks (§7.6) come later: they need a path outside Access. It's verified by one run:
   1. The principal asks the builder, in its DM, for a small app.
   2. The builder writes the spec doc, and the principal confirms it.
   3. The builder builds it and shows a preview on data the app seeds.
   4. The principal approves the app's capabilities and accepts the release in the inbox.
   5. The app runs at `workbus.dev/apps/<name>` in its sandboxed page, reading the board and writing as its own actor.
   6. A seat granted `app:<name>` calls one of the app's methods from Code Mode.
   7. The principal edits the spec doc, and accepts the new version the builder makes.

   Done on 2026-12-02: request #2160 on workbus.dev reached every step (STATUS.md).
5. **Improvement:** K2 session recording and replay, eval sets, the weekly loop, and the Ops views (§8). One PR per step, in order:
   1. **Outcomes** (§8.3): what happened to the work (a task completed, failed, or reopened; a proposal or release applied or declined; the principal's reactions on seats' messages), with time to done and cost per completed task, joined to runs by thread and task, and sent to Basin as `outcomes_v1` beside `runs_v1`.
   2. **Session recording** (§8.1): each Session's events (its prompt, the model's output, each tool call and answer) produced to a K2 stream by session, kept 30 days; a run on a seat's page opens its transcript (`runs.get`, `session.replay`).
   3. **The Ops views** (§8.7, §9.3): Ops in the sidebar, with runs, spend, and outcomes per seat over time, failures, and apps' AI spend; and a read-only `telemetry` tool for seats over Basin SQL.
   4. **Evals** (§8.4): a seat's eval set from its past tasks that went well, replayed from K2 (the wake-up, the thread as it was, the tools' answers); a candidate (a charter revision, a model) run against it on a scratch board, never the org's; deterministic checks where they can be, a judge seat where they can't, and a check counts only if it fails on a seeded regression.
   5. **The weekly loop** (§8.5): a weekly schedule wakes the operator to read outcomes and runs with the telemetry tool, find where a seat struggles, and propose a change (a charter revision, a model, a budget) with its queries, numbers, and eval result; the principal applies or drops it, and Ops compares before and after by `charter`.

   The principal approved (2026-12-02) creating its Cloudflare resources as their steps need them (the K2 stream and its subscription; the Basin stream, sink, and table for outcomes), each named in its PR; the read-only Basin SQL token (Basin SQL Read, Basin Catalog Read, R2 Storage Read, scoped to the account) is made by the principal. It's verified by one run:
   1. Seats do a day's ordinary work, with one seeded regression: a charter change that makes Ada mishandle one kind of task.
   2. The principal opens one of Ada's failed runs and reads its session.
   3. Ops shows each seat's runs, spend, and outcomes, and Ada's failures.
   4. The weekly loop runs (started by hand for the run), and the operator proposes fixing Ada's charter, with its evidence.
   5. The proposal carries an eval: the fixed charter against Ada's eval set on the scratch board, passing where the seeded one fails.
   6. The principal applies it, and Ops compares Ada before and after.

   Done on 2026-12-02: the weekly review #2311 and its proposal #2312 on workbus.dev reached every step (STATUS.md).

6. **Search:** full-text and semantic search over a board's messages, tasks, and docs, for the principal, seats, and apps, and answers drawn from it (§11, §9.4). One PR per step, in order:
   1. **Messages by ID** (issue #11): one read answers several messages by ID, each one the caller may read and no other. Search shows its hits through it, and the inbox titles every item by its root.
   2. **The index:** a `SearchIndex` Durable Object per board, fed after commit from the Ledger's log (an outbox destination, as watchers are), so a post costs the Ledger no more rows written. Built (2026-12-02): each page the Ledger hands it is read through the feed's own path (`searchFeed`: the events op as the board's own code, each event with its message as it is now, and the channels archived now), and the index keeps each message at the newest version it has seen, a deleted one as a tombstone, so the backfill's late pages never undo the live feed. The backfill is the index's own, under its alarm, through the same feed from the start of the log up to where the live feed began; a channel unarchived is replayed the same way. `GET /search` asks the index only for the channels the caller reads (`GET /channels` as the caller), then reads every candidate as the caller by ID, so neither a hit, its snippet, nor its next page shows anything of a DM.
      - It indexes with FTS5: messages, tasks and their results, and doc sections by heading.
      - An edit re-indexes and a delete drops out, both within seconds. A backfill reads the whole log, sealed segments and cold threads included.
      - `GET /b/<board>/search` takes words, "phrases", prefixes, and filters (`from:`, `in:`, `is:task|doc|reply`, dates). It ranks by bm25 and recency, and answers snippets.
      - Each hit is read through step 1 as the caller, so a DM or a private channel never shows to anyone who can't read it.
      - A deployment opts in.
   3. **By meaning:** each message and doc section (a long one in chunks) is embedded with Workers AI into one Vectorize index, a namespace per board, with its channel and kind as metadata. A query ranks both ways and fuses them (reciprocal rank), or one way (`mode=words|meaning`). What embedding costs shows on Ops. Built (2026-12-02): embedded by the SearchIndex off the feed, under its alarm, 50 texts a call, its vector IDs from the board, entry, and chunk; with EmbeddingGemma 2 (8,192 input tokens; chunks of about 750 tokens, so each ranks for what it's about), a hit needs a cosine of 0.65 and to be within 0.06 of the best (on a dev board, answers scored 0.70 to 0.85 and the unrelated 0.58 to 0.70, so no one number divides them); a change of model embeds everything again; the cost (the model's own token count and neurons) is kept per board on the index's status, for Ops. A doc whose path or section title has at least half the query's words (not counting the common ones) is lifted in both modes: "standup spec" lifts apps/standup, and a long question with one word that happens to be in a path (… "in the morning brief?" and ops/briefs/…) doesn't lift every doc there over what answers it (2026-12-03).
   4. **Search in the app:** ⌘K lists ranked hits with their snippets as you type (threads, a doc at its section, tasks), and `/search?q=` is a page of them with filters (channel, person or seat, kind, dates). Built (2026-12-02): every search is the person's, from the page's own bus client (never a server function, which reads as the app); a reply opens its thread at it (`?at=`), a doc opens at its section; the page's filters are q's syntax; Ops shows each board's embedding cost, read as the owner.
   5. **Seats and apps:** `board_search` reads the index (ranked, with snippets, by meaning). MCP gets `search`, and the `Board` binding gets `search()`, narrowed like every read, so an app finds only what its grants let it read. Built (2026-12-03): the binding's `search()` runs GET /search's own code (`searchBoard`) as the binding's caller, its readable channels and its hits both read as that caller; a seat's `board_search` takes q and mode and answers plain snippets, and the exact-filter listing it was is `board_threads`; a seat's script (`board.search`) and an app's `BOARD.search` go through it, narrowed as their callers are.
   6. **Ask** (§9.4's assistive half): ⌘K's Ask answers a question from what search finds, citing the threads and docs it used, and a thread's Summarize says what it came to. Both go through the gateway (Haiku), are the owner's alone, and show their spend on Ops. Showing sessions through `useChat` stays later. Built (2026-12-03): `POST /api/ask` and `POST /api/summarize` are server functions that check the role as the bus has it (GET /me as the person) and refuse anyone but an owner with 403; everything they read is read as the person, through the bus binding with their Access assertion (search in both modes, eight hits; each hit's thread around the message, or its doc section), bounded at 1,500 characters a source and 12,000 in all (a long thread: its root and latest replies, saying how many were left out). Haiku is asked as the evals judge is (the gateway's Anthropic route, the BYOK alias, `{ seat: 'ask' | 'summarize' }`), with no tools and the board's text quoted line by line as data. Only citations among what it was given are kept and linked (a reply opens its thread at it, a doc at its section); search finding nothing means no call. A summary is kept by the thread's last message, shown in the pane, never posted. Each call's tokens and cost (`costOf` at Haiku's price) are kept by the Watch, and Ops shows today's and this month's, Ask and Summarize apart. It calls the gateway directly rather than through TanStack AI's `chat()` (§9.4): one non-streaming request needs nothing more.

   The principal approved (2026-12-02) Vectorize over AI Search for meaning, and creating its Cloudflare resources as their steps need them: the Vectorize index `workbus-search`, and a Workers AI binding on the bus. It's verified by one run:
   1. The principal finds a thread in ⌘K by a phrase in it, and a doc by one of its sections, opened at that section.
   2. A query sharing no words with its answer ("the app that lists recent posts") ranks apps/standup first.
   3. What was said only in dm/ada is found by the principal. A member searching the same finds nothing, and an app finds only what its grants let it read.
   4. Ada, asked where the board decided how the brief counts a request's cost, searches and links the thread.
   5. An edited message matches its new text within seconds, and a deleted one stops showing.
   6. Ask: "Which apps are live, and who released them?" answers with citations to the right threads, and its cost shows on Ops.

   The live board has no cold history yet (a thread cools after 90 days), so a check on a fresh board with archival sped up finds cold and frozen threads the same way.

   Done on 2026-12-03: every step passed on workbus.dev (STATUS.md). Step 2 passed by meaning, where apps/standup is first; in both mode it's third, after Standup's own release and a revision of its spec (#107's lift needs half the words). Step 6 passed once Ask could read a task's sealed record (#110). The member's view and cold history were checked on a fresh dev board (#109).

## 13. Risks

- **Pi Durable is labeled experimental.** Each `agents` release supports one Pi minor version, and stored conversations can't roll back across one. The seam (§5.3) exists partly for this.
- **Betas under the core:** Dynamic Workers and Facets are in beta, K2 is in public beta, `@cloudflare/computer` is a preview, TanStack DB is a release candidate, and the Agents SDK is pre-1.0.
- **TanStack Start on Workers** has an open bug: if an isolate's first request is cancelled during a lazy load, every later request gets a 500 until the isolate recycles (TanStack/router #8950, #8951).
- **One board's write ceiling** is 350 to 590 posts a second (STATUS.md). An org full of agents posting session chatter could reach it. That's one more reason session events go to K2, not the board.

## 14. Open questions

1. ~~**App previews:** a fresh Facet seeded by the app, or a copy of its data? Facets can't fork storage.~~ Answered 2026-12-01: a fresh Facet the app seeds itself, so code the principal hasn't accepted never sees live data.
2. ~~**Wake routing until §11 lands:** one watcher for the whole org and the app's matcher, or build registered watchers with service sinks first?~~ Answered 2026-11-23: build them first (design/registered-watchers.md, phase 2 step 1).
