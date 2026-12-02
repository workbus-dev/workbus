// An app's manifest and grants (design/workbus.md §7.1, §7.2), as pure functions: the json#app@1
// (or @2) block in its spec doc apps/<name> says what it wants; the principal approves each want on
// a card (powerbox.ts); and the AppHost builds the app's env from what's both approved and still
// wanted. Nothing here touches the board, so scripts/app-check.ts runs it in node.
import { isPrivateOrLocalHost } from 'agents/webfetch'

import { atPattern, expand, validPattern, type Permission } from '../org/rules.ts'

/** What an app may be given on the board: never sync or manage, which are the principal's. */
export const APP_PERMISSIONS: Permission[] = ['read', 'post', 'react', 'label', 'edit']
/** The models an app's AI may call, through the gateway "workbus". */
export const APP_MODELS = ['anthropic/claude-haiku-5-5']
export const DEFAULT_MODEL = APP_MODELS[0]!
/** An ai want with no budget of its own gets this one, in USD a month; the card says so. */
export const DEFAULT_AI_MONTH = 1
/** The most a manifest may ask an app's AI to spend in a month. */
export const MAX_AI_MONTH = 100
/** Each model's price in USD per million tokens, from pi-ai's catalog (scripts/app-check.ts checks they agree). */
type Price = { input: number; output: number; cacheRead: number; cacheWrite: number }
export const APP_PRICES: Record<string, Price & { tiers?: (Price & { inputTokensAbove: number })[] }> = {
  'anthropic/claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }] },
}
/** What one response cost, from its usage (Anthropic's field names). */
export function costOf(model: string, usage: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } | null | undefined): number {
  const listed = APP_PRICES[model]
  if (!listed || !usage) return 0
  // A long prompt is priced at its tier, as pi-ai prices the seats' (the prompt's input counts all of it).
  const prompt = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
  const price = [...(listed.tiers ?? [])].sort((a, b) => b.inputTokensAbove - a.inputTokensAbove).find((tier) => prompt > tier.inputTokensAbove) ?? listed
  return ((usage.input_tokens ?? 0) * price.input + (usage.output_tokens ?? 0) * price.output + (usage.cache_read_input_tokens ?? 0) * price.cacheRead + (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite) / 1_000_000
}
/** Where an app may not be given anything: the org's config, the apps' specs, and the seats' DMs. */
const CLOSED = ['org', 'apps', 'dm']

/** An app's name is its doc's slug: short enough that app-<name> is a profile key (32 at most). */
export const APP_NAME = /^[a-z][a-z0-9-]{0,27}$/
/** The profile an app writes as, and its actor: worker:workbus-app+app-<name>. */
export const appKey = (name: string) => 'app-' + name
export const appActor = (name: string) => 'worker:workbus-app+' + appKey(name)
/** A seat key an app's profile would take: no seat may be named app-<anything>. */
export const isAppKey = (key: string) => key.startsWith('app-')

/** The block, as json#app@1 holds it; @2's ai may also be { model?, month }, a budget a month. */
export type Manifest = {
  name?: string
  class?: string
  board?: Record<string, Permission[]>
  schedule?: boolean
  ai?: boolean | string | { model?: string; month?: number }
  egress?: string[]
}

/** An ai want or grant: the model, and the most it may spend in a month (USD). */
export type AiGrant = { model: string; month: number }

/** What the app holds: the same shape, each want decided. */
export type Grants = {
  board?: Record<string, Permission[]>
  schedule?: boolean
  ai?: AiGrant
  egress?: string[]
}

/** A manifest's ai, normalized: true is the default model, and no month is the default budget. */
export function aiOf(ai: Manifest['ai']): AiGrant | null {
  if (!ai) return null
  if (ai === true) return { model: DEFAULT_MODEL, month: DEFAULT_AI_MONTH }
  if (typeof ai === 'string') return { model: ai, month: DEFAULT_AI_MONTH }
  return { model: ai.model ?? DEFAULT_MODEL, month: ai.month ?? DEFAULT_AI_MONTH }
}

/** The wants, normalized: ai true is the default model. */
export function wantsOf(manifest: Manifest): Grants {
  const out: Grants = {}
  if (manifest.board && Object.keys(manifest.board).length) out.board = Object.fromEntries(Object.entries(manifest.board).map(([pattern, permissions]) => [pattern, expand(permissions)]))
  if (manifest.schedule) out.schedule = true
  const ai = aiOf(manifest.ai)
  if (ai) out.ai = ai
  if (manifest.egress?.length) out.egress = [...new Set(manifest.egress.map((host) => host.toLowerCase()))].sort()
  return out
}

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
const CLASS = /^[A-Z][A-Za-z0-9_]{0,63}$/

/** Why a host can't be an app's egress, or null: a public DNS name, exact (no wildcards, ports, or paths). */
export function hostProblem(host: string): string | null {
  if (!HOST.test(host)) return host + " isn't a host name (a public DNS name like api.example.com: no scheme, port, path, or wildcard)"
  if (isPrivateOrLocalHost(host)) return host + ' is a private or local host'
  return null
}

const closedPattern = (pattern: string) => pattern === '*' || CLOSED.some((closed) => pattern === closed || pattern === closed + '/' || pattern.startsWith(closed + '/'))

/**
 * Why a manifest can't apply, or null. holds is what worker:workbus-app may do by pattern (its /me):
 * an app may want no more than that, as a seat may have no more.
 */
export function manifestProblem(name: string, manifest: Manifest, holds: Record<string, Permission[]>): string | null {
  if (!APP_NAME.test(name)) return "an app's slug is its name: a lowercase letter, then up to 27 lowercase letters, numbers, and hyphens"
  if (manifest.class !== undefined && !CLASS.test(manifest.class)) return manifest.class + " isn't a class name: the app's exported Durable Object class, like App"
  for (const [pattern, permissions] of Object.entries(manifest.board ?? {})) {
    if (!validPattern(pattern)) return 'its board names ' + pattern + ', which is neither a channel nor a channel and its subtree (eng/)'
    if (closedPattern(pattern)) return 'its board names ' + pattern + ': an app is given nothing in org/, apps/, or dm/, or at *'
    const asked = expand(permissions)
    const beyond = asked.filter((permission) => !APP_PERMISSIONS.includes(permission))
    if (beyond.length) return 'its board asks for ' + beyond.join(', ') + ' at ' + pattern + ': an app may be given ' + APP_PERMISSIONS.join(', ')
    const has = atPattern(holds, pattern)
    const more = asked.filter((permission) => !has.includes(permission))
    if (more.length) return 'its board asks for ' + more.join(', ') + ' at ' + pattern + ', more than the app holds there (' + (has.length ? has.join(', ') : 'nothing') + '): an app may have no more than the app Worker'
  }
  const ai = aiOf(manifest.ai)
  if (ai && !APP_MODELS.includes(ai.model)) return 'its ai names ' + ai.model + ': an app calls ' + APP_MODELS.join(' or ') + ' (or says true)'
  if (ai && (!(ai.month >= 0) || ai.month > MAX_AI_MONTH)) return 'its ai budget is ' + ai.month + ' a month: between 0 and ' + MAX_AI_MONTH + ' (USD)'
  for (const host of manifest.egress ?? []) {
    const problem = hostProblem(host.toLowerCase())
    if (problem) return 'its egress names ' + problem
  }
  return null
}

/** Why grants aren't within the wants, or null: each grant is something the manifest asks for. */
export function grantsProblem(grants: Grants, wants: Grants): string | null {
  for (const [pattern, permissions] of Object.entries(grants.board ?? {})) {
    if (!validPattern(pattern)) return pattern + " isn't a channel pattern"
    const wanted = wants.board?.[pattern]
    if (!wanted) return 'the manifest asks for nothing at ' + pattern
    const more = expand(permissions).filter((permission) => !wanted.includes(permission))
    if (more.length) return more.join(', ') + ' at ' + pattern + ' is more than the manifest asks for there (' + wanted.join(', ') + ')'
  }
  if (grants.schedule && !wants.schedule) return "the manifest doesn't ask for schedule"
  if (grants.ai !== undefined) {
    if (!wants.ai) return "the manifest doesn't ask for ai"
    if (grants.ai.model !== wants.ai.model) return 'the manifest asks for ai ' + wants.ai.model + ', not ' + grants.ai.model
    if (grants.ai.month > wants.ai.month) return 'an ai budget of ' + grants.ai.month + ' a month is more than the manifest asks for (' + wants.ai.month + ')'
  }
  for (const host of grants.egress ?? []) if (!wants.egress?.includes(host.toLowerCase())) return 'the manifest asks for no egress to ' + host
  return null
}

/**
 * What the app gets: its grants, cut to what the manifest still wants (a manifest that asks for
 * less takes the rest away until it asks again). The AppHost builds the env from this alone.
 */
export function effective(grants: Grants, wants: Grants): Grants {
  const out: Grants = {}
  const board: Record<string, Permission[]> = {}
  for (const [pattern, permissions] of Object.entries(grants.board ?? {})) {
    const wanted = wants.board?.[pattern] ?? []
    const kept = expand(permissions).filter((permission) => wanted.includes(permission))
    if (kept.length) board[pattern] = kept
  }
  if (Object.keys(board).length) out.board = board
  if (grants.schedule && wants.schedule) out.schedule = true
  if (grants.ai && wants.ai && grants.ai.model === wants.ai.model) out.ai = { model: grants.ai.model, month: Math.min(grants.ai.month, wants.ai.month) }
  const egress = (grants.egress ?? []).map((host) => host.toLowerCase()).filter((host) => wants.egress?.includes(host))
  if (egress.length) out.egress = [...new Set(egress)].sort()
  return out
}

/** Grants as one canonical string: equal grants, equal strings (the loader's id hashes it). */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',') + '}'
  return JSON.stringify(value)
}

/** A version's code, as the owner installs it: a module set, by content. */
export type AppCode = {
  mainModule: string
  modules: Record<string, string | { js?: string; cjs?: string; text?: string; json?: unknown }>
  className: string
  /** Its UI (design/workbus.md §7.3): one HTML document, scripts and styles inline, drawn at /apps/<name> in a sandboxed frame. */
  ui?: string
  /** The methods of its class the UI may call, and seats granted app:<name> (§7.5): its API, named by the version. */
  methods?: string[]
  /** Each method's type, as the builder writes it in app.json ("(by?: number) => Promise<number>"): what a seat's model is told. */
  types?: Record<string, string>
  /** Whether each call's last argument is { caller: { actor, kind } }: who's calling, for an app that records who did what. */
  context?: boolean
}
export const MAX_CODE_BYTES = 1_000_000
export const MAX_UI_BYTES = 500_000
/** A callable method's name: a plain identifier. */
const METHOD = /^[a-z][A-Za-z0-9_]{0,63}$/
/** Never callable from a UI: seed (a preview's sample data, never the live app's), the Durable Object's handlers, and what every object has. */
export const RESERVED_METHODS = new Set(['seed', 'fetch', 'alarm', 'webSocketMessage', 'webSocketClose', 'webSocketError', 'constructor', 'then', 'toString', 'toJSON', 'valueOf', 'dup', 'ctx', 'env', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString'])

/** Whether a version's API includes a method: named in its methods, and not reserved. */
export const callable = (code: Pick<AppCode, 'methods'>, method: unknown): method is string => typeof method === 'string' && METHOD.test(method) && !RESERVED_METHODS.has(method) && (code.methods ?? []).includes(method)

/** Why code can't be installed, or null. */
export function codeProblem(code: AppCode): string | null {
  if (!code || typeof code !== 'object') return 'code is { mainModule, modules, className? }'
  if (typeof code.mainModule !== 'string' || !code.modules || typeof code.modules !== 'object') return 'code is { mainModule, modules, className? }'
  if (!(code.mainModule in code.modules)) return 'mainModule ' + code.mainModule + " isn't one of the modules"
  if (!CLASS.test(code.className)) return code.className + " isn't a class name"
  for (const [path, module] of Object.entries(code.modules)) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(path) || path.includes('..')) return path + " isn't a module path"
    if (typeof module === 'string') {
      if (!/\.(js|mjs)$/.test(path)) return path + ': a module given as a string is JavaScript, named .js'
    } else if (!module || typeof module !== 'object' || Object.keys(module).length !== 1 || !['js', 'cjs', 'text', 'json'].includes(Object.keys(module)[0]!)) return path + ' is a string, or one of { js }, { cjs }, { text }, { json }'
  }
  if (code.ui !== undefined && (typeof code.ui !== 'string' || !code.ui.trim())) return 'ui is one HTML document, as a string'
  if (code.ui !== undefined && new TextEncoder().encode(code.ui).length > MAX_UI_BYTES) return 'the ui is over ' + MAX_UI_BYTES + ' bytes'
  if (code.methods !== undefined) {
    if (!Array.isArray(code.methods) || code.methods.length > 64) return 'methods is a list of at most 64 method names'
    for (const method of code.methods) {
      if (typeof method !== 'string' || !METHOD.test(method)) return String(method) + " isn't a method name: a lowercase letter, then letters, digits, and _"
      if (RESERVED_METHODS.has(method)) return method + " can't be called from a UI: it's the Durable Object's own"
    }
    if (new Set(code.methods).size !== code.methods.length) return 'methods names one twice'
  }
  if (code.types !== undefined) {
    if (!code.types || typeof code.types !== 'object' || Array.isArray(code.types)) return 'types is { method: "(…) => Promise<…>" }'
    for (const [method, type] of Object.entries(code.types)) {
      if (!(code.methods ?? []).includes(method)) return 'types names ' + method + ", which isn't one of its methods"
      if (typeof type !== 'string' || type.length > 300 || /[\n\r]/.test(type)) return 'the type of ' + method + ' is one line, at most 300 characters'
    }
  }
  if (code.context !== undefined && typeof code.context !== 'boolean') return 'context is true or false'
  if (new TextEncoder().encode(canonical(code)).length > MAX_CODE_BYTES) return 'the code is over ' + MAX_CODE_BYTES + ' bytes'
  return null
}

/** An app's spec doc, as a docs view gives it: its name and its manifest block, or why there's none. */
export function manifestOf(doc: { blocks?: { schema: string; version: number; data: unknown }[] }): { manifest: Manifest | null; why?: string } {
  const blocks = (doc.blocks ?? []).filter((block) => block.schema === 'app')
  if (blocks.length === 0) return { manifest: null, why: 'it has no json#app@2 (or @1) block, the manifest' }
  if (blocks.length > 1) return { manifest: null, why: 'it has ' + blocks.length + ' json#app blocks: an app has one manifest' }
  if (blocks[0]!.version !== 1 && blocks[0]!.version !== 2) return { manifest: null, why: 'its manifest is json#app@' + blocks[0]!.version + ', and the app reads @1 and @2' }
  return { manifest: blocks[0]!.data as Manifest }
}

/** What the AppHost keeps of a manifest that applies. */
export type AppManifestState = { title: string; className: string; wants: Grants; revision: number; doc: string }
export type AppDoc = { id: string; slug: string; title: string; revision: number; blocks: { schema: string; version: number; data: unknown }[] }
export type AppCheck = { name: string; doc: string; revision: number; manifest: AppManifestState | null; why: string | null }

/** One spec doc, checked: its manifest state for the AppHost, or why it can't apply. */
export function checkApp(doc: AppDoc, holds: Record<string, Permission[]>): AppCheck {
  const base = { name: doc.slug, doc: doc.id, revision: doc.revision }
  const { manifest, why } = manifestOf(doc)
  if (!manifest) return { ...base, manifest: null, why: why! }
  const problem = manifestProblem(doc.slug, manifest, holds)
  if (problem) return { ...base, manifest: null, why: problem }
  return { ...base, why: null, manifest: { title: manifest.name ?? doc.title ?? doc.slug, className: manifest.class ?? 'App', wants: wantsOf(manifest), revision: doc.revision, doc: doc.id } }
}
