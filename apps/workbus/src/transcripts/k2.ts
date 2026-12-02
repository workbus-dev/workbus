// K2 (design/workbus.md §8.1) as transcripts use it: a producer (the stream's Workers binding, or in
// vite dev the Transcripts object's stand-in, since K2 has no local emulation: its binding always
// reaches the real stream) and a consumer (a subscription read over HTTP with a K2 Consume token, or
// the stand-in). Reading a subscription is the only way to read a stream: there's no read by key, so
// the Transcripts object fills a store from it, and transcripts are read from there.

/** One record as K2 takes it. */
export type K2Record = { content: Uint8Array; headers: Record<string, string> }
/** A produce's answer: K2's binding never throws on a refused batch; it says so. */
export type Produced = { success: true } | { success: false; error: { code: number; message: string; retryable: boolean } }
export type Producer = { send(records: K2Record[]): Promise<Produced> }

/** One leased batch: its id (null when there's nothing), and its records' content as standard base64. */
export type Batch = { batch: string | null; records: { content: string; headers?: Record<string, string>; timestamp_ms: number }[] }
export type Consumer = { consume(max: number): Promise<Batch>; ack(batch: string): Promise<void> }

/** A subscription read over HTTP (K2's consume API), as one worker: the lease is held by WORKER until acked. */
export function httpConsumer(options: { stream: string; subscription: string; token: string; fetch?: typeof fetch }): Consumer {
  const endpoint = 'https://' + options.stream + '.k2.cloudflarestorage.com/subscriptions/' + options.subscription
  const call = async (path: string, body: unknown) => {
    const response = await (options.fetch ?? fetch)(endpoint + path, { method: 'POST', headers: { authorization: 'Bearer ' + options.token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const answer = (await response.json().catch(() => null)) as { success?: boolean; result?: any; errors?: { code: number; message: string }[] } | null
    if (!response.ok || !answer?.success) throw new Error('K2 ' + path + ' answered ' + response.status + ': ' + JSON.stringify(answer?.errors ?? answer))
    return answer.result
  }
  return {
    async consume(max) {
      const result = await call('/consume', { worker_id: WORKER, max_records: max })
      return { batch: result?.batch_id ?? null, records: result?.records ?? [] }
    },
    async ack(batch) {
      await call('/batches/' + batch + '/ack', { worker_id: WORKER })
    },
  }
}

export const WORKER = 'workbus-transcripts'
