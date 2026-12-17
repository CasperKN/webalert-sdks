import { AsyncLocalStorage } from 'node:async_hooks'
import * as diagnostics from 'node:diagnostics_channel'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as os from 'node:os'
import { isMainThread, Worker, workerData } from 'node:worker_threads'
import * as zlib from 'node:zlib'
import {
  type Answer, type Breadcrumb, type CaptureOptions, Client, type Event, type Level, type Options as CoreOptions, plain,
  readAddress, Scope, type User,
} from '../../core/client'
import type { Frame, Raised } from '../../core/stack'
import { unbuild } from './maps'

export type { Breadcrumb, CaptureOptions, Event, Level, User }

export interface Options extends CoreOptions {
  /** The host's name, as Webalert's agent reports it. */
  server?: string
}

declare const VERSION: string

const EXIT_WAIT_MS = 2000
const TIMEOUT_MS = 10_000
const COMMIT = ['WEBALERT_COMMIT', 'GIT_COMMIT', 'GIT_SHA', 'COMMIT_SHA', 'SOURCE_COMMIT', 'SOURCE_VERSION', 'GITHUB_SHA',
  'CI_COMMIT_SHA', 'RENDER_GIT_COMMIT', 'RAILWAY_GIT_COMMIT_SHA', 'VERCEL_GIT_COMMIT_SHA', 'HEROKU_SLUG_COMMIT']
const RELEASE = ['WEBALERT_RELEASE', 'HEROKU_RELEASE_VERSION', 'K_REVISION']
const ENVIRONMENT = ['WEBALERT_ENVIRONMENT', 'ENVIRONMENT', 'APP_ENV', 'VERCEL_ENV', 'NODE_ENV']

// One for the process. A bundler can load this file more than once (Next.js does, for instrumentation.ts and for the
// routes), and init() in one copy must count in the others
interface Ours {
  client: Client | null
  target: { url: string; key: string } | null
  installed: boolean
  storage: AsyncLocalStorage<Scope>
  hooked: WeakSet<object>
  left: WeakMap<object, Left>
}
/** The scope an error came out of, and the one around it. */
interface Left {
  scope: Scope
  around?: Scope
}
const all = globalThis as unknown as Record<symbol, Ours | undefined>
const our: Ours = (all[Symbol.for('@webalert/node')] ??= {
  client: null, target: null, installed: false, storage: new AsyncLocalStorage(), hooked: new WeakSet(), left: new WeakMap(),
})
// Made by 1.0.0, when an app has both
our.left ??= new WeakMap()

const say = console.warn.bind(console)

function quiet<T>(work: () => T): T | undefined {
  try {
    return work()
  } catch {
    return undefined
  }
}

function fromEnv(names: string[]): string | undefined {
  return names.map((n) => (process.env[n] || '').trim()).find(Boolean)
}

// --- What an app uses ---

/**
 * Start sending errors. Call it once, as early as you can.
 *
 * Webalert shows the address when you add your app. Without it, WEBALERT_ERRORS is read from the environment, and when
 * that is empty too nothing is sent: leave it out on your own machine.
 */
export function init(address?: string | null, options: Options = {}): void {
  // The thread that sends what is left when the process ends runs what NODE_OPTIONS requires too
  if (!isMainThread && workerData && workerData.webalert) return
  if (our.client) our.client.close()
  our.client = our.target = null
  const given = (address || process.env.WEBALERT_ERRORS || '').trim()
  if (!given) return
  try {
    const [url, key] = readAddress(given)
    our.target = { url, key }
    our.client = new Client({
      name: 'node', runtime: `Node.js ${process.versions.node}`, sdk: `webalert-node ${VERSION}`, named: true,
      queueMax: 100, frames: addCode, post, say, scope: () => our.storage.getStore() || our.client!.process,
      left: (error) => {
        const left = our.left.get(error)
        our.left.delete(error)
        return left && left.scope
      },
      later: (ms, then, hold) => {
        const timer = setTimeout(then, ms)
        if (!hold) timer.unref()
        return () => clearTimeout(timer)
      },
    }, {
      ...options, commit: options.commit || fromEnv(COMMIT), release: options.release || fromEnv(RELEASE),
      environment: options.environment || fromEnv(ENVIRONMENT),
      server: options.server || process.env.WEBALERT_SERVER || os.hostname(),
    })
    install()
  } catch (error) {
    our.client = null
    say(`webalert: errors are not sent, the address is wrong: ${(error as Error).message}`)
  }
}

/**
 * Send an error you caught, or a text. Returns the event's id, or undefined when nothing was sent by itself: there is
 * no address, it was sent just before, or it repeats one and is counted with it.
 */
export function capture(error: unknown, options?: CaptureOptions): string | undefined {
  return our.client ? our.client.capture(error, options) : undefined
}

/**
 * Who the app is working for: an id, or { id, email, name }. For this request; null forgets it. Webalert keeps a hash
 * of it, to count how many people an error reached.
 */
export function setUser(user: User | string | number | null): void {
  quiet(() => our.client && our.client.setUser(user))
}

/** A short value shown with an error. For this request, or outside of one for the whole process. */
export function setTag(name: string, value: unknown): void {
  quiet(() => our.client && our.client.setTag(name, value))
}

/** What the app just did. The last 100 of this request are sent with an error. */
export function addBreadcrumb(message: string, more?: Partial<Breadcrumb>): void {
  quiet(() => our.client && our.client.addBreadcrumb(message, more))
}

/** A piece of work of its own, for what is not a request: await webalert.scope('import-prices', async () => { ... }) */
export function scope<T>(action: string, work: () => T): T {
  const around = our.storage.getStore()
  const mine = new Scope(around)
  mine.action = action
  if (!our.client) return our.storage.run(mine, work)
  let result: T
  try {
    result = our.storage.run(mine, work)
  } catch (error) {
    // Node prints the line an uncaught error was last thrown from, which would be this one and not the app's. It leaves
    // that out when the line has these words. The trace below it is the app's own either way
    throw leaving(error, mine, around, 'node-do-not-add-exception-line')
  }
  // Only a plain promise: one that can do more, or that starts when it is asked, must stay what it is
  if (!(result instanceof Promise) || Object.getPrototypeOf(result) !== Promise.prototype || Object.getOwnPropertyNames(result).length) return result
  return result.then(undefined, (error) => Promise.reject(leaving(error, mine, around))) as T
}

/** An error that leaves a scope is most often caught outside it, and is still about what the scope was. */
function leaving(error: unknown, scope: Scope, around?: Scope, _?: string): unknown {
  quiet(() => {
    if (!error || typeof error !== 'object') return
    const left = our.left.get(error)
    // Out of one scope into the one around it: the inner one says more
    if (left && left.around === scope) left.around = around
    else our.left.set(error, { scope, around })
  })
  return error
}

/**
 * Wait until what is queued is sent, at most `timeout` ms. Only needed where the process is frozen without ending, such
 * as at the end of an AWS Lambda call.
 */
export async function flush(timeout = EXIT_WAIT_MS): Promise<boolean> {
  return our.client ? our.client.flush(timeout) : true
}

/** For the test command. @internal */
export const _answer = (): number => (our.client ? our.client.lastAnswer : 0)

// --- Sending ---

function request(body: string): [typeof http, http.RequestOptions, Buffer] {
  const { protocol, hostname, port, pathname } = new URL(our.target!.url)
  const data = zlib.gzipSync(body, { level: 5 })
  return [protocol === 'http:' ? http : (https as any), {
    protocol, hostname: hostname.replace(/^\[|\]$/g, ''), port, path: pathname, method: 'POST', timeout: TIMEOUT_MS, headers: {
      authorization: `Bearer ${our.target!.key}`, 'content-type': 'application/json', 'content-encoding': 'gzip',
      'content-length': data.length, 'user-agent': `webalert-node/${VERSION}`,
    },
  }, data]
}

function post(body: string): Promise<Answer> {
  // Out of the request that had the error: its breadcrumbs are not about this
  return our.storage.exit(() => new Promise((done) => {
    const [module, options, data] = request(body)
    const req = module.request(options, (res) => {
      let said = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        if (said.length < 10_000) said += chunk
      })
      const finish = () => done({
        status: res.statusCode || 0, retryAfter: Number(res.headers['retry-after']) || undefined,
        said: quiet(() => String(JSON.parse(said).error || '').slice(0, 300)),
      })
      res.on('end', finish)
      res.on('close', finish)
    })
    req.on('socket', (socket) => socket.unref())
    req.on('timeout', () => req.destroy())
    req.on('error', () => done({ status: 0 }))
    req.end(data)
  }))
}

// Run by a thread while this one waits: when a process ends, nothing asynchronous is run any more
const SEND_LAST = `
const { workerData: { requests, done } } = require('node:worker_threads')
let left = requests.length
const one = () => { if (--left <= 0) { Atomics.store(done, 0, 1); Atomics.notify(done, 0) } }
for (const [secure, options, data] of requests) {
  const req = require(secure ? 'node:https' : 'node:http').request(options, (res) => { res.resume(); res.on('close', one) })
  req.on('error', one)
  req.end(data)
}`

function sendLast(): void {
  if (!our.client) return
  const bodies = our.client.leftovers()
  // Sent twice is counted once
  if (our.client.inFlight) bodies.unshift(our.client.inFlight)
  if (!bodies.length) return
  const done = new Int32Array(new SharedArrayBuffer(4))
  const requests = bodies.map((body) => {
    const [, options, data] = request(body)
    return [options.protocol === 'https:', options, data]
  })
  const worker = new Worker(SEND_LAST, { eval: true, execArgv: [], workerData: { webalert: true, requests, done } })
  worker.on('error', () => {})
  worker.unref()
  Atomics.wait(done, 0, 0, EXIT_WAIT_MS)
}

// --- The lines of code around a frame ---

const FILES_MAX = 50
const FILE_BYTES_MAX = 2 * 1024 * 1024
const LINES = 5
const files = new Map<string, string[] | null>()

function linesOf(file: string): string[] | null {
  let lines = files.get(file)
  if (lines === undefined) {
    lines = quiet(() => (fs.statSync(file).size > FILE_BYTES_MAX ? null : fs.readFileSync(file, 'utf8').split('\n'))) || null
    if (files.size >= FILES_MAX) files.delete(files.keys().next().value!)
    files.set(file, lines)
  }
  return lines
}

const isOurs = (f: Frame) => /^(?:\/|[a-z]:[\\/])/i.test(f.file) && !/[\\/]node_modules[\\/]/.test(f.file)

function addCode(errors: Raised[]): void {
  const done = quiet(() => unbuild(errors, isOurs, linesOf))
  for (const { frames } of errors) {
    for (const f of frames) {
      if (!f.line || !isOurs(f) || done?.has(f)) continue
      const lines = linesOf(f.file)
      if (!lines || f.line > lines.length) continue
      const cut = (from: number, to: number) => lines.slice(Math.max(from, 0), to).map((l) => l.slice(0, 400))
      f.code = lines[f.line - 1].trimEnd().slice(0, 400)
      f.before = cut(f.line - 1 - LINES, f.line - 1)
      f.after = cut(f.line, f.line + LINES)
    }
  }
}

// --- Where errors are found without the app doing anything ---

function install(): void {
  if (our.installed) return
  our.installed = true
  for (const step of [uncaught, requests, outgoing, consoles, fastifyStarts]) quiet(step)
}

function uncaught(): void {
  // Only looks: the process ends, or the app's own handler runs, exactly as without it
  process.on('uncaughtExceptionMonitor', (error) => {
    capture1(error, { handled: false, level: 'fatal' })
  })
  // A rejection nobody handles comes by the above, unless the app listens for those itself. Listening here without it
  // would keep a process alive that Node ends
  const rejected = (reason: unknown) => {
    capture1(reason, { handled: false })
  }
  let listening = false
  const look = () => {
    const others = process.listeners('unhandledRejection').filter((l) => l !== rejected).length > 0
    if (others === listening) return
    listening = others
    if (others) process.on('unhandledRejection', rejected)
    else process.removeListener('unhandledRejection', rejected)
  }
  look()
  for (const change of ['newListener', 'removeListener'] as const) {
    process.on(change as any, (name: string, listener: unknown) => {
      if (name === 'unhandledRejection' && listener !== rejected) process.nextTick(look)
    })
  }
  process.on('exit', () => quiet(sendLast))
}

function capture1(error: unknown, found: Parameters<Client['capture']>[1]): string | undefined {
  return our.client ? our.client.capture(error, found) : undefined
}

function describe(req: http.IncomingMessage): Record<string, unknown> {
  const [path, query] = String((req as any).originalUrl || req.url || '/').split(/\?(.*)/s)
  const secure = (req.socket as any)?.encrypted
  return {
    method: req.method, url: `${secure ? 'https' : 'http'}://${req.headers.host || ''}${path}`, query, headers: { ...req.headers },
  }
}

/** Every request gets a scope of its own, whatever framework answers it. */
function requests(): void {
  for (const { prototype } of [http.Server, https.Server] as any[]) {
    const emit = prototype.emit
    prototype.emit = function (this: http.Server, name: string, req: any, ...rest: unknown[]) {
      if (name !== 'request' || !our.client || our.storage.getStore()?.request) return emit.call(this, name, req, ...rest)
      for (const listener of this.listeners('request')) quiet(() => express(listener))
      const mine = new Scope()
      mine.request = () => describe(req)
      mine.action = () => `${req.method} ${route(req)}`
      return our.storage.run(mine, () => emit.call(this, name, req, ...rest))
    }
  }
}

function route(req: any): string {
  const asked = String(req.originalUrl || req.url || '/').split('?')[0]
  const path = req.route && req.route.path
  if (typeof path !== 'string') return asked
  if (req.baseUrl) return `${req.baseUrl}${path}`
  // Express forgets where a router was mounted once an error leaves it: what was asked for before the route's own part
  const parts = asked.split('/').filter(Boolean)
  const mounted = /[*{(?]/.test(path) ? 0 : parts.length - path.split('/').filter(Boolean).length
  return `${parts.slice(0, Math.max(mounted, 0)).map((p) => `/${p}`).join('')}${path}`
}

function outgoing(): void {
  const crumb = (method: string, url: string) => {
    if (our.client && our.target && !our.target.url.startsWith(url.split('/', 3).join('/'))) {
      our.client.addBreadcrumb(`${method} ${url.split('?')[0]}`, { kind: 'http' })
    }
  }
  diagnostics.subscribe('http.client.request.start', ({ request: r }: any) => {
    quiet(() => crumb(r.method, `${r.protocol}//${r.getHeader('host') || r.host}${r.path}`))
  })
  diagnostics.subscribe('undici:request:create', ({ request: r }: any) => {
    quiet(() => crumb(r.method, `${r.origin}${r.path}`))
  })
}

function consoles(): void {
  for (const name of ['log', 'info', 'warn', 'error'] as const) {
    const before = console[name]
    console[name] = function (this: unknown, ...args: unknown[]) {
      quiet(() => our.client && our.client.addBreadcrumb(args.slice(0, 5).map((a) => {
        const said = plain(a)
        return typeof said === 'string' ? said : JSON.stringify(said)
      }).join(' '), { kind: 'console', level: name === 'error' ? 'error' : name === 'warn' ? 'warning' : 'info' }))
      return before.apply(this, args)
    }
  }
}

// --- Frameworks ---

/** A 4xx an app raises on purpose is an answer, not an error. */
function isAnswer(error: any): boolean {
  const status = error && (error.status ?? error.statusCode)
  return typeof status === 'number' && status >= 300 && status < 500
}

/**
 * Express is found by itself when the app is what listens: app.listen() or http.createServer(app). Call this for one
 * that is not, after its routes: webalert.express(app)
 */
export function express(app: any): void {
  if (!app || our.hooked.has(app) || typeof app.handle !== 'function' || typeof app.set !== 'function') return
  // Express 4 throws when its app.router is read
  const router = app._router || (typeof app.lazyrouter === 'function' ? null : app.router)
  if (!router || !Array.isArray(router.stack)) return
  our.hooked.add(app)
  app.use((error: any, req: any, _res: unknown, next: (error: unknown) => void) => {
    if (!isAnswer(error)) capture1(error, { handled: false, action: `${req.method} ${route(req)}` })
    next(error)
  })
  // Before the app's own error handlers too: most answer, and nothing after them runs
  const ours = router.stack[router.stack.length - 1]
  for (let i = router.stack.length - 2; i >= 0; i--) {
    const handles = router.stack[i].handle?.length === 4
    const before = i > 0 && router.stack[i - 1].handle?.length === 4
    if (handles && !before) router.stack.splice(i, 0, ours)
  }
}

function fastifyStarts(): void {
  diagnostics.subscribe('fastify.initialization', ({ fastify: app }: any) => {
    quiet(() => fastify(app))
  })
}

/** Fastify is found by itself when it is made after init(). Call this for one that was made before: webalert.fastify(app) */
export function fastify(app: any): void {
  if (!app || our.hooked.has(app) || typeof app.addHook !== 'function') return
  our.hooked.add(app)
  const found = (error: unknown, req: any) => {
    if (isAnswer(error)) return
    const path = req.routeOptions?.url ?? req.routerPath ?? String(req.url).split('?')[0]
    capture1(error, { handled: false, action: `${req.method} ${path}` })
  }
  app.addHook('onError', (req: any, _reply: unknown, error: unknown, done: () => void) => {
    found(error, req)
    done()
  })
  // The app's own error handler answers, and then onError is not called
  const set = app.setErrorHandler
  app.setErrorHandler = function (this: any, handler: Function, ...rest: unknown[]) {
    if (typeof handler !== 'function') return set.call(this, handler, ...rest)
    return set.call(this, function (this: unknown, error: unknown, req: any, reply: unknown) {
      found(error, req)
      return handler.call(this, error, req, reply)
    }, ...rest)
  }
}

/** Next.js 15 and later, in instrumentation.ts: export const onRequestError = webalert.onRequestError */
export async function onRequestError(error: unknown, req?: any, context?: any): Promise<void> {
  if (!our.client) return
  const [path, query] = String(req?.path || '').split(/\?(.*)/s)
  const mine = new Scope(our.storage.getStore())
  const host = req?.headers?.host
  mine.request = () => ({ method: req?.method, url: host ? `http://${host}${path}` : path, query, headers: { ...req?.headers } })
  our.storage.run(mine, () => capture1(error, {
    handled: false, action: `${req?.method || 'GET'} ${context?.routePath || path}`,
    extra: plain({ digest: (error as any)?.digest, router: context?.routerKind, type: context?.routeType }),
  }))
  // On a serverless host the process is frozen once the answer is out
  await flush()
}
