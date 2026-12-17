#!/bin/sh
# The packages' types in a strict TypeScript app, with each way TypeScript finds a package. Build the packages first.
# sh types.sh 5: in that TypeScript. The newest without one
set -e
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm pack ./node ./browser ./sourcemaps --silent --pack-destination "$work" >/dev/null
cp test/types/* "$work/"
cd "$work"
echo '{ "private": true, "type": "module" }' > package.json
npm install --silent --no-audit --no-fund "typescript@${1:-latest}" react@19 react-dom@19 vue@3 @types/react@19 @types/react-dom@19 @types/node ./webalert-*.tgz
major=$(npx tsc --version | sed 's/[^0-9]*\([0-9]*\).*/\1/')
for way in "bundler esnext" "nodenext nodenext" "node10 esnext"; do
  set -- $way
  # TypeScript 7 no longer has it
  if [ "$1" = node10 ] && [ "$major" -gt 5 ]; then continue; fi
  echo "== TypeScript $major, $1"
  # What is wrong in the app, and what is wrong in our own types: those of others are not checked here
  said=$(npx tsc --noEmit --strict --esModuleInterop --jsx react-jsx --target es2022 --lib es2022,dom,dom.iterable --types node \
    --moduleResolution "$1" --module "$2" page.tsx server.ts build.ts | grep -E '^(page|server|build)|@webalert/|^error' || true)
  if [ -n "$said" ]; then echo "$said"; exit 1; fi
done
echo 'Types: ok'
