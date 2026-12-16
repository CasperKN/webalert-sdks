// @webalert/sourcemaps in real builds: built, opened in a browser, and each error's places looked up in the maps that were
// uploaded. Run by maps.sh in a copy of test/maps:  node maps.mjs <vite|webpack|next|command>
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire, SourceMap } from 'node:module'
import { gunzipSync } from 'node:zlib'

const { chromium } = createRequire(process.env.SDKS)('playwright')
const how = process.argv[2]
const DIST = how === 'next' ? '.next/static' : 'dist'
const maps = new Map()
const events = []
let released
let asked = 0

const server = http.createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  const body = Buffer.concat(parts)
  const json = (status, said) => res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end(said && JSON.stringify(said))
  const path = req.url.split('?')[0]
  if (path === '/v1/events') {
    events.push(...JSON.parse(body).events)
    return json(202, {})
  }
  if (path.startsWith('/api/error-maps/')) {
    assert.equal(req.headers.authorization, 'Bearer weu_test')
    // A build must get through a Webalert that restarts
    if (++asked === 1) return json(503, { detail: 'later' })
    const name = path.split('/').pop()
    if (name === 'check') return json(200, { app: 'shop', missing: JSON.parse(body).ids.filter((id) => !maps.has(id)) })
    if (name === 'release') {
      released = JSON.parse(body)
      return json(200, { app: 'shop', files: released.files.length })
    }
    maps.set(name, JSON.parse(gunzipSync(body)))
    return json(204)
  }
  const file = `dist${path === '/' ? '/index.html' : path}`
  if (!existsSync(file)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(readFileSync(file))
}).listen(0, '127.0.0.1')
await new Promise((r) => server.on('listening', r))
const url = `http://127.0.0.1:${server.address().port}`

const ADDRESS = `${url.replace('//', '//wep_key@')}/1`

const run = (file, ...args) => new Promise((done, failed) => {
  let said = ''
  const child = spawn(process.execPath, [file, ...args], { env: {
    ...process.env, WEBALERT_UPLOAD_KEY: 'weu_test', WEBALERT_URL: url, NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_ADDRESS: ADDRESS,
  } })
  for (const out of [child.stdout, child.stderr]) out.on('data', (x) => { said += x })
  child.on('close', (code) => (code ? failed(new Error(said)) : done(said)))
})
const cli = 'node_modules/@webalert/sourcemaps/dist/cli.cjs'
const build = async () => {
  if (how === 'vite') return run('node_modules/vite/bin/vite.js', 'build')
  if (how === 'webpack') return run('node_modules/webpack/bin/webpack.js')
  if (how === 'next') {
    await run('node_modules/next/dist/bin/next', 'build')
    return run(cli, DIST, '--release', '1.4.2', '--strict')
  }
  execFileSync('node_modules/.bin/esbuild', ['src/main.ts', '--bundle', '--minify', '--splitting', '--format=esm', '--sourcemap', '--outdir=dist', '--target=es2020', '--log-level=warning'])
  return run(cli, 'dist', '--release', '1.4.2', '--strict')
}

const said = await build()
console.log(said.trim())
assert.match(said, /source maps? for shop 1\.4\.2: uploaded/)
const built = readdirSync(DIST, { recursive: true }).map(String)
const scripts = built.filter((f) => f.endsWith('.js'))
assert.ok(scripts.length >= 2)
assert.deepEqual(built.filter((f) => f.endsWith('.map')), [], 'the maps are not published')
for (const f of scripts) assert.doesNotMatch(readFileSync(`${DIST}/${f}`, 'utf8'), /sourceMappingURL=/)
assert.equal(released.release, '1.4.2')
// A file that only hands on others has nothing to map
assert.ok(released.files.length >= 2 && released.files.every((f) => scripts.includes(f.name)))
for (const map of maps.values()) {
  for (const [i, source] of map.sources.entries()) if (/^src\//.test(source)) assert.equal(map.sourcesContent[i], readFileSync(source, 'utf8'))
}
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify({ maps: [...maps], released }))

const entry = scripts.find((f) => /(?:main|index)/.test(f))
if (how === 'webpack' || how === 'command') writeFileSync('dist/index.html', `<!doctype html><script type="module" src="/${entry}"></script>`)
let app
let site = url
if (how === 'next') {
  site = 'http://127.0.0.1:3219'
  app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', '3219'], { stdio: 'inherit' })
  for (let i = 0; i < 100 && !(await fetch(site).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 200))
} else {
  const html = readFileSync('dist/index.html', 'utf8')
  writeFileSync('dist/index.html', html.replace('<script', `<script>ADDRESS = '${ADDRESS}'</script><script`))
}

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {})
try {
  const page = await browser.newPage()
  await page.goto(site)
  for (let i = 0; i < 50 && events.length < 3; i++) await new Promise((r) => setTimeout(r, 100))
  assert.equal(events.length, 3, JSON.stringify(events.map((e) => e.errors)))
  // Looked up by Node's own reader
  const places = events.map((e) => e.errors.at(-1).frames.map((f) => {
    assert.ok(f.debug_id, `${f.file} has no id`)
    const at = new SourceMap(maps.get(f.debug_id)).findEntry(f.line - 1, f.column - 1)
    return `${at.originalSource}:${at.originalLine + 1}`
  }).findLast((at) => at.startsWith('src/'))).sort()
  assert.deepEqual(places, ['src/cart.ts:11', 'src/late.ts:3', 'src/main.ts:17'])
  if (process.env.OUT) writeFileSync(`${process.env.OUT}.events`, JSON.stringify(events))
} finally {
  await browser.close()
  app?.kill()
}

if (how === 'next') {
  server.close()
  console.log('next: ok')
  process.exit()
}

// The same build again has the same ids: nothing is uploaded twice
const before = maps.size
assert.match(await build(), /all were there already/)
assert.equal(maps.size, before)
server.close()
// With Webalert away a build goes on, and the maps are still not published
if (how === 'command') {
  execFileSync('node_modules/.bin/esbuild', ['src/main.ts', '--bundle', '--minify', '--format=esm', '--sourcemap', '--outdir=dist2', '--log-level=warning'])
  assert.match(await run(cli, 'dist2'), /were not uploaded.*could not be reached/)
  assert.deepEqual(readdirSync('dist2'), ['main.js'])
}
console.log(`${how}: ok`)
