// The live link: the running program, shown to and where the person allows it changed by another program on this computer (docs/live-link.md).
//
// Main is the transport. The editor says what is running and sends the values it is asked for (src/editor/links/
// liveLink.ts). Nothing here knows what a variable is. Server-sent events over plain HTTP: the stream is one way, so it
// needs no socket protocol of its own and no dependency.
//
// Loopback is not access control: any web page can send a request to 127.0.0.1. So every request carries a token only
// the person can hand out (Settings > Live link), and names this server in its Host header (which defeats DNS
// rebinding). With the token required, a page of any origin may ask, so an editor that is a web page can connect.

const { createHash, randomBytes, timingSafeEqual } = require('node:crypto')
const http = require('node:http')

const DEFAULT_PORT = 5190
const VERSION = 1
/** how many names one stream may watch, and the largest program `all` is for */
const MAX_NAMES = 5000
const MAX_STREAMS = 8
const MAX_BODY = 1024 * 1024
/** a compiled program: a module of up to 16 MB (core/project/projectModule.ts) as base64, and its manifest */
const MAX_MODULE_BODY = 40 * 1024 * 1024
const MAX_MODULE_BASE64 = Math.ceil((16 * 1024 * 1024) / 3) * 4
/** a name longer than this is no variable's */
const MAX_NAME = 1000
/** past this much unsent, a stream's values wait and are merged */
const MAX_UNSENT = 256 * 1024
const ASK_TIMEOUT_MS = 5000
// A step answers when the steps have run: up to 120 s of sim time, which a large scene takes minutes to step through.
const STEP_ANSWER_MS = 10 * 60 * 1000
/** a comment on an idle stream, so a client and anything between can tell it from a dead one */
const KEEPALIVE_MS = 15000
const STOPPED = { running: false, paused: false, speed: 1, time: 0, fault: null }
/** camera feeds open at once, and the fastest one sends */
const MAX_FEEDS = 4
const MAX_FEED_FPS = 60
/** the multipart boundary of a camera feed */
const BOUNDARY = 'oipframe'

const newToken = () => randomBytes(32).toString('base64url')
const digest = (s) => createHash('sha256').update(s).digest()
/** what is kept of a paired client's token: its hash, so the setting file cannot be used to connect */
const tokenHash = (s) => digest(s).toString('hex')
/** a pairing request's body, and the longest name a program may give itself */
const PAIR_BODY = 4096
const MAX_CLIENT_NAME = 60
/** the permissions, in the order they are asked about */
const KINDS = ['write', 'force', 'control', 'load']

/** A small JSON body, or null when it is not one or is too large. */
function readJson(req, limit) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size <= limit) chunks.push(c)
    })
    req.on('end', () => {
      if (size > limit) return resolve(null)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}
/** compared by hash, so neither the length nor the first difference shows in the time it takes */
const sameToken = (a, b) => timingSafeEqual(digest(a), digest(b))

/** JSON has no word for these three, and would send null, which is no value */
const json = (v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v)

/** One open stream: what it watches, what its client was last sent, and what waits for it to keep up. */
class Stream {
  constructor(res, want, who = '') {
    this.res = res
    /** a set of names, or null for all */
    this.want = want
    /** the hash of the token it was opened with, so one client's streams can be ended */
    this.who = who
    this.sent = new Map()
    this.waiting = new Map()
    this.time = 0
    this.scan = 0
    this.saidMissing = new Set()
    this.timer = setInterval(() => this.res.write(': \n\n'), KEEPALIVE_MS)
    this.timer.unref?.()
    res.on('drain', () => this.flush())
  }

  event(name, data) {
    this.res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  hello(h) {
    this.sent.clear()
    this.waiting.clear()
    this.saidMissing.clear()
    this.event('hello', h)
  }

  watches(name) {
    return this.want === null || this.want.has(name)
  }

  /** Take values in, and send the ones this client has not been sent, or keep them until it has caught up. What waits
   *  is each name's newest value, so a send is the values as they stood at the newest scan. */
  take(time, scan, values) {
    this.time = time
    this.scan = scan
    for (const [name, value] of values) {
      if (!this.watches(name)) continue
      // what its client holds already is taken back out of what waits
      if (this.sent.has(name) && Object.is(this.sent.get(name), value)) this.waiting.delete(name)
      else this.waiting.set(name, value)
    }
    this.flush()
  }

  flush() {
    if (this.waiting.size === 0 || this.res.writableEnded || this.res.writableLength > MAX_UNSENT) return
    const values = []
    for (const [name, value] of this.waiting) {
      this.sent.set(name, value)
      values.push([name, json(value)])
    }
    this.event('values', { time: this.time, scan: this.scan, values: Object.fromEntries(values) })
    this.waiting.clear()
  }

  missing(names) {
    const mine = names.filter((n) => this.want?.has(n) && !this.saidMissing.has(n))
    if (mine.length === 0) return
    for (const n of mine) this.saidMissing.add(n)
    this.event('missing', { names: mine })
  }

  end(error) {
    clearInterval(this.timer)
    this.waiting.clear()
    if (error && !this.res.writableEnded) this.event('error', { error })
    this.res.end()
  }
}

/** The windows that have something to show, and the streams that watch the one the person used last. */
class LiveLinkHost {
  constructor(opts = {}) {
    this.info = { app: 'Open Industry Project', version: opts.version ?? '' }
    /** what the client with a token may change: { write, force, control, load }, by the token's hash (tokenHash) */
    this.allowed = opts.allowed ?? (() => ({ write: false, force: false, control: false, load: false }))
    this.askTimeoutMs = opts.askTimeoutMs ?? ASK_TIMEOUT_MS
    /** told when a stream opens or ends, so the app can show who is connected */
    this.onStreams = opts.onStreams ?? (() => {})
    /** id -> { send, keepAwake, program, state } */
    this.windows = new Map()
    this.serving = null
    this.preferred = null
    /** @type {Set<Stream>} */
    this.streams = new Set()
    /** the camera feeds open now: each keeps the window awake as a stream does */
    this.feeds = new Set()
    this.asks = new Map()
    this.nextAsk = 1
    /** the window kept awake, or null */
    this.awake = null
  }

  /** A window's editor is up. `keepAwake(on)`: keep it running while it is covered or minimized. */
  attach(id, { send, keepAwake = () => {} }) {
    this.windows.set(id, { send, keepAwake, program: null, state: { ...STOPPED }, forced: [] })
    if (this.serving === id) this.changed()
    else this.use()
  }

  focus(id) {
    this.preferred = id
    this.use()
  }

  /** A window closed, or its page went. */
  drop(id) {
    const gone = this.windows.get(id)
    if (!gone) return
    this.windows.delete(id)
    // (the page may have reloaded, and its window is still there)
    if (this.awake === id) {
      gone.keepAwake(false)
      this.awake = null
    }
    for (const [n, ask] of this.asks) if (ask.id === id) this.answer(id, n, null)
    if (this.serving === id) {
      this.serving = null
      this.use()
      if (this.serving === null) for (const s of this.streams) s.hello(this.hello(s.who))
    }
  }

  /** Serve the window the person used last, when it has an editor, else keep the one there is, else any. */
  use() {
    const next = this.windows.has(this.preferred) ? this.preferred : this.windows.has(this.serving) ? this.serving : (this.windows.keys().next().value ?? null)
    if (next === this.serving) return
    const was = this.windows.get(this.serving)
    was?.send('livelink:want', null)
    this.serving = next
    this.changed()
  }

  /** What is watched is another program now: every stream starts over. */
  changed() {
    for (const s of this.streams) s.hello(this.hello(s.who))
    this.outgrown()
    this.want()
  }

  get window() {
    return this.windows.get(this.serving) ?? null
  }

  /** What is running, and what the client who may change. */
  hello(who = '') {
    const w = this.window
    return { oip: VERSION, ...this.info, allowed: { ...this.allowed(who) }, program: w?.program ?? null, state: w?.state ?? { ...STOPPED }, forced: w?.program ? [...w.forced] : [] }
  }

  /** `all` was for a small program, and this one is not. */
  outgrown() {
    const n = this.window?.program?.variables ?? 0
    if (n <= MAX_NAMES) return
    for (const s of [...this.streams]) {
      if (s.want !== null) continue
      this.streams.delete(s)
      s.end(`the program has ${n} variables, so a stream of it names the ones it wants`)
    }
  }

  /** Tell the window what its streams watch, and keep it awake while there are any. */
  /** The clients with a stream or a camera feed open, each once: the hashes of their tokens. */
  connected() {
    return [...new Set([...this.streams, ...this.feeds].map((s) => s.who))]
  }

  want() {
    // (every stream that opens or ends comes through here)
    const who = this.connected().sort().join()
    if (who !== this.whoSaid) {
      this.whoSaid = who
      this.onStreams()
    }
    const w = this.window
    const on = this.streams.size > 0
    const awake = on || this.feeds.size > 0
    if (this.awake !== null && (!awake || this.awake !== this.serving)) {
      this.windows.get(this.awake)?.keepAwake(false)
      this.awake = null
    }
    if (!w) return
    if (awake && this.awake === null) {
      w.keepAwake(true)
      this.awake = this.serving
    }
    const streams = [...this.streams]
    w.send('livelink:want', on ? { all: streams.some((s) => s.want === null), names: [...new Set(streams.flatMap((s) => [...(s.want ?? [])]))] } : null)
  }

  // --- what the editor says ---

  program(id, program) {
    const w = this.windows.get(id)
    if (!w) return
    w.program = program
    // the editor tells this program's forces next
    w.forced = []
    if (id === this.serving) this.changed()
  }

  /** The names held at a value in the window's program, every one, whoever forced it. */
  forced(id, names) {
    const w = this.windows.get(id)
    if (!w) return
    w.forced = names
    if (id === this.serving && w.program) for (const s of this.streams) s.event('forced', { names })
  }

  state(id, state) {
    const w = this.windows.get(id)
    if (!w) return
    const was = w.state
    w.state = state
    const told = ['running', 'paused', 'speed', 'fault'].some((k) => was[k] !== state[k])
    if (told && id === this.serving) for (const s of this.streams) s.event('state', state)
  }

  values(id, { time, scan = 0, values, missing }) {
    const w = this.windows.get(id)
    if (!w) return
    w.state = { ...w.state, time }
    if (id !== this.serving) return
    for (const s of this.streams) {
      s.take(time, scan, values)
      if (missing?.length) s.missing(missing)
    }
  }

  answer(id, n, answer) {
    const ask = this.asks.get(n)
    if (!ask || ask.id !== id) return
    this.asks.delete(n)
    clearTimeout(ask.timer)
    ask.resolve(answer)
  }

  /** Ask the window something it answers later; null when it does not. */
  ask(what, data, ms = this.askTimeoutMs) {
    const w = this.window
    if (!w) return Promise.resolve(null)
    const n = this.nextAsk++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.asks.delete(n)
        resolve(null)
      }, ms)
      this.asks.set(n, { id: this.serving, resolve, timer })
      w.send('livelink:ask', data === undefined ? { n, what } : { n, what, data })
    })
  }

  /** A picture from `camera` as a Buffer, `{ error }` when the editor has no such camera, or null when it did not answer. */
  async askFrame(camera, opts) {
    const f = await this.ask('frame', { camera, format: opts.format, quality: opts.quality })
    if (f && typeof f.error === 'string') return { error: f.error }
    if (!isFrame(f)) return null
    return { ...f, bytes: Buffer.from(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength) }
  }

  // --- what a client asks ---

  open(res, want, who = '') {
    const s = new Stream(res, want, who)
    this.streams.add(s)
    res.on('close', () => {
      clearInterval(s.timer)
      if (this.streams.delete(s)) this.want()
    })
    s.hello(this.hello(who))
    // the editor sends every wanted value when it hears what is wanted, and a stream passes on what it has not sent
    this.want()
  }

  /** A camera feed: a picture of `camera` each `1 / fps` seconds while `res` is open (docs/live-link.md, "Cameras"). */
  feed(res, camera, opts, who = '') {
    const feed = {
      who,
      timer: null,
      end: () => {
        clearTimeout(feed.timer)
        if (this.feeds.delete(feed)) this.want()
        if (!res.writableEnded) res.end()
      },
    }
    this.feeds.add(feed)
    this.want()
    res.on('close', feed.end)
    let period = 0
    const next = async () => {
      // a client still taking the last picture is not drawn one it would never get: look again a period later
      if (res.headersSent && res.writableLength > 0) {
        feed.timer = setTimeout(next, period)
        return
      }
      const started = Date.now()
      const f = await this.askFrame(camera, opts)
      if (!this.feeds.has(feed)) return
      if (!f || f.error) {
        // before the first picture the client still hears why, as a frame request does
        if (!res.headersSent) send(res, f ? 404 : 503, { error: f ? f.error : 'the editor did not answer' })
        else res.write(`--${BOUNDARY}--\r\n`)
        return feed.end()
      }
      if (!res.headersSent) res.writeHead(200, { ...BASE, 'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}` })
      const bytes = f.bytes
      res.write(`--${BOUNDARY}\r\nContent-Type: image/${f.format}\r\nContent-Length: ${bytes.length}\r\nX-OIP-Time: ${f.time}\r\n\r\n`)
      res.write(bytes)
      res.write('\r\n')
      period = 1000 / Math.min(opts.fps ?? f.fps, f.fps, MAX_FEED_FPS)
      feed.timer = setTimeout(next, Math.max(0, period - (Date.now() - started)))
    }
    next()
  }

  endAll(error) {
    for (const s of [...this.streams]) {
      this.streams.delete(s)
      s.end(error)
    }
    for (const f of [...this.feeds]) f.end()
    this.want()
  }

  /** End the streams opened with one token (its hash, tokenHash): a client removed, or a token replaced. */
  endWho(who, error) {
    for (const s of [...this.streams]) {
      if (s.who !== who) continue
      this.streams.delete(s)
      s.end(error)
    }
    for (const f of [...this.feeds]) if (f.who === who) f.end()
    this.want()
  }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  // a page on the internet asks before it may reach a server on this computer, and the token is what decides
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
}
/** the headers every answer carries */
const BASE = { ...CORS, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...BASE, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

/** What a stream's body asks to watch: a set of names, null for all, or why it cannot be read. */
function wanted(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 'the body is {"names": [...]} or {"all": true}' }
  if (body.all === true && body.names === undefined) return { want: null }
  if (!Array.isArray(body.names) || body.all !== undefined) return { error: 'the body is {"names": [...]} or {"all": true}' }
  if (body.names.length === 0) return { error: 'no names were asked for' }
  if (body.names.length > MAX_NAMES) return { error: `at most ${MAX_NAMES} names` }
  if (body.names.some((n) => typeof n !== 'string' || n === '' || n.length > MAX_NAME)) return { error: 'a name is not one' }
  return { want: new Set(body.names) }
}

const ACTIONS = new Set(['run', 'pause', 'resume', 'stop', 'reload', 'speed', 'step'])
const STEP_BY = ['steps', 'seconds', 'until']
/** what is wrong with a control's body, or null: `speed` says how fast, which the editor holds to its own speeds; a
 *  `step` says how far with at most one of `steps`, `seconds` and `until`, which the editor checks the values of */
const badControl = (b) =>
  !ACTIONS.has(b.action)
    ? `the body is {"action": one of ${[...ACTIONS].join(', ')}}`
    : b.action === 'speed' && !(typeof b.speed === 'number' && Number.isFinite(b.speed))
      ? 'the body is {"action": "speed", "speed": how many times real time}'
      : b.action === 'step' && (STEP_BY.filter((k) => b[k] !== undefined).length > 1 || STEP_BY.some((k) => b[k] !== undefined && !(typeof b[k] === 'number' && Number.isFinite(b[k]))))
        ? 'the body is {"action": "step"}, with one of "steps", "seconds" or "until" as a number if you like'
        : null
const isName = (n) => typeof n === 'string' && n !== '' && n.length > 0 && n.length <= MAX_NAME
const isProgram = (b) => typeof b.program === 'string' && b.program !== ''
/**
 * The requests that change something: the permission each needs, and what is wrong with a body, or null. `any`: it is
 * not of the program a client saw, so it names none. `limit`: the largest body, when it is not MAX_BODY.
 */
const CHANGES = {
  '/v1/write': { needs: 'write', ask: 'write', bad: (b) => badValues(b) },
  '/v1/force': { needs: 'force', ask: 'force', bad: (b) => badValues(b) },
  '/v1/release': { needs: 'force', ask: 'release', bad: (b) => (isProgram(b) && (b.all === true ? b.names === undefined : b.all === undefined && Array.isArray(b.names) && b.names.length > 0 && b.names.length <= MAX_NAMES && b.names.every(isName)) ? null : 'the body is {"program": id, "names": [...]} or {"program": id, "all": true}') },
  '/v1/control': { needs: 'control', ask: 'control', any: true, bad: badControl },
  '/v1/program': { needs: 'load', ask: 'program', any: true, limit: MAX_MODULE_BODY, bad: (b) => badModule(b) },
}
function badModule(b) {
  const shape = 'the body is {"wasm": base64, "manifest": {...}}, with a "name" if you like'
  if (typeof b.wasm !== 'string' || b.wasm === '' || typeof b.manifest !== 'object' || b.manifest === null || Array.isArray(b.manifest)) return shape
  if (b.name !== undefined && (typeof b.name !== 'string' || b.name === '' || b.name.length > 200)) return 'a name is 1 to 200 characters'
  if (b.wasm.length > MAX_MODULE_BASE64) return 'the module is larger than 16 MB'
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b.wasm)) return 'wasm is not base64'
  return null
}
// what a text tag carries at most (sim/plcThreadWire.ts TAG_TEXT_MAX)
const MAX_TEXT = 1024
function badValues(b) {
  const v = b.values
  const ok = isProgram(b) && typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length > 0 && Object.keys(v).length <= MAX_NAMES
  if (!ok) return 'the body is {"program": id, "values": {name: value}}'
  if (!Object.entries(v).every(([n, x]) => isName(n) && (typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x)) || (typeof x === 'string' && x.length <= MAX_TEXT)))) return `a value is true, false, a number, or a text of at most ${MAX_TEXT} characters`
  return null
}

/** A frame as the editor answers it (src/editor/links/liveCameras.ts LiveFrame). */
const isFrame = (f) => !!f && f.bytes instanceof Uint8Array && (f.format === 'jpeg' || f.format === 'png') && Number.isFinite(f.fps) && f.fps > 0

/** A camera request's options from its query: `format`, `quality` (0 to 1) and, for a feed, `fps`. Or why not. */
function frameOptions(query) {
  const q = new URLSearchParams(query)
  const format = q.get('format') ?? 'jpeg'
  if (format !== 'jpeg' && format !== 'png') return { error: 'format is jpeg or png' }
  const quality = q.has('quality') ? Number(q.get('quality')) : 0.85
  if (!(quality > 0 && quality <= 1)) return { error: 'quality is a number above 0, at most 1' }
  const fps = q.has('fps') ? Number(q.get('fps')) : undefined
  if (fps !== undefined && !(fps > 0 && fps <= MAX_FEED_FPS)) return { error: `fps is a number above 0, at most ${MAX_FEED_FPS}` }
  return { format, quality, fps }
}

/**
 * Serve `host` on loopback. `token`: a function, so a new one counts at once. `ask(what)`: a change that is not
 * allowed asks the person, and the request waits for the answer; it resolves true when they allow it.
 */
function startLiveLink(host, { port = DEFAULT_PORT, token, accepts = (t) => sameToken(t, token()), ask = () => Promise.resolve(false), pair = null }) {
  const server = http.createServer(async (req, res) => {
    const at = server.address()?.port ?? port
    if (req.headers.host !== `127.0.0.1:${at}` && req.headers.host !== `localhost:${at}`) return send(res, 403, { error: 'this server is at 127.0.0.1' })
    // a browser's question before the request, which carries no token
    if (req.method === 'OPTIONS') return send(res, 204)
    const path = (req.url ?? '').split('?')[0]
    const only = (method) => (req.method === method ? true : (send(res, 405, { error: `${path} is asked with ${method}` }, { Allow: method }), false))
    // the one request without a token: it asks the person for one
    if (path === '/v1/pair' && pair) {
      if (!only('POST')) return
      const body = await readJson(req, PAIR_BODY)
      if (res.destroyed) return
      const name = typeof body?.name === 'string' ? body.name.trim() : ''
      if (name === '' || name.length > MAX_CLIENT_NAME || /[\p{Cc}]/u.test(name)) return send(res, 400, { error: `the body is {"name": what the program is called, 1 to ${MAX_CLIENT_NAME} characters}` })
      // what it will change, asked for in the same question (each a permission: write, force, control, load)
      const wants = body.wants ?? []
      if (!Array.isArray(wants) || wants.some((w) => !KINDS.includes(w)) || new Set(wants).size !== wants.length) return send(res, 400, { error: `"wants" is a list of ${KINDS.join(', ')}` })
      // what a browser says the page is, which the page cannot set; a program that is not a page sends none
      const origin = typeof req.headers.origin === 'string' && /^[a-z][a-z0-9+.-]*:\/\/[^\s/]{1,253}$/i.test(req.headers.origin) ? req.headers.origin : null
      const given = await pair({ name, origin, wants: KINDS.filter((k) => wants.includes(k)) })
      if (res.destroyed) return
      return given ? send(res, 200, { token: given }) : send(res, 403, { error: 'the person did not allow it' })
    }
    const given = /^Bearer ([\x21-\x7e]{1,200})$/.exec(req.headers.authorization ?? '')
    if (!given || !accepts(given[1])) return send(res, 401, { error: 'the token is missing or is not this one: Settings > Live link has it' }, { 'WWW-Authenticate': 'Bearer' })
    const who = tokenHash(given[1])
    if (path === '/v1/hello') return void (only('GET') && send(res, 200, host.hello(who)))
    if (path === '/v1/variables') {
      if (!only('GET')) return
      const program = host.window?.program
      if (!program) return send(res, 200, { program: null, variables: [] })
      host.ask('variables').then((variables) => (Array.isArray(variables) && host.window?.program?.id === program.id ? send(res, 200, { program: program.id, variables }) : send(res, 503, { error: 'the editor did not answer' })))
      return
    }
    if (path === '/v1/cameras') {
      if (!only('GET')) return
      if (!host.window) return send(res, 200, { cameras: [] })
      host.ask('cameras').then((cameras) => (res.destroyed ? undefined : Array.isArray(cameras) ? send(res, 200, { cameras }) : send(res, 503, { error: 'the editor did not answer' })))
      return
    }
    const cam = /^\/v1\/cameras\/([^/]+)\/(frame|feed)$/.exec(path)
    if (cam) {
      if (!only('GET')) return
      let camera
      try {
        camera = decodeURIComponent(cam[1])
      } catch {
        return send(res, 400, { error: 'the camera id is not one' })
      }
      const opts = frameOptions((req.url ?? '').split('?')[1] ?? '')
      if (opts.error) return send(res, 400, { error: opts.error })
      if (cam[2] === 'feed') {
        if (host.feeds.size >= MAX_FEEDS) return send(res, 503, { error: `at most ${MAX_FEEDS} camera feeds are open at once` })
        req.socket.setNoDelay(true)
        return host.feed(res, camera, opts, who)
      }
      host.askFrame(camera, opts).then((f) => {
        if (res.destroyed) return
        if (!f) return send(res, 503, { error: 'the editor did not answer' })
        if (f.error) return send(res, 404, { error: f.error })
        res.writeHead(200, { ...BASE, 'Content-Type': `image/${f.format}`, 'Content-Length': f.bytes.length, 'X-OIP-Time': String(f.time), 'Access-Control-Expose-Headers': 'X-OIP-Time' })
        res.end(f.bytes)
      })
      return
    }
    const change = Object.hasOwn(CHANGES, path) ? CHANGES[path] : null
    if (path !== '/v1/stream' && !change) return send(res, 404, { error: `not found: /v1/hello, /v1/variables, /v1/stream, /v1/cameras and ${Object.keys(CHANGES).join(', ')} are` })
    if (!only('POST')) return
    // (the body waits, unread, while the person is asked)
    if (change && !host.allowed(who)[change.needs] && !(await ask(change.needs, who))) return void (!res.destroyed && send(res, 403, { error: `${path} needs a permission it does not have: Settings > Live link has it` }))
    if (res.destroyed) return
    const chunks = []
    const limit = change?.limit ?? MAX_BODY
    let size = 0
    let over = false
    req.on('data', (c) => {
      size += c.length
      if (size > limit && !over) {
        over = true
        send(res, 413, { error: 'the body is too large' }, { Connection: 'close' })
      } else if (!over) chunks.push(c)
    })
    req.on('end', () => {
      if (over || res.destroyed) return
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return send(res, 400, { error: 'the body is not JSON' })
      }
      if (change) {
        const why = typeof body !== 'object' || body === null || Array.isArray(body) ? 'the body is an object' : change.bad(body)
        if (why) return send(res, 400, { error: why })
        // (asked again: the body took time to come)
        if (!host.allowed(who)[change.needs]) return send(res, 403, { error: `${path} needs a permission it does not have: Settings > Live link has it` })
        if (!accepts(given[1])) return send(res, 401, { error: 'the token was replaced' })
        if (!change.any && host.window?.program?.id !== body.program) return send(res, 409, { error: 'another program is running, or none' })
        return void host.ask(change.ask, body, body.action === 'step' ? Math.max(STEP_ANSWER_MS, host.askTimeoutMs) : undefined).then((a) => {
          if (res.destroyed) return
          if (!a) return send(res, 503, { error: 'the editor did not answer' })
          send(res, a.error ? 409 : 200, a)
        })
      }
      const w = wanted(body)
      if (w.error) return send(res, 400, { error: w.error })
      const n = host.window?.program?.variables ?? 0
      if (w.want === null && n > MAX_NAMES) return send(res, 400, { error: `the program has ${n} variables, so a stream of it names the ones it wants` })
      if (host.streams.size >= MAX_STREAMS) return send(res, 503, { error: `at most ${MAX_STREAMS} streams are open at once` })
      res.writeHead(200, { ...BASE, 'Content-Type': 'text/event-stream' })
      req.socket.setNoDelay(true)
      host.open(res, w.want, who)
    })
  })
  return new Promise((resolve) => {
    server.once('error', (e) => resolve({ error: e.code === 'EADDRINUSE' ? `port ${port} is in use` : String(e.message ?? e) }))
    server.listen(port, '127.0.0.1', () => {
      const bound = server.address().port
      resolve({
        port: bound,
        url: `http://127.0.0.1:${bound}`,
        close: () => {
          host.endAll('the live link was turned off')
          server.closeAllConnections?.()
          return new Promise((r) => server.close(() => r()))
        },
      })
    })
  })
}

const plain = (v) => typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string'

/** Wire the editor's half (preload.cjs `window.oipLiveLink`) to `host`. */
function registerLiveLink(ipcMain, host) {
  const known = new Set()
  ipcMain.on('livelink:attach', (event) => {
    const wc = event.sender
    const { id } = wc
    host.attach(id, {
      send: (channel, msg) => !wc.isDestroyed() && wc.send(channel, msg),
      // Electron then keeps the page visible to itself while its window is covered or minimized, and its timers on
      // time: the editor stops the simulation of a page that is hidden
      keepAwake: (on) => !wc.isDestroyed() && wc.setBackgroundThrottling(!on),
    })
    if (known.has(id)) return
    known.add(id)
    wc.on('did-navigate', () => host.drop(id))
    wc.once('destroyed', () => {
      known.delete(id)
      host.drop(id)
    })
  })
  ipcMain.on('livelink:detach', (event) => host.drop(event.sender.id))
  ipcMain.on('livelink:program', (event, program) => host.program(event.sender.id, program ?? null))
  ipcMain.on('livelink:state', (event, state) => state && typeof state === 'object' && host.state(event.sender.id, state))
  ipcMain.on('livelink:values', (event, m) => {
    if (!m || !Array.isArray(m.values)) return
    host.values(event.sender.id, {
      time: Number(m.time) || 0,
      scan: Number(m.scan) || 0,
      values: m.values.filter((e) => Array.isArray(e) && typeof e[0] === 'string' && plain(e[1])),
      missing: Array.isArray(m.missing) ? m.missing.filter((n) => typeof n === 'string') : [],
    })
  })
  ipcMain.on('livelink:forced', (event, names) => Array.isArray(names) && host.forced(event.sender.id, names.filter((n) => typeof n === 'string')))
  ipcMain.on('livelink:answer', (event, m) => host.answer(event.sender.id, m?.n, m?.answer))
}

module.exports = { DEFAULT_PORT, LiveLinkHost, MAX_FEEDS, MAX_NAMES, MAX_STREAMS, newToken, registerLiveLink, startLiveLink, tokenHash }
