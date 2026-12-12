// Everything a headless project-test run needs, in one module: `npm run test-project` loads it through vite
// (scripts/lib/projectTestRun.mjs), and the standalone runner (packages/test-project) bundles it. One module for both,
// so the two cannot run a test differently.

export { folderFilesToProject } from '../../core/project/projectFolder'
export { validateTestSpec, TraceRecorder, formatTrace } from '../../core/project/projectTest'
export { CargoSnapshots } from '../../core/project/projectProbe'
export { moduleOf } from '../../plc/moduleProgram'
export { projectModule, validateProjectModule } from '../../core/project/projectModule'
export { runProjectTest } from './projectTestRunner'
export { formatFlowFact, summarizeFlowFacts } from '../../core/flow/flowFacts'
export { validatePart, formatPartDiagnostics } from '../../sim/validatePart'
export { lockdownRealm } from '../../core/realmLockdown'
export { junitReport } from '../../core/project/junitReport'
export { default as initJolt } from 'jolt-physics'

// The app's built-in parts, built, registered and declared as the editor does at boot: a project saved in format 3
// names them by id and keeps no copy.
export { registerBundledPackages as declareBuiltInParts } from '../parts/bundledExamples'
