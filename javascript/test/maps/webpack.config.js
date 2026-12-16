const WebalertSourcemaps = require('@webalert/sourcemaps/webpack')

module.exports = {
  mode: 'production', entry: './src/main.ts', stats: 'errors-warnings', target: ['web', 'es2020'],
  output: { path: `${__dirname}/dist`, filename: 'js/[name].[contenthash].js', publicPath: '/' },
  resolve: { extensions: ['.ts', '.js'] },
  module: { rules: [{ test: /\.ts$/, loader: 'esbuild-loader', options: { target: 'es2020' } }] },
  plugins: [new WebalertSourcemaps({ release: '1.4.2', strict: true })],
}
