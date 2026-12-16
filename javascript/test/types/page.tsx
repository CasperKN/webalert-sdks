// Compiled, never run: what the READMEs show, in an app that is strict about types
import * as webalert from '@webalert/browser'
import { ErrorBoundary, onCaughtError } from '@webalert/browser/react'
import webalertVue from '@webalert/browser/vue'
import { createRoot } from 'react-dom/client'
import { createApp } from 'vue'

webalert.init('https://k@errors.web-alert.io/1', { release: '1.4.2', keep: ['user', 'ip'], beforeSend: (event) => ({ ...event, tags: {} }) })
webalert.capture(new Error('x'), { level: 'warning', extra: { step: 1 } })
webalert.setUser(null)
webalert.setTag('plan', 'business')
webalert.addBreadcrumb('coupon was added')

const Checkout = () => <p>Checkout</p>
createRoot(document.body, { onCaughtError }).render(
  <ErrorBoundary fallback={<p>Something went wrong.</p>}><Checkout /></ErrorBoundary>)
createRoot(document.body).render(
  <ErrorBoundary fallback={({ error, reset }) => <button onClick={reset}>{String(error)}</button>}><Checkout /></ErrorBoundary>)
createApp({}).use(webalertVue).mount('#app')
