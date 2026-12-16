# Webalert SDKs

Send your app's errors to [Webalert](https://web-alert.io). One line to set up, and no dependencies.

| | Install | Finds by itself |
|---|---|---|
| [Python](python/) | `pip install webalert-sdk` | Django, Flask, FastAPI, Starlette, Celery |
| [Node.js](javascript/node/) | `npm install @webalert/node` | Express, Fastify |
| [Browser](javascript/browser/) | `npm install @webalert/browser` | Uncaught errors, with parts for React and Vue |

[`@webalert/sourcemaps`](javascript/sourcemaps/) uploads a website's source maps, so its errors show your own code.

Each package's README says what is sent, what never is, and what it does to your app.

Something wrong? [Open an issue](https://github.com/CasperKN/webalert-sdks/issues), or write to contact@web-alert.io.
For a security problem, see [SECURITY.md](SECURITY.md).

## Working on them

`javascript/core/` is what the two JavaScript packages share. `shared/scrub.json` holds what every SDK must take out of
an error before it is sent.

```sh
sh python/run.sh                     # every Python from 3.8, with the oldest and newest frameworks (needs uv)
(cd javascript && npm ci && npm run build && npm run test:node)
sh javascript/browsers.sh            # after the build: Chromium, Firefox and WebKit (needs Docker)
sh javascript/next.sh 16             # ... a real Next.js app
sh javascript/maps.sh vite           # ... a build that uploads its source maps: vite, webpack, next or command
sh javascript/types.sh               # ... and the types in a strict TypeScript app
```

## Releasing

Raise the version (`python/src/webalert/_version.py`, or the package's `package.json`), write its changelog, merge, and
start the workflow "Publish". It runs every test, builds, and waits for a maintainer to approve. PyPI and npm trust that
workflow itself, so there is no publishing key to steal.

MIT license.
