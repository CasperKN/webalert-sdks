#!/bin/sh
# @webalert/sourcemaps in a real build whose site is opened in Chromium. Build the packages first.
#   sh maps.sh vite 7      sh maps.sh webpack 5      sh maps.sh next 16      sh maps.sh command
set -e
cd "$(dirname "$0")"
how=${1:-vite}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm pack ./browser ./sourcemaps --silent --pack-destination "$work" >/dev/null
cp -R test/maps "$work/app" && cp test/maps.mjs "$work/app/"
SDKS="$PWD/package.json"
export SDKS
cd "$work/app"
echo '{ "private": true }' > package.json
git init -q .
case $how in
  vite) with="vite@${2:-latest}" ;;
  webpack) with="webpack@${2:-5} webpack-cli esbuild-loader esbuild@0.25" ;;
  next) with="next@${2:-latest} react react-dom typescript@5 @types/react @types/node" ;;
  command) with="esbuild@0.25" ;;
esac
# shellcheck disable=SC2086
npm install --silent --no-audit --no-fund $with ../webalert-*.tgz
node maps.mjs "$how"
