import * as path from 'node:path'
import { idOf, inject, type SourceMap, withoutUrl } from './maps'
import { type File, keyOf, type Options, upload } from './upload'

export type { Options }

const NAME = 'WebalertSourcemaps'

/** For webpack 5 and Rspack: new WebalertSourcemaps() */
export default class WebalertSourcemaps {
  constructor(private options: Options = {}) {}

  apply(compiler: any): void {
    const { options } = this
    const { target, mode, devtool } = compiler.options
    // Without a key, as on your own machine, the build is as it was. What runs on a server is no page's
    if (!keyOf(options) || mode === 'development' || /^(?:async-)?node|^electron-main/.test(String(target))) return
    if (!devtool) compiler.options.devtool = 'hidden-source-map'
    const { Compilation, sources } = compiler.webpack

    const mine = new WeakMap<object, File[]>()
    compiler.hooks.thisCompilation.tap(NAME, (compilation: any) => {
      const maps = new Map<string, SourceMap>()
      // Right after the maps are made, and before webpack hashes what is in a file
      compilation.hooks.processAssets.tap({ name: NAME, stage: Compilation.PROCESS_ASSETS_STAGE_DEV_TOOLING + 1 }, () => {
        for (const { name, source, info } of compilation.getAssets()) {
          const at = info.related?.sourceMap
          const asset = at && compilation.getAsset(Array.isArray(at) ? at[0] : at)
          if (!asset || !/\.m?js(?:\?|$)/.test(name)) continue
          const map: SourceMap = JSON.parse(String(asset.source.source()))
          const code = String(source.source())
          // A file that only hands on others has nothing in it
          const built = map.mappings ? inject(code, map, !options.keep) : { id: '', map, code: options.keep ? code : withoutUrl(code) }
          if (built.id) maps.set(built.id, built.map)
          compilation.updateAsset(name, new sources.RawSource(built.code))
          if (options.keep) compilation.updateAsset(asset.name, new sources.RawSource(JSON.stringify(built.map)))
          else {
            compilation.updateAsset(name, (s: any) => s, (i: any) => ({ ...i, related: { ...i.related, sourceMap: undefined } }))
            compilation.deleteAsset(asset.name)
          }
        }
      })
      const files: File[] = []
      // By their last names: webpack may have renamed them by what is in them
      compilation.hooks.processAssets.tap({ name: NAME, stage: Compilation.PROCESS_ASSETS_STAGE_REPORT }, () => {
        files.length = 0
        for (const { name, source } of compilation.getAssets()) {
          const id = /\.m?js(?:\?|$)/.test(name) && idOf(String(source.source()))
          const map = id && maps.get(id)
          if (id && map) files.push({ name: name.split('?')[0], id, map, dir: path.dirname(path.join(compiler.outputPath, name)) })
        }
      })
      mine.set(compilation, files)
    })
    compiler.hooks.afterEmit.tapPromise(NAME, async (compilation: any) => {
      const files = mine.get(compilation)
      if (files?.length) await upload(files, options, compiler.context)
    })
  }
}
