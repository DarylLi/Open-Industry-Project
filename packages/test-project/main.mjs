// The standalone project-test runner: `npm run test-project` (scripts/lib/testProjectCli.mjs) with its kit
// (src/editor/project/projectTestKit.ts) bundled in, so it runs with Node alone. scripts/build-test-project.mjs builds
// it into dist/oip-test-project.mjs. The bundle is its own worker thread too: a run of several tests starts it again
// with the tests to serve.

import { isMainThread, Worker, workerData } from 'node:worker_threads'
import * as kit from '../../src/editor/project/projectTestKit.ts'
import { testProjectCli } from '../../scripts/lib/testProjectCli.mjs'
import { serveTests } from '../../scripts/lib/projectTestWorker.mjs'

const loadKit = async () => ({ kit, close: async () => {} })

if (isMainThread) {
  await testProjectCli({
    loadKit,
    newWorker: (asked) => new Worker(new URL(import.meta.url), { workerData: asked }),
    command: 'oip-test-project',
    inRepo: false,
  })
} else {
  await serveTests(workerData, loadKit)
}
