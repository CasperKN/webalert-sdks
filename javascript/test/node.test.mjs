import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { run, webalert } from './server.mjs'

const app = (w, body) => `import * as webalert from '@webalert/node'\nwebalert.init('${w.address}')\n${body}`

async function using(work) {
  const w = await webalert()
  try {
    await work(w)
  } finally {
    w.close()
  }
}
const it = (name, work) => test(name, { timeout: 60_000 }, () => using(work))

// --- What an event holds ---

it('an error, its cause and its code', async (w) => {
  const { code, err } = await run(app(w, `
class PaymentFailed extends Error {}
function price(sku) {
  throw new TypeError('no price for ' + sku)
}
try {
  try { price('b') } catch (cause) { throw new PaymentFailed('not paid', { cause }) }
} catch (e) {
  const id = webalert.capture(e, { tags: { shop: 'dk', none: null }, extra: { n: 1, password: 'hunter22' } })
  if (!id || webalert.capture(e)) process.exit(3)
}
`))
  assert.equal(code, 0, err)
  const [e] = await w.wait()
  assert.deepEqual(e.errors.map((x) => [x.type, x.message]), [['TypeError', 'no price for b'], ['PaymentFailed', 'not paid']])
  const last = e.errors[0].frames.at(-1)
  assert.equal(last.function, 'price')
  assert.equal(last.code.trim(), "throw new TypeError('no price for ' + sku)")
  assert.equal(last.before.at(-1), 'function price(sku) {')
  assert.deepEqual([e.platform, e.handled, e.level, e.tags, e.extra], ['node', true, 'error', { shop: 'dk' }, { n: 1, password: '[hidden]' }])
  assert.match(e.runtime, /^Node\.js \d+/)
  assert.match(e.sdk, /^webalert-node \d/)
  assert.ok(e.server)
  assert.equal(w.requests[0].headers.authorization, 'Bearer wep_key')
  assert.equal(w.requests[0].url, '/v1/events')
  assert.equal(w.events.length, 1)
})

it('where it runs is production unless it is said', async (w) => {
  await run(app(w, `webalert.capture(new Error('a'))`))
  await run(app(w, `webalert.capture(new Error('b'))`), { env: { NODE_ENV: 'staging' } })
  assert.deepEqual((await w.wait(2)).map((e) => e.environment), ['production', 'staging'])
})

test('its command has a name of its own', () => {
  // Given as a text, npm calls it after the package: "node", which every npm script would then run instead of Node
  const pkg = JSON.parse(readFileSync(new URL('../node/package.json', import.meta.url)))
  assert.deepEqual(Object.keys(pkg.bin), ['webalert-node'])
})

it('the test command says what happened', async (w) => {
  const ask = async (...args) => {
    const { code, out, err } = await run(`import { spawnSync } from 'node:child_process'
const r = spawnSync(process.execPath, ['node_modules/@webalert/node/dist/test.cjs', ...${JSON.stringify(args)}], { encoding: 'utf8' })
console.log(r.stdout + r.stderr); process.exit(r.status)`)
    return [code, (out + err).trim()]
  }
  assert.deepEqual(await ask(w.address), [0, 'Sent. It shows up in Webalert within a few seconds.'])
  assert.equal((await w.wait())[0].errors[0].type, 'WebalertTestError')
  w.answers.push([403, {}])
  assert.deepEqual(await ask(w.address), [1, 'webalert: errors are not sent. said why'])
  const [code, said] = await ask('nonsense')
  assert.equal(code, 2)
  assert.equal(said.match(/address is wrong/g).length, 1)
  assert.match((await ask())[1], /^Give the address/)
})

it('require and import are the same SDK', async (w) => {
  const { out } = await run(`
import { createRequire } from 'node:module'
import { init } from '@webalert/node'
import whole from '@webalert/node'
const r = createRequire(import.meta.url)('@webalert/node')
init('${w.address}')
console.log(r.init === init && whole.init === init, !!r.capture(new Error('x')))`)
  assert.equal(out, 'true true\n')
  await w.wait()
})

it('scopes do not mix', async (w) => {
  await run(app(w, `
webalert.setTag('all', 1)
await Promise.all([1, 2, 3].map((n) => webalert.scope('job ' + n, async () => {
  webalert.setTag('n', n); webalert.setUser(n); webalert.addBreadcrumb('in ' + n)
  await new Promise((r) => setTimeout(r, 20))
  webalert.capture('text ' + n, { level: 'warning' })
})))
console.log('outside'); webalert.capture('outside')`))
  const events = await w.wait(4)
  for (const n of [1, 2, 3]) {
    const e = events.find((x) => x.message === `text ${n}`)
    assert.deepEqual([e.action, e.tags, e.user, e.breadcrumbs.map((b) => b.message), e.level, e.errors],
      [`job ${n}`, { all: '1', n: String(n) }, { id: String(n) }, [`in ${n}`], 'warning', undefined])
  }
  const outside = events.find((x) => x.message === 'outside')
  assert.deepEqual([outside.tags, outside.action, outside.breadcrumbs.map((b) => b.message)], [{ all: '1' }, undefined, ['outside']])
})

it('beforeSend changes and drops, and when it fails nothing is sent', async (w) => {
  const { err } = await run(`import * as webalert from '@webalert/node'
webalert.init('${w.address}', { release: '1.2', beforeSend: (event, error) => {
  webalert.capture(new Error('no loop'))
  if (error.message === 'drop') return null
  if (error.message === 'fail') throw new Error('oops')
  return { ...event, tags: { changed: 'yes' } }
} })
for (const m of ['drop', 'fail', 'keep']) webalert.capture(new Error(m))`)
  const events = await w.wait()
  assert.deepEqual(events.map((e) => [e.errors[0].message, e.tags, e.release]), [['keep', { changed: 'yes' }, '1.2']])
  assert.match(err, /beforeSend failed/)
})

// --- It never harms the app ---

for (const address of ['', 'nonsense', 'https://errors.web-alert.io/no-key']) {
  test(`address "${address}" costs nothing`, async () => {
    const { code, out } = await run(`import * as webalert from '@webalert/node'
webalert.init(${JSON.stringify(address)})
webalert.setUser(1); webalert.setTag('a', 1); webalert.addBreadcrumb('x')
console.log(webalert.capture(new Error('x')), await webalert.flush(), webalert.scope('a', () => 7))`)
    assert.deepEqual([code, out], [0, 'undefined true 7\n'])
  })
}

it('an uncaught error ends the process as it always did, and is sent', async (w) => {
  const plain = await run(`throw new Error('the end')`)
  const { code, err } = await run(app(w, `throw new Error('the end')`))
  assert.equal(code, plain.code)
  assert.match(err, /throw new Error\('the end'\)\n\s+\^\n\nError: the end\n/)
  const [e] = await w.wait()
  assert.deepEqual([e.handled, e.level, e.errors[0].message], [false, 'fatal', 'the end'])
})

it('a rejection nobody handles', async (w) => {
  const { code, err } = await run(app(w, `setInterval(() => {}, 1000); Promise.reject(new Error('nobody'))`))
  assert.equal(code, 1)
  assert.match(err, /Error: nobody/)
  assert.equal((await w.wait())[0].errors[0].message, 'nobody')
})

it('an app that handles those itself still does', async (w) => {
  const { code, out } = await run(app(w, `
process.on('uncaughtException', (e) => console.log('mine', e.message))
process.on('unhandledRejection', (e) => console.log('mine too', e.message))
setTimeout(() => { throw new Error('a') }, 5)
setTimeout(() => Promise.reject(new Error('b')), 20)
setTimeout(() => console.log('alive'), 60)`))
  assert.deepEqual([code, out], [0, 'mine a\nmine too b\nalive\n'])
  assert.deepEqual((await w.wait(2)).map((e) => e.errors[0].message).sort(), ['a', 'b'])
})

it('a listener that is taken away again leaves Node as it was', async (w) => {
  const { code } = await run(app(w, `
const mine = () => {}
process.on('unhandledRejection', mine); process.off('unhandledRejection', mine)
setTimeout(() => Promise.reject(new Error('b')), 20); setTimeout(() => {}, 500)`))
  assert.equal(code, 1)
  await w.wait()
})

it('process.exit() sends what is queued', async (w) => {
  const { code } = await run(app(w, `webalert.capture(new Error('a')); webalert.capture('b'); process.exit(4)`))
  assert.equal(code, 4)
  await w.wait(2)
})

it('an exit waits at most two seconds, and not at all when there is nothing', async (w) => {
  w.state.delay = 20_000
  let began = Date.now()
  await run(app(w, `webalert.capture('x'); process.exit(0)`))
  assert.ok(Date.now() - began < 4500 && Date.now() - began > 1500, `${Date.now() - began} ms`)
  began = Date.now()
  await run(app(w, `setTimeout(() => {}, 10)`))
  assert.ok(Date.now() - began < 1500)
})

it('a process with an error ends by itself', async (w) => {
  const began = Date.now()
  await run(app(w, `webalert.capture(new Error('x'))`))
  assert.ok(Date.now() - began < 3000)
  await w.wait()
})

it('a slow Webalert does not slow the app, and a full queue says so', async (w) => {
  w.state.delay = 300
  const { out, err } = await run(app(w, `
const began = performance.now()
for (let i = 0; i < 300; i++) webalert.capture('different ' + i)
console.log(performance.now() - began < 300)
await webalert.flush(10000)`))
  assert.equal(out, 'true\n')
  assert.ok(w.events.length <= 150 && w.events.length >= 100, `${w.events.length}`)
  assert.match(err, /too many came at once/)
})

it('a storm is counted', async (w) => {
  const { out } = await run(app(w, `
function fail(i) { throw new Error('bad ' + i) }
const began = performance.now()
for (let i = 0; i < 20000; i++) try { fail(i) } catch (e) { webalert.capture(e) }
console.log((performance.now() - began) / 20000)`))
  const events = await w.wait(6)
  assert.equal(events.reduce((n, e) => n + (e.count || 1), 0), 20000)
  assert.ok(events.length < 10 && Number(out) < 0.2, `${events.length} events, ${out} ms each`)
})

it('nobody answers', async () => {
  const { code, err } = await run(`import * as webalert from '@webalert/node'
webalert.init('http://k@127.0.0.1:9/a')
webalert.capture(new Error('x'))
console.log(await webalert.flush(700))`)
  assert.equal(code, 0, err)
})

it('what Webalert answers', async (w) => {
  w.answers.push([404], [429, { 'Retry-After': '1' }], [202])
  const first = await run(app(w, `webalert.capture('a'); console.log(await webalert.flush(8000))`))
  assert.equal(first.out, 'true\n')
  assert.equal(new Set(w.requests.map((r) => r.events[0].id)).size, 1)
  assert.equal(w.requests.length, 3)

  w.answers.push([413], [202])
  await run(app(w, `webalert.capture('big', { extra: { a: 1 } }); await webalert.flush()`))
  assert.equal(w.events.at(-1).extra, undefined)

  const before = w.requests.length
  w.answers.push([403])
  const refused = await run(app(w, `webalert.capture('a'); await webalert.flush(); webalert.capture('b'); await webalert.flush()`))
  assert.equal(w.requests.length, before + 1)
  assert.match(refused.err, /errors are not sent\. said why/)
})

it('its thread at the exit does not start the app again', async (w) => {
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const file = `${mkdtempSync('/tmp/webalert-')}/first.cjs`
  writeFileSync(file, `console.log('started'); const w = require(process.env.SDK); w.init('${w.address}')`)
  const { out } = await run(`import webalert from '@webalert/node'; webalert.capture('x'); process.exit(0)`, {
    env: { NODE_OPTIONS: `--require ${file}`, SDK: new URL('../node/dist/index.cjs', import.meta.url).pathname } })
  await w.wait()
  assert.ok(out.startsWith('started'))
})

// --- Frameworks ---

const ask = `
const get = async (path, o) => (await fetch('http://127.0.0.1:' + port + path, o)).status`

for (const express of ['express4', 'express']) {
  for (const own of [false, true]) {
    it(`${express}${own ? ', with its own error handler' : ''}`, async (w) => {
      const { out, err } = await run(app(w, `
import express from '${express}'
const app = express(); const orders = express.Router()
app.use((req, res, next) => { webalert.setUser(req.headers['x-user']); next() })
orders.get('/:id', (req, res) => { webalert.addBreadcrumb('order ' + req.params.id); throw new Error('order ' + req.params.id) })
orders.get('/:id/later', async (req, res, next) => { await 1; next(new TypeError('later')) })
app.use('/orders', orders)
app.get('/teapot', () => { throw Object.assign(new Error('known'), { status: 418 }) })
${own ? `app.use((error, req, res, next) => res.status(error.status || 500).json({ mine: true }))` : ''}
const server = app.listen(0, '127.0.0.1', async () => {
  const { port } = server.address(); ${ask}
  console.log(await get('/orders/7?token=abc', { headers: { 'x-user': 'jo', authorization: 'Bearer x' } }), await get('/orders/8/later'), await get('/teapot'), await get('/nowhere'))
  server.close(); server.closeAllConnections()
})`))
      assert.equal(out, '500 500 418 404\n', err)
      const [a, b] = await w.wait(2)
      assert.deepEqual([a.action, a.handled, a.user, a.breadcrumbs.map((x) => x.message)], ['GET /orders/:id', false, { id: 'jo' }, ['order 7']])
      assert.match(a.request.url, /^http:\/\/127\.0\.0\.1:\d+\/orders\/7$/)
      assert.deepEqual([a.request.query, a.request.headers.authorization], ['token=[hidden]', '[hidden]'])
      assert.deepEqual([b.action, b.errors[0].type, b.user], ['GET /orders/:id/later', 'TypeError', undefined])
      assert.equal(w.events.length, 2)
      if (!own) assert.match(err, /Error: order 7/)
    })
  }
}

for (const fastify of ['fastify4', 'fastify']) {
  for (const own of [false, true]) {
    it(`${fastify}${own ? ', with its own error handler' : ''}`, async (w) => {
      const { out, err } = await run(app(w, `
import Fastify from '${fastify}'
const app = Fastify()
${own ? `app.setErrorHandler((error, req, reply) => reply.code(error.statusCode || 500).send({ mine: true }))` : ''}
app.register(async (child) => { child.get('/:id', async (req) => { webalert.setTag('id', req.params.id); throw new Error('order') }) }, { prefix: '/orders' })
app.get('/known', async () => { throw Object.assign(new Error('known'), { statusCode: 422 }) })
await app.listen({ port: 0, host: '127.0.0.1' })
const { port } = app.server.address(); ${ask}
console.log(await get('/orders/7'), await get('/known'), await get('/nowhere'))
app.server.closeAllConnections(); await app.close()`))
      assert.equal(out, '500 422 404\n', err)
      const [e] = await w.wait()
      assert.deepEqual([e.action, e.handled, e.tags], ['GET /orders/:id', false, { id: '7' }])
      assert.equal(w.events.length, 1)
    })
  }
}

it('two copies of the file are one SDK', async (w) => {
  // A bundler can make a second one
  await run(app(w, `
import { copyFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
const copy = tmpdir() + '/webalert-copy-' + process.pid + '.cjs'
copyFileSync(createRequire(import.meta.url).resolve('@webalert/node'), copy)
const other = createRequire(import.meta.url)(copy)
if (other.capture === webalert.capture) throw new Error('not a copy')
other.setTag('from', 'the copy'); other.capture(new Error('copied')); await webalert.flush()`))
  const [e] = await w.wait()
  assert.deepEqual([e.errors[0].message, e.tags.from], ['copied', 'the copy'])
})

it('what the Edge runtime gets has the same names', async () => {
  const names = async (file) => Object.keys(await import(file)).filter((n) => n !== 'default').sort()
  assert.deepEqual(await names('../node/dist/edge.mjs'), await names('../node/dist/index.mjs'))
})

it('what Next.js calls', async (w) => {
  await run(app(w, `
await webalert.onRequestError(Object.assign(new Error('page'), { digest: '12' }), { path: '/blog/a?b=1', method: 'GET', headers: { host: 'x.example', cookie: 'a=b' } },
  { routerKind: 'App Router', routePath: '/blog/[slug]', routeType: 'render' })
process.kill(process.pid, 'SIGKILL')`))
  const [e] = await w.wait()
  assert.deepEqual([e.action, e.request, e.extra], ['GET /blog/[slug]',
    { method: 'GET', url: 'http://x.example/blog/a', query: 'b=1', headers: { host: 'x.example', cookie: '[hidden]' } },
    { digest: '12', router: 'App Router', type: 'render' }])
})

it('plain http, and the calls it made', async (w) => {
  await run(app(w, `
import http from 'node:http'
const other = http.createServer((q, s) => s.end('x')).listen(0, '127.0.0.1')
await new Promise((r) => other.on('listening', r))
const to = 'http://127.0.0.1:' + other.address().port
const server = http.createServer(async (req, res) => {
  await fetch(to + '/fetched?a=1'); await new Promise((r) => http.get(to + '/got', (x) => x.resume().on('end', r)))
  webalert.capture(new Error('mine')); res.end()
}).listen(0, '127.0.0.1', async () => { await fetch('http://127.0.0.1:' + server.address().port + '/a?b=1'); await webalert.flush(); process.exit() })`))
  const [e] = await w.wait()
  assert.equal(e.action, 'GET /a')
  assert.deepEqual(e.breadcrumbs.map((b) => b.message.replace(/:\d+/, '')), ['GET http://127.0.0.1/fetched', 'GET http://127.0.0.1/got'])
})
