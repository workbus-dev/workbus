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

/**
 * The request headers an app is given: only what serving a request needs. Everything else stays
 * behind, so nothing about the person reaches the app: not their credentials (cookie,
 * authorization, Access's assertion and token), and not what Cloudflare and Access add on the way
 * in (cf-access-authenticated-user-email, cf-connecting-ip, x-real-ip, x-forwarded-for, cf-ipcountry,
 * cf-ray, and the rest). An allowlist, so a header added upstream later stays behind too.
 */
export const FORWARDED_TO_APP = ['accept', 'accept-language', 'cache-control', 'content-type', 'if-match', 'if-modified-since', 'if-none-match', 'if-range', 'if-unmodified-since', 'range']

/** The headers an app's request carries: the allowlist, then the app's own routing (x-workbus-app, x-workbus-base). */
export function toApp(from: Headers, name: string): Headers {
  const headers = new Headers()
  for (const header of FORWARDED_TO_APP) {
    const value = from.get(header)
    if (value !== null) headers.set(header, value)
  }
  headers.set('x-workbus-app', name)
  headers.set('x-workbus-base', '/apps/' + name + '/api')
  return headers
}

/**
 * An AppHost's RPC that failed, as JSON: just after a deploy, a running AppHost can still be the
 * previous code for a few minutes, and a method the new code added "doesn't exist" yet.
 */
export function hostFailed(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error)
  if (/does not implement|is not a function|no such method|not implement the method|RPC receiver/i.test(message))
    return Response.json({ error: "the app's host is still starting on the new version; try again in a minute" }, { status: 503, headers: { 'retry-after': '60' } })
  return Response.json({ error: "the app's host failed: " + message.slice(0, 300) }, { status: 500 })
}

