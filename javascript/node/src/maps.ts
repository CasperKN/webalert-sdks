import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Frame, Raised } from '../../core/stack'

// A server's code may be built too (Next.js, esbuild, tsup). With --enable-source-maps Node puts the app's own places in
// a trace itself, but not once something sets Error.prepareStackTrace, as Next.js does. So they are looked up here, in
// the map the build left beside the file.
//
// All of it happens while the app waits, so it is read once and has an end: a map over MAP_BYTES_MAX is left alone, and
// when reading took TIME_MS of a minute, places stay as they are until the next.

const MAP_BYTES_MAX = 10 * 1024 * 1024
const KEPT_BYTES_MAX = 20 * 1024 * 1024
const FILES_MAX = 1000
const PLACES_MAX = 1000
const FRAMES_MAX = 30
const TIME_MS = 200
const MINUTE_MS = 60_000
const LINES = 5
const LINE_SHOWN = 400

interface SourceMap {
  sources?: (string | null)[]
  sourcesContent?: (string | null)[]
  sourceRoot?: string
  mappings?: string
  ignoreList?: number[]
  x_google_ignoreList?: number[]
}
interface Part {
  line: number
  column: number
  map: SourceMap
}
interface Opened {
  dir: string
  bytes: number
  parts: Part[]
}
/** What a frame becomes. `type` is the class the line makes: a minified one is called `e`. */
type Place = Partial<Frame> & { type?: string }

// A name a minifier gives
const SHORT = /^[\w$]{1,2}$/

const opened = new Map<string, Opened | null>()
const places = new Map<string, Place>()
let spent = 0
let since = -Infinity

/** Frames in files that were built get their place in the app's own code. Returns those that are done with. */
export function unbuild(errors: Raised[], isOurs: (f: Frame) => boolean, linesOf: (file: string) => string[] | null): Set<Frame> {
  const done = new Set<Frame>()
  const began = performance.now()
  if (began - since >= MINUTE_MS) {
    since = began
    spent = 0
  }
  // All of them, or none when the time is up: half a trace would be neither what the log says nor what came before
  const put: (() => void)[] = []
  for (const error of errors) {
    const files = new Map<string, Frame[]>()
    const last = error.frames[error.frames.length - 1]
    for (const f of error.frames.filter((f) => f.line && f.column && isOurs(f)).slice(-FRAMES_MAX)) {
      files.set(f.file, [...(files.get(f.file) || []), f])
    }
    for (const [file, frames] of files) {
      const key = (f: Frame) => `${f.line}:${f.column}:${f.function || ''}:${file}`
      const unknown = frames.filter((f) => !places.has(key(f)))
      if (unknown.length) {
        if (spent + performance.now() - began > TIME_MS) {
          spent += performance.now() - began
          return done
        }
        const map = open(file)
        if (!map) continue
        try {
          const found = find(map, unknown, linesOf)
          unknown.forEach((f, i) => keep(places, key(f), found[i], PLACES_MAX))
        } catch {
          opened.set(file, null)            // damaged
          continue
        }
      }
      for (const f of frames) {
        const { type, ...place } = places.get(key(f)) || { in_app: false }
        put.push(() => {
          Object.assign(f, place, { built: { file: f.file, line: f.line, column: f.column, function: f.function } })
          done.add(f)
          if (type && f === last && SHORT.test(error.type || '')) {
            error.built_type = error.type
            error.type = type
          }
        })
      }
    }
  }
  for (const one of put) one()
  spent += performance.now() - began
  return done
}

function keep<T>(all: Map<string, T>, key: string, value: T, most: number): void {
  if (all.size >= most) all.delete(all.keys().next().value!)
  all.set(key, value)
}

// --- The map of a file ---

function open(file: string): Opened | null {
  let map = opened.get(file)
  if (map !== undefined) return map
  try {
    map = read(file)
  } catch {
    map = null
  }
  keep(opened, file, map, FILES_MAX)
  let bytes = 0
  for (const [name, one] of [...opened].reverse()) {
    if (one && (bytes += one.bytes) > KEPT_BYTES_MAX && name !== file) opened.delete(name)
  }
  return map
}

function read(file: string): Opened | null {
  // The last line says where the map is. It may hold the whole map, and then it is long
  let end = endOf(file, 4096)
  if (!end.trimEnd().includes('\n')) end = endOf(file, MAP_BYTES_MAX)
  const url = (/\/[/*][#@] ?sourceMappingURL=([^\s'"]+)\s*(?:\*\/\s*)?$/.exec(end.slice(end.trimEnd().lastIndexOf('\n') + 1)) || [])[1]
  if (!url) return null
  const inside = /^data:application\/json[^,]*,/.exec(url)
  let dir = path.dirname(file)
  let text: string
  if (inside) {
    const data = url.slice(inside[0].length)
    text = /;base64,$/.test(inside[0]) ? Buffer.from(data, 'base64').toString() : decodeURIComponent(data)
  } else {
    if (/^[a-z][a-z-]+:/i.test(url)) return null
    const beside = [url, decoded(url)].map((u) => path.resolve(dir, u)).find((f) => fs.existsSync(f))
    if (!beside) return null
    const stat = fs.statSync(beside)
    if (!stat.isFile() || stat.size > MAP_BYTES_MAX) return null
    text = fs.readFileSync(beside, 'utf8')
    dir = path.dirname(beside)
  }
  // Some servers put )]}' in front, so it cannot be run as a script
  const map = JSON.parse(text.startsWith(")]}'") ? text.slice(text.indexOf('\n') + 1) : text)
  // A map may be several put after each other, as Next.js makes them
  const parts: Part[] = Array.isArray(map.sections)
    ? map.sections.map((s: any) => ({ line: s.offset.line, column: s.offset.column, map: s.map }))
    : [{ line: 0, column: 0, map }]
  return parts.some((p) => typeof p.map?.mappings === 'string') ? { dir, bytes: text.length, parts } : null
}

function endOf(file: string, bytes: number): string {
  const { size } = fs.statSync(file)
  const fd = fs.openSync(file, 'r')
  try {
    const data = Buffer.alloc(Math.min(size, bytes))
    return data.toString('utf8', 0, fs.readSync(fd, data, 0, data.length, size - data.length))
  } finally {
    fs.closeSync(fd)
  }
}

function decoded(url: string): string {
  try {
    return decodeURIComponent(url)
  } catch {
    return url
  }
}

// --- Looking places up ---

interface Wanted {
  line: number
  column: number
  /** source, line, column: all from 0. Nothing when the build put the code there itself. */
  at?: [number, number, number]
}

function find({ dir, parts }: Opened, frames: Frame[], linesOf: (file: string) => string[] | null): Place[] {
  const inPart = new Map<Part, Wanted[]>()
  const wanted = frames.map((f): [Part | undefined, Wanted] => {
    const [line, column] = [f.line! - 1, f.column! - 1]
    let part: Part | undefined
    for (const p of parts) if (p.line < line || (p.line === line && p.column <= column)) part = p
    const w: Wanted = { line: line - (part?.line || 0), column: column - (part?.line === line ? part.column : 0) }
    if (part) inPart.set(part, [...(inPart.get(part) || []), w])
    return [part, w]
  })
  for (const [part, all] of inPart) walk(part.map.mappings || '', all)
  return wanted.map(([part, { at }], i) => (part && at && place(dir, part.map, at, frames[i], linesOf)) || { in_app: false })
}

const DIGIT = new Uint8Array(128).fill(255)
for (const [i, c] of [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].entries()) DIGIT[c.charCodeAt(0)] = i

/** Finds every place in one walk: each number in a map counts from the one before it. */
function walk(mappings: string, all: Wanted[]): void {
  all.sort((a, b) => a.line - b.line || a.column - b.column)
  let next = 0
  let line = 0
  let column = 0
  let fields = 0
  let value = 0
  let shift = 0
  let here: Wanted['at']
  const now = [0, 0, 0]
  // A place belongs to the last segment that starts at or before it
  const until = (l: number, c: number) => {
    while (next < all.length && (all[next].line < l || (all[next].line === l && all[next].column < c))) {
      all[next].at = here
      next++
    }
  }
  const segment = () => {
    if (!fields) return
    until(line, column)
    here = fields > 1 ? [now[0], now[1], now[2]] : undefined
    fields = 0
  }
  for (let i = 0; i < mappings.length && next < all.length; i++) {
    const c = mappings.charCodeAt(i)
    if (c === 44) segment()                 // ,
    else if (c === 59) {                    // ;
      segment()
      until(++line, 0)
      column = 0
      here = undefined
    } else {
      const digit = DIGIT[c]
      if (!(digit < 64) || shift > 30) throw new Error('damaged')
      value += (digit & 31) << shift
      if (digit & 32) shift += 5
      else {
        const n = value & 1 ? -(value >>> 1) : value >>> 1
        if (!fields) column += n
        else if (fields < 4) now[fields - 1] += n
        fields++
        value = shift = 0
      }
    }
  }
  segment()
  until(Infinity, 0)
}

// What a bundler adds of its own
const BUNDLER = /^\[?(?:webpack|turbopack|rspack|rolldown|rollup)\]?(?:\/|$)/

function place(dir: string, map: SourceMap, [source, at, column]: [number, number, number], was: Frame,
  linesOf: (file: string) => string[] | null): Place | undefined {
  const name = map.sources && map.sources[source]
  if (!name) return undefined
  const root = map.sourceRoot ? `${map.sourceRoot.replace(/\/$/, '')}/` : ''
  const whole = decoded(`${root}${name}`)
  // webpack://shop/./src/cart.ts?a1b2 is src/cart.ts of the app. Others say where it is from the map
  const named = /^(?:webpack|turbopack|rspack)(?:-internal)?:\/\/[^/]*\/(?:\[project\]\/)?(?:\.{1,2}\/)*([^?]*)/.exec(whole)
  const file = named ? named[1] : path.resolve(dir, whole.replace(/^file:\/\//, ''))
  const ignored = (map.ignoreList || map.x_google_ignoreList || []).includes(source)
  const out: Place = { file, line: at + 1, column: column + 1, function: undefined }
  if (ignored || BUNDLER.test(file) || /(?:^|[\\/])node_modules[\\/]/.test(file)) return { ...out, in_app: false }
  const text = map.sourcesContent && map.sourcesContent[source]
  const lines = typeof text === 'string' ? text.split('\n') : named ? null : linesOf(file)
  if (!lines || at >= lines.length) return out
  const cut = (from: number, to: number) => lines.slice(Math.max(from, 0), to).map((l) => l.replace(/\r$/, '').slice(0, LINE_SHOWN))
  out.code = lines[at].trimEnd().slice(0, LINE_SHOWN)
  out.before = cut(at - LINES, at)
  out.after = cut(at + 1, at + 1 + LINES)
  // Not minified when the source says the same name
  const last = (was.function || '').split(/[.\s]/).pop()!
  out.function = last.length > 2 && [...out.before, out.code].some((l) => l.includes(last)) 
    // t.total: the class is minified, and called something else in the next build
    ? was.function!.replace(/^[\w$]{1,2}\.(?=.)/, '') : enclosing(lines, at, column)
  out.type = (/^(?:throw\s+)?new\s+(?:[\w$]+\.)*([\w$]+)/.exec(lines[at].slice(column, column + LINE_SHOWN)) || [])[1]
  return out
}

// --- The function a line is in ---
//
// Minified names change with every build, and a map has none for functions. The source does: the nearest line above that
// is indented less and starts one. Right for code as people write it; else it is a function around the right one.

const STARTS = [
  /\bfunction\s*\*?\s*([\w$]+)\s*[(<]/,
  /\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:[\w$.]+\(\s*)?(?:async\s*)?(?:function\b|\([^()]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>|\($)/,
  /^\s*(?:(?:public|private|protected|static|async|override|get|set|readonly|export|default)\s+)*[*#]?([\w$]+)\s*(?:<[^>]*>)?\([^;]*\)\s*(?::\s*[^={]+)?\{\s*$/,
  /^\s*#?([\w$]+)\s*[:=]\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/,
]
const NOT_NAMES = /^(?:if|for|while|switch|catch|with|function|return|else|do|try)$/
const UP_MAX = 1000

function starts(line: string): string | undefined {
  for (const pattern of STARTS) {
    const m = pattern.exec(line.slice(0, 200))
    if (m && !NOT_NAMES.test(m[1])) return m[1]
  }
  return undefined
}

function enclosing(lines: string[], at: number, column: number): string | undefined {
  const own = starts(lines[at].slice(0, column))
  if (own) return own
  const indent = (l: string) => l.length - l.trimStart().length
  let least = indent(lines[at])
  for (let i = at - 1; i >= Math.max(at - UP_MAX, 0) && least; i--) {
    if (!lines[i].trim() || indent(lines[i]) >= least) continue
    const name = starts(lines[i])
    if (name) return name
    least = indent(lines[i])
  }
  return undefined
}
