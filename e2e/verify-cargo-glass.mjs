// See-through cargo (a clear bottle) is drawn over what stands behind it, and what stands behind it shows through.
//
// Under WebGPU the render bundles (belts, walls, floor) execute after every other draw of the pass. See-through cargo
// writes no depth, so drawn in that pass it is painted over wherever a bundled part is behind it: a bottle over a belt
// was only its cap. Made to write depth it shows, but the belt behind it is gone. It draws in the overlay sub-pass
// instead (render/viewport/boxes.ts SimBoxes.glass).
//
// The same scene under `?nobundle` has one correctly sorted list and is the ground truth. The bundled render must
// match it over each bottle, and the bottle must be there at all: the scene without its cargo is the control. The
// bottles' own pieces are told from their shape batches, so nothing here depends on a colour.
//
// Also: a click on the glass picks the bottle, and a running scene draws it like a stopped one.
//
// Run: node e2e/verify-cargo-glass.mjs [--headed] [--shots <dir>]   (WebGPU, so Edge)
/* global process, console, window, document, localStorage */
import { chromium } from 'playwright'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { createServer as createVite } from '../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../scripts/lib/cliLockdown.mjs'
import { startServer } from './_server.mjs'
import { cleanShot } from './_shot.mjs'

const shotsArg = process.argv.indexOf('--shots')
const OUT = shotsArg > 0 ? process.argv[shotsArg + 1] : mkdtempSync(join(tmpdir(), 'oip-cargo-glass-'))
let failures = 0
const check = (name, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const builder = await createVite({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(builder)
const { buildPackage } = await builder.ssrLoadModule('/src/sim/buildPackage.ts')
const bottlePkg = buildPackage(
  {
    id: 'test.bottle',
    name: 'Bottle',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'shell', shape: { kind: 'cylinder', radius: 0.08, height: 0.34 }, offset: [0, 0, 0], color: [0.1, 0.35, 0.95], opacity: 0.4 },
        { name: 'cap', shape: { kind: 'cylinder', radius: 0.03, height: 0.04 }, offset: [0, 0.19, 0], collision: 'none', color: [0.9, 0.1, 0.1] },
      ],
      joints: [],
    },
    cargo: { friction: 0.6 },
  },
  "definePart({ params: { mass: { type: 'number', default: 0.5 } }, step() {} })",
)
await builder.close()

const { port, vite } = await startServer()
const browser = await chromium.launch({ channel: 'msedge', headless: !process.argv.includes('--headed'), args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })

const BELT_TOP = 0.8
const BOTTLES = [0.8, 1.2, 1.6]
const VIEWPORT = { width: 1280, height: 800 }

/** pixels of a shot as raw rgb */
const raw = async (path) => {
  const { data, info } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, w: info.width }
}
/** mean absolute difference per channel of two shots over a box round each point */
const diffAt = (a, b, [x, y], r = 10) => {
  let sum = 0
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) for (let c = 0; c < 3; c++) {
    const i = ((Math.round(y) + dy) * a.w + Math.round(x) + dx) * 3 + c
    sum += Math.abs(a.data[i] - b.data[i])
  }
  return sum / ((2 * r + 1) ** 2 * 3)
}

/** shoot the scene with and without its bottles, stopped, then running; and where each bottle's shell is on screen */
async function leg(flags) {
  const name = flags.includes('nobundle') ? 'nobundle' : 'bundled'
  const page = await (await browser.newContext({ viewport: VIEWPORT })).newPage()
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?webgpu${flags}`)
  await page.waitForFunction(() => window.__oip?.store && window.__oip.view && window.__oip.controller && window.__oip.store.getState().bundledPackages.length > 0, undefined, { timeout: 120000 })
  const load = (withBottles) =>
    page.evaluate(
      ([bottle, xs, y, bottles]) => {
        const { store, registerPackage, view } = window.__oip
        registerPackage(bottle)
        const belt = store.getState().bundledPackages.find((p) => p.id === 'oip.belt-conveyor')
        const parts = [{ id: 'belt', type: 'part', packageId: belt.id, name: 'belt', position: [0, y, 0], rotationY: 0, params: { shapePreset: 'custom', segments: [[4, 0]], width: 0.8, standHeight: y, speed: 0 } }]
        if (bottles) for (const [i, x] of xs.entries()) parts.push({ id: `b${i}`, type: 'part', packageId: bottle.id, name: `b${i}`, position: [x, y + 0.171, 0], rotationY: 0, params: {} })
        store.loadScene({ version: store.getState().scene.version, parts, packages: [belt, bottle] })
        store.setState({ selectedIds: [] })
        view.setCameraPose({ px: 1.2, py: 2.3, pz: 1.5, tx: 1.2, ty: 0.9, tz: 0 }, { instant: true })
      },
      [bottlePkg, BOTTLES, BELT_TOP, withBottles],
    )
  const settled = async () => {
    await page.waitForFunction(() => window.__oip.assetsBusy() === false, undefined, { timeout: 180000 })
    await page.waitForTimeout(2500)
  }
  const shot = async (what) => {
    const path = join(OUT, `${name}-${what}.png`)
    await cleanShot(page, path)
    return raw(path)
  }
  await load(false)
  await settled()
  const empty = await shot('empty')
  await load(true)
  await page.waitForFunction(() => [...window.__oip.view.boxes.partShapes.values()].some((s) => s.packageId === 'test.bottle' && s.batches.some((b) => b.material.transparent && b.count === 3)), undefined, { timeout: 60000 })
  await settled()
  const at = await page.evaluate(
    ([xs, y]) => {

      const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0]
      const r = canvas.getBoundingClientRect()
      return xs.map((x) => {
        const p = window.__oip.view.worldToScreen(x, y + 0.14, 0.08)
        return { page: [p.x, p.y], shot: [p.x - r.left, p.y - r.top] }
      })
    },
    [BOTTLES, BELT_TOP],
  )
  const idle = await shot('idle')
  const gpu = await page.evaluate(() => !!window.__oip.view.renderer.isWebGPURenderer)
  const bundles = await page.evaluate(() => {
    let n = 0
    window.__oip.view.scene.traverse((o) => { if (o.isBundleGroup !== undefined) n++ })
    return n
  })
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForTimeout(3000)
  const running = await shot('running')
  await page.evaluate(() => window.__oip.controller.stop())
  await page.waitForTimeout(800)
  // the shell, below the cap: only glass is under this pixel before the belt
  await page.mouse.click(at[1].page[0], at[1].page[1])
  await page.waitForTimeout(400)
  const picked = await page.evaluate(() => window.__oip.store.getState().selectedIds)
  await page.screenshot({ path: join(OUT, `${name}-selected.png`) })
  // what another selection does to it: deselecting puts the picture back
  await page.evaluate(() => window.__oip.store.setState({ selectedIds: [] }))
  await page.waitForTimeout(600)
  const after = await shot('after')
  const errors = await page.evaluate(() => globalThis.__oipGpuErrors ?? null)
  await page.close()
  return { name, gpu, bundles, empty, idle, running, after, at, picked, errors }
}

try {
  const bundled = await leg('')
  const truth = await leg('&nobundle')
  check('the bundled leg is WebGPU with bundles', bundled.gpu && bundled.bundles > 0, JSON.stringify({ gpu: bundled.gpu, bundles: bundled.bundles }))
  const over = (r, frame, base) => r.at.map((p) => diffAt(frame, base, p.shot))
  const f = (xs) => xs.map((x) => x.toFixed(1)).join(' ')
  // without these the comparison below would pass on a picture with no bottles in it
  const there = over(truth, truth.idle, truth.empty)
  check('the ground truth draws every bottle over the belt', Math.min(...there) > 8, f(there))
  for (const state of ['idle', 'running', 'after']) {
    const seen = over(bundled, bundled[state], bundled.empty)
    check(`${state}: every bottle is drawn over the belt`, Math.min(...seen) > 8, f(seen))
    const off = over(bundled, bundled[state], truth[state])
    check(`${state}: and looks as it does without bundles, the belt showing through`, Math.max(...off) < 4, f(off))
  }
  for (const r of [bundled, truth]) check(`${r.name}: a click on the glass selects the bottle`, r.picked.length === 1 && r.picked[0] === 'b1', JSON.stringify(r.picked))
} catch (e) {
  failures++
  console.log(`FAIL  ${e instanceof Error ? e.stack : e}`)
} finally {
  await browser.close()
  vite.kill()
}
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
