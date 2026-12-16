// Run by next.sh in the app it built
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { gunzipSync } from 'node:zlib'

const got = []
const webalert = http.createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  got.push(...JSON.parse(gunzipSync(Buffer.concat(parts))).events)
  res.writeHead(202).end('{}')
}).listen(0, '127.0.0.1')
await new Promise((r) => webalert.on('listening', r))

const PORT = 3217
const app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(PORT)], {
  stdio: 'inherit', env: { ...process.env, WEBALERT_ERRORS: `http://k@127.0.0.1:${webalert.address().port}/1` },
})
const ask = (path, options) => fetch(`http://127.0.0.1:${PORT}${path}`, options)
const until = async (what, ready) => {
  for (let i = 0; i < 100; i++) {
    if (await ready()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`${what} did not happen. Sent: ${JSON.stringify(got)}`)
}
try {
  await until('the start', () => ask('/').then((r) => r.ok, () => false))
  assert.match(await (await ask('/')).text(), /It works/)
  assert.equal((await ask('/page-fails')).status, 500)
  assert.equal((await ask('/api/boom?a=1', { method: 'POST' })).status, 500)
  assert.ok((await (await ask('/api/mine', { method: 'POST' })).json()).id, 'a route shares what instrumentation.ts started')
  await until('three errors', () => got.length >= 3)
  const of = (message) => got.find((e) => e.errors.at(-1).message === message)
  const [page, route, mine] = ['the page failed', 'the route failed', 'one the route caught'].map(of)
  assert.deepEqual([page.action, page.handled], ['GET /page-fails', false])
  assert.deepEqual([route.action, route.handled, route.errors.at(-1).type], ['POST /api/boom', false, 'TypeError'])
  assert.deepEqual([mine.user, mine.handled], [{ id: 'u1' }, true])
  assert.equal(route.user, undefined, "another request's user")
  assert.equal(got.length, 3)
  console.log('Next.js: ok')
} finally {
  app.kill()
  webalert.close()
}
