# @webalert/node

Sends your Node.js app's errors to [Webalert](https://web-alert.io). One line to set up, no dependencies, Node.js 18 and
later.

```sh
npm install @webalert/node
```

```js
const webalert = require('@webalert/node')     // or: import * as webalert from '@webalert/node'

webalert.init('https://<key>@errors.web-alert.io/<app id>')
```

Webalert shows the address when you add your app under Errors. You can also leave it out of your code and set
`WEBALERT_ERRORS`. With no address nothing is sent, so leave it unset on your own machine.

Call `init()` first, before your app starts to listen.

To see that it works:

```sh
npx @webalert/node "https://<key>@errors.web-alert.io/<app id>"
```

## What is sent

Every error nothing caught, rejections nobody handled, and the errors of your routes in Express and Fastify, which are
found by themselves. An error comes with its trace, the lines of code around it, the request, and what you told it just
before.

Answers your app means to give, such as an error with `status` 404, are not sent.

**Next.js 15 and later**, in `instrumentation.ts`:

```ts
import * as webalert from '@webalert/node'

export function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') webalert.init()
}
export const onRequestError = webalert.onRequestError
```

Set `WEBALERT_ERRORS` where the app runs. This covers the Node.js runtime; on the Edge runtime nothing is sent. For errors
in the page, add [`@webalert/browser`](https://www.npmjs.com/package/@webalert/browser).

**Code that is built** (Next.js, esbuild, tsup) shows the code you wrote when its source maps are on the server, beside
the built files. Next.js 16 puts them there by itself. Next.js 15 does with `experimental: { serverSourceMaps: true }`, and
esbuild and tsup with `--sourcemap`. Maps over 10 MB are not read.

**An Express app that does not listen itself**, after its routes: `webalert.express(app)`. A Fastify app that was made
before `init()`: `webalert.fastify(app)`.

## Saying more

```js
webalert.capture(error)                                   // one you caught
webalert.capture('Stock is negative', { level: 'warning', extra: { sku } })
webalert.setUser(user.id)                                 // for this request
webalert.setTag('plan', 'business')                       // a short value shown with the error
webalert.addBreadcrumb('cart was emptied')

await webalert.scope('import-prices', async () => { ... })   // work that is not a request
await webalert.flush()                                    // before the process is frozen, as at the end of an AWS Lambda call
```

## Options

| `init(address, {...})` | From the environment | |
|---|---|---|
| `address` | `WEBALERT_ERRORS` | Empty: nothing is sent |
| `release` | `WEBALERT_RELEASE` | The version that runs |
| `commit` | `WEBALERT_COMMIT`, and the names most hosts and CI systems use | Its full git commit |
| `environment` | `WEBALERT_ENVIRONMENT`, `ENVIRONMENT`, `APP_ENV`, `NODE_ENV` | `production` |
| `server` | `WEBALERT_SERVER` | The host name, when you leave it out |
| `tags` | | Short values on every error |
| `keep` | | What not to take out (below) |
| `beforeSend` | | `(event, error)`: change the event and return it, or return `null` to not send it |

## What is never sent

Passwords, tokens, keys, card numbers and sign-in headers are taken out before anything leaves your app. So are
cookies, IP addresses and e-mail addresses in text, unless you keep them: `keep: ['cookies', 'ip', 'user']`. Request
bodies are never read.

## What it does to your app

- It never throws into your app, and never makes a request wait for Webalert.
- The source map of a built file is read when an error first needs it: some 25 ms for one of 8 MB. Reading them takes at most
  about 0.2 seconds of a minute.
- Node still prints an uncaught error and ends with the same exit code as without it.
- At most 100 errors wait to be sent. More than that are dropped, and your log says how many.
- The same error is sent five times a minute. After that it is counted, and the count is sent.
- When Webalert cannot be reached it tries again for five minutes.
- When your app ends it waits at most two seconds for what is left.

MIT license.
