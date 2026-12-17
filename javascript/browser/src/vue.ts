import { capture } from '@webalert/browser'

// What Vue calls each place. It says so itself in development; in production only a link with the code: ...#runtime-1
const HOOKS: Record<string, string> = {
  sp: 'serverPrefetch', bc: 'beforeCreate', c: 'created', bm: 'beforeMount', m: 'mounted', bu: 'beforeUpdate', u: 'updated',
  bum: 'beforeUnmount', um: 'unmounted', a: 'activated', da: 'deactivated', ec: 'errorCaptured', rtc: 'renderTracked',
  rtg: 'renderTriggered',
}
const PLACES = ['setup function', 'render function', 'watcher getter', 'watcher callback', 'watcher cleanup function',
  'native event handler', 'component event handler', 'vnode hook', 'directive hook', 'transition hook', 'app errorHandler',
  'app warnHandler', 'ref function', 'async component loader', 'scheduler flush', 'component update',
  'app unmount cleanup function']

function during(info: unknown): string {
  const said = String(info)
  // Vue before 3.4 gives the code alone
  const code = said.replace(/^https?:.*#runtime-/, '')
  return HOOKS[code] ? `${HOOKS[code]} hook` : PLACES[code as any] || said
}

/** createApp(App).use(webalertVue): sends errors in components, watchers and lifecycle hooks. */
export const webalertVue = {
  install(app: { config: { errorHandler?: any } }): void {
    const before = app.config.errorHandler
    app.config.errorHandler = (error: unknown, instance: any, info: string) => {
      const kind = instance && instance.$options
      capture(error, { handled: false, extra: { component: kind && (kind.name || kind.__name), during: during(info) } })
      if (before) before(error, instance, info)
      // Vue logs it itself only when nobody listens
      else console.error(error)
    }
  },
}

export default webalertVue
