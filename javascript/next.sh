#!/bin/sh
# The packages in a real Next.js app: installed, built, started, and the errors it sends. Build the packages first.
#   sh next.sh 15
set -e
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm pack ./node ./browser --silent --pack-destination "$work" >/dev/null
cp -R test/next "$work/app" && cp test/next.mjs "$work/"
cd "$work/app"
npm install --silent --no-audit --no-fund "next@${1:-latest}" react react-dom typescript@5 @types/react @types/node ../webalert-*.tgz
export NEXT_TELEMETRY_DISABLED=1
npx next build
node ../next.mjs
