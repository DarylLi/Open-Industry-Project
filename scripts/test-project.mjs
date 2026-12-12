// `npm run test-project`: the headless project-test runner, from the repository (scripts/lib/testProjectCli.mjs is the
// command, and docs/project-tests.md "The runner" what it does). The kit loads through vite here; the standalone runner
// in packages/test-project bundles the same command and kit.

import { Worker } from 'node:worker_threads'
import { testProjectCli } from './lib/testProjectCli.mjs'
import { viteKit } from './lib/projectTestVite.mjs'

await testProjectCli({
  loadKit: viteKit,
  newWorker: (asked) => new Worker(new URL('./lib/projectTestViteWorker.mjs', import.meta.url), { workerData: asked }),
  command: 'npm run test-project --',
  inRepo: true,
})
