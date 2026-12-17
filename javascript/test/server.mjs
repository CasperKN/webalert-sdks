// A Webalert to send to: it keeps what it was sent and answers what a test tells it to.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

export async function webalert() {
  const requests = []
  const answers = []
  const state = { delay: 0 }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' }
      if (req.method !== 'POST') return res.writeHead(204, cors).end()
      const body = Buffer.concat(chunks)
      const { events } = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body)
      const [status, headers] = answers.shift() || [202, {}]
      requests.push({ status, events, headers: req.headers, url: req.url })
      if (state.delay) await sleep(state.delay)
      res.writeHead(status, { ...cors, ...headers }).end(JSON.stringify(status === 202 ? { ids: [] } : { error: 'said why' }))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const seen = () => {
    // As Webalert does: a request that comes again is counted once
    const first = new Set()
    return requests.filter((r) => r.status === 202 && !first.has(r.events[0].id) && first.add(r.events[0].id)).flatMap((r) => r.events)
  }
  return {
    requests, answers, state, address: `http://wep_key@127.0.0.1:${server.address().port}/app1`, port: server.address().port,
    get events() { return seen() },
    async wait(n = 1, ms = 8000) {
      const until = Date.now() + ms
      while (seen().length < n && Date.now() < until) await sleep(20)
      if (seen().length < n) throw new Error(`${seen().length} of ${n} events came`)
      return seen()
    },
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const dirs = []
process.on('exit', () => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

/** Run a program of its own, with the packages installed as an app has them. {code, out, err} */
export function run(source, { name = 'app.mjs', env = {}, args = [], files = {} } = {}) {
  const dir = mkdtempSync(join(ROOT, 'test', '.app-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'node_modules', '@webalert'), { recursive: true })
  symlinkSync(join(ROOT, 'node'), join(dir, 'node_modules', '@webalert', 'node'))
  for (const [file, text] of Object.entries({ ...files, [name]: source })) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  const child = spawn(process.execPath, [...args, join(dir, name)], { cwd: dir, env: { ...process.env, WEBALERT_ERRORS: '', NODE_ENV: '', ...env } })
  let out = ''
  let err = ''
  child.stdout.on('data', (c) => (out += c))
  child.stderr.on('data', (c) => (err += c))
  return new Promise((done) => {
    const late = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.on('close', (code) => {
      clearTimeout(late)
      done({ code, out, err })
    })
  })
}
