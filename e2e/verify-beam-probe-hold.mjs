// While the sim runs, a sensor whose matrices, params and worker hits are as its last probe read them is not probed
// again (src/render/viewport/beamProbeHold.ts). This gate runs the demo line and, many times over, re-probes every
// held sensor and checks its beam does not change (view.auditMergeCoherence's sensorBeams check, which does that
// while running). It also checks the run is not vacuous: sensors are held, and beams change length as cargo passes.
// Run: node e2e/verify-beam-probe-hold.mjs
/* global process, console, window, localStorage, requestAnimationFrame, performance */
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'

const { port, vite } = await startServer()
const log = (...a) => console.log(...a)
let failed = false
const check = (ok, msg) => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`)
  if (!ok) failed = true
}

const browser = await launchWebGpu()
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 850 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?hook&webgpu&scene=demo`)
  await page.waitForFunction(() => window.__oip?.view?.incrementalWarmReady === true && window.__oip.assetsBusy?.() === false, null, {
    timeout: 300000,
    polling: 250,
  })
  await page.waitForTimeout(1500)
  await page.evaluate(() => window.__oip.controller.run())
  await page.waitForFunction(() => window.__oip.view.lastFrameSimTime > 1, null, { timeout: 60000 })

  const samples = await page.evaluate(async () => {
    const v = window.__oip.view
    const mod = await import('/src/render/sensorBeamOverlay.ts')
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()))
    const out = []
    const t0 = performance.now()
    while (performance.now() - t0 < 15000) {
      for (let i = 0; i < 6; i++) await frame()
      const refs = v.registries.probeTickRefs
      const held = refs.filter((r) => r.held).length
      const beams = mod.sensorBeamDebug().beams.filter((b) => b.visible).map((b) => +b.length.toFixed(3))
      const audit = v.auditMergeCoherence().checks.find((c) => c.name === 'sceneConsumer:sensorBeams')
      out.push({ held, sensors: refs.length, beams, ok: audit?.ok ?? null, reason: audit?.reason ?? 'no sensorBeams check' })
    }
    return out
  })
  await page.evaluate(() => window.__oip.controller.stop())

  const bad = samples.filter((s) => s.ok !== true)
  const heldSamples = samples.filter((s) => s.held > 0)
  let changes = 0
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1].beams
    const b = samples[i].beams
    if (a.length !== b.length || a.some((x, j) => x !== b[j])) changes++
  }
  const maxHeld = Math.max(...samples.map((s) => s.held))
  check(samples.length >= 50, `sampled ${samples.length} times over 15 s of running`)
  check(bad.length === 0, `every held beam matched a fresh probe${bad.length ? `: ${bad.length} failed, first: ${bad[0].reason}` : ''}`)
  check(heldSamples.length > samples.length / 2 && maxHeld > 0, `sensors were held (up to ${maxHeld} of ${samples[0]?.sensors} at once, in ${heldSamples.length} samples)`)
  check(changes >= 3, `beams changed as cargo passed (${changes} samples differed from the one before)`)
  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''}`)
} finally {
  await browser.close()
  vite?.kill?.()
}
log(failed ? 'FAILED' : 'ALL PASS')
process.exit(failed ? 1 : 0)
