// The worker thread `npm run test-project` starts: projectTestWorker.mjs with the kit loaded through vite. The
// standalone runner starts its own bundle as the worker instead (packages/test-project/main.mjs).

import { workerData } from 'node:worker_threads'
import { serveTests } from './projectTestWorker.mjs'
import { viteKit } from './projectTestVite.mjs'

await serveTests(workerData, viteKit)
