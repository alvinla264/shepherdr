// TEMPORARY preview config (not for commit): the dev server on its own port, proxying an isolated demo server.
import base from './vite.config'
export default {
  ...base,
  server: { host: '127.0.0.1', port: 5193, strictPort: true, proxy: { '/api': { target: 'http://127.0.0.1:7793', ws: true } } },
}
