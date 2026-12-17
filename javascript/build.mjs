// Builds both packages into node/dist and browser/dist: node build.mjs (after tsc has checked the types)
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const version = (p) => JSON.parse(readFileSync(`${p}/package.json`)).version
const options = (p) => ({ bundle: true, define: { VERSION: JSON.stringify(version(p)) }, legalComments: 'none', logLevel: 'warning' })
for (const p of ['node', 'browser', 'sourcemaps']) rmSync(`${p}/dist`, { recursive: true, force: true })

await build({ ...options('node'), entryPoints: ['node/src/index.ts'], outfile: 'node/dist/index.cjs', platform: 'node', target: 'node18', format: 'cjs' })
await build({ ...options('node'), entryPoints: ['node/src/edge.ts'], outfile: 'node/dist/edge.mjs', format: 'esm' })
// One copy of the state, however the app imports it: the ES module only hands on what the other one has
const names = Object.keys((await import('node:module')).createRequire(import.meta.url)('./node/dist/index.cjs')).filter((n) => !n.startsWith('_'))
copyFileSync('node/src/test.cjs', 'node/dist/test.cjs')
writeFileSync('node/dist/index.mjs', `import webalert from './index.cjs'\nexport const { ${names.join(', ')} } = webalert\nexport default webalert\n`)

const browser = { ...options('browser'), target: 'es2020', minify: true, external: ['@webalert/browser', 'react'] }
await build({ ...browser, entryPoints: ['index', 'react', 'vue'].map((n) => `browser/src/${n}.ts`), outdir: 'browser/dist', format: 'esm' })
await build({ ...browser, entryPoints: ['browser/src/index.ts'], outfile: 'browser/dist/webalert.min.js', format: 'iife', globalName: 'webalert' })

const tool = { ...options('sourcemaps'), platform: 'node', target: 'node18' }
const parts = ['index', 'vite', 'webpack'].map((n) => `sourcemaps/src/${n}.ts`)
await build({ ...tool, entryPoints: parts, outdir: 'sourcemaps/dist', format: 'esm', outExtension: { '.js': '.mjs' } })
// require('@webalert/sourcemaps/webpack') is the plugin itself
const itself = { js: 'if (module.exports.default) module.exports = Object.assign(module.exports.default, { default: module.exports.default });' }
await build({ ...tool, entryPoints: parts, outdir: 'sourcemaps/dist', format: 'cjs', outExtension: { '.js': '.cjs' }, footer: itself })
await build({ ...tool, entryPoints: ['sourcemaps/src/cli.ts'], outfile: 'sourcemaps/dist/cli.cjs', format: 'cjs', banner: { js: '#!/usr/bin/env node' } })
chmodSync('sourcemaps/dist/cli.cjs', 0o755)

// Types: what tsc makes of everything, with each package's own copy of the core
rmSync('types', { recursive: true, force: true })
execFileSync('npx', ['tsc', '--noEmit', 'false', '--declaration', '--emitDeclarationOnly', '--stripInternal', '--outDir', 'types', '--rootDir', '.'], { stdio: 'inherit' })
// With the extensions, which TypeScript wants in an ES module
const typesOf = (file) => readFileSync(`types/${file}.d.ts`, 'utf8').replace(/(['"])(?:\.\.\/\.\.\/core|\.)\/(\w+)\1/g,
  (_, q, name) => `${q}${file.startsWith('core/') ? '.' : './core'}/${name}.js${q}`)
for (const p of ['node', 'browser']) {
  mkdirSync(`${p}/dist/core`, { recursive: true })
  for (const n of ['client', 'scrub', 'stack']) writeFileSync(`${p}/dist/core/${n}.d.ts`, typesOf(`core/${n}`))
  for (const n of p === 'node' ? ['index'] : ['index', 'react', 'vue']) writeFileSync(`${p}/dist/${n}.d.ts`, typesOf(`${p}/src/${n}`))
  copyFileSync('../LICENSE', `${p}/LICENSE`)
}
// An ES module has a default export too. Each function by name: a module whose types import themselves is an error in TypeScript
const ours = readFileSync('node/dist/index.d.ts', 'utf8')
const all = [...ours.matchAll(/^export declare function (\w+)/gm)].map(([, name]) => `    ${name}: typeof ${name};\n`)
writeFileSync('node/dist/index.d.mts', `${ours}declare const webalert: {\n${all.join('')}};\nexport default webalert;\n`)
for (const n of ['index', 'vite', 'webpack', 'upload', 'maps', 'dir']) {
  const text = readFileSync(`types/sourcemaps/src/${n}.d.ts`, 'utf8')
  for (const [to, js] of [['ts', 'js'], ['mts', 'mjs']]) {
    writeFileSync(`sourcemaps/dist/${n}.d.${to}`, text.replace(/(['"])\.\/(\w+)\1/g, `$1./$2.${js}$1`))
  }
}
copyFileSync('../LICENSE', 'sourcemaps/LICENSE')
rmSync('types', { recursive: true, force: true })

const size = gzipSync(readFileSync('browser/dist/webalert.min.js'), { level: 9 }).length
console.log(`browser: ${size} bytes compressed`)
if (size > 10 * 1024) throw new Error('The browser package is over 10 KB compressed')
