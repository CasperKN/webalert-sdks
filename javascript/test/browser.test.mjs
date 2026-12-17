// The browser package in real browsers: BROWSERS=chromium,firefox,webkit node --test test/browser.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { build } from 'esbuild'
import * as playwright from 'playwright'
import { ROOT, sleep, webalert } from './server.mjs'

const bundle = async (contents) => (await build({
  stdin: { contents, resolveDir: ROOT, loader: 'jsx' }, bundle: true, write: false, format: 'esm', define: { 'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
  alias: { '@webalert/browser/react': './browser/dist/react.js', '@webalert/browser/vue': './browser/dist/vue.js', '@webalert/browser': './browser/dist/index.js' },
})).outputFiles[0].text

for (const name of (process.env.BROWSERS || 'chromium').split(',')) {
  describe(name, { timeout: 120_000 }, () => {
    let browser
    let site
    let origin
    const pages = {}
    before(async () => {
      browser = await playwright[name].launch()
      site = createServer((req, res) => {
        const path = req.url.split('?')[0]
        if (path === '/sdk.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(readFileSync(join(ROOT, 'browser/dist/webalert.min.js')))
        if (path.startsWith('/api')) return res.writeHead(path === '/api/bad' ? 500 : 200).end('{}')
        if (pages[path]) return res.writeHead(200, { 'content-type': path.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(pages[path])
        res.writeHead(404).end()
      })
      await new Promise((done) => site.listen(0, '127.0.0.1', done))
      origin = `http://127.0.0.1:${site.address().port}`
    })
    after(async () => {
      await browser.close()
      site.closeAllConnections()
      site.close()
    })

    /** Open a page whose script is `code`, after init(). */
    const it = (title, code, check, { module = false, options = '{}' } = {}) => test(title, async () => {
      const w = await webalert()
      const page = await browser.newPage()
      const said = []
      page.on('console', (m) => said.push(m.text()))
      page.on('pageerror', (e) => said.push(`pageerror ${e.message}`))
      try {
        const n = Object.keys(pages).length
        const start = `webalert.init('${w.address}', ${options});`
        pages[`/app${n}.js`] = module ? await bundle(code.replace('INIT', start)) : `${start}\n${code}`
        pages[`/page${n}`] = `<!doctype html><div id=root></div><button id=pay class="primary big">Pay 4242</button><input id=name>
          ${module ? '' : '<script src=/sdk.js></script>'}<script ${module ? 'type=module' : ''} src=/app${n}.js></script>`
        await page.goto(`${origin}/page${n}?token=abc&x=1`)
        await check({ w, page, said, path: `/page${n}`, script: `${origin}/app${n}.js` })
      } finally {
        await page.close()
        w.close()
      }
    })

    it('an uncaught error', `
function price(sku) { throw new TypeError('no price for ' + sku) }
setTimeout(function later() { price('b') }, 10)`, async ({ w, said, path, script }) => {
      const [e] = await w.wait()
      assert.deepEqual([e.platform, e.handled, e.action, e.errors[0].type, e.errors[0].message], ['javascript', false, path, 'TypeError', 'no price for b'])
      const frames = e.errors[0].frames
      assert.deepEqual(frames.slice(-2).map((f) => [f.file, f.line, f.function]), [[script, 4, 'later'], [script, 3, 'price']])
      assert.equal(e.request.url, `${origin}${path}?token=[hidden]&x=1`)
      assert.match(e.request.headers['User-Agent'], /Mozilla/)
      assert.match(w.requests[0].url, /^\/v1\/events\?key=wep_key$/)
      assert.equal(w.requests[0].headers.origin, origin)
      assert.equal(w.requests[0].headers.cookie, undefined)
      assert.ok(said.some((s) => s.includes('no price for b')), 'the browser still says it')
    })

    it('a rejection nobody handles, and what is no error', `
Promise.reject(new RangeError('rejected')); setTimeout(() => { throw 'a text' }, 50); setTimeout(() => Promise.reject({ code: 4 }), 100)`, async ({ w }) => {
      const events = await w.wait(3)
      assert.deepEqual(events.map((e) => [e.errors[0].type, e.errors[0].message]), [['RangeError', 'rejected'], ['NotAnError', 'a text'], ['NotAnError', '{"code":4}']])
    })

    it('what happened just before', `
document.getElementById('pay').addEventListener('click', async () => {
  history.pushState({}, '', '/checkout?card=1'); await fetch('/api/orders?a=1'); 
  const x = new XMLHttpRequest(); x.open('POST', '/api/bad'); x.send(); await new Promise((r) => x.onloadend = r)
  console.warn('slow'); await fetch('http://127.0.0.1:9/x').catch(() => {})
  webalert.setUser({ id: 7 }); webalert.setTag('shop', 'dk')
  webalert.capture(new Error('not paid'), { tags: { n: 1 } })
})`, async ({ w, page }) => {
      await page.click('#pay')
      const [e] = await w.wait()
      const seen = e.breadcrumbs.map((b) => `${b.kind} ${b.message}`)
      assert.deepEqual(seen.filter((s) => !s.startsWith('console') || s.includes('slow')), ['click button#pay.primary.big', 'navigation /checkout', 'http GET /api/orders 200', 'http POST /api/bad 500', 'console slow', 'http GET http://127.0.0.1:9/x failed'])
      assert.deepEqual([e.user, e.tags, e.handled, e.action], [{ id: '7' }, { shop: 'dk', n: '1' }, true, '/checkout'])
    })

    it('the page is left at once', `webalert.capture(new Error('last words')); location.href = '/elsewhere'`, async ({ w }) => {
      assert.equal((await w.wait())[0].errors[0].message, 'last words')
    })

    it('a storm is counted, and comes when the page is left', `
for (let i = 0; i < 2000; i++) { try { throw new Error('bad ' + i) } catch (e) { webalert.capture(e) } }`, async ({ w, page }) => {
      await w.wait(5)
      await page.goto('about:blank')
      const events = await w.wait(6)
      assert.equal(events.reduce((n, e) => n + (e.count || 1), 0), 2000)
      assert.ok(events.length < 8)
    })

    it('the page keeps its own', `
let mine = 0
window.onerror = () => { mine++ }
setTimeout(() => { throw new Error('x') }, 5)
setTimeout(async () => {
  const r = await fetch('/api/a'); const n = await fetch('http://127.0.0.1:9/').then(() => 'no', (e) => e.name)
  console.log('mine', mine, r.status, n, history.pushState.length >= 0)
}, 40)`, async ({ w, said }) => {
      await w.wait()
      for (let i = 0; i < 100 && !said.some((s) => s.startsWith('mine')); i++) await sleep(30)
      assert.ok(said.includes('mine 1 200 TypeError true'), said.join('\n'))
      assert.ok(!said.some((s) => s.includes('webalert')))
    })

    it('Webalert is down', `
webalert.init('http://k@127.0.0.1:9/a'); webalert.capture(new Error('x')); webalert.init('nonsense'); webalert.capture('y')
webalert.init(''); webalert.setUser(1); webalert.flush().then((r) => console.log('fine', r))`, async ({ said }) => {
      for (let i = 0; i < 100 && !said.some((s) => s.startsWith('fine')); i++) await sleep(30)
      assert.ok(said.includes('fine true'))
      assert.ok(!said.some((s) => s.startsWith('pageerror')))
    })

    it('React 19', `
import * as webalert from '@webalert/browser'
import { ErrorBoundary, onCaughtError } from '@webalert/browser/react'
import React from 'react'
import { createRoot } from 'react-dom/client'
INIT
function Cart() { throw new Error('cart') }
class Own extends React.Component { state = {}; static getDerivedStateFromError() { return { f: 1 } } render() { return this.state.f ? 'own' : this.props.children } }
function Menu() { throw new Error('menu') }
createRoot(document.getElementById('root'), { onCaughtError }).render(<>
  <ErrorBoundary fallback={({ error }) => <p>sorry: {error.message}</p>}><Cart /></ErrorBoundary><Own><Menu /></Own></>)`, async ({ w, page }) => {
      const events = await w.wait(2)
      assert.deepEqual(events.map((e) => [e.errors[0].message, e.handled]).sort(), [['cart', true], ['menu', true]])
      assert.match(events[0].extra.components, /ErrorBoundary|Own|at |\n/)
      assert.equal(await page.textContent('#root'), 'sorry: cartown')
      await sleep(500)
      assert.equal(w.events.length, 2)
    }, { module: true })

    it('Vue 3', `
import * as webalert from '@webalert/browser'
import webalertVue from '@webalert/browser/vue'
import { createApp, h } from 'vue'
const own = console.error
console.error = (...args) => { window.said = String(args[0]); own(...args) }
INIT
const Cart = { name: 'Cart', setup() { throw new Error('cart') }, render() {} }
createApp({ render: () => h(Cart) }).use(webalertVue).mount('#root')`, async ({ w, page }) => {
      const [e] = await w.wait()
      assert.deepEqual([e.errors[0].message, e.handled, e.extra.component], ['cart', false, 'Cart'])
      assert.equal(e.extra.during, 'setup function', 'in words, though Vue gives a link in production')
      assert.equal(await page.evaluate(() => window.said), 'Error: cart', 'it is still in the console')
    }, { module: true })
  })
}

test('importing it on a server does nothing', async () => {
  const { init, capture } = await import('../browser/dist/index.js')
  init('https://k@errors.example/a')
  assert.equal(capture(new Error('x')), undefined)
})
