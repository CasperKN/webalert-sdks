#!/bin/sh
# The browser package's tests in Chromium, Firefox and WebKit (Safari), in Playwright's own container. Build first.
#   sh browsers.sh               all three
#   sh browsers.sh firefox       one
cd "$(dirname "$0")" || exit 1
version=$(node -p "require('./node_modules/playwright/package.json').version")
# Its own node_modules: this machine's esbuild may be another system's
exec docker run --rm --ipc=host -v "$PWD/..":/repo:ro -e BROWSERS="${1:-chromium,firefox,webkit}" \
  "mcr.microsoft.com/playwright:v$version-noble" sh -c '
  mkdir /w && cd /repo && tar cf - --exclude=node_modules shared javascript | tar xf - -C /w && cd /w/javascript &&
  npm install --no-audit --no-fund --silent && node --test --test-reporter=spec test/browser.test.mjs'
