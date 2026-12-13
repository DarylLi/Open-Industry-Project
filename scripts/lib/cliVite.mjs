// Vite's createServer for a CLI or a gate that only loads modules (ssrLoadModule) and serves nothing.
// The server settings are fixed here:
// - hmr and ws off: otherwise it binds the HMR port 24678 and prints a misleading "already in use" when a dev
//   server is running.
// - watch null: otherwise it watches the repository's files, which took about 8 s of an 11 s test-project run.
import { createServer as createViteServer } from 'vite'

/** createServer with the CLI's server settings. The caller's other options (root, logLevel, appType...) pass through. */
export function createServer(options = {}) {
  // vite's setup assigns over a frozen Map's `set` and throws a bare TypeError (scripts/lib/cliLockdown.mjs)
  if (Object.isFrozen(Array.prototype)) {
    return Promise.reject(new Error('a vite server cannot start once the realm is locked down: create every server before lockDownForParts'))
  }
  return createViteServer({
    ...options,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  })
}
