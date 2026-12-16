# @webalert/browser

Sends your website's errors to [Webalert](https://web-alert.io). One line to set up, no dependencies, about 7 KB.

```sh
npm install @webalert/browser
```

```js
import * as webalert from '@webalert/browser'

webalert.init('https://<key>@errors.web-alert.io/<app id>', { release: '1.4.2' })
```

Or without a build, with `dist/webalert.min.js` from the package on your own server:

```html
<script src="/webalert.min.js"></script>
<script>webalert.init('https://<key>@errors.web-alert.io/<app id>')</script>
```

Webalert shows the address when you add your website under Errors. Give your site's own address there, and the key only
works from it: everyone can read what is in a page. With no address nothing is sent.

If your site has a Content-Security-Policy, add `https://errors.web-alert.io` to `connect-src`.

## What is sent

Every error nothing caught and rejections nobody handled, with the address of the page and what happened just before:
clicks, pages opened, requests and their status, and what was written to the console as a warning or an error. What
people type is never read.

**React**

```jsx
import { ErrorBoundary, onCaughtError } from '@webalert/browser/react'

<ErrorBoundary fallback={<p>Something went wrong.</p>}><Checkout /></ErrorBoundary>

// React 19, when you have error boundaries of your own
createRoot(element, { onCaughtError })
```

**Vue**

```js
import webalertVue from '@webalert/browser/vue'

createApp(App).use(webalertVue).mount('#app')
```

## Saying more

```js
webalert.capture(error)                                   // one you caught
webalert.capture('Cart is empty', { level: 'warning', extra: { step } })
webalert.setUser(user.id)                                 // null when they sign out
webalert.setTag('plan', 'business')                       // a short value shown with the error
webalert.addBreadcrumb('coupon was added')
```

## Options

| `init(address, {...})` | |
|---|---|
| `release`, `commit` | The version that runs, and its full git commit |
| `environment` | `production` when you leave it out |
| `tags` | Short values on every error |
| `keep` | `['user', 'ip']`: e-mail and IP addresses in text are taken out unless you keep them |
| `beforeSend` | `(event, error)`: change the event and return it, or return `null` to not send it |

Passwords, tokens, keys and card numbers are always taken out, from addresses too, before anything leaves the page.

## Your own code in the errors

A published website is minified, and so are its errors. [`@webalert/sourcemaps`](https://www.npmjs.com/package/@webalert/sourcemaps)
uploads your source maps when you build, and each error shows the lines you wrote.

## What it does to your page

- It never throws into your page, never makes it wait, and sets no cookie.
- The same error is sent five times a minute. After that it is counted, and the count is sent.
- What is left is sent when the page is closed.

MIT license.
