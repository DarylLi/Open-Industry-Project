// The project-test kit (src/editor/project/projectTestKit.ts) loaded through vite, for `npm run test-project` and
// `check-flow` from the repository. The standalone runner (packages/test-project) bundles the kit instead, so this
// file is the only one of the runner's that knows vite.

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './cliVite.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The kit (src/editor/project/projectTestKit.ts) loaded through vite, for a run from the repository. */
export async function viteKit() {
  const vite = await createServer({
    configFile: false,
    root: repo,
    logLevel: 'error',
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  })
  try {
    return { kit: await vite.ssrLoadModule('/src/editor/project/projectTestKit.ts'), close: () => vite.close() }
  } catch (e) {
    await vite.close()
    throw e
  }
}

