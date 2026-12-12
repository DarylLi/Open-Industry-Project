// What `npm run test-project` does apart from reading its arguments and printing: open a project folder's tests, and
// run one of them. The worker that runs tests beside the main thread (projectTestWorker.mjs) opens the folder through
// this too, so both read the folder and run a test the same way, and a test's record is the same wherever it ran.

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { pickFolderTests } from './projectTests.mjs'
import { readProjectFolder } from './projectFolderFiles.mjs'

/**
 * The controller module `--module` names, as a project holds one: `wasm` the module's file, `manifest` its manifest's
 * (the module's path with .json for .wasm when left out). Checked as Play checks it. Answers `{ module }` or `{ error }`.
 */
export function moduleFromFiles(kit, { wasm, manifest }) {
  const describe = manifest ?? wasm.replace(/\.wasm$/i, '') + '.json'
  let bytes, json
  try {
    bytes = new Uint8Array(readFileSync(wasm))
  } catch {
    return { error: `cannot read the module ${wasm}` }
  }
  try {
    json = JSON.parse(readFileSync(describe, 'utf8'))
  } catch (e) {
    return { error: `cannot read its manifest ${describe}: ${e instanceof Error ? e.message : String(e)}` }
  }
  const checked = kit.validateProjectModule(kit.projectModule(basename(wasm).replace(/\.wasm$/i, ''), bytes, json))
  if (!checked.ok) return { error: checked.error }
  try {
    kit.moduleOf(checked.module)
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
  return { module: checked.module }
}

/**
 * Open the tests of the project folder `target`.
 *
 * `only`: the `--only` filter. `traceTags`: tags to follow through each whole run, `'all'` of them, or null.
 * `cargoTimes`: sim times at which to list the live cargo, or null. `context`: how many seconds before a failed check
 * to record every tag that changed in (0: none). `module`: `{ wasm, manifest }`, a controller module every test runs
 * in place of the project's own program, or null. `kit`: `{ kit, close }`, the loaded kit (projectTestVite.mjs `viteKit()` from the repository).
 *
 * Part code runs sandboxed, as in the app: the realm is locked down before any of it is built (docs/part-sandbox.md).
 *
 * Answers `{ loadErrors, close }` for a folder that does not load, or a module that does not conform. Otherwise the
 * folder's projects and tests as scripts/lib/projectTests.mjs sorts them, `runOne(i)` and `close()`. `runOne(i)` runs
 * `specs[i]` and answers its record: `report`, the test's entry in `--json`, and `cargoMissed`, the asked-for cargo
 * times the run ended before. A record is plain data, so a worker can post it.
 */
export async function openProjectTests({ target, only, traceTags, cargoTimes, context, module: moduleFiles = null, kit: given }) {
  const { kit, close } = given
  try {
    if (!kit.lockdownRealm()) throw new Error('could not lock the realm down; refusing to run part code unsandboxed')
    const { folderFilesToProject, validateTestSpec, TraceRecorder, formatTrace, CargoSnapshots, moduleOf, runProjectTest, formatFlowFact, summarizeFlowFacts, validatePart, formatPartDiagnostics, junitReport, initJolt } = kit
    // the app's built-in parts: a format-3 project names them by id and keeps no copy
    kit.declareBuiltInParts()

    const bakePart = (manifestJson, behaviorJs) => {
      let manifest
      try {
        manifest = JSON.parse(manifestJson)
      } catch {
        return { error: 'manifest.json is not valid JSON' }
      }
      const r = validatePart(manifest, behaviorJs)
      return r.ok && r.package ? { package: r.package } : { error: formatPartDiagnostics(r.diagnostics) }
    }

    const swapped = moduleFiles ? moduleFromFiles(kit, moduleFiles) : null
    if (swapped?.error) return { loadErrors: [`--module: ${swapped.error}`], close }

    const loaded = folderFilesToProject(readProjectFolder(target), { bakePart })
    if (!loaded.ok) return { loadErrors: loaded.errors, close }

    // Where the specs come from. A project whose manifest CARRIES its tests is the source of truth -
    // validateProject already ran validateTestSpec over each, so they arrive validated. A folder that lists none
    // falls back to globbing tests/, which is how every project authored before tests joined the document keeps
    // working unchanged.
    //
    // A folder from before a project held one scene splits when it is read (core/project/project.ts `splitOff`): each of
    // its other scenes is the project it will be when the app opens it, carrying the tests that named it. Each test
    // runs against its own project, so a result here means what it meant before.
    const projects = [loaded.project, ...(loaded.splitOff ?? [])]
    // --module: every test runs the module given, as a project that holds it would (its program text stays beside it)
    if (swapped) for (const p of projects) p.module = swapped.module
    // Each test is named by its FILE where it has one (sort.test.json), which is what `--only` matches first and what
    // a report leads with, so two tests whose display names share a word stay apart. A file in tests/ the manifest
    // does not list runs here too, with a note that the app will not run it until it is listed (scripts/lib/projectTests.mjs).
    // --only: an exact file or display name wins; a substring only when nothing matches exactly. A path
    // (controls/x.test.json) runs that one file, wherever it is
    const { all, bad, specs, unreadable, ambiguous } = pickFolderTests(loaded, target, only, validateTestSpec)

    const Jolt = specs.length > 0 ? await initJolt() : null

    const runOne = (i) => {
      const { name, spec, project } = specs[i]
      const trace = traceTags !== null ? new TraceRecorder(traceTags) : null
      // --cargo: the live cargo at the first step reaching each asked-for time
      const snaps = cargoTimes ? new CargoSnapshots(cargoTimes) : null
      const onFrame = snaps?.onFrame
      // where the run's wall time went (projectTestRunner.ts RunTiming)
      const timing = { setupMs: 0, simMs: 0, checkMs: 0 }
      let result
      try {
        // (a compiled program that never returns is ended with the command)
        const module = project.module ? { module: moduleOf(project.module) } : {}
        result = runProjectTest(Jolt, project, spec, { timing, ...module, ...(trace ? { trace } : {}), ...(onFrame ? { onFrame } : {}) })
      } catch (e) {
        // the test could not run (a fault the scene cannot apply, a jam that caught nothing): not a verdict on the program
        return { report: { name, ok: false, error: e instanceof Error ? e.message : String(e) }, cargoMissed: [] }
      }
      // Why each failed check failed is in the OTHER tags just before it: run the test again, recording every tag that
      // changes in the `context` seconds before each failure. Same project, same spec, same seed-free sim: same run.
      const failedChecks = result.checks.filter((c) => !c.ok && c.failedAt !== undefined)
      let lead = null
      if (context > 0 && failedChecks.length > 0) {
        lead = new TraceRecorder('all', failedChecks.map((c) => ({ from: Math.max(0, c.failedAt - context), to: c.failedAt })))
        try {
          runProjectTest(Jolt, project, spec, { trace: lead, ...(project.module ? { module: moduleOf(project.module) } : {}) })
        } catch {
          lead = null // it ran once; a second run failing to is no reason to lose the verdict
        }
      }
      const leadOf = (c) => {
        const k = failedChecks.indexOf(c)
        if (!lead || k < 0) return null
        // what changed, and the checked tag itself whether it changed or not: it is what the check was about
        const all = lead.result(k)
        return all.filter((t) => t.changes.length > 0 || (c.check.tag !== undefined && t.tag === c.check.tag))
      }
      return {
        report: {
          name,
          // a file-sourced spec shows both (start-stop.test.json - "Start/stop seal-in…"); a document-sourced
          // one IS its name, so the quoted repeat would just say it twice
          title: spec.name ?? name,
          ok: result.ok,
          project: project.name,
          duration: spec.duration,
          checks: result.checks.map((c) => ({ ok: c.ok, detail: c.detail, ...(c.warning ? { warning: c.warning } : {}), ...(c.failedAt !== undefined ? { failedAt: c.failedAt } : {}), ...(leadOf(c) ? { leadUp: leadOf(c) } : {}) })),
          facts: result.facts,
          ...(result.factsOverflow > 0 ? { factsOverflow: result.factsOverflow } : {}),
          ...(trace ? { trace: trace.result() } : {}),
          ...(snaps ? { cargo: snaps.snapshots } : {}),
          timing: { setupMs: Math.round(timing.setupMs), simMs: Math.round(timing.simMs), checkMs: Math.round(timing.checkMs) },
        },
        cargoMissed: snaps ? snaps.missed() : [],
      }
    }

    return { projects, all, bad, specs, unreadable, ambiguous, runOne, close, format: { formatTrace, formatFlowFact, summarizeFlowFacts, junitReport } }
  } catch (e) {
    await close()
    throw e
  }
}
