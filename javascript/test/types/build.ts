import { uploadDirectory } from '@webalert/sourcemaps'
import webalertSourcemaps from '@webalert/sourcemaps/vite'
import WebalertSourcemaps from '@webalert/sourcemaps/webpack'

export const plugins = [webalertSourcemaps(), webalertSourcemaps({ release: '1.4.2', strict: true }), new WebalertSourcemaps({ keep: true })]
export const done: Promise<boolean> = uploadDirectory('dist', { key: 'weu_x' })
