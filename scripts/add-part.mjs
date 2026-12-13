// Add parts to a project FOLDER, headless - the write half of `catalog`:
//
//   npm run add-part -- <project-folder> <part> [--params k=v,... | --params-file <file>] [--tag-prefix P] [--id <id>] [--at x,y,z] [--rot <deg>] [--tilt p,r] ... [--place]
//
// Each <part> is either
//   • a BUILT-IN package id (`oip.roller-conveyor`, `oip.box` - `npm run catalog` lists them): copied to
//     `parts/<id>/` as this project's own copy at the app's current version, stamped `origin.app` with that
//     version's fingerprint, and listed in project.json `packages` (project format 5: every part a project uses is
//     its own, docs/part-sources.md). A project that already has its own copy keeps it.
//   • a PART FOLDER (manifest.json|rig.json + behavior.js|ts - your own part): baked to prove it loads, copied
//     to `parts/<id>/` as manifest.json + behavior.js, and listed in project.json `packages`, which is how a
//     project carries an authored part. A folder already in the project's `parts/` is not copied: it is listed, and
//     moved to `parts/<id>/` (with its part.js) when it has another name, so no unlisted duplicate is left.
//   • the ID of a part in the project's `parts/` (listed, or just authored there): placed, and listed if it was not.
//   • `building`: the warehouse shell, as the app's New makes it (core/scene/scene.ts defaultBuilding), id `bld_1`
//     unless --id says otherwise. A scene holds at most one. Its --params are checked by core/building/buildingEdit.ts:
//     `lengthSections`, `widthSections`, `heightSections`, `columnSpacing`, the wall `rules` as a JSON list, and
//     `openDoors` (`npm run edit-part -- <folder> bld_1 --docks` lists the door keys). It is not a library part, so
//     nothing is copied to `parts/`. --at x,z puts its centre there on the floor.
//
// A folder with no project.json becomes a new project with an empty scene, so a part can be tested
// from nothing: `npm run add-part -- my-test oip.roller-conveyor oip.box ./my-part --place`.
// `--place` also drops one instance of each part: at the origin, or where that part's own options say. A part given
// any of the options below is placed whether or not --place is there (they describe a placed part). The options
// after a part apply to that part only:
//   --params k=v,...  its params, each checked against the param's declared type (core/parts/partParamArgs.ts). A param
//                     that takes effect only under a switch setting turns the switch to it unless the switch is given
//                     too (`speedFpm=200` on a metric belt sets `fpmUnits=true`: said, never silent); with the switch
//                     given the other way it is warned about. A value the part has already is not stored (printed).
//                     A list is ONE comma-joined value: `--params 'boxColors=#e33,#3e3,width=1'`
//   --params-file <file>  the same text from a file, for a value the shell would change (a line break in a text
//                     param passes through no shell intact; scripts/lib/paramsFile.mjs says why)
//   --tag-prefix P    P put before every tag its tag params name (`--tag-prefix MD_`: M_Run becomes MD_M_Run), so a
//                     machine whose part names its own signals becomes one station's. An empty tag and a direct
//                     address (%IX0.0) are left alone, and so is a tag that already starts with P (named in the output,
//                     since a machine's own MD_Detect under MD_ is then not MD_MD_Detect); a tag --params gives is taken as given.
//   --id <id>         its scene id (default `<stem>-<n>`); an id already in the scene, or given twice, is an error
//   --at x,z          its position on the floor, in metres: rested there by the editor's own rule (core floorRestPose:
//                     its underside on the floor, a legged deck at its stand height). A placed part with no --at
//                     rests on the floor at the origin.
//   --at x,y,z        its ORIGIN exactly (`npm run catalog -- <id>` prints where that is: a belt's is its tail end),
//                     in metres, y up. A legged deck's legs reach the floor from there (its stand param, e.g. a
//                     belt's standHeight, set to that height), unless --params gives the stand
//   --rot <deg>       its yaw about +Y, in degrees
//   --tilt p,r        its pitch about its own X and roll about its own Z, in degrees, applied after the yaw (a photo
//                     eye aimed down is `--tilt 90,0`). The run senses and collides at the tilt. Slope a conveyor
//                     with its own incline param instead.
// (`npm run snap-part -- <part> --project <folder> --host <id> --id <id> --write` seats one where the editor would.)
//
// All or nothing: every part and every --params value is checked before anything is written,
// so one error writes nothing (no project created, no other part added), and every error found is listed.
//
// The parts each one names (held cargo, a unit load's pallet and cases) come along as copies too.
//
// Why this exists: a part has to be baked and listed to be in a project, and without this CLI that needs the app
// (a built-in "cannot be written by hand"). In two agent trials without it, each lost ~10 minutes there and
// worked around it by copying example parts into parts/ under new ids.
//
// Exit 0 = written, 1 = a part failed to bake / an unknown id / a bad --params value, 2 = usage/IO error (nothing is
// written unless it exits 0).

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { readParamsFile } from './lib/paramsFile.mjs'
import { bakeBundled, bakeFolder, freshParams, isFolder, loadProject, projectLibrary } from './lib/projectLibrary.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = splitEqualsArgs()
const place = argv.includes('--place')
const usage = (why) => {
  if (why) console.error(`✗ ${why}`)
  console.error('usage: npm run add-part -- <project-folder> <built-in id | own part id | part-folder> [--params k=v,... | --params-file <file>] [--tag-prefix P] [--id <id>] [--at x,z | x,y,z] [--rot <deg>] [--tilt p,r] ... [--place]')
  process.exit(2)
}
// the options after a part apply to that part: index into parts -> { params, id, at, rot }
const PER_PART = new Set(['--params', '--params-file', '--tag-prefix', '--id', '--at', '--rot', '--tilt'])
const positional = []
const optsFor = new Map()
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (PER_PART.has(a)) {
    const v = argv[i + 1]
    if (positional.length < 2) usage(`${a} follows the part it applies to`)
    if (v === undefined) usage(`${a} wants a value`)
    const o = optsFor.get(positional.length - 2) ?? {}
    if (a === '--params' || a === '--params-file') {
      if (o.params !== undefined) usage(`give --params or --params-file once for ${positional[positional.length - 1]}`)
      try {
        o.params = a === '--params' ? v : readParamsFile(v)
      } catch (e) {
        usage(e.message)
      }
    } else if (a === '--tag-prefix') {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) usage(`--tag-prefix wants the start of a tag name (letters, digits, _), not "${v}"`)
      o.tagPrefix = v
    } else if (a === '--id') {
      if (!/^[^\s,]+$/.test(v)) usage(`--id "${v}" is not an id`)
      o.id = v
    } else if (a === '--at') {
      const xyz = v.split(',').map(Number)
      if ((xyz.length !== 2 && xyz.length !== 3) || xyz.some((n) => !Number.isFinite(n))) usage(`--at wants x,z (on the floor) or x,y,z (the origin) in metres, not "${v}"`)
      o.at = xyz
    } else if (a === '--tilt') {
      const pr = v.split(',').map(Number)
      if (pr.length !== 2 || pr.some((n) => !Number.isFinite(n))) usage(`--tilt wants pitch,roll in degrees, not "${v}"`)
      o.tilt = pr
    } else {
      const d = Number(v)
      if (v.trim() === '' || !Number.isFinite(d)) usage(`--rot wants degrees, not "${v}"`)
      o.rot = d
    }
    optsFor.set(positional.length - 2, o)
    i++
  } else if (!a.startsWith('--')) positional.push(a)
  else if (a !== '--place') usage(`unknown option ${a}`)
}
const [folder, ...parts] = positional
if (!folder || parts.length === 0) usage()
{
  const ids = [...optsFor.values()].map((o) => o.id).filter(Boolean)
  const twice = ids.find((id, i) => ids.indexOf(id) !== i)
  if (twice) usage(`--id ${twice} is given to two parts`)
}

const r6 = (n) => Math.round(n * 1e6) / 1e6
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)

try {
  // 1. EVERYTHING checked before anything is written: every part resolved, every --params value fitted.
  // One bad part writes nothing (no project created, no other part added), and every error is listed.
  const errors = [] // { message, exit }
  const fail = (message, exit = 1) => errors.push({ message, exit })
  let lib = null // an existing project, opened without writing; a new one is created only in step 2
  let scene
  let bundled
  if (existsSync(join(folder, 'project.json'))) {
    try {
      lib = await projectLibrary(vite, folder, { create: false })
    } catch (e) {
      console.error(`✗ ${e.message}`)
      process.exit(e.exit ?? 2)
    }
    scene = lib.scene
    bundled = lib.bundled
  } else {
    const { emptyScene } = await vite.ssrLoadModule('/src/core/scene/scene.ts')
    scene = emptyScene()
    bundled = await bakeBundled(vite)
  }
  // A --params value may name another part (a spawner's product). The registry holds what it can name: the app's
  // built-ins, and over them the parts this project has already. A built-in a param names is copied in on save.
  await declareBuiltIns(vite)
  if (lib) await loadProject(vite, folder)
  const { registerPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
  const { createSdkPart } = await vite.ssrLoadModule('/src/core/scene/scene.ts')
  const { parseParamArgs, withParamArgs } = await vite.ssrLoadModule('/src/core/parts/partParamArgs.ts')
  const { tagPrefixArgs, tagPrefixKept } = await vite.ssrLoadModule('/src/core/parts/partDuplicate.ts')
  const { packageParamSpecs } = await vite.ssrLoadModule('/src/core/packageParams.ts')
  const { floorRestPose } = await vite.ssrLoadModule('/src/core/parts/partGeometry.ts')
  const { standOnFloor } = await vite.ssrLoadModule('/src/core/parts/partStand.ts')
  // a new project has no parts of its own yet: a built-in id or a folder
  const resolveNew = async (arg) => {
    if (!isFolder(arg)) {
      const pkg = bundled.get(arg)
      if (pkg) return { pkg }
      const near = [...bundled.keys()].filter((id) => id.includes(arg.replace(/^oip\./, '')))
      return { error: `"${arg}" is neither a folder nor a built-in part id${near.length ? ` - did you mean ${near.join(', ')}?` : ' (npm run catalog lists them)'}`, exit: 1 }
    }
    const baked = await bakeFolder(vite, arg)
    if (baked.error) return baked
    if (bundled.has(baked.pkg.id)) {
      return { error: `${arg}: id "${baked.pkg.id}" is a BUILT-IN id - an authored part under it would shadow the bundled part. Give your part its own id (e.g. "acme.${baked.pkg.id.replace(/^oip\./, '')}").`, exit: 1 }
    }
    return { pkg: baked.pkg }
  }

  const idsTaken = new Set(scene.parts.map((p) => p.id))
  for (const o of optsFor.values()) {
    if (o.id !== undefined && idsTaken.has(o.id)) fail(`--id ${o.id}: the scene already has a part "${o.id}" (pick another --id)`, 2)
    if (o.id !== undefined) idsTaken.add(o.id)
  }
  const plan = [] // in argument order: { arg, pkg, part? }
  const buildingEdit = await vite.ssrLoadModule('/src/core/building/buildingEdit.ts')
  const { defaultBuilding } = await vite.ssrLoadModule('/src/core/scene/scene.ts')
  for (const [index, arg] of parts.entries()) {
    if (arg === 'building') {
      const has = scene.parts.find((p) => p.type === 'building') ?? plan.find((s) => s.building)?.part
      if (has) {
        fail(`building: the scene already has one (${has.id}); a scene holds at most one. Change it with npm run edit-part -- ${folder} ${has.id} --params ...`, 2)
        continue
      }
      const o = optsFor.get(index) ?? {}
      let id = o.id ?? 'bld_1'
      for (let n = 2; !o.id && idsTaken.has(id); n++) id = `bld_${n}`
      idsTaken.add(id)
      const part = defaultBuilding(id)
      if (o.at) part.position = o.at.length === 3 ? o.at : [o.at[0], 0, o.at[1]]
      if (o.rot !== undefined) part.rotationY = r6((o.rot * Math.PI) / 180)
      if (o.params !== undefined) {
        try {
          const notes = []
          part.params = buildingEdit.editBuildingParams(part, parseParamArgs(o.params), notes).params
          for (const n of notes) console.log(`  building --params: ${n}`)
        } catch (e) {
          fail(`building --params: ${e.message.replace(/^params: /, '')}`)
          continue
        }
      }
      plan.push({ arg, building: true, part })
      continue
    }
    const resolved = lib ? await lib.resolvePart(arg) : await resolveNew(arg)
    if (resolved.error) {
      fail(resolved.error, resolved.exit)
      continue
    }
    const pkg = resolved.pkg
    registerPackage(pkg)
    const step = { arg, pkg }
    plan.push(step)
    // a part's own options describe a placed part, so they place it even without --place
    if (!place && !optsFor.has(index)) continue
    const o = optsFor.get(index) ?? {}
    let id = o.id
    if (!id) {
      const stem = pkg.id.split('.').pop()
      let n = 1
      while (idsTaken.has(`${stem}-${n}`)) n++
      id = `${stem}-${n}`
      idsTaken.add(id)
    }
    const part = { id, type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: freshParams(pkg, scene.units) }
    if (o.at?.length === 3) part.position = o.at
    if (o.rot !== undefined) part.rotationY = r6((o.rot * Math.PI) / 180)
    if (o.tilt) {
      if (o.tilt[0] !== 0) part.rotationX = r6((o.tilt[0] * Math.PI) / 180)
      if (o.tilt[1] !== 0) part.rotationZ = r6((o.tilt[1] * Math.PI) / 180)
    }
    let givenArgs = {}
    if (o.params !== undefined || o.tagPrefix !== undefined) {
      // applied to the FULL part (an extent such as a belt's length resolves through its other params), and the
      // scene keeps what changed
      try {
        const full = createSdkPart(pkg, part.id, [0, 0, 0], 0, { placed: true, units: scene.units })
        const base = { ...full, params: { ...full.params, ...part.params } }
        const given = o.params !== undefined ? parseParamArgs(o.params) : {}
        const prefixed = o.tagPrefix !== undefined ? tagPrefixArgs(base, o.tagPrefix) : {}
        const args = { ...prefixed, ...given }
        givenArgs = given
        if (o.tagPrefix !== undefined) console.log(`  ${arg} --tag-prefix ${o.tagPrefix}: ${Object.keys(prefixed).filter((k) => !(k in given)).length} tag(s) renamed`)
        if (o.tagPrefix !== undefined) {
          // a prefix goes before a name, so a tag param with none is left empty: say which, so they are named in --params
          const unnamed = packageParamSpecs(pkg).filter((sp) => sp.kind === 'tagRef' && !(sp.key in given) && (base.params[sp.key] ?? sp.default ?? '') === '').map((sp) => sp.key)
          if (unnamed.length) console.log(`  ${arg} --tag-prefix ${o.tagPrefix}: no name to put it before, so left empty (name them in --params): ${unnamed.join(', ')}`)
        }
        if (o.tagPrefix !== undefined) {
          const kept = Object.entries(tagPrefixKept(base, o.tagPrefix)).filter(([k]) => !(k in given))
          if (kept.length) console.log(`  ${arg} --tag-prefix ${o.tagPrefix}: left as it is, already starting with ${o.tagPrefix}: ${kept.map(([k, v]) => `${k} "${v}"`).join(", ")}`)
        }
        const warnings = []
        const notes = []
        // a given param that only takes effect under a switch setting turns the switch to it (unless the switch is
        // given too): `speedFpm=200` on a metric scene's belt means FPM, not "ignored"
        const next = withParamArgs(base, args, warnings, { followSwitches: true, notes })
        for (const n of notes) console.log(`  ${arg} --params: ${n}`)
        for (const w of warnings) console.error(`⚠ ${arg} --params: ${w}`)
        const defaults = new Map(packageParamSpecs(pkg).map((s) => [s.key, s.default]))
        for (const [k, v] of Object.entries(next.params)) if (!same(v, base.params[k])) part.params[k] = v
        // a value the part already has is not stored (the scene stays sparse): say so, so "dropped as the default"
        // is not mistaken for "ignored"
        for (const [k, v] of Object.entries(given)) {
          if (!(k in pkg.params) || !same(next.params[k], base.params[k])) continue
          console.log(`  ${arg} --params: ${k}=${JSON.stringify(v)} is ${same(next.params[k], defaults.get(k)) ? 'the default' : 'what a part placed in this scene starts with'}, not stored`)
        }
      } catch (e) {
        fail(`${arg} --params: ${e.message.replace(/^params: /, '')}`)
        continue
      }
    }
    // at a given height, a legged deck's legs reach the floor (core/parts/partStand.ts), as the agent door's add_part does
    if (o.at?.length === 3) {
      const stood = standOnFloor(part, givenArgs)
      if (stood !== part) part.params = Object.fromEntries(Object.entries(stood.params).map(([k, v]) => [k, typeof v === 'number' ? r6(v) : v]))
    }
    if (o.at?.length !== 3) {
      // on the floor: rested by its full params (a legged deck's stand height, a rig's bounds.bottom) and its yaw
      try {
        const full = createSdkPart(pkg, part.id, [0, 0, 0], part.rotationY, { placed: true, units: scene.units })
        const [x, z] = o.at ?? [0, 0]
        part.position = floorRestPose({ ...full, params: { ...full.params, ...part.params } }, x, z).map(r6)
      } catch (e) {
        fail(`${arg}: could not rest it on the floor (${e.message}); give --at x,y,z`)
        continue
      }
    }
    step.part = part
    if (o.at) step.at = part.position
    if (o.rot !== undefined) step.rot = (o.rot * Math.PI) / 180
  }
  const placed = plan.filter((s) => s.part && !s.building)
  if (errors.length > 0) {
    for (const e of errors) console.error(`✗ ${e.message}`)
    console.error(`\nnothing written: ${errors.length} error(s) above${lib ? '' : ` (no project created at ${folder})`}`)
    process.exit(Math.max(...errors.map((e) => e.exit ?? 1)))
  }

  // 2. write: the project (created now if new), each part's library copy, the placed parts
  if (!lib) lib = await projectLibrary(vite, folder)
  for (const step of plan) {
    if (step.building) {
      lib.scene.parts.push(step.part)
      continue
    }
    const r = await lib.addPart(step.arg)
    if (r.error) {
      // checked in step 1; only a change on disk in between gets here
      console.error(`✗ ${r.error}`)
      process.exit(r.exit ?? 1)
    }
    if (step.part) lib.scene.parts.push(step.part)
  }
  lib.save()
  await lib.writeGuide()
  for (const s of plan.filter((s) => s.building)) {
    const { lengthSections: L, widthSections: W } = s.part.params
    const doors = buildingEdit.dockDoors(s.part)
    console.log(`+ building ${s.part.id}: ${L} x ${W} sections (${L * 10} x ${W * 10} m), centred at [${s.part.position.join(', ')}], ${doors.length} dock door(s), ${doors.filter((d) => d.open).length} open (npm run edit-part -- ${folder} ${s.part.id} --docks)`)
  }
  for (const s of placed.filter((s) => s.at)) console.log(`+ placed ${s.part.id} at [${s.at.join(', ')}]${s.rot !== undefined ? ` yaw ${r6((s.rot * 180) / Math.PI)} deg` : ''}`)
  const atOrigin = placed.filter((s) => !s.at).map((s) => `${s.part.id} [${s.part.position.join(', ')}]`)
  if (atOrigin.length > 0) console.log(`+ placed on the floor at the origin: ${atOrigin.join(', ')} - give each --at x,z (and --rot <deg>) after it, or seat one with npm run snap-part -- <part> --project ${folder} --host <id> --id <id> --write`)
  console.log(`
next: npm run validate-project -- ${folder}   then   npm run test-project -- ${folder}`)
} finally {
  await vite.close()
}
process.exit(0)
