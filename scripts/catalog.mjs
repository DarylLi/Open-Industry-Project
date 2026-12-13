// The part catalog as DATA: every part, every param, its PLC signals and where it sits:
//
//   npm run catalog                      # every part: frame, signals, params by group
//   npm run catalog -- --verbose         # the same with each param's doc line and hidden params
//   npm run catalog -- <partId...>       # those parts in full (oip.box-spawner, or just box-spawner)
//   npm run catalog -- --json [<id...>]  # machine-readable: every param with all its metadata
//   npm run catalog -- <partId...> --params length=6,width=0.8   # the frame facts at those params, not the defaults
//   npm run catalog -- <part-folder>     # an authored part (a folder with manifest.json + behavior.js)
//   npm run catalog -- <project-folder>  # every part in that project's library
//   npm run catalog -- <partId...> --project <folder>   # find ids in that project's library before the built-ins
//
// This is the read half of the authoring loop. `validate-project` says a document is well-formed and
// `test-project` says its logic behaves, but neither answers the question you have before writing
// either: what parts are there, what knobs does each carry, what does each knob mean, and which PLC
// signals does each expect? A param's `desc` is often the only place a rule is written ("runTag only
// takes effect when a program drives it"), so it is printed for a single part and with --verbose.
//
// The parts are the app's own built-ins, built and registered the way the editor does at boot
// (scripts/lib/builtIns.mjs), through vite's SSR module loader, so there is no second reading of a
// manifest or a behavior to drift from the app. The projection and the frame facts (footprint, origin,
// conveyor ends, zones, beams; at default params, or at `--params` read and applied as snap-part / add-part do,
// src/core/parts/partParamArgs.ts) are src/core/parts/partCatalog.ts. A part folder, or a project's library, is baked
// the way add-part bakes one (scripts/lib/projectLibrary.mjs bakeFolder), so its frame facts are the ones placement sees.
// Exit 0 = catalog emitted, 1 = a part failed to build, 2 = usage/IO error.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { bakeFolder, isFolder } from './lib/projectLibrary.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'usage: npm run catalog -- [<partId | part-folder | project-folder...>] [--project <folder>] [--params k=v,...] [--json] [--verbose]'
const rawArgv = splitEqualsArgs()
// `--params k=v,...` and `--project <folder>` (also `--params=...`, `--project=...`): their values are not part ids
let paramsText = null
let projectArg = null
const argv = []
for (let i = 0; i < rawArgv.length; i++) {
  const a = rawArgv[i]
  if (a === '--params' || a === '--project') {
    if (i + 1 >= rawArgv.length) {
      console.error(`${USAGE}  (${a} needs a value)`)
      process.exit(2)
    }
    if (a === '--params') paramsText = rawArgv[++i]
    else projectArg = rawArgv[++i]
  } else if (a.startsWith('--params=')) paramsText = a.slice('--params='.length)
  else if (a.startsWith('--project=')) projectArg = a.slice('--project='.length)
  else argv.push(a)
}
const asJson = argv.includes('--json')
const verbose = argv.includes('--verbose') || argv.includes('-v')
const flags = argv.filter((a) => a.startsWith('-'))
const unknownFlags = flags.filter((a) => !['--json', '--verbose', '-v'].includes(a))
const wanted = argv.filter((a) => !a.startsWith('-'))
if (unknownFlags.length > 0) {
  console.error(`${USAGE}  (unexpected: ${unknownFlags.join(' ')})`)
  process.exit(2)
}
if (paramsText !== null && wanted.length === 0) {
  console.error(`${USAGE}  (--params needs the part(s) it applies to)`)
  process.exit(2)
}

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)

try {
  const { packages, failures } = await declareBuiltIns(vite)
  const { catalogEntry, formatEntry } = await vite.ssrLoadModule('/src/core/parts/partCatalog.ts')
  const { UNLISTED_BUILT_INS } = await vite.ssrLoadModule('/src/core/builtInVersion.ts')
  let args
  if (paramsText !== null) {
    const { parseParamArgs } = await vite.ssrLoadModule('/src/core/parts/partParamArgs.ts')
    try {
      args = parseParamArgs(paramsText, null)
    } catch (e) {
      console.error(`✗ ${e instanceof Error ? e.message : String(e)}`)
      process.exit(2)
    }
  }
  const byId = new Map(packages.map((p) => [p.id, p]))
  const isProject = (dir) => existsSync(join(dir, 'project.json'))
  const { registerPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
  // registered as the live copy of its id, as the built-ins are, since the frame facts look the part up by id
  const baked = (dir) => bakeFolder(vite, dir).then((r) => (r.pkg && registerPackage(r.pkg, true), r))
  // A project's library: the part folders its project.json lists, baked. A folder that does not bake is reported
  // and left out, as a built-in that fails to build is.
  const libraryOf = async (dir) => {
    let refs
    try {
      refs = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).packages ?? []
    } catch (e) {
      return { error: `${dir}/project.json: ${e instanceof Error ? e.message : String(e)}` }
    }
    const pkgs = []
    for (const ref of refs) {
      if (typeof ref !== 'string') continue
      const r = await baked(join(dir, ref))
      if (r.pkg) pkgs.push(r.pkg)
      else failures.push({ id: ref, error: r.error })
    }
    return { pkgs }
  }
  // --project: that project's parts answer to their ids first, since the project's library is where its parts live
  // (a built-in it uses is its own copy there)
  const own = new Map()
  if (projectArg !== null) {
    if (!isFolder(projectArg) || !isProject(projectArg)) {
      console.error(`✗ --project ${projectArg}: not a project folder (no project.json)`)
      process.exit(2)
    }
    const lib = await libraryOf(projectArg)
    if (lib.error) {
      console.error(`✗ ${lib.error}`)
      process.exit(2)
    }
    for (const p of lib.pkgs) own.set(p.id, p)
  }
  // `box-spawner` finds `oip.box-spawner`: the built-ins all carry the one prefix
  const resolveId = (w) => (own.has(w) ? own.get(w) : byId.has(w) ? byId.get(w) : byId.has(`oip.${w}`) ? byId.get(`oip.${w}`) : null)
  const chosenOf = []
  const missing = []
  const unbaked = []
  for (const w of wanted) {
    if (isFolder(w)) {
      if (isProject(w)) {
        const lib = await libraryOf(w)
        if (lib.error) unbaked.push(lib.error)
        else chosenOf.push(...lib.pkgs.sort((a, b) => a.id.localeCompare(b.id)))
        continue
      }
      const r = await baked(w)
      if (r.pkg) chosenOf.push(r.pkg)
      else unbaked.push(r.error)
      continue
    }
    const pkg = resolveId(w)
    if (pkg) chosenOf.push(pkg)
    else missing.push(w)
  }
  for (const e of unbaked) console.error(`✗ ${e}`)
  if (missing.length > 0) {
    const hint = projectArg !== null ? '' : ' A part of your own: give its folder, or its id with --project <project-folder>.'
    console.error(`✗ no part ${missing.join(', ')}.${hint} Built-in parts: ${[...byId.keys()].sort().join(', ')}`)
  }
  if (missing.length > 0 || unbaked.length > 0) {
    process.exitCode = missing.length > 0 ? 2 : 1
  } else {
    // every part leaves out the unlisted built-ins (a part replaced them); naming one still prints it
    const chosen = wanted.length > 0 ? chosenOf : own.size > 0 ? [...own.values()].sort((a, b) => a.id.localeCompare(b.id)) : packages.filter((p) => !UNLISTED_BUILT_INS.has(p.id)).sort((a, b) => a.id.localeCompare(b.id))
    const parts = chosen.map((pkg) => catalogEntry(pkg, args))
    if (asJson) {
      console.log(JSON.stringify({ parts, failures }, null, 2))
    } else {
      const full = verbose || wanted.length > 0
      for (const p of parts) console.log(`\n${formatEntry(p, full).join('\n')}`)
      if (wanted.length === 0) {
        const withSignals = parts.filter((p) => p.signals.length > 0)
        const signalCount = withSignals.reduce((n, p) => n + p.signals.length, 0)
        const paramCount = parts.reduce((n, p) => n + p.params.length, 0)
        console.log(`\n${parts.length} part(s), ${paramCount} param(s), ${signalCount} PLC signal(s) across ${withSignals.length}`)
        console.log('Frame: metres, part-local at rotationY = 0, +Y up, a conveyor flows toward +X at positive speed (docs/technical-overview.md "Scene conventions").')
        if (!full) console.log('One part in full, with each param\'s doc line: npm run catalog -- <partId>')
      }
    }
    for (const p of parts) if (p.frameError && args) console.error(`✗ ${p.id}: ${p.frameError}`)
    if (parts.some((p) => p.frameError)) process.exitCode = 1
  }
  if (failures.length > 0) {
    for (const f of failures) console.error(`✗ ${f.id}: ${f.error}`)
    process.exitCode = 1
  }
} finally {
  await vite.close()
}
