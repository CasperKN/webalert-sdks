import { type Keep, scrubEvent } from './scrub'
import { isError, type Raised, readErrors, text } from './stack'

export type Level = 'fatal' | 'error' | 'warning' | 'info'

export interface User {
  id?: string | number
  email?: string
  name?: string
  ip?: string
}

export interface Breadcrumb {
  time: number
  kind: string
  message: string
  level: Level
  data?: Record<string, unknown>
}

export interface Event {
  id: string
  time: number
  platform: string
  level: Level
  handled?: boolean
  count?: number
  errors?: Raised[]
  message?: string
  release?: string
  commit?: string
  environment?: string
  server?: string
  action?: string
  runtime?: string
  sdk?: string
  user?: User
  request?: Record<string, unknown>
  breadcrumbs?: Breadcrumb[]
  tags?: Record<string, string>
  extra?: Record<string, unknown>
  fingerprint?: string | string[]
  [other: string]: unknown
}

export interface Options {
  /** The version that runs. */
  release?: string
  /** Its full git commit. */
  commit?: string
  /** Where it runs: "production" when left out. */
  environment?: string
  /** Short values shown with every error. */
  tags?: Record<string, unknown>
  /**
   * What not to take out before sending: "cookies", "ip" and "user" (e-mail addresses in text). Passwords, tokens,
   * keys and card numbers are always taken out.
   */
  keep?: Keep[]
  /** Change the event and return it, or return null to not send it. */
  beforeSend?: (event: Event, error: unknown) => Event | null | undefined
}

export interface CaptureOptions {
  /** false when nothing in the app caught it. */
  handled?: boolean
  level?: Level
  message?: string
  user?: User | string | number
  tags?: Record<string, unknown>
  extra?: Record<string, unknown>
  fingerprint?: string | string[]
}

/** What a hook knows that an app does not have to say. */
export interface Found extends CaptureOptions {
  action?: string
}

/** What an answer was: its status (0 when there was none), and how many seconds it said to wait. */
export interface Answer {
  status: number
  retryAfter?: number
  said?: string
}

export interface Platform {
  name: string
  runtime?: string
  sdk: string
  /** A class's own name says something (in a page it is most often minified). */
  named: boolean
  queueMax: number
  /** Adds to the frames what only this platform knows, such as the lines of code. */
  frames?(errors: Raised[]): void
  post(body: string): Promise<Answer>
  /** A timer, and what stops it. It keeps the process alive only when `hold` is set. */
  later(ms: number, then: () => void, hold?: boolean): () => void
  scope(): Scope
  /** The scope an error has left, once: what it was about is said there. */
  left?(error: object): Scope | undefined
  say(message: string): void
}

export class Scope {
  user?: User
  tags: Record<string, unknown>
  breadcrumbs: Breadcrumb[] = []
  action?: string | (() => string | undefined)
  request?: () => Record<string, unknown>

  constructor(parent?: Scope) {
    this.user = parent && parent.user
    this.tags = parent ? { ...parent.tags } : {}
  }
}

const BREADCRUMBS_MAX = 100
// The same error over and over: sent this many times in REPEAT_MS, then counted and sent as one with its count
const REPEAT_SENT = 5
const REPEAT_MS = 60_000
const REPEATS_MAX = 300
const COUNT_MAX = 10_000
const LINGER_MS = 300
const BATCH_MAX = 50
const BATCH_CHARS = 900_000
const EVENT_CHARS = 800_000
const RETRY_FOR_MS = 300_000
const REFUSED_FOR_MS = 3_600_000
const SEEN_MS = 10_000

interface Repeat {
  since: number
  sent: number
  held: number
  at: number
  last?: Event
}

export function uuid(): string {
  const c: any = (globalThis as any).crypto
  if (c && c.randomUUID) return c.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-axxx-xxxxxxxxxxxx'.replace(/x/g, () => ((Math.random() * 16) | 0).toString(16))
}

/** [the events' address, the key] of https://<key>@errors.web-alert.io/<app id>. Throws. */
export function readAddress(address: string): [string, string] {
  const m = /^(https?:\/\/)([\w-]+)@([^/@\s?#]+)(?:\/|$)/.exec(address.trim())
  if (!m) throw new Error('it should look like https://<key>@errors.web-alert.io/<app id>')
  return [`${m[1]}${m[3]}/v1/events`, m[2]]
}

/** What JSON can hold, of any value, cut to size. */
export function plain(value: any, depth = 0): any {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'string') return value.slice(0, 2000)
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (typeof value === 'bigint') return String(value)
  if (depth > 4) return '…'
  try {
    if (isError(value)) return text(value)
    if (value instanceof Date) return value.toISOString()
    if (Array.isArray(value)) return value.slice(0, 100).map((v) => plain(v, depth + 1) ?? null)
    if (ArrayBuffer.isView(value)) return `<${value.byteLength} bytes>`
    if (value instanceof Map) value = Object.fromEntries(value)
    else if (value instanceof Set) return plain([...value], depth)
    const out: Record<string, any> = {}
    for (const k of Object.keys(value).slice(0, 100)) out[k.slice(0, 200)] = plain(value[k], depth + 1)
    return out
  } catch {
    return '<could not be read>'
  }
}

function userOf(user: User | string | number | null | undefined): User | undefined {
  if (user == null || user === '') return undefined
  const given: any = typeof user === 'object' ? user : { id: user }
  const out: any = {}
  for (const k of ['id', 'email', 'name', 'ip']) if (given[k] != null && given[k] !== '') out[k] = String(given[k]).slice(0, 200)
  return Object.keys(out).length ? out : undefined
}

function isNothing(value: any): boolean {
  return value == null || value === '' || (typeof value === 'object' && !Object.keys(value).length)
}

/** The same for an error that happens again at the same place, whatever its message says. */
function keyOf(error: any): string {
  if (!isError(error)) return text(error)
  const stack = String(error.stack || '')
  const at = stack.indexOf('\n    at ')
  return `${error.name}|${at < 0 ? stack || error.message : stack.slice(at)}`
}

function withoutExtras(event: any): any {
  const { extra, breadcrumbs, request, tags, ...rest } = event
  for (const e of rest.errors || []) {
    e.frames = e.frames.map(({ before, after, ...f }: any) => f)
  }
  return rest
}

/** Sends in the background. Nothing here throws into the app or makes it wait. */
export class Client {
  readonly keep: Set<Keep>
  readonly process = new Scope()
  lastAnswer = 0
  /** The body that is being sent, or waits to be sent again. */
  inFlight: string | null = null
  private queue: Event[] = []
  private repeats = new Map<string, Repeat>()
  private seen = new WeakMap<object, number>()
  private sending: Promise<void> | null = null
  private cancel: (() => void) | null = null
  private cancelRepeats: (() => void) | null = null
  private wakeUp: (() => void) | null = null
  private hurry = 0
  private refusedUntil = 0
  private dropped = 0
  private closed = false
  private busy = false
  private crumbsOf = 0
  private crumbs = 0
  private said: Record<string, number> = {}

  constructor(private platform: Platform, private options: Options & { server?: string }) {
    this.keep = new Set(options.keep || [])
    Object.assign(this.process.tags, options.tags)
  }

  /** The event's id, or undefined when it was not sent by itself. */
  capture(error: unknown, found: Found = {}): string | undefined {
    // beforeSend may log, and what it logs may be captured
    if (this.busy || this.closed) return undefined
    this.busy = true
    try {
      return this.take(error, found)
    } catch {
      return undefined
    } finally {
      this.busy = false
    }
  }

  private take(error: any, found: Found): string | undefined {
    const now = Date.now()
    const scope = this.platform.scope()
    const left = this.platform.left && error && typeof error === 'object' ? this.platform.left(error) : undefined
    const alone = typeof error === 'string' && found.handled === undefined
    if (error && typeof error === 'object') {
      // One error passes several places that would each send it
      const at = this.seen.get(error)
      if (at !== undefined && now - at < SEEN_MS) return undefined
      this.seen.set(error, now)
    }
    const repeat = this.again(`${found.level}|${keyOf(error)}`, now)
    if (!repeat) return undefined

    const errors = alone ? undefined : readErrors(error, this.platform.named)
    if (errors && this.platform.frames) this.platform.frames(errors)
    const { release, commit, environment, server, beforeSend } = this.options
    const tags: Record<string, string> = {}
    for (const [k, v] of Object.entries({ ...this.process.tags, ...scope.tags, ...left?.tags, ...found.tags })) {
      if (v != null) tags[k.slice(0, 64)] = String(v).slice(0, 200)
    }
    const { action } = scope
    const request = left?.request || scope.request
    const breadcrumbs = left ? [...scope.breadcrumbs, ...left.breadcrumbs].sort((a, b) => a.time - b.time).slice(-BREADCRUMBS_MAX)
      : [...scope.breadcrumbs]
    let event: any = {
      id: uuid(), time: now / 1000, platform: this.platform.name, level: found.level || 'error',
      handled: alone ? undefined : found.handled !== false, errors, message: alone ? error.slice(0, 8000) : found.message,
      release: release || (commit && commit.slice(0, 12)), commit, environment: environment || 'production', server,
      action: left?.action || found.action || (typeof action === 'function' ? action() : action),
      runtime: this.platform.runtime, sdk: this.platform.sdk, user: userOf(found.user) || left?.user || scope.user || this.process.user,
      request: request && plain(request()), breadcrumbs, tags,
      extra: plain(found.extra), fingerprint: found.fingerprint,
    }
    for (const k of Object.keys(event)) if (isNothing(event[k])) delete event[k]
    if (beforeSend) {
      try {
        event = beforeSend(event, error)
      } catch {
        // It may have been there to take something out
        this.say('before', 'beforeSend failed, the error is not sent')
        return undefined
      }
      if (!event) return undefined
    }
    event = JSON.parse(JSON.stringify(scrubEvent(event, this.keep)))
    repeat.sent++
    repeat.last = event
    return this.put(event) ? event.id : undefined
  }

  setUser(user: User | string | number | null): void {
    this.platform.scope().user = userOf(user)
  }

  setTag(name: string, value: unknown): void {
    this.platform.scope().tags[name] = value
  }

  addBreadcrumb(message: string, more: Partial<Breadcrumb> = {}): void {
    const { breadcrumbs } = this.platform.scope()
    // Those of two scopes may be put together, and many come in one millisecond
    const now = Date.now()
    this.crumbs = now === this.crumbsOf ? this.crumbs + 1 : 0
    this.crumbsOf = now
    breadcrumbs.push({
      time: (now + Math.min(this.crumbs, 999) / 1000) / 1000, kind: more.kind || 'app', message: String(message).slice(0, 1000),
      level: more.level || 'info',
      ...(more.data && { data: plain(more.data, 2) }),
    })
    if (breadcrumbs.length > BREADCRUMBS_MAX) breadcrumbs.shift()
  }

  // --- Repeats ---

  private again(key: string, now: number): Repeat | undefined {
    let r = this.repeats.get(key)
    if (!r || (now - r.since >= REPEAT_MS && !r.held)) {
      if (this.repeats.size >= REPEATS_MAX) {
        for (const [k, v] of this.repeats) if (!v.held) { this.repeats.delete(k); break }
      }
      r = { since: now, sent: 0, held: 0, at: 0 }
      if (this.repeats.size < REPEATS_MAX) this.repeats.set(key, r)
    }
    if (r.sent < REPEAT_SENT) return r
    r.held++
    r.at = now
    if (!this.cancelRepeats) {
      this.cancelRepeats = this.platform.later(Math.max(r.since + REPEAT_MS - now, 0), () => {
        this.cancelRepeats = null
        this.release()
      })
    }
    return undefined
  }

  /** Puts the repeats whose minute is over in the queue, or all of them. */
  private release(all = false): void {
    const now = Date.now()
    let next = Infinity
    for (const [key, r] of this.repeats) {
      const left = r.since + REPEAT_MS - now
      if (left > 0 && !all) {
        if (r.held) next = Math.min(next, left)
        continue
      }
      while (r.held) {
        const count = Math.min(r.held, COUNT_MAX)
        this.put({ ...r.last!, id: uuid(), time: r.at / 1000, count })
        r.held -= count
      }
      if (left <= 0) this.repeats.delete(key)
    }
    if (next < Infinity && !this.cancelRepeats) {
      this.cancelRepeats = this.platform.later(next, () => {
        this.cancelRepeats = null
        this.release()
      })
    }
  }

  // --- Sending ---

  private put(event: Event): boolean {
    if (this.closed || Date.now() < this.refusedUntil) return false
    if (this.queue.length >= this.platform.queueMax) {
      this.dropped++
      return false
    }
    this.queue.push(event)
    if (!this.sending && !this.cancel) {
      this.cancel = this.platform.later(LINGER_MS, () => {
        this.cancel = null
        this.start()
      })
    }
    return true
  }

  private start(): void {
    if (this.sending) return
    this.sending = this.run().catch(() => {}).then(() => {
      this.sending = null
    })
  }

  private batch(most = BATCH_CHARS): [string, Event[]] | null {
    const texts: string[] = []
    const events: Event[] = []
    let size = 0
    while (this.queue.length && events.length < BATCH_MAX) {
      let event = this.queue[0]
      let json = JSON.stringify(event)
      const room = Math.min(most, EVENT_CHARS)
      if (json.length > room) json = JSON.stringify((event = withoutExtras(event)))
      if (texts.length && size + json.length > most) break
      this.queue.shift()
      if (json.length > room) continue
      texts.push(json)
      events.push(event)
      size += json.length
    }
    return texts.length ? [`{"events":[${texts.join(',')}]}`, events] : null
  }

  private async run(): Promise<void> {
    for (let next = this.batch(); next; next = this.batch()) {
      if (this.dropped) this.say('dropped', `${this.dropped} errors were not sent, too many came at once`)
      this.dropped = 0
      try {
        await this.deliver(...next)
      } finally {
        this.inFlight = null
      }
    }
  }

  private async deliver(body: string, events: Event[]): Promise<void> {
    this.inFlight = body
    const until = Date.now() + RETRY_FOR_MS
    let pause = 1000
    let hurried = false
    for (;;) {
      const { status, retryAfter, said } = await this.platform.post(body).catch((): Answer => ({ status: 0 }))
      this.lastAnswer = status
      if (status >= 200 && status < 300) return
      if (status === 401 || status === 403) {
        this.refusedUntil = Date.now() + REFUSED_FOR_MS
        this.queue = []
        this.say('refused', `errors are not sent. ${said || 'The key was refused.'}`)
        return
      }
      if (status === 413) {
        if (events.length > 1) {
          for (const e of events) await this.deliver(`{"events":[${JSON.stringify(e)}]}`, [e])
        } else if (events[0].extra || events[0].breadcrumbs || events[0].request || events[0].tags) {
          const small = withoutExtras(events[0])
          await this.deliver(`{"events":[${JSON.stringify(small)}]}`, [small])
        }
        return
      }
      // 404 is not Webalert's answer but that of what stands in front of it, while it restarts
      if (status && status !== 404 && status !== 408 && status !== 429 && status < 500) {
        this.say('wrong', `an error was not taken (${status}). ${said || ''}`)
        return
      }
      const wait = retryAfter ? Math.min(retryAfter * 1000, REFUSED_FOR_MS) : pause
      pause = Math.min(pause * 2, 30_000)
      if (this.closed || (!retryAfter && Date.now() + wait > until)) {
        this.say('unreachable', 'errors could not be sent and were dropped')
        return
      }
      // Someone waits in flush(), most often because the app is stopping: try once now rather than later
      if (this.hurry && !hurried && !retryAfter) hurried = true
      else if (await this.sleep(wait, !hurried && !retryAfter)) hurried = true
    }
  }

  /** True when flush() cut it short. */
  private sleep(ms: number, mayHurry: boolean): Promise<boolean> {
    return new Promise((done) => {
      const stop = this.platform.later(ms, () => {
        this.wakeUp = null
        done(false)
      })
      this.wakeUp = mayHurry ? () => {
        this.wakeUp = null
        stop()
        done(true)
      } : null
    })
  }

  /** Resolves when everything is sent (true) or the time is up (false). */
  async flush(timeout = 2000): Promise<boolean> {
    this.release(true)
    if (!this.queue.length && !this.sending) return true
    this.hurry++
    try {
      if (this.cancel) this.cancel()
      this.cancel = null
      if (this.wakeUp) this.wakeUp()
      const until = Date.now() + timeout
      let stop = () => {}
      const late = new Promise<false>((done) => {
        stop = this.platform.later(timeout, () => done(false), true)
      })
      const all = (async () => {
        while (this.queue.length || this.sending) {
          this.start()
          await this.sending
          if (Date.now() > until) return false
        }
        return true
      })()
      const sent = await Promise.race([all, late])
      stop()
      return sent
    } finally {
      this.hurry--
    }
  }

  /** Everything that is queued, as bodies of at most `most` characters: the page or the process is about to end. */
  leftovers(most?: number): string[] {
    this.release(true)
    const out: string[] = []
    for (let next = this.batch(most); next; next = this.batch(most)) out.push(next[0])
    return out
  }

  close(): void {
    this.closed = true
    if (this.cancel) this.cancel()
    if (this.cancelRepeats) this.cancelRepeats()
  }

  /** In the app's log, the same thing at most once an hour. */
  say(kind: string, message: string): void {
    const now = Date.now()
    if (now - (this.said[kind] || 0) < REFUSED_FOR_MS) return
    this.said[kind] = now
    this.platform.say(`webalert: ${message}`)
  }
}
