// Compiled, never run: what the READMEs show, in an app that is strict about types
import * as webalert from '@webalert/node'
import all, { type Event } from '@webalert/node'

webalert.init('https://k@errors.web-alert.io/1', {
  server: 'web-1', tags: { shop: 1 }, keep: ['cookies', 'ip', 'user'], beforeSend: (event: Event, _error) => (event.level === 'info' ? null : event),
})
all.capture('Stock is negative', { level: 'warning', extra: { sku: 1 } })
webalert.setUser({ id: 1, email: 'a@example.com' })
export const imported: Promise<number> = webalert.scope('import-prices', async () => 1)
export const sent: Promise<boolean> = webalert.flush()
