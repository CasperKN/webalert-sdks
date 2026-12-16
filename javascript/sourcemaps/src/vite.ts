import * as path from 'node:path'
import { inject, type SourceMap, withoutUrl } from './maps'
import { type File, keyOf, type Options, upload } from './upload'

export type { Options }

/** For Vite, and for Rollup when its output has sourcemap: 'hidden'. */
export default function webalertSourcemaps(options: Options = {}): any {
  let on = !!keyOf(options)
  let cwd = process.cwd()
  let keep = !!options.keep
  let found: File[] = []
  return {
    name: 'webalert-sourcemaps',
    enforce: 'post',
    apply: (_config: unknown, env: any) => env.command === 'build',
    // Without a key, as on your own machine, the build is as it was
    config(config: any) {
      if (!on || config.build?.sourcemap) return undefined
      return { build: { sourcemap: 'hidden' } }
    },
    configResolved(config: any) {
      cwd = config.root || cwd
      // What runs on a server is no page's
      if (config.build?.ssr) on = false
      if (config.build?.sourcemap === 'inline') on = false
    },
    // A file's name comes from what was in it before its id was put in. Without this it could have the name of one
    // without an id, which a visitor may still have from a build before
    augmentChunkHash: () => (on ? 'webalert' : undefined),
    generateBundle: {
      order: 'post',
      handler(output: any, bundle: Record<string, any>) {
        if (!on) return
        for (const [file, chunk] of Object.entries(bundle)) {
          if (chunk.type !== 'chunk' || !chunk.map || !/\.m?js$/.test(file)) continue
          const map: SourceMap = JSON.parse(JSON.stringify(chunk.map))
          const asset = bundle[chunk.sourcemapFileName || `${file}.map`]
          if (!map.mappings) {                          // a file that only hands on others: there is nothing in it
            if (asset && !keep) {
              chunk.code = withoutUrl(chunk.code)
              delete bundle[asset.fileName]
            }
            continue
          }
          const built = inject(chunk.code, map, !keep)
          chunk.code = built.code
          if (asset && keep) asset.source = JSON.stringify(built.map)
          else if (asset) delete bundle[asset.fileName]
          found.push({ name: file, id: built.id, map: built.map, dir: path.dirname(path.resolve(cwd, output.dir || path.dirname(output.file || '.'), file)) })
        }
      },
    },
    writeBundle: {
      order: 'post', sequential: true,
      async handler() {
        const files = found
        found = []
        if (on && files.length) await upload(files, options, cwd)
      },
    },
  }
}
