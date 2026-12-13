// The backdrop building (view.backdropGroup, shown in a scene with no building of its own) draws from a
// render bundle on WebGPU, as partsGroup does. Drawn directly it cost ~55 draws a frame on a building-less
// scene, in the main pass and in the key shadow, which redraws every running frame.
//
// Boots the default scene with and without `?nobundle`, deletes its building to show the backdrop, and checks:
//  1. bundled - with bundles on, none of the backdrop's meshes draw directly; with them off, they do
//     (so the count is not vacuous).
//  2. parity - cleanShot pixel-compare bundle vs no-bundle: idle, after a camera move, and after undo
//     brings the building back (hiding the backdrop) and redo shows the backdrop again.
//  3. no errors - console/page errors, and the GPU guard in _server.mjs.
// Run: node e2e/verify-backdrop-bundle.mjs
/* global process, console, window, document, Image, localStorage, requestAnimationFrame */
import { mkdirSync, readFileSync } from 'node:fs'
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
import { cleanShot } from './_shot.mjs'

const { port, vite } = await startServer()
const SHOTDIR = 'e2e/shots'
mkdirSync(SHOTDIR, { recursive: true })
const log = (...a) => console.log(...a)

async function settle(page) {
  await page.waitForFunction(() => window.__oip?.view?.incrementalWarmReady === true && window.__oip.assetsBusy?.() === false, null, {
    timeout: 120000,
    polling: 250,
  })
  await page.waitForTimeout(1500)
}

// the default scene's building: deleting it shows the backdrop, undo hides it, redo shows it again
const storeDo = async (page, fn) => {
  await page.evaluate(fn)
  await settle(page)
}
const deleteBuilding = () => {
  const store = window.__oip.controller.store
  const b = store.getState().scene.parts.find((p) => p.type === 'building')
  store.select(b.id)
  store.deleteSelection()
}

// meshes under backdropGroup that reach three's direct draw path over 30 frames, and whether the group shows
const directBackdropDraws = (page) =>
  page.evaluate(
    () =>
      new Promise((res) => {
        const v = window.__oip.view
        const R = v.renderer
        const orig = R._renderObjectDirect
        let n = 0
        R._renderObjectDirect = function (object, ...rest) {
          for (let q = object; q; q = q.parent) {
            if (q === v.backdropGroup) {
              n++
              break
            }
          }
          return orig.call(this, object, ...rest)
        }
        let frames = 0
        const f = () => {
          if (++frames < 30) requestAnimationFrame(f)
          else {
            R._renderObjectDirect = orig
            res({ perFrame: n / 30, shown: v.backdropGroup.visible })
          }
        }
        requestAnimationFrame(f)
      }),
  )

async function setPose(page, pose) {
  await page.evaluate((p) => window.__oip.view.setCameraPose(p), pose)
  await page.waitForTimeout(1000)
}

// fraction of pixels whose RGB differs by more than 12/255 between two saved PNGs
async function shotMismatch(page, pathA, pathB) {
  const a = readFileSync(pathA).toString('base64')
  const b = readFileSync(pathB).toString('base64')
  return page.evaluate(
    async ([a, b]) => {
      const load = (s) =>
        new Promise((res, rej) => {
          const i = new Image()
          i.onload = () => res(i)
          i.onerror = rej
          i.src = 'data:image/png;base64,' + s
        })
      const [ia, ib] = await Promise.all([load(a), load(b)])
      if (ia.width !== ib.width || ia.height !== ib.height) return 1
      const c = document.createElement('canvas')
      c.width = ia.width
      c.height = ia.height
      const ctx = c.getContext('2d', { willReadFrequently: true })
      ctx.drawImage(ia, 0, 0)
      const da = ctx.getImageData(0, 0, c.width, c.height).data
      ctx.clearRect(0, 0, c.width, c.height)
      ctx.drawImage(ib, 0, 0)
      const db = ctx.getImageData(0, 0, c.width, c.height).data
      let bad = 0
      for (let i = 0; i < da.length; i += 4) {
        if (Math.abs(da[i] - db[i]) > 12 || Math.abs(da[i + 1] - db[i + 1]) > 12 || Math.abs(da[i + 2] - db[i + 2]) > 12) bad++
      }
      return bad / (da.length / 4)
    },
    [a, b],
  )
}

const POSE_A = { px: 18, py: 9, pz: 18, tx: 0, ty: 1, tz: 0 }
const POSE_B = { px: -22, py: 6, pz: 10, tx: 0, ty: 2, tz: -4 }

async function runMode(browser, bundle) {
  const tag = bundle ? 'bundle' : 'nobundle'
  const errors = []
  const page = await browser.newPage({ viewport: { width: 1400, height: 850 } })
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  page.on('pageerror', (e) => errors.push('PAGEERR ' + String(e)))
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?hook&webgpu${bundle ? '' : '&nobundle'}`)
  await page.waitForFunction(() => window.__oip?.store?.getState().scene.parts.some((p) => p.type === 'building'), null, { timeout: 60000 })
  await settle(page)
  await storeDo(page, deleteBuilding)
  await setPose(page, POSE_A)
  const out = { errors, shots: {} }
  out.backend = await page.evaluate(() => (window.__oip.view.renderer.backend?.isWebGPUBackend ? 'webgpu' : 'other'))
  out.draws = await directBackdropDraws(page)
  out.shots.idle = `${SHOTDIR}/bb-${tag}-idle.png`
  await cleanShot(page, out.shots.idle)
  await setPose(page, POSE_B)
  out.shots.moved = `${SHOTDIR}/bb-${tag}-moved.png`
  await cleanShot(page, out.shots.moved)
  await storeDo(page, () => window.__oip.controller.store.undo())
  out.hiddenWithBuilding = !(await page.evaluate(() => window.__oip.view.backdropGroup.visible))
  await storeDo(page, () => window.__oip.controller.store.redo())
  await setPose(page, POSE_A)
  out.drawsAfter = await directBackdropDraws(page)
  out.shots.reshown = `${SHOTDIR}/bb-${tag}-reshown.png`
  await cleanShot(page, out.shots.reshown)
  await page.close()
  return out
}

let failed = false
const check = (ok, msg) => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`)
  if (!ok) failed = true
}

const browser = await launchWebGpu()
try {
  const base = await runMode(browser, false)
  const bund = await runMode(browser, true)
  check(bund.backend === 'webgpu' && base.backend === 'webgpu', `WebGPU backend in both arms (${base.backend}, ${bund.backend})`)
  check(base.draws.shown && base.draws.perFrame > 10, `nobundle: backdrop shown and drawn directly (${base.draws.perFrame.toFixed(1)}/frame)`)
  check(bund.draws.shown && bund.draws.perFrame === 0, `bundle: no direct backdrop draws (${bund.draws.perFrame.toFixed(1)}/frame)`)
  check(bund.drawsAfter.shown && bund.drawsAfter.perFrame === 0, `bundle: re-shown backdrop still bundled (${bund.drawsAfter.perFrame.toFixed(1)}/frame)`)
  check(base.hiddenWithBuilding && bund.hiddenWithBuilding, 'undoing the delete hides the backdrop')
  const parityPage = await browser.newPage()
  for (const k of ['idle', 'moved', 'reshown']) {
    const x = await shotMismatch(parityPage, base.shots[k], bund.shots[k])
    check(x < 0.01, `${k} parity bundle vs nobundle: ${(x * 100).toFixed(2)}% (limit 1%)`)
  }
  await parityPage.close()
  check(base.errors.length === 0, `nobundle: no page errors${base.errors.length ? ': ' + base.errors.slice(0, 3).join(' | ') : ''}`)
  check(bund.errors.length === 0, `bundle: no page errors${bund.errors.length ? ': ' + bund.errors.slice(0, 3).join(' | ') : ''}`)
} finally {
  await browser.close()
  vite?.kill?.()
}
log(failed ? 'FAILED' : 'ALL PASS')
process.exit(failed ? 1 : 0)
