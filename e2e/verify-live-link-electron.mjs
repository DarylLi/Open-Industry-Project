// The live link, in the real desktop shell (docs/live-link.md): turned off and on by the person, what a client is told
// of the program that runs, and that the simulation goes on under a minimized window while one watches. What it needs
// that a stand-in page cannot show. The rules of the transport are in apps/desktop/liveLink.test.cjs.
//
//   node e2e/verify-live-link-electron.mjs
/* global process, console, window, document, fetch, setTimeout, TextDecoder, AbortController */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright'
import { startServer } from './_server.mjs'
import { fixtureManifest, fixtureModule } from '../src/plc/moduleFixture.ts'

const require = createRequire(import.meta.url)
const here = fileURLToPath(new URL('.', import.meta.url))
const desktopDir = join(here, '..', 'apps', 'desktop')
const electronPath = require(join(desktopDir, 'node_modules', 'electron'))

let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== '' ? `  (${info})` : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(what, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await what()
    if (v) return v
  }
  return null
}
const sha = (s) => createHash('sha256').update(s).digest('hex')
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

// (it drives an output: a program that drives nothing is replaced by the next edit, adoptLateProgram)
const program = (n) => `PROGRAM Main
VAR Counted : DINT; Version : INT := ${n}; Wide : LINT := LINT#9007199254740993; Delay : TIME := T#1500ms; Label : STRING := 'hi'; Ratio : REAL := 0.5; END_VAR
VAR_OUTPUT Lamp : BOOL; END_VAR
Counted := Counted + 1;
Lamp := TRUE;
END_PROGRAM
`
const port = await freePort()
const base = `http://127.0.0.1:${port}`
const { url, vite } = await startServer()
const profileDir = mkdtempSync(join(tmpdir(), 'oip-profile-'))
const settingFile = join(profileDir, 'live-link.json')
const remembered = () => {
  try {
    return JSON.parse(readFileSync(settingFile, 'utf8'))
  } catch {
    return {}
  }
}
mkdirSync(join(here, 'out'), { recursive: true })
const open = []
/** a client's stream: each event that came, in order */
async function watch(token, want) {
  const ac = new AbortController()
  const res = await fetch(`${base}/v1/stream`, { method: 'POST', signal: ac.signal, headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(want) })
  const s = { events: [], values: {}, status: res.status, ended: false, close: () => ac.abort() }
  open.push(s)
  s.of = (name) => s.events.filter((e) => e.name === name)
  s.last = (name) => s.of(name).at(-1)?.data
  ;(async () => {
    const decoder = new TextDecoder()
    let text = ''
    for await (const c of res.body) {
      text += decoder.decode(c, { stream: true })
      for (let i = text.indexOf('\n\n'); i >= 0; i = text.indexOf('\n\n')) {
        const m = /^event: (\w+)\ndata: (.*)$/.exec(text.slice(0, i))
        text = text.slice(i + 2)
        if (!m) continue
        const data = JSON.parse(m[2])
        if (m[1] === 'hello') s.values = {}
        if (m[1] === 'values') Object.assign(s.values, data.values)
        s.events.push({ name: m[1], data, at: Date.now() })
      }
    }
  })()
    .catch(() => {})
    .finally(() => (s.ended = true))
  return s
}
const get = (path, token) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } }).then(async (r) => ({ status: r.status, body: await r.json() }), () => null)

let app
let plain
try {
  // served once first only to take its port; the person's way of turning it on is what is tested
  const env = { ...process.env, DESKTOP_URL: url, DESKTOP_COI: '1', OIP_LIVE_PORT: String(port), OIP_MCP: '0' }
  delete env.ELECTRON_RUN_AS_NODE // else Electron runs main.cjs as plain Node
  app = await _electron.launch({ executablePath: electronPath, args: [desktopDir, `--user-data-dir=${profileDir}`], env })
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.waitForFunction(() => !!window.__oip?.store && !!window.__oip?.controller, null, { timeout: 120000, polling: 200 })
  await app.evaluate(({ dialog }) => {
    globalThis.__answers = []
    globalThis.__asked = []
    dialog.showMessageBox = async (...args) => {
      const opts = args.length > 1 ? args[1] : args[0]
      globalThis.__asked.push(`${opts.message} ${opts.detail}`)
      return { response: globalThis.__answers.shift() ?? opts.cancelId ?? 0, checkboxChecked: false }
    }
  })
  const script = (answers) => app.evaluate((_e, a) => { globalThis.__answers = a; globalThis.__asked = [] }, answers)
  const asked = () => app.evaluate(() => globalThis.__asked)
  const click = (id) => page.evaluate((x) => document.querySelector(`[data-testid="${x}"]`).click(), id)
  const clipboard = () => app.evaluate(({ clipboard: c }) => c.readText())

  // --- turning it on ---
  check('served for the port it was launched with', !!(await until(() => get('/v1/hello', 'x'))))
  check('...which is not the person saying yes', remembered().enabled !== true, JSON.stringify(Object.keys(remembered())))
  await page.evaluate(() => window.oipLiveLink.setLink(false))
  check('turned off, nothing answers', (await get('/v1/hello', 'x')) === null)
  check('...and it is remembered', remembered().enabled === false)

  await page.evaluate(() => window.__oip.store.setSettingsOpen?.(true))
  if (!(await page.$('[data-testid="settings-live-link"]'))) {
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      Menu.getApplicationMenu().getMenuItemById('help.agentConnections').click({}, w, w.webContents)
    })
  }
  await page.waitForSelector('[data-testid="settings-live-link"]', { timeout: 20000 })
  check('Settings shows no address or token while it is off', (await page.$('[data-testid="setting-live-url"]')) === null)
  await page.evaluate(() => document.querySelector('[data-testid="settings-live-link"]').scrollIntoView({ block: 'center' }))
  await page.screenshot({ path: 'e2e/out/live-link-off.png' })
  await script([1])
  await click('setting-live-link')
  check('the switch asks first', !!(await until(async () => (await asked()).length === 1)), (await asked())[0])
  check('...says it cannot change anything on its own, and what goes on under a covered window', /cannot change anything/.test((await asked())[0]) && /covered or minimized/.test((await asked())[0]))
  check('Cancel opens nothing', (await get('/v1/hello', 'x')) === null)
  await script([0])
  await page.waitForFunction(() => !document.querySelector('[data-testid="setting-live-link"]').disabled)
  await click('setting-live-link')
  await page.waitForSelector('[data-testid="setting-live-url"]', { timeout: 10000 })
  check('Allow serves it at the address shown', (await page.textContent('[data-testid="setting-live-url"]')) === base && (await get('/v1/hello', 'x'))?.status === 401)
  check('...and is remembered', remembered().enabled === true)
  await page.evaluate(() => document.querySelector('[data-testid="settings-live-link"]').scrollIntoView({ block: 'center' }))
  await page.screenshot({ path: 'e2e/out/live-link-on.png' })
  const clipboardBefore = await clipboard() // the person's own, put back below
  await app.evaluate(({ clipboard: c }) => c.writeText(''))
  await click('setting-live-copy-token')
  let token = await until(async () => { const c = await clipboard(); return /^[\w-]{43}$/.test(c) ? c : null })
  await app.evaluate(({ clipboard: c }) => c.writeText(''))
  await click('setting-live-copy-connection')
  const connection = await until(async () => { const c = await clipboard(); return c.includes('#') ? c : null })
  await app.evaluate(({ clipboard: c }, text) => c.writeText(text), clipboardBefore)
  check('Copy puts the token on the clipboard, and the page never shows it', !!token && !(await page.evaluate((t) => document.body.innerText.includes(t), token)))
  check('...and Copy connection the address and the token in one', connection === `${base}#${token}`, connection ?? '')

  // --- pairing: a program asks, and the person answers in the app ---
  const ORIGIN = 'http://127.0.0.1:58445'
  const pair = (name, origin = ORIGIN, wants) =>
    new Promise((resolve, reject) => {
      // (http, not fetch: a page's browser sets Origin, and fetch here would not send one)
      const r = http.request(`${base}/v1/pair`, { method: 'POST', agent: false, headers: { Origin: origin } }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }))
      })
      r.on('error', reject)
      r.end(JSON.stringify(wants ? { name, wants } : { name }))
    })
  await script([1])
  const declined = await pair('A Page')
  check('a program that asks to connect is asked about, by its name and address, and Cancel gives no token', declined.status === 403 && (await asked()).length === 1 && (await asked())[0].includes(`“A Page” at ${ORIGIN} asks to connect`), JSON.stringify(await asked()))
  check('...says it is a web page, and that a Cancel is kept', /This is a web page open in a browser/.test((await asked())[0]) && /not asked about again/.test((await asked())[0]))
  check('...and that address is not asked again, across launches', (await pair('A Page')).status === 403 && (await asked()).length === 1 && JSON.stringify(remembered().refused) === JSON.stringify([ORIGIN]))
  await page.waitForSelector('[data-testid="setting-live-ask-again"]', { timeout: 10000 })
  check('Settings lists the refused page', (await page.evaluate(() => document.querySelector('[data-testid="settings-live-link"]').innerText)).includes(ORIGIN))
  await click('setting-live-ask-again')
  await until(async () => (await page.$('[data-testid="setting-live-ask-again"]')) === null, 10000)
  await script([1])
  check('...and Ask again lets it ask once more', (await pair('A Page')).status === 403 && (await asked()).length === 1)
  await script([0])
  const paired = await pair('IronPLC Playground', 'http://localhost:9999', ['load', 'control'])
  check('one question asks to connect and for all it wants', (await asked()).length === 1 && (await asked())[0].includes('asks to connect to the live link, and to run and stop the simulation and load a compiled program into your project.'), JSON.stringify(await asked()))
  const its = (await get('/v1/hello', paired.body.token))?.body
  check('Allow gives it a token of its own, which lets it in', paired.status === 200 && !!its)
  check('...with what it asked for, and the token in Settings none of it', its?.allowed?.load === true && its?.allowed?.control === true && its?.allowed?.write === false && (await get('/v1/hello', token))?.body?.allowed?.load === false, JSON.stringify(its?.allowed))
  check('...kept as a hash, not the token', JSON.stringify(remembered().clients?.map((c) => c.name)) === '["IronPLC Playground"]' && !JSON.stringify(remembered()).includes(paired.body.token))
  const removeId = await until(() => page.evaluate(() => document.querySelector('[data-testid^="setting-live-remove-"]')?.dataset.testid ?? null))
  check('Settings lists it, with what it may do and Remove', !!removeId && /http:\/\/localhost:9999[\s\S]*runs and stops[\s\S]*loads programs/.test(await page.evaluate(() => document.querySelector('[data-testid="settings-live-link"]').innerText)))
  const pill = () => page.evaluate(() => document.querySelector('[data-testid="live-link-status"]')?.textContent ?? null)
  check('nothing connected, nothing in the toolbar', (await pill()) === null)
  const pairedStream = await watch(paired.body.token, { all: true })
  check('a program watching shows in the toolbar, by its name', !!(await until(async () => (await pill()) === 'IronPLC Playground', 10000)), String(await pill()))
  await click(removeId)
  check('...and Remove stops its token working, and no other', !!(await until(async () => (await get('/v1/hello', paired.body.token))?.status === 401)) && (await get('/v1/hello', token))?.status === 200 && remembered().clients?.length === 0)
  check('...and leaves the toolbar', !!(await until(async () => (await pill()) === null, 10000)) && pairedStream.ended, String(await pill()))
  await page.evaluate(() => window.__oip.store.setSettingsOpen?.(false))
  await page.keyboard.press('Escape')

  // --- what a client is told ---
  const load = (t) => page.evaluate((x) => { const s = window.__oip.store; s.loadScene({ version: s.getState().scene.version, parts: [] }); s.loadStProgram(x) }, t)
  const ONE = program(1)
  const TWO = program(2)
  await load(ONE)
  const stored = () => page.evaluate(() => window.__oip.store.getState().stProgram)
  const s = await watch(token, { names: ['Main.Counted', 'Main.Version', 'Main.Wide', 'Main.Delay', 'Main.Label', 'Nope'] })
  check('before Play there is no program', (await until(() => s.last('hello'))) && s.last('hello').program === null)
  await page.evaluate(() => window.__oip.controller.run())
  const names = async () => (await get('/v1/variables', token))?.body
  const vars = await until(async () => { const v = await names(); return v?.variables?.length > 0 ? v : null }, 60000)
  check('Play tells it of the program', !!s.last('hello')?.program && s.last('hello').program.kind === 'text', JSON.stringify(s.last('hello')?.program))
  check('...by the hash of its text', s.last('hello')?.program?.source === sha(await stored()) && s.last('hello').program.id === s.last('hello').program.source)
  const typeOf = (n) => vars?.variables.find((v) => v.name.endsWith(n))?.type
  check('the variables have the types they are declared with', typeOf('Counted') === 'DINT' && typeOf('Wide') === 'LINT' && typeOf('Delay') === 'TIME' && typeOf('Label') === 'STRING', JSON.stringify(vars?.variables))
  check('...and as many as the program says', vars?.variables.length === s.last('hello').program.variables && vars.program === s.last('hello').program.id)
  const full = vars?.variables.find((v) => v.name.endsWith('Counted'))?.name ?? 'Counted'
  const pre = full.slice(0, -'Counted'.length)
  check('a name that is not there is said to be missing', !!(await until(() => s.of('missing').length > 0)) && s.of('missing').some((e) => e.data.names.includes('Nope')))
  const one = await watch(token, { names: ['Counted', 'Version', 'Wide', 'Delay', 'Label', 'Ratio'].map((n) => pre + n) })
  check('values arrive, and change', !!(await until(() => one.of('values').length > 5)) && one.values[full] > 5, JSON.stringify(one.values))
  check('...a 64-bit integer whole, a TIME in milliseconds, text and a REAL as they are', one.values[`${pre}Wide`] === '9007199254740993' && one.values[`${pre}Delay`] === 1500 && one.values[`${pre}Label`] === 'hi' && one.values[`${pre}Ratio`] === 0.5)
  check('...and only what changed is sent again', one.of('values').slice(1).every((e) => Object.keys(e.data.values).join() === full))
  const rate = async (st, ms = 2000) => { const n = st.of('values').length; await sleep(ms); return ((st.of('values').length - n) * 1000) / ms }
  const shownRate = await rate(one)
  check('about 10 times a second', shownRate >= 6 && shownRate <= 12, `${shownRate.toFixed(1)}/s`)
  await page.evaluate(() => window.__oip.controller.setPaused(true))
  check('a pause is told', !!(await until(() => one.last('state')?.paused === true)))
  await sleep(300)
  check('...and nothing changes under it', (await rate(one, 800)) === 0)
  await page.evaluate(() => window.__oip.controller.setPaused(false))
  check('...and its end', !!(await until(() => one.last('state')?.paused === false)))

  // --- a reload, and one that is refused ---
  await page.evaluate((t) => window.__oip.store.setStProgram(t), 'PROGRAM Main\nthis is no program\nEND_PROGRAM\n')
  await page.evaluate(() => window.__oip.controller.reloadProgram?.())
  await sleep(500)
  check('a refused reload leaves the program that runs, and its hash', one.last('hello').program?.source === sha(ONE) && (await get('/v1/hello', token)).body.program?.source === sha(ONE))
  await page.evaluate((t) => window.__oip.store.setStProgram(t), TWO)
  await sleep(300)
  check('an edit that is not running changes nothing', (await get('/v1/hello', token)).body.program?.source === sha(ONE))
  await page.evaluate(() => window.__oip.controller.reloadProgram())
  check('a reload is another program', !!(await until(() => one.last('hello')?.program?.source === sha(TWO), 60000)))
  await until(() => one.values[`${pre}Version`] !== undefined)
  let under = null
  const wrong = []
  for (const e of one.events) {
    if (e.name === 'hello') under = e.data.program?.source ?? null
    const v = e.data.values?.[`${pre}Version`]
    if (v !== undefined && under !== sha(program(v))) wrong.push([v, under])
  }
  check('no value was ever sent under another program', wrong.length === 0 && one.values[`${pre}Version`] === 2, JSON.stringify(wrong))

  // --- the example client ---
  const file = join(profileDir, 'main.st')
  const runClient = async (text, byConnection = false) => {
    writeFileSync(file, text)
    const how = byConnection ? { args: [], env: { OIP_LIVE: `${base}#${token}` } } : { args: ['--url', base], env: { OIP_LIVE_TOKEN: token } }
    const c = spawn(process.execPath, [join(here, '..', 'scripts', 'live-link-client.mjs'), ...how.args, '--source', file, full], { env: { ...process.env, ...how.env } })
    let out = ''
    c.stdout.on('data', (d) => (out += d))
    c.stderr.on('data', (d) => (out += d))
    await until(() => out.includes(`${full} = `), 15000)
    c.kill()
    return out
  }
  const good = await runClient(TWO)
  check('the example client shows the values, and knows its source', good.includes(`it is ${file}`) && good.includes(`${full} = `), good.split('\n').slice(0, 3).join(' | '))
  check('...and that another is not the one running', (await runClient(ONE)).includes('it is NOT'))
  check('...and connects by the one connection string too', (await runClient(TWO, true)).includes(`${full} = `))

  // --- a module ---
  await page.evaluate(() => window.__oip.controller.stop())
  check('Stop is told: no program', !!(await until(() => one.last('hello')?.program === null)) && !!(await until(() => one.last('state')?.running === false)))
  const wasm = Buffer.from(fixtureModule({}))
  const source = { sha256: sha('what it was compiled from') }
  const manifest = { ...fixtureManifest(sha(wasm)), source }
  await page.evaluate(({ data, sha256, m }) => window.__oip.store.setPlcModule({ name: 'line', sha256, data, manifest: m }), { data: wasm.toString('base64'), sha256: sha(wasm), m: manifest })
  const mod = await watch(token, { all: true })
  await page.evaluate(() => window.__oip.controller.run())
  check('a module is told of by the source its manifest names', !!(await until(() => mod.last('hello')?.program?.kind === 'module', 60000)) && mod.last('hello').program.source === source.sha256, JSON.stringify(mod.last('hello')?.program))
  check('...and all of its values arrive', !!(await until(() => mod.values['L1.Count'] > 20)), Object.keys(mod.values).join(', '))
  check('...under the names and types it declares', (await names())?.variables.some((v) => v.name === 'L1.Count'))
  await until(() => mod.of('values').length > 5)
  const scans = mod.of('values').map((e) => e.data.scan)
  check('each set of values names the scan it was read at, and the scans go forward', scans.length > 3 && scans.every((n, i) => Number.isInteger(n) && (i === 0 || n > scans[i - 1])), scans.slice(-5).join(', '))
  check('...and hello says nothing is forced', JSON.stringify(mod.last('hello').forced) === '[]')

  // --- changing things, each by its own permission ---
  const post = (path, body, t = token) => fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${t}` }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }))
  const id = () => mod.last('hello').program.id
  const set = (values) => ({ program: id(), values })
  await script([])
  check('nothing may be changed until it is allowed: it is asked for, and Cancel refuses it', (await Promise.all([post('/v1/write', set({ 'L1.Grown': 5 })), post('/v1/force', set({ 'L1.Grown': 5 })), post('/v1/release', { program: id(), all: true }), post('/v1/control', { action: 'stop' })])).every((r) => r.status === 403))
  check('...once for each kind, whatever came together', (await asked()).length === 3 && (await asked()).every((q) => /^A program connected over the live link asks to/.test(q)), JSON.stringify(await asked()))
  const allow = async (what, answer) => {
    await script([answer])
    return page.evaluate((w) => window.oipLiveLink.setAllowed(w, true), what)
  }
  check('each is asked for, and Cancel allows nothing', (await allow('write', 1)).allowed.write === false && (await asked()).length === 1 && (await post('/v1/write', set({ 'L1.Grown': 5 }))).status === 403)
  await allow('write', 0)
  check('a write sets the value, and says what it could not set', JSON.stringify(Object.keys((await post('/v1/write', set({ 'L1.Grown': 5, Nope: 1 }))).body.refused)) === '["Nope"]' && !!(await until(() => mod.values['L1.Grown'] === 5)))
  check('...and to write is not to force or to stop', (await post('/v1/force', set({ 'L1.Grown': 6 }))).status === 403 && (await post('/v1/control', { action: 'stop' })).status === 403)
  check('...and not of another program', (await post('/v1/write', { program: 'other', values: { 'L1.Grown': 9 } })).status === 409)
  await allow('force', 0)
  await post('/v1/force', set({ 'L1.Grown': 7 }))
  check('a force holds', !!(await until(() => mod.values['L1.Grown'] === 7)) && (await page.evaluate(() => window.__oip.controller.plcForces['L1.Grown'])) === 7)
  check('...and every stream is told it is forced, as is a hello', !!(await until(() => JSON.stringify(mod.last('forced')?.names) === '["L1.Grown"]')) && JSON.stringify((await get('/v1/hello', token)).body.forced) === '["L1.Grown"]', JSON.stringify(mod.last('forced')))
  await post('/v1/release', { program: id(), names: ['L1.Grown'] })
  check('...until it is released', (await page.evaluate(() => Object.keys(window.__oip.controller.plcForces).length)) === 0)
  check('...which is told too', !!(await until(() => JSON.stringify(mod.last('forced')?.names) === '[]')))
  await page.evaluate(() => window.__oip.controller.forcePlcValue('L1.Grown', '8'))
  check('a force made in the app is told as well', !!(await until(() => JSON.stringify(mod.last('forced')?.names) === '["L1.Grown"]')))
  await page.evaluate(() => window.__oip.controller.releasePlcForces())
  check('...and its release', !!(await until(() => JSON.stringify(mod.last('forced')?.names) === '[]')))
  await allow('control', 0)
  check('all three are remembered', JSON.stringify(remembered().allowed) === '{"write":true,"force":true,"control":true,"load":false}', JSON.stringify(remembered()))
  check('pause and resume', (await post('/v1/control', { action: 'pause' })).status === 200 && !!(await until(() => mod.last('state')?.paused === true)) && (await post('/v1/control', { action: 'resume' })).status === 200 && !!(await until(() => mod.last('state')?.paused === false)))
  check('speed, as the toolbar sets it, told to every stream', (await post('/v1/control', { action: 'speed', speed: 4 })).status === 200 && !!(await until(() => mod.last('state')?.speed === 4)) && (await page.evaluate(() => window.__oip.store.getState().timeScale)) === 4)
  check('...and only one of its own speeds', /0\.5, 1, 2, 4, 8/.test((await post('/v1/control', { action: 'speed', speed: 3 })).body.error ?? '') && (await post('/v1/control', { action: 'speed', speed: 1 })).status === 200)
  const stepped = await post('/v1/control', { action: 'step', steps: 30 })
  const timeAtStep = mod.last('state')?.time
  check('a step pauses, runs so many steps and answers where it stopped', stepped.status === 200 && stepped.body.steps === 30 && typeof stepped.body.time === 'number' && !!(await until(() => mod.last('state')?.paused === true)), JSON.stringify(stepped.body))
  const until1 = await post('/v1/control', { action: 'step', until: stepped.body.time + 0.5 })
  check('...or until a sim time', until1.status === 200 && Math.abs(until1.body.time - (stepped.body.time + 0.5)) < 0.02, JSON.stringify(until1.body))
  const back = await post('/v1/control', { action: 'step', until: 0 })
  check('...only forward, and says why not', back.status === 409 && /only runs forward/.test(back.body.error ?? ''), JSON.stringify(back.body))
  check('...and the values follow it', !!(await until(() => mod.of('values').at(-1)?.data.time >= until1.body.time - 0.11)), `${timeAtStep} -> ${mod.of('values').at(-1)?.data.time}`)
  await post('/v1/control', { action: 'resume' })
  check('stop and run', (await post('/v1/control', { action: 'stop' })).status === 200 && !!(await until(() => mod.last('state')?.running === false)) && (await post('/v1/control', { action: 'run' })).status === 200 && !!(await until(() => mod.last('hello')?.program?.kind === 'module', 60000)))
  check('...and not what is done already', (await post('/v1/control', { action: 'run' })).status === 409)

  // --- a program sent over the link ---
  const sent = Buffer.from(fixtureModule({ pages: 3 }))
  const sending = { wasm: sent.toString('base64'), manifest: { ...fixtureManifest(sha(sent)), source }, name: 'sent' }
  await script([1])
  check('a program sent before that is allowed asks the person, and Cancel refuses it', (await post('/v1/program', sending)).status === 403 && (await asked()).length === 1 && /asks to load a compiled program/.test((await asked())[0]) && (await page.evaluate(() => window.__oip.store.getState().plcModule?.name)) === 'line', JSON.stringify(await asked()))
  check('...and after a Cancel it is not asked again', (await post('/v1/program', sending)).status === 403 && (await asked()).length === 1)
  // the person decides in Settings (here: not now), and the next request is asked again
  await page.evaluate(() => window.oipLiveLink.setAllowed('load', false))
  await script([0])
  const before = id()
  const refused = await post('/v1/program', { ...sending, manifest: { ...sending.manifest, module: sha('another') } })
  check('Allow lets the request through, and is remembered', (await asked()).length === 1 && remembered().allowed?.load === true, JSON.stringify(remembered().allowed))
  check('one that does not conform is refused, with the reason, and changes nothing', refused.status === 409 && /another module/.test(refused.body.error ?? '') && (await page.evaluate(() => window.__oip.store.getState().plcModule?.name)) === 'line', JSON.stringify(refused.body))
  check('one that does is put in the project', (await post('/v1/program', sending)).status === 200 && (await page.evaluate(() => window.__oip.store.getState().plcModule?.sha256)) === sha(sent))
  await sleep(500)
  check('...and runs on reload, not before', id() === before && (await post('/v1/control', { action: 'reload' })).status === 200 && !!(await until(() => mod.last('hello')?.program?.id && mod.last('hello').program.id !== before, 60000)))
  check('...and one undo takes it back', (await page.evaluate(() => { window.__oip.store.undo(); return window.__oip.store.getState().plcModule?.name })) === 'line')

  // --- a new build of the two files ---
  const at = { wasm: join(profileDir, 'built.wasm'), json: join(profileDir, 'built.json') }
  const build = (extra) => {
    const bytes = Buffer.from(fixtureModule({ pages: extra }))
    writeFileSync(at.wasm, bytes)
    writeFileSync(at.json, JSON.stringify(fixtureManifest(sha(bytes))))
    return sha(bytes)
  }
  build(1)
  const held = () => page.evaluate(() => window.__oip.store.getState().plcModule?.sha256)
  const chooser = page.waitForEvent('filechooser', { timeout: 20000 })
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    Menu.getApplicationMenu().getMenuItemById('plc.loadModule').click({}, w, w.webContents)
  })
  await (await chooser).setFiles([at.wasm, at.json])
  check('PLC > Load Compiled Program loads the two files', !!(await until(async () => (await page.evaluate(() => window.__oip.store.getState().plcModule?.name)) === 'built')))
  await sleep(1200)
  const runsNow = (await get('/v1/hello', token)).body.program.id
  const two = build(2)
  check('a new build of them is loaded by itself', !!(await until(async () => (await held()) === two, 15000)))
  check('...and does not run until Reload', (await get('/v1/hello', token)).body.program.id === runsNow)
  check('...which a client may ask for', (await post('/v1/control', { action: 'reload' })).status === 200 && !!(await until(async () => { const p = (await get('/v1/hello', token)).body.program; return p && p.id !== runsNow }, 60000)))
  await page.evaluate(() => window.__oip.store.setPlcModule(null))
  build(3)
  await sleep(2500)
  check('a program taken out is not put back by a new build', (await held()) === undefined)
  await page.evaluate(() => window.__oip.controller.stop())
  await page.evaluate(({ data, sha256, m }) => window.__oip.store.setPlcModule({ name: 'line', sha256, data, manifest: m }), { data: wasm.toString('base64'), sha256: sha(wasm), m: manifest })
  await page.evaluate(() => window.__oip.controller.run())

  // --- taking it back ---
  await page.evaluate(() => window.oipLiveLink.newToken())
  check('a new token ends what the old one opened', !!(await until(() => mod.ended)) && /replaced/.test(mod.last('error')?.error ?? '') && (await get('/v1/hello', token)).status === 401)
  const fresh = remembered().token
  check('...and is the one remembered', fresh !== token && (await get('/v1/hello', fresh)).status === 200)
  const last = await watch(fresh, { all: true })
  await page.reload()
  check('a reloaded page is told of as no program', !!(await until(() => last.of('hello').length > 1 && last.last('hello').program === null, 60000)))
  await page.waitForFunction(() => !!window.__oip?.controller, null, { timeout: 120000, polling: 200 })
  await script([])
  await page.evaluate(() => window.oipLiveLink.setLink(false))
  check('turning it off ends every stream, and asks nothing', !!(await until(() => last.ended)) && (await asked()).length === 0)
  check('...and keeps what was allowed, for when it is on again', Object.values(remembered().allowed).every((v) => v === true) && remembered().refused?.length === 1 && remembered().enabled === false, JSON.stringify(remembered().allowed))
  check('no page errors', errors.length === 0, errors.join(' | '))

  {
    // --- the page is hidden ---
    // In an Electron of its own: Playwright keeps a page visible whatever its window does, so every check below would
    // pass with the link doing nothing. This one is driven by a script it loads (-r), over a loopback port.
    await app.close()
    app = null
    const driver = join(profileDir, 'driver.cjs')
    const drive = await freePort()
    writeFileSync(
      driver,
      `const { app, BrowserWindow } = require('electron')
  let cover = null
  const win = () => BrowserWindow.getAllWindows().find((w) => w !== cover)
  const ops = {
    eval: (js) => win().webContents.executeJavaScript(js),
    minimize: (on) => (on ? win().minimize() : win().restore()),
    cover: (on) => {
      if (!on) return void cover.destroy()
      // a window cannot be made larger than the screen, so the app's is made smaller than it
      const w = win()
      if (w.isMaximized()) w.unmaximize()
      w.setBounds({ x: 100, y: 100, width: 800, height: 500 })
      cover = new BrowserWindow({})
      cover.maximize()
      cover.focus()
      const [b, c] = [w.getBounds(), cover.getBounds()]
      if (c.x > b.x || c.y > b.y || c.x + c.width < b.x + b.width || c.y + c.height < b.y + b.height) throw new Error('the cover does not cover the window')
    },
    quit: () => void setTimeout(() => app.exit(0), 50),
  }
  require('node:http').createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', async () => {
      try { const { op, arg } = JSON.parse(body); res.end(JSON.stringify({ v: await ops[op](arg) })) } catch (e) { res.end(JSON.stringify({ error: String(e) })) }
    })
  }).listen(${drive}, '127.0.0.1')`,
    )
    plain = spawn(electronPath, ['-r', driver, desktopDir, `--user-data-dir=${join(profileDir, 'plain')}`], { env, stdio: 'ignore' })
    const op = (name, arg) => fetch(`http://127.0.0.1:${drive}`, { method: 'POST', body: JSON.stringify({ op: name, arg }) }).then((res) => res.json()).then((x) => x.v, () => undefined)
    const inPage = (js) => op('eval', js)
    await until(() => inPage('!!window.__oip?.store && !!window.__oip?.controller'), 120000)
    await inPage(`(() => { const s = window.__oip.store; s.loadScene({ version: s.getState().scene.version, parts: [] }); s.loadStProgram(${JSON.stringify(ONE)}); window.__oip.controller.run(); return 1 })()`)
    token = JSON.parse(readFileSync(join(profileDir, 'plain', 'live-link.json'), 'utf8')).token
    const visible = () => inPage('document.visibilityState')
    const simTime = () => inPage('window.__oip.controller.lastFrame?.simTime ?? 0')
    const minimize = (on) => op('minimize', on)
    const cover = (on) => op('cover', on)
    check('a second app, as a person starts it, runs the program', !!(await until(async () => (await simTime()) > 0.5, 60000)))
    const one = await watch(token, { names: [full] })
    await until(() => one.of('values').length > 2)
    for (const [what, hide] of [['minimized', minimize], ['covered', cover]]) {
      await hide(true)
      const before = one.of('values').length
      await sleep(1500)
      const hiddenRate = await rate(one)
      const counted = one.values[full]
      await sleep(1000)
      check(`${what} while watched, the values go on`, before > 0 && hiddenRate >= 6, `${hiddenRate.toFixed(1)}/s, page ${await visible()}`)
      check('...and the program scans', one.values[full] > counted + 20, `${counted} -> ${one.values[full]}`)
      await hide(false)
      check('...and it comes back', !!(await until(async () => (await visible()) === 'visible', 8000)))
      await sleep(500)
    }
    one.close()
    await sleep(500)
    // the same without a client: what the link changes, and that it stops changing it
    for (const [what, hide] of [['covered', cover], ['minimized', minimize]]) {
      await hide(true)
      check(`${what} with nobody watching, the page is hidden`, !!(await until(async () => (await visible()) === 'hidden', 10000)), await visible())
      await sleep(500)
      const t0 = await simTime()
      await sleep(1500)
      const t1 = await simTime()
      check('...and the simulation stops, as it does in any hidden window', t1 - t0 < 0.2, `${t0} -> ${t1}`)
      if (what === 'covered') {
        await hide(false)
        await until(async () => (await visible()) === 'visible', 8000)
      }
    }
    const late = await watch(token, { names: [full] })
    check('a client that comes while it is minimized wakes it', !!(await until(() => late.of('values').length > 5, 10000)), `${late.of('values').length} values`)
    const other = await watch(token, { names: [full] })
    await sleep(300)
    other.close()
    await sleep(500)
    check('...and one of two leaving does not stop it', (await rate(late, 1000)) >= 6)
    late.close()
    check('...and the last one leaving does, with the window still minimized', !!(await until(async () => (await visible()) === 'hidden', 8000)), await visible())
  }
} catch (e) {
  failures++
  console.error('FAIL ', e instanceof Error ? e.stack : String(e))
} finally {
  for (const s of open) s.close()
  await app?.close().catch(() => {})
  if (plain) {
    plain.kill()
    await sleep(500)
  }
  vite.kill()
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 })
}
console.log(failures ? `\nFAIL: ${failures} check(s) failed` : '\nPASS: another program can watch what runs, when the person says so, and only that')
process.exit(failures ? 1 : 0)
