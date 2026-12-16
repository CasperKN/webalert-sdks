import { capture } from '@webalert/browser'

/** createApp(App).use(webalertVue): sends errors in components, watchers and lifecycle hooks. */
export const webalertVue = {
  install(app: { config: { errorHandler?: any } }): void {
    const before = app.config.errorHandler
    app.config.errorHandler = (error: unknown, instance: any, info: string) => {
      const kind = instance && instance.$options
      capture(error, { handled: false, extra: { component: kind && (kind.name || kind.__name), during: info } })
      if (before) before(error, instance, info)
      // Vue logs it itself only when nobody listens
      else console.error(error)
    }
  },
}

export default webalertVue
