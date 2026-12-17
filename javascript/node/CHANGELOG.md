# Changelog

## 1.1.1

- `tsc` no longer stops at the package's own types in a project without `skipLibCheck`.

## 1.1.0

- Errors in code that was built show the code you wrote, when the build leaves its source maps beside it: Next.js 16 does,
  and esbuild and tsup when you ask them to. `NODE_OPTIONS=--enable-source-maps` is not needed. An error Webalert already
  has stays the same one.
- An error that leaves `scope()` and is caught outside it, or by nobody, keeps the scope's name, tags, user and breadcrumbs.

## 1.0.0

The first version.
