import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface SourceMap {
  version: number
  sources?: (string | null)[]
  sourcesContent?: (string | null)[]
  sourceRoot?: string
  names?: string[]
  mappings?: string
  sections?: { offset: { line: number; column: number }; map: SourceMap }[]
  [other: string]: unknown
}

/** A built file that has its id in it, and the map that fits it. */
export interface Built {
  code: string
  map: SourceMap
  id: string
}

// When the file runs it says which map is its own: the stack of an error made in it names the file as the browser does.
// For old browsers too, since a build may be for those
const says = (id: string) => `;!function(){try{var g="undefined"!=typeof globalThis?globalThis:self;` +
  `(g.__webalertMaps=g.__webalertMaps||{})[(new Error).stack]="${id}"}catch(e){}}();`
const SAID = /__webalertMaps\|\|\{\}\)\[\(new Error\)\.stack\]="([0-9a-f-]{36})"/

/** The id a file already has. */
export function idOf(code: string): string | undefined {
  return (SAID.exec(code) || [])[1]
}

// What must stay first in a file: #!, comments, "use strict", 'use client'
const FIRST = /^(?:#![^\n]*\n)?(?:\s|\/\/[^\n]*(?:\n|$)|\/\*[^]*?\*\/|(['"])use [\w -]+\1[ \t]*(?:;|(?=\r?\n)))*/

const URL_COMMENT = /\n?\/\/[#@] ?sourceMappingURL=([^\s'"]+)[ \t]*(?=\s*$)/

/** Where a file says its map is. */
export function mapUrlOf(code: string): string | undefined {
  return (URL_COMMENT.exec(code.slice(-100_000)) || [])[1]
}

/** It names a map that is not published. Only looked for at the end: it is the last line */
export function withoutUrl(code: string): string {
  const at = Math.max(0, code.length - 100_000)
  return code.slice(0, at) + code.slice(at).replace(URL_COMMENT, '')
}

/** Puts the id in a file and moves its map along. The same file and map get the same id in every build. */
export function inject(code: string, map: SourceMap, hide: boolean): Built {
  const id = uuid(code, map)
  let first = FIRST.exec(code)![0]
  // A comment may be the last thing there is, and what is put after // would be part of it
  if (/\/\/[^\n]*$/.test(first)) first = first.slice(0, first.lastIndexOf('\n') + 1)
  const said = says(id)
  const line = first.split('\n').length - 1
  const column = first.length - (first.lastIndexOf('\n') + 1)
  let out = first + said + code.slice(first.length)
  if (hide) out = withoutUrl(out)
  return { code: out, map: shifted(map, line, column, said.length), id }
}

function uuid(code: string, map: SourceMap): string {
  const h = createHash('sha256').update(code).update('\0').update(JSON.stringify(map)).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** The first number of a segment, and what is left of it. */
function first(segment: string): [number, string] {
  let value = 0
  for (let i = 0; i < segment.length; i++) {
    const digit = DIGITS.indexOf(segment[i])
    value += (digit & 31) * 2 ** (5 * i)
    if (!(digit & 32)) return [value % 2 ? -(value - 1) / 2 : value / 2, segment.slice(i + 1)]
  }
  throw new Error('The source map is damaged')
}

function vlq(n: number): string {
  let value = n < 0 ? -n * 2 + 1 : n * 2
  let out = ''
  do {
    const digit = value % 32
    value = Math.floor(value / 32)
    out += DIGITS[value ? digit + 32 : digit]
  } while (value)
  return out
}

/** The map after `by` characters were put in at a line and column (from 0). */
export function shifted(map: SourceMap, line: number, column: number, by: number): SourceMap {
  if (map.sections) {
    return {
      ...map, sections: map.sections.map((s) => {
        const { offset } = s
        if (offset.line > line) return s
        if (offset.line === line && offset.column >= column) return { ...s, offset: { line, column: offset.column + by } }
        return { ...s, map: shifted(s.map, line - offset.line, offset.line === line ? column - offset.column : column, by) }
      }),
    }
  }
  const lines = (map.mappings || '').split(';')
  if (!lines[line]) return map
  const segments = lines[line].split(',')
  let at = 0
  for (let i = 0; i < segments.length; i++) {
    if (!segments[i]) continue
    const [delta, rest] = first(segments[i])
    at += delta
    if (at >= column) {
      segments[i] = vlq(delta + by) + rest
      break
    }
  }
  lines[line] = segments.join(',')
  return { ...map, mappings: lines.join(';') }
}

/** Where the repository starts: what a path is told from, so it is the same there. */
export function rootOf(from: string): string {
  for (let at = path.resolve(from); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return at
    if (at === path.dirname(at)) return path.resolve(from)
  }
}

/** The map as it is uploaded: its sources by their path in the repository, with their text in it. */
export function whole(map: SourceMap, dir: string, root: string, cwd: string): SourceMap {
  if (map.sections) return { ...map, sections: map.sections.map((s) => ({ ...s, map: whole(s.map, dir, root, cwd) })) }
  const contents = [...(map.sourcesContent || [])]
  const sources = (map.sources || []).map((source, i) => {
    if (!source) return source
    const file = fileOf(`${map.sourceRoot ? `${map.sourceRoot.replace(/\/$/, '')}/` : ''}${source}`, dir, cwd)
    if (!file) return source
    if (contents[i] == null) contents[i] = fs.readFileSync(file, 'utf8')
    const inside = path.relative(root, file)
    return inside.startsWith('..') ? source : inside.split(path.sep).join('/')
  })
  return { ...map, sourceRoot: undefined, sources, sourcesContent: sources.map((_, i) => contents[i] ?? null) }
}

function fileOf(source: string, dir: string, cwd: string): string | undefined {
  const bare = source.split('?')[0]
  const named = /^(?:webpack|turbopack|rspack):\/\/[^/]*\/(?:\[project\]\/)?(.*)$/.exec(bare)
  const tries = named ? [path.resolve(cwd, named[1]), path.resolve(rootOf(cwd), named[1])]
    : bare.startsWith('file://') ? [decodeURIComponent(bare.slice(7))] : [path.resolve(dir, bare), path.resolve(cwd, bare)]
  return tries.find((f) => {
    try {
      return fs.statSync(f).isFile()
    } catch {
      return false
    }
  })
}
