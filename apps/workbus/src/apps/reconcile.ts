// The apps' reconciler (design/workbus.md §7.1): each app's spec doc apps/<name> carries its
// manifest (json#app@1), which the board has checked for shape. This checks what the shape can't
// (its name, its wants within what the app Worker holds, its hosts) and hands a manifest that
// applies to the app's AppHost. A revision that can't apply gets one reply in the doc's thread
// saying why, and the app keeps what it had, as a seat doc does (org/reconcile.ts). It runs as the
// app (worker:workbus-app) on apps/'s doc events (its wake, APPS_WAKE) and before an owner's call.
import type { Board } from '../bus.ts'
import { codeOf } from '../bus.ts'
import { holdings } from '../org/reconcile.ts'
import { checkApp, type AppCheck, type AppDoc, type AppManifestState } from './manifest.ts'
export { appOfChannel, cardAnswerOf } from './powerbox.ts'

export const APPS_WAKE = 'apps'
export const APPS_CHANNEL = 'apps'

export type AppHostStub = {
  setManifest(name: string, manifest: AppManifestState): Promise<{ applied: boolean }>
  answer(name: string, task: string, decision: 'approved' | 'declined', by: string): Promise<{ answered: boolean }>
  syncCards(name: string): Promise<{ answered: string[] }>
}

const viewOf = (message: any): AppDoc => {
  const path: string = message.doc.path
  return { id: String(message.id), slug: path.slice(path.lastIndexOf('/') + 1), title: message.doc.title, revision: Number(message.revision), blocks: message.blocks ?? [] }
}

/** Every spec doc in apps/ (one level: apps/<name>). */
export async function readApps(app: Board): Promise<AppDoc[]> {
  const out: AppDoc[] = []
  let before: string | undefined
  for (let page = 0; page < 20; page++) {
    const answer = await app.threads({ channel: APPS_CHANNEL, limit: 200, ...(before ? { before } : {}) })
    for (const { message } of answer.threads as { message: any }[]) if (message.doc && !message.deleted && message.doc.path.split('/').length === 2) out.push(viewOf(message))
    if (!answer.older) break
    before = answer.older
  }
  return out
}

/** One app's spec doc, or null when there's none. */
export async function readApp(app: Board, name: string): Promise<AppDoc | null> {
  try {
    const { doc } = await app.docs.at(APPS_CHANNEL + '/' + name)
    const thread = await app.message(String(doc.id), { limit: 1 })
    return viewOf(thread.message)
  } catch (error) {
    if (codeOf(error) === 'doc_not_found') return null
    throw error
  }
}

/**
 * A pass over apps/ (or one app). changed names the doc an event was for: a problem with it is
 * answered in its thread, once per revision.
 */
export async function reconcileApps(app: Board, hostOf: (name: string) => AppHostStub, opts: { changed?: string; only?: string } = {}): Promise<{ checked: AppCheck[]; replies: string[] }> {
  const holds = await holdings(app)
  const docs = opts.only ? [await readApp(app, opts.only)].filter((doc): doc is AppDoc => doc !== null) : await readApps(app)
  const checked = docs.map((doc) => checkApp(doc, holds))
  const replies: string[] = []
  for (const check of checked) {
    if (check.manifest) {
      await hostOf(check.name).setManifest(check.name, check.manifest)
      // Answers its wake may have missed (a redeploy, a failed delivery): read back from the cards.
      if (opts.only) await hostOf(check.name).syncCards(check.name)
      continue
    }
    console.warn('apps: apps/' + check.name + ' (revision ' + check.revision + '): ' + check.why)
    if (check.doc !== opts.changed) continue
    await app.reply(check.doc, { text: 'This revision of apps/' + check.name + " can't apply: " + check.why + '. Until it can, the app keeps what it had.', id: 'apps-' + check.doc + '-' + check.revision })
    replies.push('apps/' + check.name)
  }
  return { checked, replies }
}
