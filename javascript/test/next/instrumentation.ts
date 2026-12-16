import * as webalert from '@webalert/node'

export function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') webalert.init()
}
export const onRequestError = webalert.onRequestError
