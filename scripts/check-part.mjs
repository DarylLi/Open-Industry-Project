// Check one part folder, headless - the inner loop of authoring a part:
//
//   npm run check-part -- <part-folder...> [--json] [--no-trial] [--load <length>x<width>x<height>]
//
// A part folder is manifest.json (or an example's rig.json) + behavior.js (or behavior.ts). A folder that also holds
// a part.js (a part written as one file, docs/part-authoring-guide.md "Writing a part as one `part.js`") is built in
// memory the way build-parts builds it (scripts/lib/buildPart.mjs). The checks below run on that build, and a
// manifest or behavior beside it that differs from the build is a `stale` problem: either part.js changed and was not
// built, or the file was edited (by the app's Part Editor or an agent tool) and the next build would undo it.
// Four checks, cheapest first, and then a readout of what the part is once baked:
//
//   1. schema - the manifest against @oip/part-sdk's manifest.schema.json. Catches what the app would
//                  silently IGNORE: an unknown key (`noColision`) validates, bakes, and does nothing.
//   2. bake - src/sim/validatePart.ts, the app's own validator: runs the behavior under the determinism
//                  sandbox, checks the rig, the params, the snap refs. Same code the app and the CLIs use.
//   3. footprint - the baked package placed at default params, measured by core's partFootprint (what
//                  snapping, placement and the Inspector see). For a rig that is the DECLARED `bounds`, so a
//                  rig is also MEASURED: rest-pose FK places every collider box and each mesh link's GLB box,
//                  and a model outside its bounds, or a collider well outside the model,
//                  is a warning with the fix (an off-centre import, stale bounds, a missing bounds.bottom).
//   4. host facts - a drawn part's host-fed params (src/core/parts/hostFacts.ts): one its own declarations say it
//                  needs and it leaves out is a warning, since that fact then never reaches it.
//   A rig's fixed solid standing up through a conveying deck, inside its lane, is a warning: cargo runs into it
//   (src/core/rig/rigDecks.ts). Each fixed deck is judged in its own frame, level or pitched (a helix's slats). A wall
//   coming in from the deck's edge is read as a guide and passed. A port no conveying link reaches, at any pose its
//   joints can take, is a warning too.
//   Decks that are not where the part's declared straight bed is are a warning with the offset that fixes it, and
//   a rig that conveys with no bed declared says so in the readout: other conveyors snap to a bed, never to a deck.
//   A category one or two letters off a standard one, or off one an earlier folder in the run names, is a warning
//   too: any name is a catalog tab of its own (src/core/parts/partCategory.ts).
//
// Checks 3 and 4 and the warnings are src/core/parts/partAdvice.ts, which the app's agent tools read too: a new
// check goes there.
//
// A conveying rig is then tried alone (src/editor/project/partTrial.ts): a case and a pallet are set down at its
// infeed and the part runs until the load leaves by an outfeed, or its decks' length at 0.25 m/s (5 to 40 s). What
// they did is printed as `trial` lines and carried as
// notes of kind `trial`. They are facts, never problems. `--no-trial` skips it. `--load 0.16x0.22x0.12` tries a box
// of that size (m) in their place: the product the part is made for, when the case does not fit its lane.
//
// Before this existed a part could only be checked by building a whole project folder around it and running
// validate-project (in two agent trials, both routed through a project just to see a bake error).
// Proving the part BEHAVES is still test-project's job: docs/part-authoring-guide.md "Verify it headless".
//
// Exit 0 = every part checks, 1 = a part has problems, 2 = usage/IO error.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { buildPart, hasPartSource } from './lib/buildPart.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { checkManifestSchema } from './lib/manifestSchema.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = splitEqualsArgs()
const asJson = argv.includes('--json')
const noTrial = argv.includes('--no-trial')
const USAGE = 'usage: npm run check-part -- <part-folder...> [--json] [--no-trial] [--load <length>x<width>x<height>]   (a folder holding manifest.json + behavior.js, or a part.js)'
const usage = (why) => {
  if (why) console.error(why)
  console.error(USAGE)
  process.exit(2)
}
const targets = []
/** the boxes to try in place of the case and the pallet, as [length, width, height] in m */
const loads = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--load' || a.startsWith('--load=')) {
    const v = a === '--load' ? argv[++i] : a.slice('--load='.length)
    const size = (v ?? '').split('x').map(Number)
    if (size.length !== 3 || size.some((n) => !(n > 0))) usage(`--load takes a size in metres, <length>x<width>x<height> (got ${v ?? 'nothing'})`)
    loads.push(size)
  } else if (a === '--json' || a === '--no-trial') continue
  else if (a.startsWith('--')) usage(`unknown option ${a}`)
  else targets.push(a)
}
if (targets.length === 0) usage()

const pick = (dir, names) => names.map((n) => join(dir, n)).find((p) => existsSync(p))

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)

const reports = []
try {
  const { validatePart } = await vite.ssrLoadModule('/src/sim/validatePart.ts')
  const { instantiatePartScript, resolvePartParams } = await vite.ssrLoadModule('/src/core/parts/partScript.ts')
  const { rigLinkEmitsBody } = await vite.ssrLoadModule('/src/core/rig/rigLinkBody.ts')
  const { compileRig } = await vite.ssrLoadModule('/src/core/rig/rigCompile.ts')
  const { partAdvice } = await vite.ssrLoadModule('/src/core/parts/partAdvice.ts')
  const { joinAssetFiles } = await vite.ssrLoadModule('/src/core/parts/partAssets.ts')
  const { PART_CATEGORIES, nearCategory } =await vite.ssrLoadModule('/src/core/parts/partCategory.ts')
  // the categories a part's could be a misspelling of: the standard four, and those the folders checked before it name
  const knownCategories = [...PART_CATEGORIES]
  // the solo trial's engine and loads, made when the first conveying part asks
  let trial
  const trialOf = async () => {
    if (trial) return trial
    const { packages } = await declareBuiltIns(vite)
    const { trialPart } = await vite.ssrLoadModule('/src/editor/project/partTrial.ts')
    const Jolt = await (await vite.ssrLoadModule('jolt-physics')).default()
    const box = packages.find((p) => p.id === 'oip.box')
    // a box of a given size is the app's case with other defaults, under an id of its own
    const sized = ([length, width, height], i) => {
      const params = { ...box.params }
      for (const [k, v] of Object.entries({ length, width, height })) params[k] = { ...params[k], default: v }
      return { name: `${length} x ${width} x ${height} m box`, pkg: { ...box, id: `__trial.load${i}`, params } }
    }
    const cargo =
      loads.length > 0 && box
        ? loads.map(sized)
        : [['case', 'oip.box'], ['pallet', 'oip.pallet']].flatMap(([name, id]) => {
            const pkg = packages.find((p) => p.id === id)
            return pkg ? [{ name, pkg }] : []
          })
    return (trial = (pkg) => trialPart(Jolt, pkg, cargo))
  }

  for (const target of targets) {
    const report = { folder: target, ok: false, problems: [] }
    reports.push(report)
    const problem = (kind, message, where) => report.problems.push({ kind, message, ...(where ? { where } : {}) })
    if (!existsSync(target) || !statSync(target).isDirectory()) {
      problem('io', 'not a folder')
      continue
    }
    let manifestText
    let manifestLabel
    let behaviorSource
    let behaviorLabel = 'behavior'
    if (hasPartSource(target)) {
      // A part written as one part.js: check what build-parts would write, and say when the files beside it are not that
      const built = buildPart(target, repo, { instantiatePartScript, compileRig })
      if (!built.files) {
        for (const p of built.problems) problem('build', p, 'part.js')
        continue
      }
      for (const f of built.files) {
        const current = existsSync(join(target, f.name)) ? readFileSync(join(target, f.name), 'utf8').replace(/\r\n/g, '\n') : null
        if (current === f.text) continue
        problem(
          'stale',
          current === null
            ? `${f.name} is missing: build it with \`npm run build-parts -- ${target}\``
            : `${f.name} differs from what part.js builds. If part.js changed, build again (\`npm run build-parts -- ${target}\`). If ${f.name} was edited (by hand, the Part Editor or an agent tool), move that change into part.js, or the next build undoes it`,
        )
      }
      manifestText = built.files[1].text
      manifestLabel = `built ${built.files[1].name}`
      behaviorSource = built.files[0].text
      behaviorLabel = `built ${built.files[0].name}`
      report.source = 'part.js'
    } else {
      const manifestPath = pick(target, ['manifest.json', 'rig.json'])
      const behaviorPath = pick(target, ['behavior.js', 'behavior.ts'])
      if (!manifestPath) problem('io', 'no manifest.json (or rig.json) in the folder')
      if (!behaviorPath) problem('io', 'no behavior.js (or behavior.ts) in the folder')
      if (!manifestPath || !behaviorPath) continue
      manifestText = readFileSync(manifestPath, 'utf8')
      manifestLabel = manifestPath
      behaviorSource = readFileSync(behaviorPath, 'utf8')
    }
    // a folder that keeps its models as files (assets/<sha256>.<ext>) is checked as the app reads it: joined. A part.js
    // build names the same files, so its manifest is joined from the folder too.
    const joined = joinAssetFiles(manifestText, (path) => {
      const file = join(target, path)
      return existsSync(file) ? new Uint8Array(readFileSync(file)) : undefined
    })
    if (joined.error) {
      problem('io', joined.error)
      continue
    }
    let manifest
    try {
      manifest = JSON.parse(joined.manifestJson)
    } catch (e) {
      problem('io', `${manifestLabel} is not valid JSON: ${e.message}`)
      continue
    }
    for (const e of checkManifestSchema(manifest)) problem('schema', e.message, e.path)

    const result = validatePart(manifest, behaviorSource)
    for (const d of result.diagnostics) problem(d.kind, d.message, d.line ? `${behaviorLabel} line ${d.line}${d.column ? `:${d.column}` : ''}` : undefined)
    if (!result.ok || !result.package) continue
    const pkg = result.package

    // What the baked part is: the questions an author checks a model against.
    const geo = pkg.geometry
    const params = Object.entries(pkg.params ?? {}).map(([key, s]) => ({ key, type: s.type, default: s.default, ...(s.dir ? { dir: s.dir } : {}), ...(s.stType ? { stType: s.stType } : {}) }))
    const signals = params.filter((p) => p.type === 'tag').map((p) => ({ name: p.key, dir: p.dir ?? null, type: p.stType ?? null, tag: p.default }))
    const links = geo.kind === 'rig' ? geo.links : []
    // Where the part sits and what is probably a mistake in it: core's partAdvice, which the app's agent tools read too.
    // A model is read from the manifest when it is embedded, else from the app's served files.
    const advice = partAdvice(pkg, (a) => {
      if (a.data) return Buffer.from(a.data, 'base64')
      return a.url && existsSync(join(repo, 'public', a.url)) ? readFileSync(join(repo, 'public', a.url)) : null
    }, loads)
    report.summary = {
      id: pkg.id,
      name: pkg.name,
      geometry: geo.kind,
      footprintFrom: advice.footprintFrom ?? null,
      params,
      signals,
      joints: geo.kind === 'rig' ? geo.joints.map((j) => ({ name: j.name, type: j.type, link: j.link, range: [j.min, j.max], ...(j.servo ? { servo: j.servo } : {}) })) : [],
      beams: links.filter((l) => l.beam).map((l) => l.name),
      zones: links.filter((l) => l.zone).map((l) => l.name),
      loadCells: links.filter((l) => l.loadCell).map((l) => l.name),
      colliders: links.filter((l) => rigLinkEmitsBody(l, resolvePartParams(pkg.params, {}))).map((l) => l.name),
      conveys: links.filter((l) => l.conveys).map((l) => l.name).concat('conveys' in geo && geo.conveys ? ['(whole part)'] : []),
      snap: pkg.snap ? Object.keys(pkg.snap).filter((k) => pkg.snap[k] !== undefined) : [],
      ports: (pkg.ports ?? []).map((p) => p.name),
      ...(pkg.useParam ? { useParam: pkg.useParam } : {}),
      ...(pkg.interactive ? { interactive: true } : {}),
    }
    if (advice.footprintProblem) problem('footprint', advice.footprintProblem)
    for (const k of ['footprint', 'measured', 'posableRows', 'scriptedArm']) if (advice[k] !== undefined) report.summary[k] = advice[k]
    if (advice.notes.some((n) => n.kind === 'noBed')) report.summary.noBed = true
    report.warnings = advice.warnings
    report.notes = advice.notes
    // A part that bakes and has a fixed deck is tried alone: a case and a pallet set on it, and what they did
    if (!noTrial && report.problems.length === 0 && links.some((l) => l.conveys)) {
      try {
        report.notes = [...report.notes, ...(await trialOf())(pkg)]
      } catch (e) {
        report.notes = [...report.notes, { kind: 'trial', text: `the solo trial could not run: ${e instanceof Error ? e.message : String(e)}` }]
      }
    }
    // any category name is a catalog tab of its own, so one a letter or two off a known one ("Device") is probably a typo
    if (typeof pkg.category === 'string') {
      const near = nearCategory(pkg.category, knownCategories)
      if (near) report.warnings.push(`category "${pkg.category}" makes a catalog tab of its own, beside "${near}". If you meant "${near}", use that`)
      knownCategories.push(pkg.category)
    }
    report.ok = report.problems.length === 0
  }
} finally {
  await vite.close()
}

if (asJson) {
  console.log(JSON.stringify(reports, null, 2))
} else {
  for (const r of reports) {
    const s = r.summary
    console.log(`${r.ok ? '✓' : '✗'} ${r.folder}${s ? `  →  ${s.id} "${s.name}" (${s.geometry})` : ''}`)
    for (const p of r.problems) console.log(`    ✗ [${p.kind}] ${p.where ? `${p.where}: ` : ''}${p.message}`)
    for (const w of r.warnings ?? []) console.log(`    ! ${w}`)
    if (!s) continue
    const box = (b) => `x ${b.x.join('..')}  y ${b.y.join('..')}  z ${b.z.join('..')}`
    if (s.footprint) console.log(`    footprint at default params (m, part-local): ${box(s.footprint)}${s.footprintFrom ? `   ← ${s.footprintFrom}` : ''}`)
    if (s.measured?.model) console.log(`    measured model at rest:                     ${box(s.measured.model)}${s.posableRows ? `  (without the posable rows ${s.posableRows.join(', ')}, which stand where step() puts them)` : ''}`)
    if (s.measured?.colliders) console.log(`    measured colliders at rest:                 ${box(s.measured.colliders)}`)
    for (const g of s.signals) console.log(`    signal  ${(g.dir ?? '?').padEnd(3)} ${(g.type ?? '?').padEnd(4)} ${g.name}${g.fixed ? ' (fixed name)' : ` = "${g.tag}"`}`)
    for (const j of s.joints) console.log(`    joint   ${j.name} (${j.type} on ${j.link}, ${j.range.join('..')})${j.servo ? `  servo: ${j.servo.maxVelocity}/s, ${j.servo.maxAccel}/s²${j.servo.modulo ? `, wraps at ${j.servo.modulo}` : ''}` : ''}`)
    const note = (kind) => r.notes?.find((n) => n.kind === kind)
    if (note('oneTurnJoint')) console.log(`            (${note('oneTurnJoint').text})`)
    if (note('nodeDrawsChildren')) console.log(`            (${note('nodeDrawsChildren').text})`)
    if (note('scriptedArm')) console.log(`            (${note('scriptedArm').text})`)
    if (note('oneJobRobot')) console.log(`            (${note('oneJobRobot').text})`)
    const list = (label, xs) => xs.length > 0 && console.log(`    ${label.padEnd(8)}${xs.join(', ')}`)
    list('collide', s.colliders)
    list('conveys', s.conveys)
    if (note('noBed')) console.log(`            (${note('noBed').text})`)
    list('beams', s.beams)
    list('zones', s.zones)
    list('weighs', s.loadCells)
    list('snap', s.snap)
    list('ports', s.ports)
    console.log(`    params  ${s.params.map((p) => p.key).join(', ') || '(none)'}`)
    for (const n of r.notes ?? []) if (n.kind === 'trial') console.log(`    trial   ${n.text}`)
  }
  if (reports.some((r) => r.ok)) console.log('\nnext: prove it behaves - docs/part-authoring-guide.md "Verify it headless" (npm run add-part + test-project)')
}
process.exit(reports.every((r) => r.ok) ? 0 : reports.some((r) => r.problems.some((p) => p.kind === 'io')) && reports.length === 1 ? 2 : 1)
