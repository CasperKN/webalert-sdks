#!/bin/sh
# The packages' types in a strict TypeScript app, with each way TypeScript finds a package. Build the packages first.
set -e
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm pack ./node ./browser ./sourcemaps --silent --pack-destination "$work" >/dev/null
cp test/types/* "$work/"
cd "$work"
echo '{ "private": true, "type": "module" }' > package.json
npm install --silent --no-audit --no-fund typescript@5 react@19 react-dom@19 vue@3 @types/react@19 @types/react-dom@19 @types/node ./webalert-*.tgz
for way in "bundler esnext" "nodenext nodenext" "node10 esnext"; do
  set -- $way
  echo "== $1"
  npx tsc --noEmit --strict --skipLibCheck --esModuleInterop --jsx react-jsx --target es2022 --lib es2022,dom,dom.iterable \
    --moduleResolution "$1" --module "$2" page.tsx server.ts build.ts
done
echo 'Types: ok'
