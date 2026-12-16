import webalertSourcemaps from '@webalert/sourcemaps/vite'

export default { logLevel: 'warn', plugins: [webalertSourcemaps({ release: '1.4.2', strict: true })] }
