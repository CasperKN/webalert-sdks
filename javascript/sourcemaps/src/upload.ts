import { gzipSync } from 'node:zlib'
import { rootOf, type SourceMap, whole } from './maps'

declare const VERSION: string

export interface Options {
  /** The app's upload key, from its settings in Webalert. WEBALERT_UPLOAD_KEY when left out. */
  key?: string
  /** The version you build, as you give it to webalert.init(). WEBALERT_RELEASE when left out. */
  release?: string
  /** Leave the source maps in what you publish. Without it they are taken out once they are uploaded. */
  keep?: boolean
  /** Fail the build when the source maps could not be uploaded. Without it that is a warning. */
  strict?: boolean
  /** Webalert's address. */
  url?: string
}

/** One built file. */
export interface File {
  name: string
  id: string
  map: SourceMap
  /** The directory it is in, which its sources are told from. */
  dir: string
}

const AT_ONCE = 6
const TRIES = 4
const TIMEOUT_MS = 60_000
const SIZE_MAX = 20 * 1024 * 1024

export const keyOf = (options: Options) => (options.key || process.env.WEBALERT_UPLOAD_KEY || '').trim()
export const say = (message: string) => console.log(`webalert: ${message}`)

class Refused extends Error {}

async function ask(options: Options, method: string, path: string, body: string | Uint8Array): Promise<any> {
  const url = `${(options.url || process.env.WEBALERT_URL || 'https://api.web-alert.io').replace(/\/$/, '')}/api/error-maps/${path}`
  for (let n = 1; ; n++) {
    let wait = 1000 * 2 ** (n - 1)
    let said = ''
    try {
      const answer = await fetch(url, {
        method, body: body as any, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error', headers: {
          authorization: `Bearer ${keyOf(options)}`, 'user-agent': `webalert-sourcemaps/${VERSION}`,
          'content-type': typeof body === 'string' ? 'application/json' : 'application/gzip',
        },
      })
      if (answer.ok) return answer.status === 204 ? null : await answer.json()
      const told = await answer.json().then((x: any) => (typeof x.detail === 'string' ? x.detail : ''), () => '')
      said = told || `Webalert answered ${answer.status}`
      if (answer.status < 500 && answer.status !== 429 && answer.status !== 408 && !(answer.status === 404 && !told)) throw new Refused(said)
      wait = Math.min(Number(answer.headers.get('retry-after')) * 1000 || wait, 30_000)
    } catch (error) {
      if (error instanceof Refused) throw error
      said = said || `${new URL(url).host} could not be reached (${(error as any).cause?.code || (error as Error).message})`
    }
    if (n >= TRIES) throw new Error(said)
    await new Promise((r) => setTimeout(r, wait))
  }
}

/**
 * Uploads the maps Webalert does not have yet. Never throws unless `strict` is set: a site can go out when Webalert is
 * away. Returns whether all is there.
 */
export async function upload(files: File[], options: Options, cwd = process.cwd()): Promise<boolean> {
  const root = rootOf(cwd)
  try {
    if (!files.length) return true
    const byId = new Map(files.map((f) => [f.id, f]))
    const { app, missing } = await ask(options, 'POST', 'check', JSON.stringify({ ids: [...byId.keys()] }))
    const left: string[] = [...missing]
    const tooBig: string[] = []
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let id = left.shift(); id; id = left.shift()) {
        const file = byId.get(id)!
        const body = gzipSync(JSON.stringify(whole(file.map, file.dir, root, cwd)), { level: 6 })
        if (body.length > SIZE_MAX) tooBig.push(file.name)
        else await ask(options, 'PUT', id, body)
      }
    }))
    const release = options.release || process.env.WEBALERT_RELEASE || ''
    const listed = files.filter((f) => !tooBig.includes(f.name)).map(({ name, id }) => ({ name, id }))
    if (listed.length) await ask(options, 'POST', 'release', JSON.stringify({ release, files: listed }))
    const sent = missing.length - tooBig.length
    const many = (n: number) => `${n} source map${n === 1 ? '' : 's'}`
    say(`${many(listed.length)} for ${app}${release ? ` ${release}` : ''}: ${sent === listed.length ? 'uploaded' : sent ? `${sent} uploaded, the rest were there` : 'all were there already'}`)
    for (const name of tooBig) say(`the source map of ${name} is over 20 MB compressed and was not uploaded`)
    return !tooBig.length
  } catch (error) {
    const message = `the source maps were not uploaded. ${(error as Error).message}`
    if (options.strict) throw new Error(`webalert: ${message}`)
    console.warn(`webalert: ${message}`)
    return false
  }
}
