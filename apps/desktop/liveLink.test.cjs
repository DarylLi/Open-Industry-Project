// Tests for liveLink.cjs and liveLinkSetting.cjs with plain Node (no Electron): `node --test apps/desktop/liveLink.test.cjs`.
// A stand-in page says what runs, and a real HTTP client watches it. The shell and the app together are in
// e2e/verify-live-link-electron.mjs.

const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const http = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { LiveLinkHost, MAX_FEEDS, MAX_NAMES, MAX_STREAMS, newToken, startLiveLink, tokenHash } = require('./liveLink.cjs')
const { liveLinkAtStartup, MAX_REFUSED, readLiveLinkSetting, writeLiveLinkSetting } = require('./liveLinkSetting.cjs')

const PROGRAM = { kind: 'text', id: 'a'.repeat(64), source: 'a'.repeat(64), variables: 2 }
const NONE = { write: false, force: false, control: false, load: false }
const RUN = { running: true, paused: false, speed: 1, time: 1, fault: null }

function page(host, id) {
  const p = { id, sent: [], awake: [], get want() { return p.sent.findLast(([c]) => c === 'livelink:want')?.[1] } }
  p.attach = () => host.attach(id, {
    send: (channel, msg) => {
      p.sent.push([channel, msg])
      if (channel === 'livelink:ask' && p.answer) setImmediate(() => host.answer(id, msg.n, p.answer(msg)))
      if (channel === 'livelink:ask' && p.variables) setImmediate(() => host.answer(id, msg.n, p.variables))
    },
    keepAwake: (on) => p.awake.push(on),
  })
  p.attach()
  return p
}

async function rig(run) {
  let token = newToken()
  const may = { write: false, force: false, control: false, load: false }
  const host = new LiveLinkHost({ version: '9.9.9', askTimeoutMs: 100, allowed: () => may })
  /** what the person answers when a change not allowed is asked for: false (Cancel) unless a test says */
  const person = { answer: () => false, asked: [] }
  const link = await startLiveLink(host, { port: 0, token: () => token, ask: async (what) => (person.asked.push(what), person.answer(what, may)) })
  const call = (path, { method = 'GET', body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(`${link.url}${path}`, { method, agent: false, headers: { Authorization: `Bearer ${token}`, ...headers } }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }))
      })
      // an answer that never ends (a stream that should have been refused) fails the test
      const late = setTimeout(() => req.destroy(new Error(`${path} did not end`)), 5000)
      req.on('close', () => clearTimeout(late))
      req.on('error', reject)
      req.end(body)
    })
  const streams = []
  /** an open stream: what came, and `next(event)` for the next one of a kind */
  const stream = (want) =>
    new Promise((resolve, reject) => {
      const req = http.request(`${link.url}/v1/stream`, { method: 'POST', agent: false, headers: { Authorization: `Bearer ${token}` } }, (res) => {
        const s = { status: res.statusCode, events: [], at: 0, res, ended: false, close: () => req.destroy() }
        let text = ''
        res.on('data', (c) => {
          text += c
          for (let i = text.indexOf('\n\n'); i >= 0; i = text.indexOf('\n\n')) {
            const m = /^event: (\w+)\ndata: (.*)$/.exec(text.slice(0, i))
            if (m) s.events.push([m[1], JSON.parse(m[2])])
            text = text.slice(i + 2)
          }
        })
        res.on('end', () => (s.ended = true))
        res.on('error', () => (s.ended = true))
        s.next = async (name) => {
          for (let i = 0; i < 400; i++) {
            while (s.at < s.events.length) {
              const [n, data] = s.events[s.at++]
              if (n === name) return data
            }
            await new Promise((r) => setTimeout(r, 5))
          }
          throw new Error(`no ${name} event; came: ${JSON.stringify(s.events)}`)
        }
        resolve(s)
      })
      req.on('error', reject)
      req.end(JSON.stringify(want))
      streams.push(req)
    })
  try {
    await run({ may, host, link, call, stream, person, renew: () => (token = newToken()), token: () => token })
  } finally {
    for (const req of streams) req.on('error', () => {}).destroy()
    // (closing it a second time does nothing, and a server left open would keep a failed run from ending)
    await link.close()
  }
}
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms))

test('a request needs the token, this server as its host, and the right method', () =>
  rig(async ({ call, link }) => {
    assert.equal((await call('/v1/hello')).status, 200)
    for (const Authorization of ['', 'Bearer ', 'Bearer wrong', `Basic ${'x'.repeat(43)}`]) assert.equal((await call('/v1/hello', { headers: { Authorization } })).status, 401, Authorization)
    assert.equal((await call('/v1/hello', { headers: { Host: 'evil.example:80' } })).status, 403)
    assert.equal((await call('/v1/hello', { headers: { Host: `localhost:${link.port}` } })).status, 200)
    assert.equal((await call('/v1/hello', { method: 'POST' })).status, 405)
    assert.equal((await call('/v1/stream')).status, 405)
    assert.equal((await call('/v1/nothing')).status, 404)
    // the path is answered only to who has the token
    assert.equal((await call('/v1/nothing', { headers: { Authorization: 'Bearer wrong' } })).status, 401)
  }))

test('a page of any origin may ask, but is told nothing without the token', () =>
  rig(async ({ call }) => {
    const asked = await call('/v1/stream', { method: 'OPTIONS', headers: { Authorization: '', Origin: 'https://example.org' } })
    assert.equal(asked.status, 204)
    assert.equal(asked.headers['access-control-allow-origin'], '*')
    assert.equal(asked.headers['access-control-allow-private-network'], 'true')
    assert.equal((await call('/v1/stream', { method: 'OPTIONS', headers: { Host: 'evil.example' } })).status, 403)
  }))

test('hello and the variables', () =>
  rig(async ({ host, call }) => {
    assert.deepEqual((await call('/v1/hello')).body, { oip: 1, app: 'Open Industry Project', version: '9.9.9', allowed: NONE, program: null, state: { running: false, paused: false, speed: 1, time: 0, fault: null }, forced: [] })
    assert.deepEqual((await call('/v1/variables')).body, { program: null, variables: [] })
    const p = page(host, 1)
    host.program(1, PROGRAM)
    host.state(1, RUN)
    const hello = (await call('/v1/hello')).body
    assert.deepEqual([hello.program, hello.state], [PROGRAM, RUN])
    assert.equal((await call('/v1/variables')).status, 503, 'a page that does not answer')
    p.variables = [{ name: 'A', type: 'BOOL' }]
    assert.deepEqual((await call('/v1/variables')).body, { program: PROGRAM.id, variables: p.variables })
    assert.equal(host.asks.size, 0)
  }))

test('a stream is told of the program, then each change of what it asked for', () =>
  rig(async ({ host, stream }) => {
    const p = page(host, 1)
    host.program(1, PROGRAM)
    const s = await stream({ names: ['A', 'Nope'] })
    assert.deepEqual((await s.next('hello')).program, PROGRAM)
    assert.deepEqual(p.want, { all: false, names: ['A', 'Nope'] })
    host.values(1, { time: 2, values: [['A', 1], ['B', 1]], missing: ['Nope'] })
    assert.deepEqual(await s.next('values'), { time: 2, scan: 0, values: { A: 1 } })
    assert.deepEqual(await s.next('missing'), { names: ['Nope'] })
    host.values(1, { time: 3, values: [['A', 1]], missing: ['Nope'] })
    host.values(1, { time: 4, values: [['A', NaN]], missing: [] })
    assert.deepEqual(await s.next('values'), { time: 4, scan: 0, values: { A: 'NaN' } }, 'a value it holds is not sent again')
    host.values(1, { time: 5, values: [['A', -Infinity]], missing: [] })
    assert.deepEqual((await s.next('values')).values, { A: '-Infinity' })
    assert.equal(s.events.filter(([n]) => n === 'missing').length, 1)
  }))

test('the scan a set of values was read at goes with it', () =>
  rig(async ({ host, stream }) => {
    page(host, 1)
    host.program(1, PROGRAM)
    const s = await stream({ names: ['A'] })
    await s.next('hello')
    host.values(1, { time: 2, scan: 40, values: [['A', 1]], missing: [] })
    assert.deepEqual(await s.next('values'), { time: 2, scan: 40, values: { A: 1 } })
  }))

test('which names are forced: in hello, and an event when they change, forgotten with the program', () =>
  rig(async ({ host, call, stream }) => {
    page(host, 1)
    host.forced(1, ['A'])
    assert.deepEqual((await call('/v1/hello')).body.forced, [], 'no program, no forces')
    host.program(1, PROGRAM)
    host.forced(1, ['A', 'B'])
    assert.deepEqual((await call('/v1/hello')).body.forced, ['A', 'B'])
    const s = await stream({ names: ['A'] })
    assert.deepEqual((await s.next('hello')).forced, ['A', 'B'])
    host.forced(1, ['B'])
    assert.deepEqual(await s.next('forced'), { names: ['B'] })
    host.program(1, { ...PROGRAM, id: 'b' })
    assert.deepEqual((await call('/v1/hello')).body.forced, [])
  }))

test('a second stream is not given what the first last held', () =>
  rig(async ({ host, stream }) => {
    page(host, 1)
    host.program(1, PROGRAM)
    const first = await stream({ names: ['A'] })
    await first.next('hello')
    host.values(1, { time: 2, values: [['A', 1]], missing: [] })
    const second = await stream({ names: ['A'] })
    await second.next('hello')
    await settle()
    assert.equal(second.events.length, 1, JSON.stringify(second.events))
    host.values(1, { time: 3, values: [['A', 1]], missing: [] })
    assert.deepEqual(await second.next('values'), { time: 3, scan: 0, values: { A: 1 } })
  }))

test('state is an event only for more than its time', () =>
  rig(async ({ host, stream, call }) => {
    page(host, 1)
    const s = await stream({ names: ['A'] })
    host.state(1, RUN)
    assert.deepEqual(await s.next('state'), RUN)
    host.state(1, { ...RUN, time: 9 })
    host.state(1, { ...RUN, time: 9, paused: true })
    assert.equal((await s.next('state')).paused, true)
    assert.equal(s.events.filter(([n]) => n === 'state').length, 2)
    assert.equal((await call('/v1/hello')).body.state.time, 9)
  }))

test('another program starts every stream over', () =>
  rig(async ({ host, stream }) => {
    page(host, 1)
    host.program(1, PROGRAM)
    const s = await stream({ names: ['A'] })
    await s.next('hello')
    host.values(1, { time: 2, values: [['A', 1]], missing: [] })
    await s.next('values')
    host.program(1, { ...PROGRAM, id: 'b' })
    assert.equal((await s.next('hello')).program.id, 'b')
    host.values(1, { time: 0, values: [['A', 1]], missing: [] })
    assert.deepEqual((await s.next('values')).values, { A: 1 }, 'the same value is sent again: it is another program\'s')
    host.program(1, null)
    assert.equal((await s.next('hello')).program, null)
  }))

test('the streams follow the window the person used last', () =>
  rig(async ({ host, stream }) => {
    const one = page(host, 1)
    const two = page(host, 2)
    host.program(1, PROGRAM)
    host.program(2, { ...PROGRAM, id: 'two' })
    const s = await stream({ names: ['A'] })
    assert.equal((await s.next('hello')).program.id, PROGRAM.id)
    assert.deepEqual(one.awake, [true])
    host.focus(2)
    assert.equal((await s.next('hello')).program.id, 'two')
    assert.deepEqual([one.want, one.awake, two.awake], [null, [true, false], [true]])
    host.values(1, { time: 1, values: [['A', 'of the first']], missing: [] })
    host.values(2, { time: 1, values: [['A', 'of the second']], missing: [] })
    assert.equal((await s.next('values')).values.A, 'of the second')
    host.drop(2)
    assert.equal((await s.next('hello')).program.id, PROGRAM.id)
    host.drop(1)
    assert.equal((await s.next('hello')).program, null)
  }))

test('a window is kept awake only while it is watched, across a reload too', () =>
  rig(async ({ host, stream }) => {
    const p = page(host, 1)
    assert.deepEqual(p.awake, [])
    const s = await stream({ names: ['A'] })
    assert.deepEqual(p.awake, [true])
    host.drop(1)
    assert.deepEqual(p.awake, [true, false], 'a page that went does not leave its window awake')
    p.attach()
    assert.deepEqual(p.awake, [true, false, true])
    s.close()
    await settle()
    assert.deepEqual([p.awake, p.want, host.streams.size], [[true, false, true, false], null, 0])
  }))

test('a stream asks for names or for all of a small program', () =>
  rig(async ({ host, call, stream }) => {
    const p = page(host, 1)
    const post = (body) => call('/v1/stream', { method: 'POST', body })
    for (const body of ['', '{', '[]', 'null', '{}', '{"names":[]}', '{"names":[1]}', '{"names":[""]}', '{"names":"A"}', '{"all":false}', '{"all":true,"names":["A"]}', JSON.stringify({ names: ['x'.repeat(1001)] }), JSON.stringify({ names: Array(MAX_NAMES + 1).fill('A') })]) {
      const r = await post(body)
      assert.equal(r.status, 400, body.slice(0, 40))
      assert.equal(typeof r.body.error, 'string')
    }
    assert.equal((await post(JSON.stringify({ names: ['x'.repeat(1024 * 1024)] }))).status, 413)
    host.program(1, { ...PROGRAM, variables: MAX_NAMES + 1 })
    assert.equal((await post('{"all":true}')).status, 400)
    host.program(1, PROGRAM)
    const all = await stream({ all: true })
    const some = await stream({ names: ['Big[3]'] })
    assert.deepEqual(p.want, { all: true, names: ['Big[3]'] })
    await all.next('hello')
    host.program(1, { ...PROGRAM, variables: MAX_NAMES + 1 })
    assert.match((await all.next('error')).error, /names the ones it wants/)
    await settle()
    assert.deepEqual([all.ended, some.ended, p.want], [true, false, { all: false, names: ['Big[3]'] }])
  }))

test('at most so many streams', () =>
  rig(async ({ host, call, stream }) => {
    page(host, 1)
    const open = []
    for (let i = 0; i < MAX_STREAMS; i++) open.push(await stream({ names: ['A'] }))
    assert.equal((await call('/v1/stream', { method: 'POST', body: '{"names":["A"]}' })).status, 503)
    open[0].close()
    await settle()
    assert.equal((await stream({ names: ['A'] })).status, 200)
  }))

test('a client that does not read gets the newest values, and holds little of the app\'s memory', () =>
  rig(async ({ host, stream }) => {
    page(host, 1)
    const s = await stream({ names: ['A', 'Last'] })
    await s.next('hello')
    s.res.pause()
    const big = 'x'.repeat(200000)
    for (let i = 0; i < 400; i++) {
      host.values(1, { time: i, values: [['A', `${i}${big}`]], missing: [] })
      if (i % 20 === 0) await settle(1)
    }
    host.values(1, { time: 400, values: [['Last', true]], missing: [] })
    const held = [...host.streams][0].res.writableLength
    assert.ok(held < 2 * 1024 * 1024, `${held} bytes wait for it`)
    s.res.resume()
    for (let v; v?.Last !== true; ) v = (await s.next('values')).values
    const got = s.events.filter(([n]) => n === 'values')
    assert.ok(got.length < 400, `${got.length} of 400 sent`)
    const lastA = got.map(([, d]) => d.values.A).filter(Boolean).at(-1)
    assert.ok(lastA.startsWith('399x'), 'the newest one arrives')
  }))

test('a new token ends what the old one opened; turning it off ends all', async () => {
  let after
  await rig(
    async ({ host, link, call, stream, renew, token }) => {
      const p = page(host, 1)
      const s = await stream({ names: ['A'] })
      const old = token()
      renew()
      host.endAll('the token was replaced')
      assert.match((await s.next('error')).error, /replaced/)
      assert.equal((await call('/v1/hello', { headers: { Authorization: `Bearer ${old}` } })).status, 401)
      assert.equal((await call('/v1/hello')).status, 200)
      const again = await stream({ names: ['A'] })
      await link.close()
      assert.deepEqual([host.streams.size, p.want, p.awake.at(-1)], [0, null, false])
      assert.match((await again.next('error')).error, /turned off/)
      await settle()
      assert.equal(again.ended, true)
      host.values(1, { time: 1, values: [['A', 1]], missing: [] })
      after = await call('/v1/hello').then(() => 'answered', () => 'nothing')
    },
  )
  assert.equal(after, 'nothing')
})

test('a program asks to connect, and is given a token of its own only when the person allows it', async () => {
  let manual = newToken()
  const paired = new Map()
  const asked = []
  let answer = true
  let told = 0
  const host = new LiveLinkHost({ askTimeoutMs: 100, onStreams: () => told++ })
  const link = await startLiveLink(host, {
    port: 0,
    token: () => manual,
    accepts: (t) => t === manual || paired.has(tokenHash(t)),
    pair: async (who) => {
      asked.push(who)
      if (!answer) return null
      const t = newToken()
      paired.set(tokenHash(t), who)
      return t
    },
  })
  const req = (path, { method = 'GET', body, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request(`${link.url}${path}`, { method, agent: false, headers }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }))
      })
      r.on('error', reject)
      r.end(body)
    })
  try {
    const pair = (body, headers = {}) => req('/v1/pair', { method: 'POST', body: JSON.stringify(body), headers })
    const allowed = await pair({ name: 'IronPLC Playground' }, { Origin: 'http://127.0.0.1:58445' })
    assert.equal(allowed.status, 200)
    assert.deepEqual(asked, [{ name: 'IronPLC Playground', origin: 'http://127.0.0.1:58445', wants: [] }])
    // the token it was given lets it in, as the one Settings shows does
    assert.equal((await req('/v1/hello', { headers: { Authorization: `Bearer ${allowed.body.token}` } })).status, 200)
    assert.equal((await req('/v1/hello', { headers: { Authorization: `Bearer ${manual}` } })).status, 200)
    // a program that is not a page sends no Origin, and an Origin that is not one is not passed on
    await pair({ name: 'a script' })
    await pair({ name: 'odd' }, { Origin: 'not an origin' })
    assert.deepEqual(asked.slice(1).map((a) => a.origin), [null, null])
    answer = false
    assert.equal((await pair({ name: 'a page' }, { Origin: 'https://example.com' })).status, 403)
    for (const body of [{}, { name: '' }, { name: 'x'.repeat(61) }, { name: 'a\nb' }, { name: 5 }, { name: 'p', wants: 'load' }, { name: 'p', wants: ['nope'] }, { name: 'p', wants: ['load', 'load'] }]) assert.equal((await pair(body)).status, 400, JSON.stringify(body))
    // what it wants is passed on in the order the permissions are asked about
    await pair({ name: 'wants', wants: ['load', 'write'] })
    assert.deepEqual(asked.at(-1).wants, ['write', 'load'])
    assert.equal((await req('/v1/pair', { method: 'POST', body: '{' })).status, 400)
    assert.equal((await req('/v1/pair')).status, 405)
    // the address check still holds for it
    assert.equal((await pair({ name: 'x' }, { Host: 'evil.example:80' })).status, 403)
    assert.equal(asked.length, 5)
    // one program's streams end when it is removed, and no other's
    const open = []
    const watch = (token) =>
      new Promise((resolve) => {
        const r = http.request(`${link.url}/v1/stream`, { method: 'POST', agent: false, headers: { Authorization: `Bearer ${token}` } }, (res) => resolve(res))
        open.push(r)
        r.end('{"all":true}')
      })
    await watch(allowed.body.token)
    await watch(manual)
    assert.equal(host.streams.size, 2)
    // the app is told who is connected as each comes and goes
    assert.deepEqual([host.connected().sort(), told], [[tokenHash(allowed.body.token), tokenHash(manual)].sort(), 2])
    host.endWho(tokenHash(allowed.body.token), 'removed')
    await settle()
    assert.deepEqual([...host.streams].map((s) => s.who), [tokenHash(manual)])
    assert.deepEqual([host.connected(), told], [[tokenHash(manual)], 3])
    for (const r of open) r.on('error', () => {}).destroy()
    // a replaced manual token does not let in, and a paired one still does
    manual = newToken()
    assert.equal((await req('/v1/hello', { headers: { Authorization: `Bearer ${allowed.body.token}` } })).status, 200)
  } finally {
    await link.close()
  }
})

test('what a client may change is its own: another token is not let do it, nor told it may', async () => {
  const one = newToken()
  const two = newToken()
  const host = new LiveLinkHost({ askTimeoutMs: 100, allowed: (who) => (who === tokenHash(one) ? { ...NONE, control: true } : NONE) })
  const asked = []
  const link = await startLiveLink(host, { port: 0, token: () => one, accepts: (t) => t === one || t === two, ask: async (what, who) => (asked.push([what, who]), false) })
  const p = page(host, 1)
  p.answer = () => ({ done: true })
  const call = (token, path, body) =>
    new Promise((resolve, reject) => {
      const r = http.request(`${link.url}${path}`, { method: body ? 'POST' : 'GET', agent: false, headers: { Authorization: `Bearer ${token}` } }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }))
      })
      r.on('error', reject)
      r.end(body)
    })
  try {
    assert.equal((await call(one, '/v1/hello')).body.allowed.control, true)
    assert.equal((await call(two, '/v1/hello')).body.allowed.control, false)
    assert.equal((await call(one, '/v1/control', '{"action":"stop"}')).status, 200)
    assert.equal((await call(two, '/v1/control', '{"action":"stop"}')).status, 403)
    // and the question is asked about the one that asked
    assert.deepEqual(asked, [['control', tokenHash(two)]])
  } finally {
    await link.close()
  }
})

test('what is remembered, and when it is served', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oip-live-'))
  try {
    const file = join(dir, 'live-link.json')
    assert.deepEqual(readLiveLinkSetting(file), { enabled: undefined, token: undefined, allowed: NONE, clients: [], refused: [] })
    const token = newToken()
    writeLiveLinkSetting(file, { enabled: true, token })
    assert.deepEqual(readLiveLinkSetting(file), { enabled: true, token, allowed: NONE, clients: [], refused: [] })
    // a paired program is remembered by its token's hash while the link is on, and one that does not read is dropped
    const client = { name: 'IronPLC Playground', origin: 'http://127.0.0.1:58445', hash: tokenHash(newToken()), added: 1 }
    writeLiveLinkSetting(file, { enabled: true, token, clients: [client, { ...client, hash: 'not a hash' }, { ...client, origin: 5 }] })
    assert.deepEqual(readLiveLinkSetting(file).clients, [{ ...client, allowed: NONE }])
    writeLiveLinkSetting(file, { enabled: true, token, clients: [{ ...client, allowed: { load: true, control: 'yes', other: true } }] })
    assert.deepEqual(readLiveLinkSetting(file).clients[0].allowed, { ...NONE, load: true })
    // turned off, it keeps them: off is a pause
    writeLiveLinkSetting(file, { enabled: false, token, clients: [client], refused: ['http://a.test'] })
    assert.equal(readLiveLinkSetting(file).clients.length, 1)
    assert.deepEqual(readLiveLinkSetting(file).refused, ['http://a.test'])
    // on by default (no choice made) keeps its programs and what it was allowed, as on by the person does
    writeLiveLinkSetting(file, { enabled: undefined, token, allowed: { ...NONE, write: true }, clients: [client] })
    assert.equal(readLiveLinkSetting(file).enabled, undefined)
    assert.equal(readLiveLinkSetting(file).clients.length, 1)
    assert.equal(readLiveLinkSetting(file).allowed.write, true)
    // the refused pages: kept once each, the newest MAX_REFUSED, and nothing that is not an address
    const many = Array.from({ length: MAX_REFUSED + 5 }, (_, i) => `http://p${i}.test`)
    writeFileSync(file, JSON.stringify({ token, refused: ['http://a.test', 'http://a.test', 5, '', ...many] }))
    const refused = readLiveLinkSetting(file).refused
    assert.equal(refused.length, MAX_REFUSED)
    assert.equal(refused.at(-1), many.at(-1))
    writeLiveLinkSetting(file, { token, refused: ['http://a.test'] })
    assert.deepEqual(readLiveLinkSetting(file).refused, ['http://a.test'])
    writeFileSync(file, JSON.stringify({ enabled: 'yes', token: 'short' }))
    assert.deepEqual(readLiveLinkSetting(file), { enabled: undefined, token: undefined, allowed: NONE, clients: [], refused: [] })
    writeFileSync(file, '{')
    assert.deepEqual(readLiveLinkSetting(file), { enabled: undefined, token: undefined, allowed: NONE, clients: [], refused: [] })
    assert.equal(readFileSync(file, 'utf8'), '{')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const at = (env, isolated, saved) => liveLinkAtStartup({ env, isolated, saved, defaultPort: 5190 })
  // on by default; off when the person turned it off, and in an isolated profile (every gate)
  assert.deepEqual(at({}, false, undefined), { serve: true, port: 5190 })
  assert.deepEqual(at({}, false, false), { serve: false, port: 5190 })
  assert.deepEqual(at({}, true, undefined), { serve: false, port: 5190 })
  assert.deepEqual(at({}, false, true), { serve: true, port: 5190 })
  assert.deepEqual(at({}, true, true), { serve: false, port: 5190 })
  assert.deepEqual(at({ OIP_LIVE_PORT: '6000' }, true, undefined), { serve: true, port: 6000 })
  assert.deepEqual(at({ OIP_LIVE_PORT: 'x' }, false, false), { serve: false, port: 5190 })
  assert.deepEqual(at({ OIP_LIVE: '0', OIP_LIVE_PORT: '6000' }, false, true), { serve: false, port: 5190 })
})

const CHANGES = [
  ['/v1/write', 'write', { program: PROGRAM.id, values: { A: true, B: 2 } }],
  ['/v1/force', 'force', { program: PROGRAM.id, values: { A: true } }],
  ['/v1/release', 'force', { program: PROGRAM.id, names: ['A'] }],
  ['/v1/release', 'force', { program: PROGRAM.id, all: true }],
  ['/v1/control', 'control', { action: 'stop' }],
  ['/v1/program', 'load', { wasm: 'AGFzbQ==', manifest: { oip: 1 }, name: 'line' }],
]

test('a change needs its own permission, and no other gives it', () =>
  rig(async ({ may, host, call }) => {
    const p = page(host, 1)
    host.program(1, PROGRAM)
    p.answer = () => ({ done: true })
    const asks = () => p.sent.filter(([c]) => c === 'livelink:ask').map(([, m]) => m)
    for (const [path, needs, body] of CHANGES) {
      Object.assign(may, { write: true, force: true, control: true, load: true, [needs]: false })
      const before = asks().length
      assert.equal((await call(path, { method: 'POST', body: JSON.stringify(body) })).status, 403, path)
      assert.equal(asks().length, before, path)
      // and a body is not read of one that may not
      assert.equal((await call(path, { method: 'POST', body: '{' })).status, 403, path)
      Object.assign(may, NONE, { [needs]: true })
      assert.deepEqual((await call('/v1/hello')).body.allowed, { ...NONE, [needs]: true })
      assert.equal((await call(path, { method: 'POST', body: JSON.stringify(body) })).status, 200, path)
      assert.deepEqual([asks().at(-1).what, asks().at(-1).data], [path.slice(4), body])
      assert.equal((await call(path, { method: 'POST', body: JSON.stringify(body), headers: { Authorization: 'Bearer no' } })).status, 401)
      assert.equal((await call(path)).status, 405)
    }
  }))

test('a change of another program, or a body it cannot read, does nothing', () =>
  rig(async ({ may, host, call }) => {
    Object.assign(may, { write: true, force: true, control: true, load: true })
    const p = page(host, 1)
    p.answer = () => ({ done: true })
    const post = async (path, body) => (await call(path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })).status
    const id = PROGRAM.id
    for (const [path, , body] of CHANGES) if (body.program) assert.equal(await post(path, body), 409, path)
    host.program(1, PROGRAM)
    for (const [path, , body] of CHANGES) if (body.program) assert.equal(await post(path, { ...body, program: 'b' }), 409, path)
    // (a text is a value; one past what a text tag carries is not)
    const bad = { program: id, values: { A: 'x'.repeat(1025) } }
    for (const b of ['{', [], null, {}, { values: { A: 1 } }, { program: id }, { program: id, values: {} }, { program: id, values: [1] }, bad, { program: id, values: { A: null } }, { program: id, values: { '': 1 } }, { program: 5, values: { A: 1 } }]) assert.equal(await post('/v1/write', b), 400, JSON.stringify(b))
    assert.equal(await post('/v1/write', `{"program":"${id}","values":{"A":1e999}}`), 400)
    for (const b of [{}, { program: id }, { program: id, names: [] }, { program: id, names: ['A'], all: true }, { program: id, all: false }, { program: id, names: [1] }]) assert.equal(await post('/v1/release', b), 400, JSON.stringify(b))
    for (const b of [{}, { action: 'load' }, { action: 5 }, { action: 'speed' }, { action: 'speed', speed: '2' }, { action: 'speed', speed: null }, { action: 'step', steps: '3' }, { action: 'step', steps: 1, until: 2 }, { action: 'step', seconds: null }]) assert.equal(await post('/v1/control', b), 400, JSON.stringify(b))
    const m = { oip: 1 }
    for (const b of [{}, { wasm: 'AGFzbQ==' }, { manifest: m }, { wasm: '', manifest: m }, { wasm: 5, manifest: m }, { wasm: 'AGFzbQ==', manifest: [] }, { wasm: 'AGFzbQ==', manifest: null }, { wasm: 'not base64!', manifest: m }, { wasm: 'AGFzbQ==', manifest: m, name: '' }, { wasm: 'AGFzbQ==', manifest: m, name: 'x'.repeat(201) }]) assert.equal(await post('/v1/program', b), 400, JSON.stringify(b))
    assert.equal(p.sent.filter(([c]) => c === 'livelink:ask').length, 0)
  }))

test('a change that is not allowed asks the person, and waits for the answer', () =>
  rig(async ({ may, host, call, person }) => {
    const p = page(host, 1)
    host.program(1, PROGRAM)
    p.answer = () => ({ done: true })
    const asks = () => p.sent.filter(([c]) => c === 'livelink:ask').map(([, m]) => m)
    // Allow, after a while: the request goes on, with its body, and the permission is now there
    person.answer = (what, m) => new Promise((r) => setTimeout(() => r((m[what] = true)), 150))
    const sending = { wasm: 'AGFzbQ==', manifest: { oip: 1 } }
    assert.equal((await call('/v1/program', { method: 'POST', body: JSON.stringify(sending) })).status, 200)
    assert.deepEqual([person.asked, asks().at(-1).data], [['load'], sending])
    assert.equal((await call('/v1/program', { method: 'POST', body: JSON.stringify(sending) })).status, 200)
    assert.deepEqual(person.asked, ['load'])
    // Cancel: refused, and nothing is asked of the editor
    person.answer = () => false
    const before = asks().length
    assert.equal((await call('/v1/write', { method: 'POST', body: JSON.stringify({ program: PROGRAM.id, values: { A: 1 } }) })).status, 403)
    assert.deepEqual([person.asked, asks().length], [['load', 'write'], before])
    // a request that is not one, or is asked the wrong way, asks nothing
    await call('/v1/force')
    await call('/v1/nothing', { method: 'POST', body: '{}' })
    assert.deepEqual(person.asked, ['load', 'write'])
  }))

test('a program may be sent whole, and nothing else that large', () =>
  rig(async ({ may, host, call }) => {
    Object.assign(may, { write: true, load: true })
    const p = page(host, 1)
    host.program(1, PROGRAM)
    p.answer = () => ({ done: true })
    const post = async (path, body) => (await call(path, { method: 'POST', body: JSON.stringify(body) })).status
    // past what any other request may send, with nothing running that it would have to name
    const big = 'A'.repeat(4 * 1024 * 1024)
    host.program(1, null)
    assert.equal(await post('/v1/program', { wasm: big, manifest: { oip: 1 } }), 200)
    assert.equal(p.sent.filter(([c]) => c === 'livelink:ask').at(-1)[1].data.wasm.length, big.length)
    host.program(1, PROGRAM)
    assert.equal(await post('/v1/write', { program: PROGRAM.id, values: { A: 1 }, pad: big }), 413)
    assert.equal(await post('/v1/program', { wasm: 'A'.repeat(23 * 1024 * 1024), manifest: { oip: 1 } }), 400)
    p.answer = () => ({ error: 'the manifest is of another module' })
    const refused = await call('/v1/program', { method: 'POST', body: JSON.stringify({ wasm: 'AGFzbQ==', manifest: { oip: 1 } }) })
    assert.deepEqual([refused.status, refused.body.error], [409, 'the manifest is of another module'])
  }))

for (const [what, take, want] of [['a permission taken back', (r) => (r.may.write = false), 403], ['a token replaced', (r) => r.renew(), 401]]) test(`${what} while a body is on its way counts`, () =>
  rig(async (r) => {
    const { may, host, link, token } = r
    may.write = true
    const p = page(host, 1)
    p.answer = () => ({ done: true })
    host.program(1, PROGRAM)
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${link.url}/v1/write`, { method: 'POST', agent: false, headers: { Authorization: `Bearer ${token()}` } }, (res) => resolve(res.resume().statusCode))
      req.on('error', reject)
      req.write('{"program":')
      setTimeout(() => {
        take(r)
        req.end(`"${PROGRAM.id}","values":{"A":1}}`)
      }, 50)
    })
    assert.equal(status, want)
    assert.equal(p.sent.filter(([c]) => c === 'livelink:ask').length, 0)
  }))

test('what the editor refuses is told, and no answer is an error', () =>
  rig(async ({ may, host, call }) => {
    may.control = true
    const p = page(host, 1)
    const post = () => call('/v1/control', { method: 'POST', body: '{"action":"run"}' })
    assert.equal((await post()).status, 503)
    p.answer = () => ({ error: 'the simulation is running already' })
    assert.deepEqual([(await post()).status, (await post()).body.error], [409, 'the simulation is running already'])
  }))

test('a step is waited for past what any other answer is', () =>
  rig(async ({ may, host, call }) => {
    may.control = true
    const p = page(host, 1)
    p.sent.push = function (e) {
      Array.prototype.push.call(this, e)
      const [channel, msg] = e
      if (channel === 'livelink:ask' && msg.data?.action === 'step') setTimeout(() => host.answer(1, msg.n, { done: true, time: 2, steps: 60 }), 300)
      return this.length
    }
    const r = await call('/v1/control', { method: 'POST', body: '{"action":"step","seconds":1}' })
    assert.deepEqual([r.status, r.body], [200, { done: true, time: 2, steps: 60 }])
  }))

test('what may be changed is remembered, off too, and only what was allowed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oip-live-'))
  const file = join(dir, 'x.json')
  const token = newToken()
  writeLiveLinkSetting(file, { enabled: true, token, allowed: { ...NONE, force: true } })
  assert.deepEqual(readLiveLinkSetting(file).allowed, { ...NONE, force: true })
  writeLiveLinkSetting(file, { enabled: false, token, allowed: { ...NONE, force: true } })
  assert.deepEqual(readLiveLinkSetting(file).allowed, { ...NONE, force: true })
  writeFileSync(file, JSON.stringify({ enabled: true, allowed: { write: 'yes', force: 1, other: true } }))
  assert.deepEqual(readLiveLinkSetting(file).allowed, NONE)
  rmSync(dir, { recursive: true, force: true })
})

// --- cameras (docs/live-link.md, "Cameras") ---

const CAMERA = { id: 'p1/lens', partId: 'p1', link: 'lens', fovDeg: 60, width: 32, height: 16, fps: 20, near: 0.05, far: 50 }
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
/** a page with one camera, answering every frame with JPEG at simulated time `t` */
function cameraPage(host, id) {
  const p = page(host, id)
  let t = 0
  p.answer = (ask) => {
    if (ask.what === 'cameras') return [CAMERA]
    if (ask.what !== 'frame') return null
    if (ask.data.camera !== CAMERA.id) return { error: 'no such camera' }
    t += 0.05
    return { camera: CAMERA.id, width: 32, height: 16, fps: CAMERA.fps, time: t, format: ask.data.format, bytes: JPEG }
  }
  return p
}
/** a GET whose body is kept as bytes */
const raw = (link, path, token, { onResponse } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(`${link.url}${path}`, { agent: false, headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const chunks = []
      onResponse?.(res, req)
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })

test('the cameras, and one picture from one', () =>
  rig(async ({ host, call, link, token }) => {
    assert.deepEqual((await call('/v1/cameras')).body, { cameras: [] }, 'no editor, no cameras')
    cameraPage(host, 1)
    assert.deepEqual((await call('/v1/cameras')).body, { cameras: [CAMERA] })
    const id = encodeURIComponent(CAMERA.id)
    const one = await raw(link, `/v1/cameras/${id}/frame`, token())
    assert.equal(one.status, 200)
    assert.equal(one.headers['content-type'], 'image/jpeg')
    assert.equal(one.headers['x-oip-time'], '0.05')
    assert.deepEqual([...one.body], [...JPEG])
    assert.equal((await raw(link, `/v1/cameras/${id}/frame?format=png`, token())).headers['content-type'], 'image/png')
    assert.equal((await call(`/v1/cameras/${encodeURIComponent('p2/lens')}/frame`)).status, 404)
    assert.equal((await call(`/v1/cameras/${encodeURIComponent('p2/lens')}/feed`)).status, 404, 'a feed of no such camera')
    for (const q of ['format=gif', 'quality=0', 'quality=2', 'fps=0', 'fps=61']) assert.equal((await call(`/v1/cameras/${id}/feed?${q}`)).status, 400, q)
    assert.equal((await call(`/v1/cameras/${id}/frame`, { method: 'POST' })).status, 405)
    assert.equal((await call(`/v1/cameras/${id}/frame`, { headers: { Authorization: 'Bearer wrong' } })).status, 401)
  }))

test('a camera feed sends pictures at the rate asked, keeps the window awake, and ends with its client', () =>
  rig(async ({ host, link, token }) => {
    const p = cameraPage(host, 1)
    const id = encodeURIComponent(CAMERA.id)
    let res
    let req
    const done = raw(link, `/v1/cameras/${id}/feed?fps=50`, token(), { onResponse: (r, q) => ((res = r), (req = q)) })
    await settle(250)
    assert.match(res.headers['content-type'], /^multipart\/x-mixed-replace; boundary=oipframe$/)
    assert.deepEqual([host.feeds.size, p.awake], [1, [true]])
    req.destroy()
    const got = (await done).body.toString('latin1')
    // the camera's own rate caps what was asked: 20 a second over about a quarter of one
    const parts = got.split('--oipframe\r\n').slice(1)
    assert.ok(parts.length >= 3 && parts.length <= 7, `${parts.length} pictures`)
    assert.match(parts[0], /^Content-Type: image\/jpeg\r\nContent-Length: 4\r\nX-OIP-Time: [\d.]+\r\n\r\n/)
    await settle()
    assert.deepEqual([host.feeds.size, p.awake], [0, [true, false]])
  }))

test('at most so many camera feeds, and turning the link off ends them', () =>
  rig(async ({ host, link, call, token }) => {
    cameraPage(host, 1)
    const id = encodeURIComponent(CAMERA.id)
    const open = Array.from({ length: MAX_FEEDS }, () => raw(link, `/v1/cameras/${id}/feed`, token()))
    await settle(100)
    assert.equal((await call(`/v1/cameras/${id}/feed`)).status, 503)
    await link.close()
    for (const f of await Promise.all(open)) assert.ok(f.body.length > 0)
    assert.equal(host.feeds.size, 0)
  }))
