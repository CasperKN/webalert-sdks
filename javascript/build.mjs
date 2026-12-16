// Builds both packages into node/dist and browser/dist: node build.mjs (after tsc has checked the types)
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const version = (p) => JSON.parse(readFileSync(`${p}/package.json`)).version
const options = (p) => ({ bundle: true, define: { VERSION: JSON.stringify(version(p)) }, legalComments: 'none', logLevel: 'warning' })
for (const p of ['node', 'browser']) rmSync(`${p}/dist`, { recursive: true, force: true })

await build({ ...options('node'), entryPoints: ['node/src/index.ts'], outfile: 'node/dist/index.cjs', platform: 'node', target: 'node18', format: 'cjs' })
await build({ ...options('node'), entryPoints: ['node/src/edge.ts'], outfile: 'node/dist/edge.mjs', format: 'esm' })
// One copy of the state, however the app imports it: the ES module only hands on what the other one has
const names = Object.keys((await import('node:module')).createRequire(import.meta.url)('./node/dist/index.cjs')).filter((n) => !n.startsWith('_'))
copyFileSync('node/src/test.cjs', 'node/dist/test.cjs')
writeFileSync('node/dist/index.mjs', `import webalert from './index.cjs'\nexport const { ${names.join(', ')} } = webalert\nexport default webalert\n`)

const browser = { ...options('browser'), target: 'es2020', minify: true, external: ['@webalert/browser', 'react'] }
await build({ ...browser, entryPoints: ['index', 'react', 'vue'].map((n) => `browser/src/${n}.ts`), outdir: 'browser/dist', format: 'esm' })
await build({ ...browser, entryPoints: ['browser/src/index.ts'], outfile: 'browser/dist/webalert.min.js', format: 'iife', globalName: 'webalert' })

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
writeFileSync('node/dist/index.d.mts', `${readFileSync('node/dist/index.d.ts', 'utf8')}import * as webalert from './index.mjs'\nexport default webalert\n`)
rmSync('types', { recursive: true, force: true })

const size = gzipSync(readFileSync('browser/dist/webalert.min.js'), { level: 9 }).length
console.log(`browser: ${size} bytes compressed`)
if (size > 10 * 1024) throw new Error('The browser package is over 10 KB compressed')
