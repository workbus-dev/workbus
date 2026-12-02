// An app's UI in the shell (design/workbus.md §7.3), as pure functions: the document its frame is
// given (srcdoc), and what that frame may do. The shell draws it in an <iframe sandbox="allow-scripts">
// with no allow-same-origin, so its origin is opaque ("null"): it reads none of the shell's cookies,
// storage, or DOM. Its own CSP, a <meta> first in its <head>, gives it no network: inline scripts
// and styles, images and media from data: and blob:, nothing else. The one way out is Cap'n Web over
// a MessageChannel the shell hands it (bootstrap()), and the shell forwards each call to the app's
// AppHost. scripts/ui-check.ts runs this in node.

/** The frame's sandbox: scripts, and nothing else. No same-origin (so an opaque origin), no forms, no popups, no top navigation, no downloads, no modals. */
export const FRAME_SANDBOX = 'allow-scripts'

/** The frame's own CSP, in a <meta> before anything else in its document. */
export const FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "manifest-src 'none'",
].join('; ')

/**
 * The CSP header the shell's own pages carry: frame-src 'none'. The shell embeds nothing but app
 * frames, which are srcdoc (no fetch, so frame-src doesn't stop them); what it stops is an app frame
 * navigating itself to a URL (location.href, a meta refresh, a link), which would carry data out
 * where the frame's own CSP can't reach: a frame's navigation is checked against its parent's
 * frame-src. A srcdoc frame inherits this policy too (its policy container is the shell's).
 */
export const SHELL_CSP = "frame-src 'none'"

/** Cap'n Web's browser build as a classic script: its ES exports dropped, the rest kept to its own scope. */
export function libraryBody(source: string): string {
  const body = source.replace(/\/\/# sourceMappingURL=\S*\s*$/, '').replace(/\nexport \{[^}]*\};?\s*$/, '\n')
  if (/\nexport\s|^export\s|\bimport\s*\(|^import\s/m.test(body)) throw new Error("Cap'n Web's build has imports or exports this doesn't strip")
  return body
}

/**
 * What runs first in the frame: Cap'n Web, and window.workbus. The shell posts one message,
 * "workbus:port", with a MessagePort; the session on it is the app's API:
 *   await workbus.call('count', 1)      // or: await workbus.app.count(1)
 * Arguments and answers are data (JSON); the shell refuses anything else. A </script> can't end it
 * early: the library has none, and the rest is written here.
 */
export function bootstrap(library: string): string {
  return (
    '(() => {\n' +
    libraryBody(library) +
    `
let session = null
const ready = new Promise((resolve) => {
  addEventListener('message', function take(event) {
    if (event.source !== parent || event.data !== 'workbus:port' || !event.ports[0]) return
    removeEventListener('message', take)
    session = newMessagePortRpcSession(event.ports[0])
    resolve(true)
  })
})
const call = async (method, ...args) => {
  await ready
  return session.call(String(method), args)
}
const app = new Proxy({}, { get: (_, method) => (typeof method === 'string' && method !== 'then' ? (...args) => call(method, ...args) : undefined) })
Object.defineProperty(window, 'workbus', { value: Object.freeze({ call, app, ready }), enumerable: true })
})()`
  )
}

const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** A base for a plain app to look native: the design system's tokens, and the ground and type on them. */
export const BASE_CSS = 'html{background:var(--bg);color:var(--body);font:13px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;color-scheme:light}[data-theme="dark"]{color-scheme:dark}body{margin:0;padding:16px}button{font:inherit;color:var(--text);background:var(--raised);border:1px solid var(--line-control);border-radius:6px;padding:4px 10px}h1,h2,h3{color:var(--text)}a{color:var(--info)}'

/**
 * The frame's whole document. Its head opens with the CSP meta (a meta CSP applies only to what comes
 * after it), then the tokens and the base, then the bootstrap; the app's own document follows, its
 * doctype dropped. The parser folds the app's <html> and <head> into these, so whatever it says, it
 * comes after the CSP.
 */
export function srcdoc(ui: string, options: { tokens: string; theme: 'light' | 'dark'; library: string }): string {
  const app = ui.replace(/^\s*<!doctype[^>]*>/i, '')
  // The bootstrap is code we write and the library's: no </script> may close it early.
  const boot = bootstrap(options.library)
  if (/<\/script/i.test(boot)) throw new Error('the bootstrap has a </script>')
  return (
    '<!doctype html><html data-theme="' + escapeAttr(options.theme) + '"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' + escapeAttr(FRAME_CSP) + '">' +
    '<style>' + options.tokens.replace(/<\/style/gi, '') + BASE_CSS + '</style>' +
    '<script>' + boot + '</script>' +
    app
  )
}

/** Whether a value is data a call may carry (JSON: null, booleans, finite numbers, strings, arrays, plain objects), within limits. */
export function isData(value: unknown, depth = 0): boolean {
  if (depth > 32) return false
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.length <= 10_000 && value.every((one) => isData(one, depth + 1))
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    return Object.keys(value as object).length <= 10_000 && Object.values(value as object).every((one) => isData(one, depth + 1))
  }
  return false
}

/** The most a call's arguments or answer may weigh, as JSON. */
export const MAX_CALL_BYTES = 1_000_000
