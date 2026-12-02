// How the app Worker serves an app's routes (design/workbus.md §7.1, §7.3): what the app's answers
// may carry on the shell's origin, and which writes it takes. Pure, so scripts/app-check.ts runs it.
/** Response headers an app may not send: it answers on the shell's origin, so it may set no cookie, clear no site data, and scope no service worker. */
export const STRIPPED_FROM_APP = ['set-cookie', 'set-cookie2', 'clear-site-data', 'service-worker-allowed']

/**
 * Every answer from /apps/<name>/api/* (the app's, its errors, the AppHost's 404s and 500s) is
 * held to the app's own sandbox: it's served on workbus.dev, so a page it returned would run as the
 * owner. A CSP sandbox gives it an opaque origin with no script; nosniff and CORP keep it from being
 * read as anything else or embedded elsewhere. The app's UI comes later, in an opaque iframe (§7.3).
 */
export function confine(response: Response): Response {
  if (response.status === 101) return response
  const headers = new Headers(response.headers)
  for (const name of STRIPPED_FROM_APP) headers.delete(name)
  headers.set('content-security-policy', "sandbox; default-src 'none'")
  headers.set('x-content-type-options', 'nosniff')
  headers.set('cross-origin-resource-policy', 'same-origin')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/**
 * A write to an app or the apps' API from another site is refused: the owner check reads the
 * Access cookie, which a cross-site form would carry. Sec-Fetch-Site decides when a browser sends
 * it; otherwise Origin, when present, must be the request's own. Scripts and curl send neither.
 */
export function crossSite(request: Request): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return false
  const site = request.headers.get('sec-fetch-site')
  if (site !== null) return site !== 'same-origin'
  const origin = request.headers.get('origin')
  return origin !== null && origin !== new URL(request.url).origin
}
export const CROSS_SITE = { error: 'a write from another site is refused' }
