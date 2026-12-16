import assert from 'node:assert/strict'
import { SourceMap } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { build, transform } from 'esbuild'
import { ROOT } from './server.mjs'

const { outputFiles } = await build({
  entryPoints: [join(ROOT, 'sourcemaps', 'src', 'maps.ts')], bundle: true, platform: 'node', format: 'cjs', write: false,
})
const lib = { exports: {} }
new Function('module', 'exports', 'require', outputFiles[0].text)(lib, lib.exports, process.getBuiltinModule?.('module').createRequire(import.meta.url) || (await import('node:module')).createRequire(import.meta.url))
const { idOf, inject, mapUrlOf, shifted } = lib.exports

const SOURCE = 'function pay(cart) {\n  return cart.total.cents\n}\nglobalThis.pay = pay\n'
const made = async (banner = '') => {
  const { code, map } = await transform(SOURCE, { minify: true, sourcemap: 'external', sourcefile: 'pay.js', banner })
  return { code, map: JSON.parse(map) }
}
const placeOf = (code, map, what) => {
  const before = code.slice(0, code.indexOf(what)).split('\n')
  const at = new SourceMap(map).findEntry(before.length - 1, before.at(-1).length)
  return [at.originalLine, at.originalColumn]
}

for (const first of ['', '"use strict";', "'use client'\n", '#!/usr/bin/env node\n', '/*! Shop 1.0 */\n', '// Shop\n"use strict";"use client";', '// Shop']) {
  test(`the id goes in after ${JSON.stringify(first) || 'nothing'}, and the map with it`, async () => {
    const { code, map } = await made(first === '// Shop' ? '// Shop\n' : first)
    const out = inject(code, map, true)
    assert.equal(idOf(out.code), out.id)
    assert.ok(out.code.startsWith(first))
    assert.deepEqual(placeOf(out.code, out.map, '.cents'), placeOf(code, map, '.cents'))
    assert.deepEqual(placeOf(out.code, out.map, 'globalThis.pay'), placeOf(code, map, 'globalThis.pay'))
    const world = vm.createContext({})
    vm.runInContext(out.code, world, { filename: 'https://shop.example/pay.js' })
    const [[stack, id]] = Object.entries(vm.runInContext('__webalertMaps', world))
    assert.equal(id, out.id)
    assert.match(stack, /https:\/\/shop\.example\/pay\.js:\d+:\d+/)
    assert.deepEqual(inject(code, map, true).id, out.id, 'the same build, the same id')
    if (/use strict/.test(first)) assert.throws(() => vm.runInContext(out.code.replace(/function pay/, 'undeclared=1;$&'), world), /undeclared/)
  })
}

test('the comment that names the map goes, and text that looks like it stays', async () => {
  const { map } = await made()
  const code = 'a="//# sourceMappingURL=no.map";\n//# sourceMappingURL=a.js.map\n'
  assert.equal(mapUrlOf(code), 'a.js.map')
  const { code: out } = inject(code, { ...map, mappings: 'AAAA' }, true)
  assert.ok(out.includes('no.map') && !out.includes('a.js.map'))
  assert.ok(inject(code, map, false).code.includes('a.js.map'))
  assert.equal(mapUrlOf('a=1'), undefined)
})

test('a map in sections moves along', () => {
  const map = (mappings) => ({ version: 3, sources: ['a.js'], names: [], mappings })
  const whole = { version: 3, sections: [
    { offset: { line: 0, column: 0 }, map: map('AAAA,IAAI') }, { offset: { line: 0, column: 9 }, map: map('AAAA') },
    { offset: { line: 4, column: 0 }, map: map('AAAA') },
  ] }
  const { sections } = shifted(whole, 0, 2, 100)
  assert.deepEqual(sections.map((s) => s.offset), [{ line: 0, column: 0 }, { line: 0, column: 109 }, { line: 4, column: 0 }])
  assert.equal(sections[0].map.mappings, 'AAAA,wGAAI')
})
