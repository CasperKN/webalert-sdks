import {
  type Answer, type Breadcrumb, type CaptureOptions, Client, type Event, type Level, type Options, readAddress, type User,
} from '../../core/client'
import { parseStack, type Raised } from '../../core/stack'

export type { Breadcrumb, CaptureOptions, Event, Level, Options, User }

declare const VERSION: string

let client: Client | null = null
let installed = false
let url = ''
// The page's own, whatever is wrapped around them later
let send: typeof fetch
const say = typeof console === 'undefined' ? () => {} : console.warn.bind(console)

// Browsers send at most 64 KB for a page that is already gone
const LAST_MAX = 60_000

function quiet(work: () => void): void {
  try {
    work()
  } catch {
    // Never the page's problem
  }
}

/**
 * Start sending errors. Call it once, before your app starts. Webalert shows the address when you add your app; when it
 * is empty nothing is sent, so leave it out on your own machine.
 */
export function init(address: string | null | undefined, options: Options = {}): void {
  if (typeof window === 'undefined') return
  if (client) client.close()
  client = null
  if (!address) return
  try {
    const [to, key] = readAddress(address)
    // The key in the address and a plain body: no question to Webalert before every request (CORS preflight)
    url = `${to}?key=${key}`
    send = send || (window.fetch && window.fetch.bind(window))
    const made: Client = new Client({
      name: 'javascript', sdk: `webalert-browser ${VERSION}`, named: false, queueMax: 100, frames: addMaps, post, say,
      scope: () => made.process,
      later: (ms, then) => {
        const timer = setTimeout(then, ms)
        return () => clearTimeout(timer)
      },
    }, options)
    made.process.action = () => location.pathname
    made.process.request = () => ({
      url: location.href, headers: { 'User-Agent': navigator.userAgent, ...(document.referrer && { Referer: document.referrer }) },
    })
    client = made
    if (!installed) {
      installed = true
      for (const step of [uncaught, leaving, clicks, moves, calls, consoles]) quiet(step)
    }
  } catch (error) {
    say(`webalert: errors are not sent, the address is wrong: ${(error as Error).message}`)
  }
}

/**
 * Send an error you caught, or a text. Returns the event's id, or undefined when nothing was sent by itself: there is
 * no address, it was sent just before, or it repeats one and is counted with it.
 */
export function capture(error: unknown, options?: CaptureOptions): string | undefined {
  return client ? client.capture(error, options) : undefined
}

/**
 * Who is signed in: an id, or { id, email, name }. null forgets it. Webalert keeps a hash of it, to count how many
 * people an error reached.
 */
export function setUser(user: User | string | number | null): void {
  quiet(() => client && client.setUser(user))
}

/** A short value shown with every error from now on. */
export function setTag(name: string, value: unknown): void {
  quiet(() => client && client.setTag(name, value))
}

/** What the app just did. The last 100 are sent with an error. */
export function addBreadcrumb(message: string, more?: Partial<Breadcrumb>): void {
  quiet(() => client && client.addBreadcrumb(message, more))
}

/** Wait until what is queued is sent, at most `timeout` ms. */
export async function flush(timeout?: number): Promise<boolean> {
  return client ? client.flush(timeout) : true
}

// --- Source maps ---

// What each built file said when it ran, as @webalert/sourcemaps made it: the stack of an error in it, and its id
const ids = new Map<string, string>()
let read = 0

function addMaps(errors: Raised[]): void {
  quiet(() => {
    const said: Record<string, string> = (globalThis as any).__webalertMaps || {}
    const stacks = Object.keys(said)
    for (const stack of stacks.slice(read)) {
      const at = parseStack(stack).pop()
      if (at) ids.set(at.file, said[stack])
    }
    read = stacks.length
    if (ids.size) for (const { frames } of errors) for (const f of frames) f.debug_id = ids.get(f.file)
  })
}

// --- Sending ---

async function post(body: string): Promise<Answer> {
  const answer = await send(url, { method: 'POST', body, credentials: 'omit', mode: 'cors', referrerPolicy: 'strict-origin' })
  if (answer.ok) return { status: answer.status }
  const said = await answer.json().then((x) => String(x.error).slice(0, 300), () => undefined)
  return { status: answer.status, retryAfter: Number(answer.headers.get('Retry-After')) || undefined, said }
}

function leaving(): void {
  const last = () => quiet(() => {
    if (!client) return
    const bodies = client.leftovers(LAST_MAX)
    // Sent twice is counted once
    if (client.inFlight && client.inFlight.length <= LAST_MAX) bodies.unshift(client.inFlight)
    for (const body of bodies) {
      if ('keepalive' in Request.prototype) {
        send(url, { method: 'POST', body, credentials: 'omit', keepalive: true }).catch(() => {})
      } else navigator.sendBeacon(url, body)
    }
  })
  addEventListener('pagehide', last)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') last()
  })
}

// --- Where errors are found without the app doing anything ---

function uncaught(): void {
  addEventListener('error', (e: ErrorEvent) => {
    if (!client || !(e instanceof ErrorEvent)) return
    // Some have no error with them, only what it said and where
    const m = /^(?:Uncaught )?(?:(\w*Error): )?([^]*)$/.exec(e.message) || []
    client.capture(e.error ?? { name: m[1] || 'Error', message: m[2] || e.message,
      stack: e.filename ? `@${e.filename}:${e.lineno}:${e.colno}` : '' }, { handled: false })
  })
  addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
    if (client) client.capture(e.reason, { handled: false })
  })
}

// --- What happened just before ---

/** button#pay.primary: what was clicked, never what it says or holds. */
function named(element: Element): string {
  const classes = typeof element.className === 'string' ? element.className.trim().split(/\s+/).slice(0, 3) : []
  return element.tagName.toLowerCase() + (element.id ? `#${element.id}` : '') + classes.filter(Boolean).map((c) => `.${c}`).join('')
}

function clicks(): void {
  document.addEventListener('click', (e) => quiet(() => {
    const target = e.target as Element
    const on = target.closest?.('button,a,input,select,label,[role=button]') || target
    if (on.tagName) addBreadcrumb(named(on), { kind: 'click' })
  }), { capture: true, passive: true })
}

function path(to: unknown): string {
  const at = new URL(String(to), location.href)
  return (at.origin === location.origin ? '' : at.origin) + at.pathname
}

function moves(): void {
  const moved = (to: unknown) => quiet(() => {
    const p = path(to)
    if (p !== location.pathname) addBreadcrumb(p, { kind: 'navigation' })
  })
  for (const name of ['pushState', 'replaceState'] as const) {
    const before = history[name]
    history[name] = function (this: History, ...args) {
      if (args[2]) moved(args[2])
      return before.apply(this, args)
    }
  }
  addEventListener('popstate', () => addBreadcrumb(location.pathname, { kind: 'navigation' }))
}

function called(method: string, to: unknown, status: number): void {
  quiet(() => {
    if (!String(to).startsWith(url.split('?')[0])) {
      addBreadcrumb(`${method.toUpperCase()} ${path(to)} ${status || 'failed'}`, { kind: 'http', level: status && status < 400 ? 'info' : 'warning' })
    }
  })
}

function calls(): void {
  const before = window.fetch
  if (before) {
    window.fetch = function (this: unknown, input: RequestInfo | URL, options?: RequestInit) {
      const made = before.call(this as Window, input, options)
      quiet(() => {
        const asked = input instanceof Request ? input : null
        const method = options?.method || asked?.method || 'GET'
        const to = asked ? asked.url : input
        // Looks on from the side: the promise the app gets is the browser's own
        made.then((r) => called(method, to, r.status), () => called(method, to, 0))
      })
      return made
    }
  }
  const { open, send: sendXhr } = XMLHttpRequest.prototype
  const asked = new WeakMap<XMLHttpRequest, [string, unknown]>()
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, to: string | URL, ...rest: any[]) {
    asked.set(this, [method, to])
    return (open as any).call(this, method, to, ...rest)
  }
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body) {
    quiet(() => this.addEventListener('loadend', () => {
      const [method, to] = asked.get(this) || ['GET', '']
      called(method, to, this.status)
    }, { once: true }))
    return sendXhr.call(this, body)
  }
}

function consoles(): void {
  for (const name of ['warn', 'error'] as const) {
    const before = console[name]
    console[name] = function (this: unknown, ...args: unknown[]) {
      quiet(() => addBreadcrumb(args.slice(0, 5).map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '),
        { kind: 'console', level: name === 'error' ? 'error' : 'warning' }))
      return before.apply(this, args)
    }
  }
}
