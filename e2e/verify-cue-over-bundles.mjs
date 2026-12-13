// A translucent cue (the spawner/despawner marker, rig.ts's `opacity` branch) must tint whatever is
// behind it, not be painted over by it.
//
// The cue is `transparent + depthWrite:false` by design (it occludes nothing), so any opaque draw
// that comes after it paints over it. Under WebGPU, three records render bundles at the top of the
// pass and executes them at the bottom of it, in scene-child order (three.webgpu.js:
// `_renderBundles` -> `renderBundles.push`, `finishRender` -> `executeBundles`), so the relative
// order of two bundle groups is a draw order. A bundle group mounted after view.partsGroup draws over
// the marker in every bundled frame, and a structural change renders the next frame unbundled (the
// live-edit hold in bundleGroups.ts), where the marker shows: a flicker on every edit. Two groups
// hold opaque content that must run first: the instance pool's merges (mountOpaqueBundleGroupBefore,
// checked by instancePool.test.ts) and the backdrop building (view.backdropGroup, shown in a scene
// with no building of its own, mounted first in RenderView's constructor). This gate checks the backdrop.
//
// It deletes the demo's building, so the backdrop shows, and frames the marker from above against the
// backdrop's floor. The same frame under `?nobundle` (no bundles, one correctly-sorted render list) is
// the ground truth, and the default path must match it, so a regression that reorders the bundle
// groups fails here even if the absolute colours shift for unrelated reasons.
//
// Run: node e2e/verify-cue-over-bundles.mjs (OIP_E2E_SHOW=1 to watch)
/* global process, console, window, localStorage */
import { startServer } from './_server.mjs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { cleanShot } from './_shot.mjs'
import sharp from 'sharp'

const { port: PORT, vite } = await startServer()
const OUT = 'e2e/shots'
// the backdrop's floor painting over the marker moved 3.5% of all pixels; the two paths otherwise differ by ~0.05%
const MAX_DIFF_PCT = 0.5

/** the demo with its building (and the building's dock trailers) deleted, the case-source spawner's marker framed
 *  from above over the backdrop's floor */
async function shoot(browser, flags, path) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  try {
    await page.addInitScript(() => {
      try {
        localStorage.setItem('oip-web/tutorial-done', '1')
      } catch {
        /* harmless */
      }
    })
    await page.goto(`http://localhost:${PORT}/app/?scene=demo&webgpu${flags}`)
    await page.waitForFunction(() => !!(window.__oip?.view && window.__oip.store && window.__oip.sim), null, { timeout: 120000 })
    // Positive settle signals, never a timed wait: assets quiet, and the pool has merged (an early shot draws
    // the per-part copies from the same bundle as the cue, whatever the mount order)
    await page.waitForFunction(() => window.__oip.assetsBusy?.() === false, null, { timeout: 120000 })
    await page.waitForFunction(
      () => {
        const pool = window.__oip.view.scene.children.find((c) => c.userData.instancePoolGroup === true)
        return !pool || pool.children.length > 0 // absent under ?noinstancepool - don't hang there
      },
      null,
      { timeout: 60000 },
    )
    await page.waitForTimeout(1500)
    await page.evaluate(() => {
      const store = window.__oip.controller.store
      const b = store.getState().scene.parts.find((p) => p.type === 'building')
      store.select(b.id)
      store.deleteSelection()
      store.select(null)
    })
    await page.waitForFunction(() => window.__oip.view.backdropGroup.visible && window.__oip.assetsBusy?.() === false, null, { timeout: 120000 })
    await page.waitForTimeout(1500)
    const framed = await page.evaluate(() => {
      const v = window.__oip.view
      const sp = window.__oip.store.getState().scene.parts.find((p) => p.packageId === 'oip.box-spawner')
      if (!sp) return { error: 'demo has no box spawner' }
      const w = v.partWorldPosition(sp.id) ?? sp.position
      v.setCameraPose({ px: w[0] + 0.8, py: w[1] + 2.2, pz: w[2] + 1.6, tx: w[0], ty: w[1] - 0.3, tz: w[2] }, { instant: true })
      // the backend, not isWebGPURenderer: a WebGPURenderer on its WebGL2 fallback has no bundles
      return { backend: v.renderer.backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL', spawner: sp.name }
    })
    if (framed.error) throw new Error(framed.error)
    await page.waitForTimeout(2000)
    // The framing must see the marker, or both paths draw the same occluder and the parity passes on nothing (a demo
    // layout change once parked a dock trailer between the old framing and the spawner). The first thing a ray from
    // the camera to the spawner meets must be the spawner itself.
    const seen = await page.evaluate(() => {
      const v = window.__oip.view
      const sp = window.__oip.store.getState().scene.parts.find((p) => p.packageId === 'oip.box-spawner')
      const w = v.partWorldPosition(sp.id) ?? sp.position
      const from = v.camera.position.clone()
      const dir = from.clone().set(w[0], w[1], w[2]).sub(from).normalize()
      v.raycaster.set(from, dir)
      const hit = v.raycaster.intersectObjects([v.partsGroup, v.backdropGroup, v.boxes.group], true)[0]
      let q = hit?.object
      while (q && !q.userData.partId) q = q.parent
      return { ok: q?.userData.partId === sp.id, first: q?.userData.partId ?? hit?.object.name ?? 'nothing' }
    })
    if (!seen.ok) throw new Error(`the camera does not see the spawner (the first hit is ${seen.first}); reframe the shot`)
    await cleanShot(page, path)
    return framed
  } finally {
    await page.close().catch(() => {})
  }
}

/** the share of pixels whose RGB differs by more than 12/255, and the largest channel delta among them */
async function compare(pathA, pathB) {
  const load = async (p) => await sharp(p).raw().toBuffer({ resolveWithObject: true })
  const def = await load(pathA)
  const ref = await load(pathB)
  if (def.data.length !== ref.data.length) throw new Error('shot sizes differ; cannot compare')
  const c = def.info.channels
  const n = def.data.length / c
  let differing = 0
  let max = 0
  for (let i = 0; i < n; i++) {
    const d = Math.max(
      Math.abs(def.data[i * c] - ref.data[i * c]),
      Math.abs(def.data[i * c + 1] - ref.data[i * c + 1]),
      Math.abs(def.data[i * c + 2] - ref.data[i * c + 2]),
    )
    if (d > 12) {
      differing++
      if (d > max) max = d
    }
  }
  return { pct: (100 * differing) / n, max }
}

const browser = await launchWebGpu()
let failed = false
try {
  const shotA = `${OUT}/cue-over-bundles.png`
  const shotB = `${OUT}/cue-over-bundles-nobundle.png`
  const a = await shoot(browser, '', shotA)
  const b = await shoot(browser, '&nobundle', shotB)
  console.log(`framed ${a.spawner} over the backdrop - default backend=${a.backend}, reference backend=${b.backend} (?nobundle)`)
  // without WebGPU there are no bundles and the parity holds whatever the mount order: a pass would mean nothing
  if (a.backend !== 'WebGPU') throw new Error('the page ran on WebGL, where there are no render bundles to check')
  const { pct, max } = await compare(shotA, shotB)
  console.log(`bundled vs ?nobundle: ${pct.toFixed(3)}% of pixels differ (max channel delta ${max}); budget ${MAX_DIFF_PCT}%`)
  if (pct > MAX_DIFF_PCT) {
    failed = true
    console.log('FAIL: the bundled frame does not match the unbundled one around the spawner marker.')
    console.log("      A bundle group holding opaque content (here the backdrop) executes AFTER view.partsGroup - see the")
    console.log("      scene.add order in RenderView's constructor and mountOpaqueBundleGroupBefore in src/render/bundleGroups.ts.")
    console.log(`      Shots: ${shotA} vs ${shotB}`)
  } else {
    console.log('PASS: the cue tints what is behind it on both paths.')
  }
} catch (e) {
  failed = true
  console.log(`FAIL: ${e.message}`)
} finally {
  await browser.close().catch(() => {})
  vite.kill()
}
process.exit(failed ? 1 : 0)
