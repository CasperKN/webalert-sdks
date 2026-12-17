// An error as the event format has it: its causes first, what was caught last.

export interface Frame {
  file: string
  line?: number
  column?: number
  function?: string
  in_app?: boolean
  code?: string
  before?: string[]
  after?: string[]
  /** Which source map is the file's, when its build said so (@webalert/sourcemaps). */
  debug_id?: string
  /** The place in the built file, when the above is the one in the app's own code. A log has this one. */
  built?: { file: string; line?: number; column?: number; function?: string }
}

export interface Raised {
  type?: string
  /** What a build made of the class's name. */
  built_type?: string
  message: string
  frames: Frame[]
}

const ERRORS_MAX = 10
const FRAMES_HALF = 50

// Chrome, Edge, Node:  at create (/app/orders.js:4:7)   at async new Orders [as x] (file:///app/orders.js:4:7)
//                      at /app/orders.js:4:7            at create (eval at run (/app/a.js:1:2), <anonymous>:3:4)
const V8 = /^at (?:(.+?) ?\((?:eval at .+, )?(.+?)(?::(\d+))?(?::(\d+))?\)|(?:async )?(.+?):(\d+):(\d+))$/
// Firefox, Safari:     create@https://shop.example/a.js:4:7
const GECKO = /^(?:([^@]*)@)?((?:[a-z][a-z-]*:\/\/|\/|\[native).*?)(?::(\d+))?(?::(\d+))?$/i

// What a browser calls code that is in no function
const NOBODY = /^(?:<anonymous>|\?|(?:global|module|eval) code)$/

export function parseStack(stack: string): Frame[] {
  const out: Frame[] = []
  // Trimmed and cut to size before any pattern sees it: the text can be anyone's, and a page must not wait for it
  const lines = stack.split('\n', 500).map((l) => l.trim()).filter((l) => l && l.length <= 2000)
  const v8 = lines.some((l) => /^at .*(?::\d+|\))$/.test(l))
  for (const line of lines) {
    const m = (v8 ? V8 : GECKO).exec(line)
    if (!m) continue
    let func = m[1]
    // Firefox goes on with who set the timer or added the listener. No other browser does, and one error is one issue
    if (!v8 && func && /^(?!async\*)[^*]+\*/.test(func)) break
    const file = m[2] || m[5]
    const at = m[3] || m[6]
    if (!file || !at || file === '<anonymous>') continue
    // As Webalert reads it in a log: the name alone
    func = func && func.replace(/^(?:async[ *]|new )+/, '').replace(/ \[as [^\]]+\]$/, '')
    const column = m[4] || m[7]
    out.push({
      file: file.replace(/^file:\/\//, ''), line: +at, column: column ? +column : undefined,
      function: func && !NOBODY.test(func) ? func : undefined,
    })
  }
  // Printed from where it failed outwards; sent the other way around
  return out.reverse()
}

function typeOf(error: any, named: boolean): string {
  // Node prints its own errors' code with their name: TypeError [ERR_INVALID_ARG_TYPE]
  const name = String(error.name || 'Error')
  const printed = named && typeof error.stack === 'string' && /^([\w$.]+(?: \[[A-Z_0-9]+\])?)(?::|\n|$)/.exec(error.stack)
  const own = named && error.constructor && error.constructor.name
  // class PaymentFailed extends Error {}: its name is still Error
  if (name === 'Error' && own && own !== 'Error' && own !== 'Object') return own
  return printed && printed[1].startsWith(name) ? printed[1] : name
}

export function isError(value: any): boolean {
  return value instanceof Error || (!!value && typeof value === 'object' && typeof value.message === 'string' &&
    (typeof value.stack === 'string' || typeof value.name === 'string'))
}

/** named: whether a class's own name says something; in a page it is most often minified. */
export function readErrors(error: any, named: boolean): Raised[] {
  const out: Raised[] = []
  const seen = new Set<any>()
  for (let at = error; at != null && !seen.has(at) && out.length < ERRORS_MAX; at = at.cause) {
    seen.add(at)
    if (!isError(at)) {
      out.push({ type: out.length ? undefined : 'NotAnError', message: text(at), frames: [] })
      break
    }
    let frames = typeof at.stack === 'string' ? parseStack(at.stack) : []
    if (frames.length > 2 * FRAMES_HALF) frames = [...frames.slice(0, FRAMES_HALF), ...frames.slice(-FRAMES_HALF)]
    let message = String(at.message ?? '')
    if (Array.isArray(at.errors) && at.errors.length) {
      message += ` (${at.errors.slice(0, 5).map((e: any) => text(e)).join('; ')})`
    }
    out.push({ type: typeOf(at, named), message: message.slice(0, 8000), frames })
  }
  return out.reverse()
}

/** What was thrown or rejected that is no Error: a string, an object, nothing. */
export function text(value: any): string {
  try {
    if (isError(value)) return `${value.name || 'Error'}: ${value.message}`
    const said = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)
    return (said ?? String(value)).slice(0, 2000)
  } catch {
    return Object.prototype.toString.call(value)
  }
}
