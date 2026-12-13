// Verifies the speed keys (keymap sim.faster / sim.slower, bound in App.tsx beside the transport):
//   - ] steps the speed up one rung and [ steps it down one
//   - held at an end, the key stops there and does not wrap
//   - they work while the simulation is stopped, since the speed is a setting
//   - typing ] in a text field leaves the speed alone
// Run: node e2e/verify-sim-speed-keys.mjs
/* global process, console, window, document, localStorage, HTMLElement */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'

const { url: BASE, vite } = await startServer()

let failures = 0
const check = (name, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  await page.addInitScript(() => {
    try {
      localStorage.setItem('oip-web/tutorial-done', '1')
    } catch {
      /* storage disabled: the tour just shows up */
    }
  })
  await page.goto(BASE)
  await page.waitForFunction(() => !!(window.__oip?.controller && window.__oip.store), null, { timeout: 60000 })

  const speed = () => page.evaluate(() => window.__oip.store.getState().timeScale)
  const blur = () => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
  const press = async (key) => {
    await page.keyboard.press(key)
    await page.waitForTimeout(50)
  }

  await blur()
  check('starts at 1×', (await speed()) === 1, String(await speed()))
  await press('BracketRight')
  check('] goes to 2×', (await speed()) === 2, String(await speed()))
  for (let i = 0; i < 5; i++) await press('BracketRight')
  check('] stops at 8×', (await speed()) === 8, String(await speed()))
  await press('BracketLeft')
  check('[ goes back to 4×', (await speed()) === 4, String(await speed()))
  for (let i = 0; i < 6; i++) await press('BracketLeft')
  check('[ stops at 0.5×', (await speed()) === 0.5, String(await speed()))

  // a held key: auto-repeat steps again until the end, and no further
  await page.keyboard.down('BracketRight')
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'BracketRight', key: ']', repeat: true, bubbles: true })))
  }
  await page.keyboard.up('BracketRight')
  await page.waitForTimeout(50)
  check('held ] climbs to 8× and stays', (await speed()) === 8, String(await speed()))

  // in a text field the key types
  await page.evaluate(() => {
    const input = document.createElement('input')
    input.id = 'speed-key-probe'
    document.body.appendChild(input)
    input.focus()
  })
  await press('BracketLeft')
  const typed = await page.evaluate(() => document.getElementById('speed-key-probe').value)
  check('[ in a text field types and leaves the speed', (await speed()) === 8 && typed === '[', `speed ${await speed()}, typed "${typed}"`)
} finally {
  await browser.close()
  vite.kill()
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
