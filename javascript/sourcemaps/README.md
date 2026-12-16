# @webalert/sourcemaps

Uploads your website's source maps to [Webalert](https://web-alert.io) when you build, so its errors show the lines you
wrote instead of the minified ones. Then it takes the maps out of what you publish.

```sh
npm install @webalert/browser@latest
npm install --save-dev @webalert/sourcemaps
```

**Vite**

```js
// vite.config.js
import webalertSourcemaps from '@webalert/sourcemaps/vite'

export default defineConfig({
  plugins: [webalertSourcemaps()],
})
```

**webpack**

```js
// webpack.config.js
const WebalertSourcemaps = require('@webalert/sourcemaps/webpack')

module.exports = {
  plugins: [new WebalertSourcemaps()],
}
```

**Next.js**

```js
// next.config.js
productionBrowserSourceMaps: true,
```

```json
"build": "next build && webalert-sourcemaps .next/static"
```

**Anything else** that makes source maps: run it on the directory that was built, before you publish it.

```sh
npx webalert-sourcemaps dist
```

Then make an upload key in the app's settings in Webalert, and put it in `WEBALERT_UPLOAD_KEY` where your build runs,
among its secrets. The key can only upload. It is not the one in your page, which everyone can read.

Without the key, as on your own machine, nothing is uploaded and your build is as it was. The one exception: with
Next.js and the command, the source maps your build makes are then still in the directory.

## Options

For the plugins as `webalertSourcemaps({...})`, for the command as `--release`.

| | |
|---|---|
| `release` | The version, as you give it to `webalert.init()`. Or `WEBALERT_RELEASE` |
| `keep` | Leave the source maps in what you publish |
| `strict` | Fail the build when they could not be uploaded. Without it that is a warning, and your site still goes out |
| `key` | The upload key, if not in `WEBALERT_UPLOAD_KEY` |

## What it does to your files

- Each script gets one short line of code that says which source map is its own. The map is found by that, so it does
  not matter what the files are called, where they are served from, or whether a visitor still has yesterday's.
- The source maps, with your source in them, are uploaded. Nobody can download them from Webalert. An error shows the
  lines around the place it failed, to the people in your account.
- They are deleted 90 days after a build or an error last used them.
- Already have `integrity` on your scripts? Make it after this has run.

MIT license.
