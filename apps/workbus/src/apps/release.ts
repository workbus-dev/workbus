// Versions, previews, and releases (design/workbus.md §7.4, §14), as pure functions. A version the
// builder (or the owner) installs is a candidate: it gets a number (v1, v2, …) and can be previewed
// in a fresh Facet of its own that the app seeds itself (its seed() method), never on live data. Only
// an applied release card moves head. Kept apart from the Durable Object so scripts/release-check.ts
// runs it in node.
import { expand, type Permission } from '../org/rules.ts'
import type { Grants } from './manifest.ts'

export const versionLabel = (n: number | null | undefined) => (n ? 'v' + n : 'a version')

/** Where the principal sees a version's preview. */
export const previewPath = (app: string, n: number | null | undefined) => '/apps/' + app + '?preview=' + versionLabel(n)

/** A preview's Facet: one per version, named by it, apart from the app's own ("app"). */
export const previewFacet = (hash: string) => 'preview:' + hash.slice(0, 16)

/**
 * What a preview gets: the board read-only, within the app's grants (it reads what the app may read,
 * so the principal sees it work, and writes nothing that isn't the principal's yet); its AI, as
 * granted and counted against the app's budget (a preview that calls a model costs what the app
 * would); no egress and no schedule (a candidate reaches nothing outside, and leaves nothing behind).
 */
export function previewGrants(gets: Grants): Grants {
  const board: Record<string, Permission[]> = {}
  for (const [pattern, permissions] of Object.entries(gets.board ?? {})) if (expand(permissions).includes('read')) board[pattern] = ['read']
  return { ...(Object.keys(board).length ? { board } : {}), ...(gets.ai ? { ai: gets.ai } : {}) }
}

/** A version reference as a person or the builder writes it: its hash, a prefix of it (12 or more), or its number (3, "3", "v3"). */
export function resolveVersion(ref: unknown, versions: { hash: string; n: number | null }[]): string | null {
  if (typeof ref === 'number' || (typeof ref === 'string' && /^v?\d+$/i.test(ref))) {
    const n = Number(String(ref).replace(/^v/i, ''))
    return versions.find((one) => one.n === n)?.hash ?? null
  }
  if (typeof ref !== 'string' || !/^[0-9a-f]{12,64}$/.test(ref)) return null
  const found = versions.filter((one) => one.hash.startsWith(ref))
  return found.length === 1 ? found[0]!.hash : null
}

/** The release card: its text (the task), its hold's reason, and its client ID (one per version and ask). */
export function releaseCard(app: string, title: string, n: number | null, hash: string, notes: string, ask: number): { text: string; reason: string; id: string } {
  const reason = 'Release ' + versionLabel(n) + ' of ' + title
  const what = notes.trim() ? notes.trim().replace(/\s+/g, ' ').slice(0, 600) : 'no notes'
  return {
    reason,
    text: reason + ' (apps/' + app + ', ' + hash.slice(0, 12) + '): ' + what + '\n\nApply, and it goes live: the app restarts on this version, with its data. Decline, and the app stays as it is. Its preview: [' + previewPath(app, n) + '](' + previewPath(app, n) + ').',
    id: 'release-' + app + '-' + hash.slice(0, 16) + '-' + ask,
  }
}

/** An answered release card's result: who answered (in words, never an ID) and what it did. */
export function releaseNote(app: string, n: number | null, approved: boolean, who: string): string {
  return approved ? 'Applied by ' + who + ': ' + versionLabel(n) + ' of ' + app + ' is live.' : 'Declined by ' + who + ': ' + versionLabel(n) + ' of ' + app + " isn't released, and the app stays as it is."
}

/** Why a release can't be asked for, or null. */
export function releaseProblem(hash: string | null, head: string | null): string | null {
  if (!hash) return 'no such version: name it by its number (v3) or its hash'
  if (hash === head) return 'that version is already live'
  return null
}
