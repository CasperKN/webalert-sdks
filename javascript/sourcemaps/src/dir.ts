import * as fs from 'node:fs'
import * as path from 'node:path'
import { idOf, inject, mapUrlOf, type SourceMap, withoutUrl } from './maps'
import { type File, keyOf, type Options, say, upload } from './upload'

function* files(dir: string, ending = /\.m?js$/): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const at = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') yield* files(at, ending)
    } else if (entry.isFile() && ending.test(entry.name)) yield at
  }
}

function mapOf(file: string, code: string): string | undefined {
  const url = mapUrlOf(code)
  const tries = [url && !/^[a-z]+:/i.test(url) && path.resolve(path.dirname(file), decodeURIComponent(url.split('?')[0])), `${file}.map`]
  return tries.find((f): f is string => !!f && fs.existsSync(f))
}

/** For a directory that is built: puts the ids in its files, uploads their maps, and takes the maps out. */
export async function uploadDirectory(dir: string, options: Options = {}): Promise<boolean> {
  if (!keyOf(options)) {
    say('the source maps are not uploaded: WEBALERT_UPLOAD_KEY is not set')
    return true
  }
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`webalert: ${dir} is not a directory`)
  const found: File[] = []
  const maps: string[] = []
  for (const file of files(dir)) {
    const code = fs.readFileSync(file, 'utf8')
    const at = mapOf(file, code)
    if (!at) continue
    let map: SourceMap
    try {
      map = JSON.parse(fs.readFileSync(at, 'utf8'))
    } catch {
      say(`${path.relative(dir, at)} is not valid JSON and was left out`)
      continue
    }
    const name = path.relative(dir, file).split(path.sep).join('/')
    maps.push(at)
    if (!map.sections && !map.mappings) {               // a file that only hands on others: there is nothing in it
      if (!options.keep) fs.writeFileSync(file, withoutUrl(code))
      continue
    }
    const id = idOf(code)                               // it was run twice
    if (id) {
      found.push({ name, id, map, dir: path.dirname(at) })
      continue
    }
    const built = inject(code, map, !options.keep)
    fs.writeFileSync(file, built.code)
    fs.writeFileSync(at, JSON.stringify(built.map))
    found.push({ name, id: built.id, map: built.map, dir: path.dirname(at) })
  }
  if (!found.length) {
    say(`no source maps in ${dir}. Does your build make them?`)
    if (options.strict) throw new Error(`webalert: no source maps in ${dir}`)
    return false
  }
  try {
    return await upload(found, options)
  } finally {
    // Uploaded or not: they are the source of the site, and nobody asked to publish that
    // Also those no file names any more, which Next.js leaves behind
    if (!options.keep) for (const at of [...maps, ...files(dir, /\.m?js\.map$/)]) fs.rmSync(at, { force: true })
  }
}
