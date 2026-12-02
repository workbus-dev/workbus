// The org's block schemas (design/workbus.md §4.4): json#seat@1 in a seat's doc, json#team@1 in a
// team's. The board checks every block against its schema on each write, so the reconciler reads
// data already in shape; what's left for it are the rules across docs (§4.5). A version never
// changes once registered, so each holds what later phases will use too (occupant, sessions,
// budget, edges), optional, beside what phase 2 reads. Registered schemas can't use pattern: the
// reconciler checks keys, channels, and tool names itself.

const PERMISSION = { enum: ['read', 'post', 'react', 'label', 'edit', 'sync', 'manage'] }
const GRANT = { anyOf: [{ const: 'all' }, { type: 'array', items: PERMISSION, maxItems: 7 }] }
const CHANNEL = { type: 'string', minLength: 1, maxLength: 200 }
const KEY = { type: 'string', minLength: 1, maxLength: 32 }

/** A wake rule, as design/registered-watchers.md names them. */
const WAKE = {
  anyOf: [
    { enum: ['mention', 'follow', 'assigned', 'dm', 'schedules'] },
    { type: 'object', additionalProperties: false, required: ['ready'], properties: { ready: CHANNEL } },
    { type: 'object', additionalProperties: false, required: ['docs'], properties: { docs: CHANNEL } },
    { type: 'object', additionalProperties: false, required: ['dm'], properties: { dm: { const: true } } },
    { type: 'object', additionalProperties: false, required: ['tail'], properties: { tail: { type: 'string', minLength: 1, maxLength: 1000 } } },
  ],
}

export const SEAT_SCHEMA = {
  name: 'seat',
  version: 1,
  description: "A seat's config (design/workbus.md §4.4): who occupies it, its tools, what it may do where, what wakes it, and its limits. The doc's prose is its charter.",
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['tools', 'can', 'wakes'],
    properties: {
      role: { type: 'string', minLength: 1, maxLength: 32, description: 'a built-in role, like operator, or a role of the org' },
      name: { type: 'string', minLength: 1, maxLength: 64, description: "its display name; the doc's title when absent" },
      handle: { type: 'string', minLength: 1, maxLength: 32, description: 'what @mentions settle to; the seat key when absent' },
      avatar: { type: 'string', format: 'uri', maxLength: 2048 },
      occupant: {
        type: 'object',
        additionalProperties: false,
        required: ['harness', 'model'],
        properties: { harness: { enum: ['pi'] }, model: { type: 'string', minLength: 1, maxLength: 200 } },
      },
      tools: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 } },
      can: { type: 'object', additionalProperties: GRANT },
      wakes: { type: 'array', maxItems: 16, items: WAKE },
      approve: { type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: 64 }, description: 'tools behind an approval, by name, with the kind of hold each makes (§6.2): { "exec": "approval" }' },
      automatic: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 }, description: 'approval kinds the principal made automatic for this seat; delete, spend, and permissions still ask' },
      sessions: { type: 'integer', minimum: 1, maximum: 32 },
      budget: {
        type: 'object',
        additionalProperties: false,
        properties: { month: { type: 'number', minimum: 0 }, alert: { type: 'number', minimum: 0, maximum: 1 } },
      },
      state: { enum: ['active', 'paused'] },
    },
  },
}

export const TEAM_SCHEMA = {
  name: 'team',
  version: 1,
  description: 'A team (design/workbus.md §4.3): its seats, the queue it serves, and the typed edges among its seats.',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['seats'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      seats: { type: 'array', minItems: 1, maxItems: 128, items: KEY },
      lead: KEY,
      queue: CHANNEL,
      teams: { type: 'array', maxItems: 64, items: KEY, description: 'teams nested in this one' },
      edges: {
        type: 'array',
        maxItems: 256,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['from', 'kind', 'to'],
          properties: { from: KEY, kind: { enum: ['delegates_to', 'escalates_to', 'reviews', 'consults'] }, to: KEY },
        },
      },
    },
  },
}

/** seat@1 is frozen once registered: seat@2 is the same, and its wakes may also be 'owned', the state changes of tasks the seat made (#20). The reconciler reads either. */
export const SEAT_SCHEMA_2 = {
  ...SEAT_SCHEMA,
  version: 2,
  description: SEAT_SCHEMA.description + " Version 2 adds the wake rule 'owned': the state changes of tasks the seat made.",
  schema: {
    ...SEAT_SCHEMA.schema,
    properties: {
      ...SEAT_SCHEMA.schema.properties,
      wakes: { type: 'array', maxItems: 16, items: { anyOf: [{ enum: ['mention', 'follow', 'assigned', 'owned', 'dm', 'schedules'] }, ...WAKE.anyOf.slice(1)] } },
    },
  },
}

/** The org's own settings, in org/structure (§4.3): today, whether it holds to the org-chart profile. */
export const ORG_SCHEMA = {
  name: 'org',
  version: 1,
  description: "The org's settings (design/workbus.md §4.3). profile 'org-chart': each seat has at most one delegates_to coming in, the delegations have no cycle, and they have one root.",
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { profile: { enum: ['org-chart'] } },
  },
}

/**
 * An app's manifest (design/workbus.md §7.2), the one json#app@1 block in its spec doc apps/<name>:
 * what it wants. The apps' reconciler (apps/reconcile.ts) checks the rest (its name, its channels
 * and hosts, its wants within what the app Worker holds); the principal grants from it.
 */
export const APP_SCHEMA = {
  name: 'app',
  version: 1,
  description: "An app's manifest (design/workbus.md §7.2): its class and what it wants: the board by channel pattern, schedules, a model through the gateway, and the hosts it may reach. The doc's prose is its spec.",
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 64, description: "its display name; the doc's title when absent" },
      class: { type: 'string', minLength: 1, maxLength: 64, description: "the Durable Object class its code exports; App when absent" },
      board: { type: 'object', additionalProperties: { type: 'array', minItems: 1, maxItems: 5, items: { enum: ['read', 'post', 'react', 'label', 'edit'] } }, description: 'channel pattern to permissions: { "ops/": ["read", "post"] }' },
      schedule: { type: 'boolean' },
      ai: { anyOf: [{ type: 'boolean' }, { type: 'string', minLength: 1, maxLength: 200 }], description: 'true, or the model it calls through the gateway' },
      egress: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 253 }, description: 'the hosts it may reach, exactly: ["api.stripe.com"]' },
    },
  },
}

/** app@1 is frozen once registered: app@2 is the same, and its ai may also be { model?, month }, the most the app's AI may spend a month (USD). The reconciler reads either. */
export const APP_SCHEMA_2 = {
  ...APP_SCHEMA,
  version: 2,
  description: APP_SCHEMA.description + ' Version 2 lets ai be { model, month }: the model, and the most it may spend a month in USD.',
  schema: {
    ...APP_SCHEMA.schema,
    properties: {
      ...APP_SCHEMA.schema.properties,
      ai: {
        anyOf: [
          { type: 'boolean' },
          { type: 'string', minLength: 1, maxLength: 200 },
          { type: 'object', additionalProperties: false, properties: { model: { type: 'string', minLength: 1, maxLength: 200 }, month: { type: 'number', minimum: 0, maximum: 100 } } },
        ],
        description: 'true, a model, or { model?, month }: the model it calls through the gateway, and the most it may spend a month (USD; $1 when absent)',
      },
    },
  },
}

export const ORG_SCHEMAS = [SEAT_SCHEMA, SEAT_SCHEMA_2, TEAM_SCHEMA, ORG_SCHEMA, APP_SCHEMA, APP_SCHEMA_2]
