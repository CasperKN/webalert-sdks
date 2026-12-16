import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { ROOT } from './server.mjs'

const load = async (name) => {
  const { outputFiles } = await build({ entryPoints: [join(ROOT, 'core', `${name}.ts`)], bundle: true, format: 'esm', write: false })
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
}
const { scrubText, scrubValue } = await load('scrub')
const { parseStack, readErrors, text } = await load('stack')
const { plain, readAddress } = await load('client')

test('the scrubbing every SDK must do', () => {
  const cases = JSON.parse(readFileSync(join(ROOT, '..', 'shared', 'scrub.json')))
  for (const c of cases.text) assert.equal(scrubText(c.in, new Set(c.keep)), c.out, c.in)
  for (const c of cases.value) assert.deepEqual(scrubValue(c.in, new Set(c.keep)), c.out, JSON.stringify(c.in))
})

test('hostile text does not take long', () => {
  for (const c of ['a', 'a.', '1', '1 ', 'a:', ':', 'a@', '-', 'token', '"', 'token="', '/', ' ', 'eyJ', '1.', 'a=']) {
    const began = performance.now()
    scrubText(c.repeat(8000 / c.length), new Set())
    parseStack(`    at ${c.repeat(1900 / c.length)}\n`.repeat(50))
    parseStack(`${c.repeat(1900 / c.length)}@x\n`.repeat(50))
    parseStack(`at ${c.repeat(200000 / c.length)}x\n`)
    const took = performance.now() - began
    assert.ok(took < 300, `${JSON.stringify(c)} took ${took} ms`)
  }
})

test('stacks of every browser', () => {
  const of = (stack) => parseStack(stack).map((f) => [f.file, f.line, f.column, f.function])
  assert.deepEqual(of(`TypeError: x
    at create (https://shop.example/assets/a-1.js:4:7)
    at async Promise.all (index 0)
    at async Shop.pay [as go] (file:///app/shop.js:9:1)
    at new Orders (/app/orders.js:2:3)
    at https://shop.example/b.js:1:200
    at Array.map (<anonymous>)
    at eval (eval at run (/app/e.js:1:2), <anonymous>:3:4)
    at C:\\app\\win.js:5:6
    at node:internal/process/task_queues:95:5`), [
    ['node:internal/process/task_queues', 95, 5, undefined], ['C:\\app\\win.js', 5, 6, undefined], ['https://shop.example/b.js', 1, 200, undefined],
    ['/app/orders.js', 2, 3, 'Orders'], ['/app/shop.js', 9, 1, 'Shop.pay'], ['https://shop.example/assets/a-1.js', 4, 7, 'create']])
  assert.deepEqual(of('create@https://shop.example/a.js:4:7\n@https://shop.example/a.js:9:1\nasync*run@https://shop.example/a.js:12:3\n[native code]\n'), [
    ['https://shop.example/a.js', 12, 3, 'run'], ['https://shop.example/a.js', 9, 1, undefined], ['https://shop.example/a.js', 4, 7, 'create']])
})

test('causes, groups and what is no error', () => {
  class PaymentFailed extends Error {}
  const error = new PaymentFailed('no answer', { cause: new TypeError('socket', { cause: 'closed' }) })
  assert.deepEqual(readErrors(error, true).map((e) => [e.type, e.message]), [[undefined, 'closed'], ['TypeError', 'socket'], ['PaymentFailed', 'no answer']])
  assert.equal(readErrors(error, false)[2].type, 'Error')
  const loop = new Error('a')
  loop.cause = loop
  assert.equal(readErrors(loop, true).length, 1)
  assert.equal(readErrors(new AggregateError([new Error('x'), 'y'], 'all failed'), true)[0].message, 'all failed (Error: x; y)')
  for (const [value, said] of [['s', 's'], [undefined, 'undefined'], [null, 'null'], [{ a: 1 }, '{"a":1}'], [7n, '7'], [Symbol('q'), 'Symbol(q)']]) assert.equal(text(value), said)
  try {
    new URL('nope')
  } catch (e) {
    // As this Node prints it: before 20, with its code
    assert.equal(readErrors(e, true)[0].type, e.stack.split(': ')[0])
  }
})

test('any value becomes JSON', () => {
  const loop = { deep: {} }
  loop.deep.loop = loop
  const out = plain({ loop, n: NaN, big: 5n, f() {}, d: new Date(0), m: new Map([['a', 1]]), s: new Set([1]), b: new Uint8Array(3), bad: { get x() { throw new Error('no') } } })
  JSON.stringify(out)
  assert.deepEqual([out.n, out.big, out.f, out.d, out.m, out.s, out.b, out.bad], ['NaN', '5', undefined, '1970-01-01T00:00:00.000Z', { a: 1 }, [1], '<3 bytes>', '<could not be read>'])
})

test('addresses', () => {
  assert.deepEqual(readAddress('https://wep_a@errors.web-alert.io/x'), ['https://errors.web-alert.io/v1/events', 'wep_a'])
  for (const bad of ['', 'x', 'https://errors.web-alert.io/x', 'ftp://a@b/c', 'https://a:b@c/d', 'https://a@']) assert.throws(() => readAddress(bad))
})

test('browsers agree on who failed', () => {
  const places = (stack) => parseStack(stack).map((f) => f.function ?? '')
  const url = 'https://shop.example/a.js'
  assert.deepEqual(places(`pay@${url}:1:2\nstart@${url}:2:2\nsetTimeout handler*@${url}:3:3\n`), ['start', 'pay'])
  assert.deepEqual(places(`pay@${url}:1:2\nasync*start@${url}:2:2\n`), ['start', 'pay'])
  assert.deepEqual(places(`pay@${url}:1:2\nglobal code@${url}:2:2`), ['', 'pay'])
})
