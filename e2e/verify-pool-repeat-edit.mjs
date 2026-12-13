// Separate edits of the same part keep the instance pool's scoped row rewrite; only a stream of moves ejects it.
//
// The pool's moved-stream detector (viewSync.ts, viewPool.ts POOL_STREAM_GAP_MS) ejects a part that moves in two
// consecutive syncs close together in time: an Inspector scrub or a collaborator's drag. It once counted consecutive
// syncs only, so two edits of one part seconds apart (arrow-key nudges, Inspector commits, undo then redo) were taken
// as a stream, and each cost two full pool rebuilds: about 200 ms an edit on the 800-part reference line.
//
// On the 100-station reference line this checks:
//  1. separate nudges of one part, 600 ms apart: no ejection and no full re-bake, and the merged rows stay coherent
//     (view.auditMergeCoherence) after each;
//  2. a stream, one move per frame: the part is ejected, as before;
//  3. once the stream holds still, the part is re-pooled and everything is coherent again.
// Run: node e2e/verify-pool-repeat-edit.mjs
/* global process, console, window, localStorage, requestAnimationFrame, setTimeout */
import { launchWebGpu } from './_webgpuBrowser.mjs'
import { startServer } from './_server.mjs'
import { loadReference } from './_reference.mjs'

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
  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto(`http://localhost:${port}/app/?hook&webgpu`)
  await loadReference(page, { stations: 100 })
  await page.waitForFunction(() => window.__oip?.view?.incrementalWarmReady === true && window.__oip.assetsBusy?.() === false, null, {
    timeout: 300000,
    polling: 500,
  })
  await page.waitForTimeout(3000)

  const r = await page.evaluate(async () => {
    const { store, view } = window.__oip
    const pool = view.instancePool
    const frame = () => new Promise((res) => requestAnimationFrame(() => res()))
    const wait = (ms) => new Promise((res) => setTimeout(res, ms))
    // a full re-bake is a rebuild call that did not early-out on an unchanged signature
    let rebakes = 0
    const orig = pool.rebuild.bind(pool)
    pool.rebuild = (exempt) => {
      const before = pool.builtSig
      orig(exempt)
      if (pool.builtSig !== before) rebakes++
    }
    const audit = () => {
      const failed = view.auditMergeCoherence().checks.filter((c) => !c.ok)
      return failed.length ? failed.map((c) => `${c.name}: ${c.reason}`).join('; ') : ''
    }
    const id = store.getState().scene.parts.find((p) => p.packageId === 'oip.belt-conveyor').id
    const pooledRows = () => {
      let n = 0
      for (const entry of pool.pools.values()) for (const m of entry.attrs?.members ?? []) if (m.partId === id) n++
      return n
    }
    const move = (dx, label) => {
      const s = store.getState().scene
      store.commit(label, { ...s, parts: s.parts.map((p) => (p.id === id ? { ...p, position: [p.position[0] + dx, p.position[1], p.position[2]] } : p)) })
    }
    const out = { rowsAtStart: pooledRows(), nudges: [], stream: null, after: null }
    for (let i = 0; i < 5; i++) {
      await wait(600)
      rebakes = 0
      move(0.05, 'Nudge')
      for (let f = 0; f < 30; f++) await frame()
      out.nudges.push({ ejected: view.poolMovedAt.has(id), rebakes, rows: pooledRows(), audit: audit() })
    }
    await wait(600)
    let ejected = false
    for (let i = 0; i < 12; i++) {
      move(0.01, 'Scrub')
      await frame()
      if (view.poolMovedAt.has(id)) ejected = true
    }
    out.stream = { ejected }
    await wait(1200)
    for (let f = 0; f < 10; f++) await frame()
    out.after = { ejected: view.poolMovedAt.has(id), rows: pooledRows(), audit: audit() }
    return out
  })

  check(r.rowsAtStart > 0, `the edited conveyor has pooled rows to begin with (${r.rowsAtStart} members)`)
  for (const [i, n] of r.nudges.entries()) {
    check(!n.ejected && n.rebakes === 0 && n.rows === r.rowsAtStart && n.audit === '', `nudge ${i + 1}: stays pooled with a scoped rewrite (ejected=${n.ejected}, full re-bakes=${n.rebakes}, members=${n.rows})${n.audit ? ': ' + n.audit : ''}`)
  }
  check(r.stream.ejected, 'a move every frame is a stream: the part is ejected')
  check(!r.after.ejected && r.after.rows === r.rowsAtStart && r.after.audit === '', `the stream re-pools once it holds still (members=${r.after.rows})${r.after.audit ? ': ' + r.after.audit : ''}`)
  check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''}`)
} finally {
  await browser.close()
  vite?.kill?.()
}
log(failed ? 'FAILED' : 'ALL PASS')
process.exit(failed ? 1 : 0)
