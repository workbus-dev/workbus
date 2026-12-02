// The bus: Workbus's framework serving the org's board, bus (https://workbus.dev/b/bus), and the
// Workbus entrypoint the app binds. A seat's DM (dm/<seat>) is readable only by the owners and
// worker:workbus-app+<seat>. Who signing in through Access is the owner comes from the
// ACCESS_OWNERS secret (an Access sub), never from code. The "wake" sink is the app's Wake
// entrypoint: only the app sets wakes on it, for its seats and its reconciler. bus and evals are
// searchable (GET /search), each from its own SearchIndex, by words and by meaning.
import { defineWorkbus, dms, workersAiMeaning, type VectorStore } from 'workbus'
import type { GatewayEnv } from 'workbus/gateway/gateway.ts'

type BusEnv = GatewayEnv & { AI?: { run(model: string, input: unknown): Promise<unknown> }; VECTORS?: VectorStore }

export const { Ledger, Relay, Mailbox, Inbox, SearchIndex, Workbus, BoardSession, gateway } = defineWorkbus((env: BusEnv) => ({
  private: dms('worker:workbus-app'),
  // Search (GET /search): the org's board and the evals' scratch board, each with its SearchIndex.
  search: ['bus', 'evals'],
  // By meaning too: Workers AI embeds (EmbeddingGemma), Vectorize keeps the vectors, a namespace per board
  // (workbus-search live; workbus-search-dev from wrangler.dev.jsonc, so a dev board named bus never writes live's).
  ...(env.AI && env.VECTORS ? { meaning: workersAiMeaning(env.AI, env.VECTORS) } : {}),
  sinks: { wake: { binding: 'WAKE', method: 'wake', principals: ['worker:workbus-app'] } },
}))

export default {
  fetch: (request: Request, env: GatewayEnv) => gateway(request, env),
} satisfies ExportedHandler<GatewayEnv>
