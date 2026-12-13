// Convert a STEP model to a GLB, headless: the conversion the Inspector's "Import model..." runs on a .step/.stp file,
// so an agent or a script can bring a CAD model into a part folder without the app.
//
//   npm run import-model -- <file.step|.stp> [--out <file.glb>] [--detail normal|coarse] [--min-part-mm <n>]
//                           [--no-merge] [--up z|y] [--json]
//   npm run import-model -- <file.glb> [--out <part-folder>] [--id <part-id>] [--name <text>] [--description <text>]
//                           [--attribution <text>] [--update] [--force] [--json]
//
// A GLB is a part when it is sim-ready: its nodes carry the rig's own fields in `extras.oip`
// (docs/sim-ready-models.md, core/parts/simReadyRig.ts). The import writes a part folder (manifest.json, the model
// under assets/, and a behavior.js that does nothing yet), then runs check-part on it. --update rewrites the rig,
// bounds, ports, conveyor, materials and model of a folder that already holds the part and keeps its behavior.js and
// the rest of its manifest, so a re-exported model comes back in without losing the script written for it. It reads the
// folder's earlier model again to tell the links, joints, ports and materials the import made from those the author
// added, and keeps the author's (core keepAuthored); with --force it replaces the whole rig. The part's name, description, category and
// attribution follow the new model the same way: one the author left as the earlier model had it takes the new
// model's, and one the author changed stays theirs. --name, --description and --attribution set those manifest fields
// over the model's own (the credit a CC BY model asks for).
//
// Same kernel (occt-import-js) and same code (editor/stepConvert.ts -> core/stepToGlb.ts) as the app, with its
// defaults: normal detail, solids under 10 mm dropped, one mesh per colour, and the up axis guessed from the header's
// exporting program (core stepUpAxisGuess). The GLB sits on Y = 0, centred in X and Z. `npm run inspect-glb` reads it
// back; docs/part-authoring-guide.md "Bring your own model (GLB)" is the next step.
//
// Exit 0 = written, 1 = the file could not be converted, 2 = usage/IO error.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = splitEqualsArgs()
const USAGE = `usage: npm run import-model -- <file.step|.stp> [--out <file.glb>] [--detail normal|coarse] [--min-part-mm <n>] [--no-merge] [--up z|y] [--json]
       npm run import-model -- <file.glb> [--out <part-folder>] [--id <part-id>] [--name <text>] [--description <text>] [--attribution <text>] [--update] [--force] [--json]`

function fail(msg, code = 2) {
  console.error(msg)
  process.exit(code)
}

const flags = new Map()
const files = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--help' || a === '-h') {
    console.log(USAGE)
    process.exit(0)
  } else if (a === '--json' || a === '--no-merge' || a === '--update' || a === '--force') flags.set(a, true)
  else if (a === '--out' || a === '--detail' || a === '--min-part-mm' || a === '--up' || a === '--id' || a === '--name' || a === '--description' || a === '--attribution') {
    if (argv[i + 1] === undefined) fail(`${a} needs a value\n${USAGE}`)
    flags.set(a, argv[++i])
  } else if (a.startsWith('--')) fail(`unknown option ${a}\n${USAGE}`)
  else files.push(a)
}
if (files.length !== 1) fail(USAGE)

const input = resolve(files[0])
if (!existsSync(input)) fail(`no file ${input}`)
// The USD reader runs only in a browser (a Web Worker, image decoding), so USD imports through the app instead
if (/^\.(usd|usda|usdc|usdz)$/i.test(extname(input)))
  fail(`${basename(input)} is USD, which converts in the app: the Inspector's Import model... on a rig node, or the desktop app's agent tool import_model`)
if (/^\.glb$/i.test(extname(input))) await importSimReady(input)
if (!/^\.(step|stp)$/i.test(extname(input))) fail(`${basename(input)} is not a .step, .stp or .glb file`)
for (const f of ['--id', '--name', '--description', '--attribution', '--update', '--force']) if (flags.has(f)) fail(`${f} is for a sim-ready .glb\n${USAGE}`)
const detail = flags.get('--detail') ?? 'normal'
if (detail !== 'normal' && detail !== 'coarse') fail(`--detail is normal or coarse, not ${detail}`)
const minPartMm = flags.has('--min-part-mm') ? Number(flags.get('--min-part-mm')) : undefined
if (minPartMm !== undefined && !(Number.isFinite(minPartMm) && minPartMm >= 0)) fail('--min-part-mm is a number of millimetres, 0 or more')
const up = flags.get('--up')
if (up !== undefined && up !== 'z' && up !== 'y') fail(`--up is z or y, not ${up}`)
const out = resolve(flags.get('--out') ?? join(dirname(input), `${basename(input, extname(input))}.glb`))
const asJson = flags.has('--json')

const bytes = new Uint8Array(readFileSync(input))

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})

let result
try {
  const { DEFAULT_STEP_OPTIONS, stepUpAxisGuess } = await vite.ssrLoadModule('/src/core/stepToGlb.ts')
  const { convertStep } = await vite.ssrLoadModule('/src/editor/stepConvert.ts')
  // the header is in the first few KB; the app reads 16 KB
  const guess = stepUpAxisGuess(new TextDecoder().decode(bytes.subarray(0, 16384)))
  const options = {
    ...DEFAULT_STEP_OPTIONS,
    detail,
    upAxis: up ?? guess.up,
    ...(minPartMm !== undefined ? { minPartMm } : {}),
    ...(flags.has('--no-merge') ? { mergeByColour: false } : {}),
  }
  const occt = await createRequire(import.meta.url)('occt-import-js')()
  try {
    const { glb, stats } = convertStep(occt, bytes, options)
    writeFileSync(out, glb)
    result = { ok: true, out, bytes: glb.byteLength, options, upAxis: { used: options.upAxis, given: up !== undefined, guess }, stats }
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
} finally {
  await vite.close()
}

if (asJson) console.log(JSON.stringify(result, null, 2))
else if (!result.ok) console.error(`could not convert ${basename(input)}: ${result.error}`)
else {
  const { stats, upAxis } = result
  const why = upAxis.given ? 'given' : upAxis.guess.known ? `guessed from ${upAxis.guess.system}` : `default; the header names ${upAxis.guess.system ?? 'no program'}, so check it`
  console.log(`wrote ${result.out} (${(result.bytes / 1e6).toFixed(2)} MB)`)
  console.log(`  ${stats.solids} solids, ${stats.skipped} dropped under ${result.options.minPartMm} mm, ${stats.meshes} meshes, ${stats.triangles} triangles`)
  console.log(`  size ${stats.size.map((n) => n.toFixed(3)).join(' x ')} m (x, y up, z)`)
  console.log(`  up axis ${upAxis.used} (${why})`)
}
process.exit(result.ok ? 0 : 1)

/** A sim-ready GLB to a part folder; exits. */
async function importSimReady(file) {
  for (const f of ['--detail', '--min-part-mm', '--no-merge', '--up']) if (flags.has(f)) fail(`${f} is for a STEP file\n${USAGE}`)
  const asJson = flags.has('--json')
  const bytes = new Uint8Array(readFileSync(file))
  const server = await createServer({
    configFile: false,
    root: repo,
    logLevel: 'error',
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  })
  let read
  let textLimits = {}
  try {
    const { parseGlb } = await server.ssrLoadModule('/src/core/glbBox.ts')
    const { simReadyHeader, simReadyPart, simReadyBehavior, keepAuthored } = await server.ssrLoadModule('/src/core/parts/simReadyRig.ts')
    const { PACKAGE_TEXT_LIMITS } = await server.ssrLoadModule('/src/core/parts/partValidate.ts')
    textLimits = PACKAGE_TEXT_LIMITS
    let json
    try {
      json = parseGlb(bytes).json
    } catch (e) {
      fail(`${basename(file)} is not a GLB: ${e instanceof Error ? e.message : String(e)}`, 1)
    }
    if (simReadyHeader(json) === null)
      fail(`${basename(file)} is not sim-ready: its scene has no extras.oip (docs/sim-ready-models.md). A plain GLB needs no import: put it in a part's assets and carve it (docs/part-authoring-guide.md "Bring your own model"); npm run inspect-glb lists its nodes.`, 1)
    const r = simReadyPart(json, 'model')
    if (!r.ok) {
      if (asJson) console.log(JSON.stringify({ ok: false, problems: r.problems }, null, 2))
      else {
        console.error(`could not import ${basename(file)}:`)
        for (const p of r.problems) console.error(`  ${p}`)
      }
      process.exit(1)
    }
    // the reader and the merge are pure functions, and run after the server closes
    read = { part: r.part, behavior: (name) => simReadyBehavior(r.part, name), parseGlb, simReadyPart, keepAuthored }
  } finally {
    await server.close()
  }
  const { part } = read
  const h = part.header
  const stem = basename(file, extname(file))
  const id = flags.get('--id') ?? h.id ?? `user.${stem.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'model'}`
  const slug = id.replace(/^user\./, '').replace(/[^A-Za-z0-9._-]+/g, '-')
  const out = resolve(flags.get('--out') ?? slug)
  const update = flags.has('--update')
  const manifestFile = join(out, 'manifest.json')
  let kept = null
  if (update) {
    if (!existsSync(manifestFile)) fail(`--update: ${out} holds no manifest.json; leave --update off to make the part`)
    kept = JSON.parse(readFileSync(manifestFile, 'utf8'))
  } else if (existsSync(out) && readdirSync(out).length > 0 && !flags.has('--force')) {
    fail(`${out} is not empty; give another --out, --update to bring a re-exported model into this part, or --force to write over it`)
  }
  const sha = createHash('sha256').update(bytes).digest('hex')
  const assetPath = `assets/${sha}.glb`
  // the text flags, trimmed; an empty one is left out
  const given = Object.fromEntries(['name', 'description', 'attribution'].map((k) => [k, flags.get(`--${k}`)?.trim()]).filter(([, v]) => v))
  const name = h.name ?? stem.replace(/[_-]+/g, ' ').trim()
  // On --update, the folder's earlier model is read again: the links, joints and ports it makes are the import's, and
  // any other in the manifest is the author's and is kept.
  let geometry = part.geometry
  let ports = part.ports
  let materials = h.materials ?? []
  let keptByAuthor = null
  // the part's words: on --update a field the author left as the earlier model had it takes the new model's, and one
  // the author changed stays theirs, as the links do
  const fromModel = {}
  const textKept = []
  if (kept && !(flags.has('--force'))) {
    const earlier = (kept.assets ?? []).find((a) => a.id === 'model' && typeof a.file === 'string')
    const earlierFile = earlier ? join(out, earlier.file) : null
    let beforeModel = null
    try {
      if (earlierFile && existsSync(earlierFile)) {
        const r = read.simReadyPart(read.parseGlb(new Uint8Array(readFileSync(earlierFile))).json, 'model')
        if (r.ok) beforeModel = r.part
      }
    } catch {
      beforeModel = null
    }
    if (!beforeModel || kept.geometry?.kind !== 'rig')
      fail(`--update: ${earlierFile ?? `${out} names no model asset`} is missing or not a sim-ready model, so the links you added cannot be told from the model's. Put it back, or give --force to replace the whole rig with the new model's.`, 1)
    const k = read.keepAuthored(
      { geometry: kept.geometry, ports: kept.ports, materials: kept.materials },
      { ...beforeModel, materials: beforeModel.header.materials },
      { geometry: part.geometry, ports: part.ports, materials },
    )
    if (!k.ok) {
      console.error(`could not update ${out}:`)
      for (const p of k.problems) console.error(`  ${p}`)
      process.exit(1)
    }
    geometry = k.geometry
    ports = k.ports
    materials = k.materials
    keptByAuthor = k
    const was = beforeModel.header ?? {}
    for (const key of ['name', 'description', 'category', 'attribution']) {
      const next = h[key]
      if (next === undefined || next === kept[key]) continue
      if (kept[key] === undefined || kept[key] === was[key]) fromModel[key] = next
      else textKept.push(key)
    }
  }
  const manifest = {
    ...(kept ?? { id, name, category: h.category ?? 'Equipment', ...(h.description ? { description: h.description } : {}), ...(h.attribution ? { attribution: h.attribution } : {}) }),
    ...(flags.has('--id') ? { id } : {}),
    ...fromModel,
    ...given,
    geometry,
    assets: [...(kept?.assets ?? []).filter((a) => a.id !== 'model'), { id: 'model', mime: 'model/gltf-binary', file: assetPath }],
  }
  delete manifest.conveyor
  delete manifest.ports
  if (h.conveyor) manifest.conveyor = h.conveyor
  if (ports.length) manifest.ports = ports
  // the model's materials replace those of the same id; with --force, which does not read the earlier model, the
  // part's others stay, as its other manifest fields do
  if (kept && flags.has('--force')) materials = [...materials, ...(kept.materials ?? []).filter((m) => !materials.some((x) => x.id === m.id))]
  delete manifest.materials
  if (materials.length) manifest.materials = materials
  // a text field over the manifest's limit is refused before anything is written, with where it came from
  const tooLong = Object.entries(textLimits).filter(([k, max]) => typeof manifest[k] === 'string' && manifest[k].length > max)
  if (tooLong.length) {
    fail(tooLong.map(([k, max]) => `${k} is ${manifest[k].length} characters, over the ${max} a part's manifest holds (${k in given ? `--${k}` : kept && !(k in fromModel) ? 'the part\'s manifest' : 'the model\'s extras.oip'}): shorten it${k in given ? '' : ` or give --${k}`}`).join('\n'), 1)
  }
  mkdirSync(join(out, 'assets'), { recursive: true })
  // an earlier export of the model is replaced; other assets the part holds stay
  const before = kept ?? (existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf8')) : null)
  for (const a of before?.assets ?? []) if (a.id === 'model' && typeof a.file === 'string' && a.file !== assetPath) rmSync(join(out, a.file), { force: true })
  writeFileSync(join(out, assetPath), bytes)
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n')
  const behaviorFile = join(out, 'behavior.js')
  if (!update || !existsSync(behaviorFile)) writeFileSync(behaviorFile, read.behavior(manifest.name))

  const g = geometry
  const report = {
    ok: true,
    out,
    id: manifest.id,
    updated: update,
    links: g.links.length,
    joints: g.joints.length,
    ports: ports.length,
    materials: materials.map((m) => m.id),
    ...(keptByAuthor ? { kept: keptByAuthor.kept, keptNotes: keptByAuthor.notes } : {}),
    ...(update ? { textFromModel: Object.keys(fromModel).filter((k) => !(k in given)), textKept: textKept.filter((k) => !(k in given)) } : {}),
    bed: part.bed,
    turntable: part.turntable,
    handles: part.handles,
    notes: part.notes,
  }
  if (asJson) {
    const check = spawnSync(process.execPath, [join(repo, 'scripts', 'check-part.mjs'), out, '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 })
    let checked
    try {
      checked = JSON.parse(check.stdout)
    } catch {
      checked = { status: check.status, output: `${check.stdout}${check.stderr}` }
    }
    console.log(JSON.stringify({ ...report, check: checked }, null, 2))
    process.exit(check.status === 0 ? 0 : 1)
  } else {
    console.log(`${update ? 'updated' : 'wrote'} ${out} (${manifest.id})`)
    console.log(`  ${g.links.length} links, ${g.joints.length} joints, ${ports.length} ports${materials.length ? `, materials ${materials.map((m) => m.id).join(', ')}` : ''}${part.bed ? `, a straight bed ${part.bed.length} x ${part.bed.width} m` : ''}${part.turntable ? `, a turntable bed: ${part.turntable.deck} turns on ${part.turntable.joint}, its rim at ${part.turntable.radius} m` : ''}`)
    if (update) console.log(`  behavior.js kept${part.bed ? `: its locked length and width params should read ${part.bed.length} and ${part.bed.width}` : ''}`)
    if (keptByAuthor) {
      const { links, joints, ports: p, materials: m } = keptByAuthor.kept
      const all = [...links.map((x) => `link ${x}`), ...joints.map((x) => `joint ${x}`), ...p.map((x) => `port ${x}`), ...m.map((x) => `material ${x}`)]
      console.log(all.length ? `  kept, as yours and not the model's: ${all.join(', ')}` : '  the earlier model made every link, joint and port: nothing of yours to keep')
      for (const n of keptByAuthor.notes) console.log(`  note: ${n}`)
    }
    for (const k of Object.keys(fromModel)) if (!(k in given)) console.log(`  ${k} from the model: ${JSON.stringify(fromModel[k])}`)
    for (const k of textKept) if (!(k in given)) console.log(`  ${k} kept as yours (you changed it; the model now says ${JSON.stringify(h[k])}${k === 'category' ? '' : `; --${k} sets it`})`)
    for (const n of part.notes) console.log(`  note: ${n}`)
    console.log(`  check-part:`)
  }
  // the folder is checked as any part is; its warnings are the next things to fix
  const check = spawnSync(process.execPath, [join(repo, 'scripts', 'check-part.mjs'), out], { stdio: 'inherit' })
  process.exit(check.status === 0 ? 0 : 1)
}
