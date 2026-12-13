/// <reference lib="webworker" />

// First: part behaviors step in this worker, so it locks down before anything else runs (core/lockdownBoot.ts)
import '../core/lockdownBoot'
import { subscribePartDiagnostics } from '../core/parts/partDiagnostics'
import { clearPackages, listPackages } from '../core/parts/partRegistry'
import { NO_SANDBOX, partSandboxActive } from '../core/parts/partSandbox'
import { setPartCallBeacon } from '../core/parts/partScript'
import { DEFAULT_SIM_HZ } from '../core/types'
import type { SceneJSON } from '../core/types'
import { StError } from '../plc'
import { catchUpSteps } from './catchUp'
import { joltThreadsMode, joltThreadsWanted } from './joltThreads'
import { WATCH_HZ } from './plcHost'
import { PlcGroup, samePrograms, type PlcRun } from './plcGroup'
import type { PlcFrameSent, PlcFrameWire } from './plcHost'
import { PlcThread, PlcThreadFault, plcThreadWanted, startPlcThread, type PlcThreadWorker } from './plcThread'
import type { WatchPlan } from '../plc/types'
import type { MainToWorker, WorkerToMain } from './protocol'
import { FrameWireEncoder, RecordEncoder } from './frameWire'
import { applyScenePatch } from './scenePatch'
import { SimWorld } from './world'
import type { JoltModule } from './world'

// the page's loop-tick counter ('beacon'); null where memory cannot be shared, and a paused loop sends 'alive' instead
let progress: Int32Array | null = null
// how often a paused loop without the counter sends 'alive': well inside the page watchdog's SIM_HANG_MS
const ALIVE_MS = 1000

let joltPromise: Promise<JoltModule> | null = null
let world: SimWorld | null = null
// the attached ST program, scanning in lockstep with the step loop (null = none). Owned by the
// world lifecycle: 'start'/'stop' clear it, and the attach ('runProgram') always follows 'start'.
// On this thread (PlcGroup), or on a worker of its own where the page can share memory with one (PlcThread).
let plc: PlcGroup | PlcThread | null = null
/** the runs `plc` was built from, and whether it came from the run before (StepStats.plcKept) */
let plcRuns: readonly PlcRun[] | null = null
let plcKept = false
// The controller of the last run, kept when that run ended without a fault. A run of the same programs restarts it
// (PlcGroup.restart): the programs are not compiled again, and they scan on the code the last run left optimised,
// where a new controller's first seconds are several times slower. One is kept, and any other run ends it.
let parked: { runs: readonly PlcRun[]; plc: PlcGroup | PlcThread } | null = null
function endParked(): void {
  if (parked?.plc instanceof PlcThread) parked.plc.stop()
  parked = null
}
/** Detach the program. `keep`: its run ended as asked, so its controller is kept for the next run. Otherwise a
 *  controller on its own worker is ended with it. */
function dropPlc(keep = false): void {
  // (a module still in a scan may never leave it, so it is not kept)
  const settled = !(plc instanceof PlcThread && plcRuns?.some((r) => r.module)) || (keep && plc.settle())
  if (plc && keep && plcRuns && settled) {
    endParked()
    parked = { runs: plcRuns, plc }
  } else if (plc instanceof PlcThread) plc.stop()
  plc = null
  plcRuns = null
  plcKept = false
}
/** The kept controller restarted for `runs`, or null (it is then ended): none kept, other programs, or one that
 *  cannot restart. */
function takeParked(runs: readonly PlcRun[]): PlcGroup | PlcThread | null {
  const kept = parked
  if (!kept) return null
  parked = null
  let ok = false
  try {
    ok = samePrograms(kept.runs, runs) && kept.plc.restart(runs)
  } catch {
    // a controller that fails to restart is not used: the programs are compiled as on a first run
  }
  if (ok) return kept.plc
  if (kept.plc instanceof PlcThread) kept.plc.stop()
  return null
}
let intervalId: ReturnType<typeof setInterval> | null = null
let paused = false
// sim-clock multiplier (a time-scale factor): the loop accrues scaled time so the
// world runs more/fewer fixed steps (at its own rate) per real second. Persists across start/stop;
// the controller re-pushes the authoritative value on each start.
let timeScale = 1
let queue: Promise<void> = Promise.resolve()
// cumulative physics step-cost counters for the current run (reset on each 'start'), shipped
// with every frame so perf probes can window-diff them (e2e/threaded-jolt-bench.mjs)
let stepMsTotal = 0
let stepMsMax = 0
let stepsDone = 0
// world.frame() cost (the per-body WASM-getter walk), timed separately from stepping
let frameMsTotal = 0
let framesDone = 0
// interleaved PLC scan cost (plc.interleave): the third consumer of this thread's step budget,
// kept out of stepMsTotal so the bench's step numbers stay Jolt-only
let plcMsTotal = 0

// Messages that change what a frame shows without a step: a teleported body, cargo added or removed by a
// live edit, a promotion adopting a body. While paused, the loop publishes their result unstepped.
const HELD_EDITS = new Set<MainToWorker['type']>(['update', 'updatePatch', 'adopt', 'moveBody', 'setGrabbedPose'])
// the scene the main thread last sent whole or patched - what an 'updatePatch' applies over
let liveScene: SceneJSON | null = null
// a held edit landed while paused and no frame has shown it yet
let heldDirty = false
// Step requests not yet done, oldest first. The paused loop runs them on its next tick, so a step queued behind an
// edit sees it. `left` counts down a request by steps; `until` ends one at a sim time instead.
interface StepRequest {
  left: number
  until?: number
  seq?: number
  done: number
}
let stepQueue: StepRequest[] = []
// how long one paused tick may spend stepping before it posts a frame and yields: a long request (seconds of sim
// time) then still feeds the view and the hang watchdog (sim/client.ts) while it runs
const STEP_TICK_BUDGET_MS = 40

self.onmessage = (e: MessageEvent<MainToWorker>) => {
  if (e.data.type === 'beacon') {
    // at once, not queued: it must be in place before any part code runs. A script is named by the package whose
    // behavior it is, looked up when the script is instantiated (once per placed part, never per step).
    progress = new Int32Array(e.data.progress)
    setPartCallBeacon(e.data.buffer, (source) => {
      const pkg = listPackages().find((p) => p.behavior === source)
      return pkg ? `${pkg.name} (${pkg.id})` : ''
    })
    return
  }
  queue = queue.then(async () => {
    await handle(e.data)
    if (paused && HELD_EDITS.has(e.data.type)) heldDirty = true
  })
}

// Custom-part runtime diagnostics (a throwing step(), an unknown commanded joint, …) are raised in this
// worker's core/parts/partDiagnostics instance; mirror every event to the main thread so the editor's instance
// (the one the Inspector/console read) stays in sync. Already deduped + rate-limited at the source.
subscribePartDiagnostics((event) => post({ type: 'partDiagnostics', event }))

function post(msg: WorkerToMain, transfer: Transferable[] = []): void {
  self.postMessage(msg, transfer)
}

/** a PLC compile/runtime fault as a protocol message, with the ST source position when known */
// the variable table rides a frame WATCH_HZ times a second, not on every one (PlcHost.snapshot says why); a
// program just attached sends it at once, so nothing waits a tenth of a second for its first values
let watchSentAt = -Infinity
let watchSentFor: PlcGroup | PlcThread | null = null
// counts the programs whose table was sent. A program's keys never change, so the number names a key set.
let watchKeys = 0
// where the attached program's watch values are in its memory, when its memory is one buffer (PlcGroup.watchPlan)
let watchPlan: WatchPlan | null = null
/** The frame's PLC state. A copy of the program's memory it carries goes into `transfer`, to be handed over, not cloned. */
// The program's inputs and outputs are a value per tag, on every frame: 73 KB on an 800-part line, where a frame
// changes a few of them. They cross as far as they changed (frameWire.ts RecordEncoder), from whole for each program
// attached.
const plcIo = { inputs: new RecordEncoder(), outputs: new RecordEncoder() }
let plcIoSentFor: PlcGroup | PlcThread | null = null
function plcIoSent(host: PlcGroup | PlcThread, shot: PlcFrameWire): PlcFrameSent {
  if (plcIoSentFor !== host) {
    plcIoSentFor = host
    plcIo.inputs.reset()
    plcIo.outputs.reset()
  }
  const { inputs, outputs, ...rest } = shot
  const out: PlcFrameSent = rest
  for (const [field, record] of [['inputs', inputs], ['outputs', outputs]] as const) {
    const sent = plcIo[field].encode(record)
    if (sent === 'kept') (out.ioKept ??= []).push(field)
    else if (sent !== 'none' && 'patch' in sent) (out.ioPatches ??= {})[field] = sent.patch
    else if (sent !== 'none') out[field] = sent.whole
  }
  return out
}

function plcFrame(host: PlcGroup | PlcThread, force: boolean, transfer: Transferable[]): PlcFrameSent {
  return plcIoSent(host, plcFrameWhole(host, force, transfer))
}

function plcFrameWhole(host: PlcGroup | PlcThread, force: boolean, transfer: Transferable[]): PlcFrameWire {
  const now = performance.now()
  if (!force && watchSentFor === host && now - watchSentAt < 1000 / WATCH_HZ) return host.snapshot({ watch: false })
  const first = watchSentFor !== host
  if (first) {
    watchKeys++
    watchPlan = host.watchPlan()
  }
  watchSentAt = now
  watchSentFor = host
  if (watchPlan) {
    // the bytes, and the layout with the first of them: the main thread reads a value where it is (core/watchTable.ts)
    // (a controller on its own worker hands over a copy taken between two scans)
    const watchBytes = host instanceof PlcThread ? host.watchBytes() : watchPlan.memory.slice(0)
    transfer.push(watchBytes)
    return { ...host.snapshot({ watch: false }), watchBytes, watchKeys, ...(first ? { watchLayout: watchPlan.layout } : {}) }
  }
  return { ...host.snapshot(), watchKeys }
}

function plcFaultMsg(err: unknown): WorkerToMain {
  // (a fault from the controller's own worker arrives as its message and place)
  if (err instanceof PlcThreadFault) return { type: 'plcFault', ...err.fault }
  return err instanceof StError
    ? { type: 'plcFault', message: err.message, line: err.pos.line, col: err.pos.col, offset: err.pos.offset }
    : { type: 'plcFault', message: String(err instanceof Error ? err.message : err) }
}

// Which Jolt build to load. '/wasm-multithread' = SIMD + pthreads, Jolt's job system fanned out over real
// threads: on a line of 4,100 moving boxes it cut the physics step from 44 ms to 10.5 ms. It is loaded on a
// machine with enough cores (joltThreads.ts). pthreads need SharedArrayBuffer, which only exists in a cross-origin
// isolated context (COOP/COEP), so a non-isolated context loads the single-thread build rather than failing init.
// '/wasm' = the single-thread SIMD build with a separate .wasm file (vs the bare 'jolt-physics' = 'wasm-compat',
// which is SIMD-off and base64-embedded; SIMD ships in every target browser, Safari since 16.4).
// ?joltthreads asks for the threaded build whatever the core count, ?joltthreads=0 for the single-thread one
// (passed as the Worker's `name` by SimClient; a worker's own location.search is the script URL, not the page).
// name tokens (set by SimClient): 'jolt[-threads|-nothreads][-raw][-perfparts]'
const threadsMode = joltThreadsMode(self.name)
// ?joltraw - bench-only raw-solver mode: SimWorld skips the contact listener
// and disables sleeping, so an A/B of identical scenes measures pure solver scaling.
const benchRaw = self.name.includes('-raw')
const threaded = joltThreadsWanted(threadsMode, navigator.hardwareConcurrency ?? 0, globalThis.crossOriginIsolated === true)
// ?perfparts - opt into the O(parts) profiling timers (per-part script/rig cost + the beams/zones
// sub-phases). Off by default: a worker performance.now() is ~350 ns and these fire per part per step,
// so with them on ~1.4 us of every part's reported script cost is the measurement itself.
const perfParts = self.name.includes('-perfparts')
// ?plcthread - put the controller on a worker of its own whatever the program's size, or (?plcthread=0) never
// (plcThread.ts plcThreadWanted). Without it the controller goes there wherever it can.
// ?plcengine=walker - compile every program on the walker (sim/client.ts), and on this worker: the controller's own
// worker compiles for itself, on the typed engine. The walker is loaded only when asked for, so no other run
// carries it, and a program waits for it before it is compiled (runProgram).
const walkerEngine = self.name.includes('-walker')
const walkerReady: Promise<void> | null = walkerEngine ? import('../plc/walker').then((m) => void m.setScanEngine('walker')) : null
const plcThreadMode = walkerEngine || self.name.includes('-noplcthread') ? 'off' : self.name.includes('-plcthread') ? 'on' : 'auto'
const spawnPlcThread = (): PlcThreadWorker => new Worker(new URL('./plcThread.worker.ts', import.meta.url), { type: 'module', name: 'plc' }) as unknown as PlcThreadWorker

function getJolt(): Promise<JoltModule> {
  if (!joltPromise) {
    joltPromise = (async () => {
      if (threadsMode === 'on' && !threaded)
        console.warn('[sim] ?joltthreads requested but this context is not cross-origin isolated (missing COOP/COEP headers?) - using the single-thread Jolt build')
      const initJolt = threaded
        ? (await import('jolt-physics/wasm-multithread')).default
        : (await import('jolt-physics/wasm')).default
      // the multithread entry ships its own (structurally identical) declaration of the API
      const jolt = (await initJolt()) as unknown as JoltModule
      post({
        type: 'ready',
        joltVariant: threaded ? 'wasm-multithread' : 'wasm',
        crossOriginIsolated: globalThis.crossOriginIsolated === true,
        hardwareConcurrency: navigator.hardwareConcurrency ?? 0,
        conveyorListener: benchRaw ? 'none' : 'native',
      })
      return jolt
    })()
    // a failed init must not poison every later start
    joltPromise.catch(() => {
      joltPromise = null
    })
  }
  return joltPromise
}

async function handle(msg: MainToWorker): Promise<void> {
  try {
    const jolt = await getJolt()
    if (msg.type === 'warmup') {
      // getJolt() above compiled the Jolt WASM; nothing else to do - the next
      // Play skips the cold start
    } else if (msg.type === 'start') {
      stopLoop()
      world?.dispose()
      world = null // a throw from the constructor below leaves no reference to the world just disposed
      paused = false
      dropPlc(true) // fresh world, fresh program: the controller's attach message follows its 'start'
      stepMsTotal = stepMsMax = stepsDone = frameMsTotal = framesDone = plcMsTotal = 0
      resetFrameWire()
      stepQueue = [] // the client drops its waiters on start and stop: nothing to answer
      // This worker outlives its runs. A run knows only the packages its scene hands it (SimWorld registers them), so
      // a part whose package the scene lacks fails the same way on every run, not just when no earlier run had it.
      clearPackages()
      if (msg.sandboxed && !partSandboxActive()) throw new Error(NO_SANDBOX)
      world = new SimWorld(jolt, msg.scene, { benchRaw, perfParts, hz: msg.hz })
      liveScene = msg.scene
      // ...but don't step it yet when the caller says it has more to send. Ownership ('setDrivenTags') and
      // the program ('runProgram') are separate messages, and a behavior that ticks before they arrive reads
      // an unfurnished world (see 'beginStepping' in protocol.ts for what goes wrong).
      if (!msg.deferStepping) startLoop()
    } else if (msg.type === 'beginStepping') {
      // idempotent, and a no-op once the world is gone: a stop between 'start' and here must take precedence
      if (world && intervalId === null) startLoop()
    } else if (msg.type === 'update') {
      // live edit: reconcile the running world in place, keeping spawned boxes
      world?.updateScene(msg.scene, msg.syncPackages)
      liveScene = msg.scene
    } else if (msg.type === 'updatePatch') {
      if (liveScene) {
        liveScene = applyScenePatch(liveScene, msg)
        world?.updateScene(liveScene)
      }
    } else if (msg.type === 'adopt') {
      world?.adopt(msg.bodyId, msg.partId)
    } else if (msg.type === 'moveBody') {
      world?.moveBody(msg.partId, msg.position, msg.rotation)
    } else if (msg.type === 'freezeBody') {
      world?.freezeBody(msg.partId, msg.frozen)
    } else if (msg.type === 'holdBody') {
      world?.holdBody(msg.partId, msg.held)
    } else if (msg.type === 'setHoldTarget') {
      world?.setHoldTarget(msg.partId, msg.position, msg.rotationY)
    } else if (msg.type === 'setPilotBody') {
      world?.setPilotBody(msg.position)
    } else if (msg.type === 'grabBody') {
      world?.grabBody(msg.bodyId)
    } else if (msg.type === 'setGrabbedPose') {
      world?.setGrabbedPose(msg.bodyId, msg.position, msg.quat)
    } else if (msg.type === 'releaseBody') {
      world?.releaseBody(msg.bodyId)
    } else if (msg.type === 'setPaused') {
      // hold the world but stop stepping; the loop keeps running so resume is instant
      paused = msg.paused
      // a resume ends the steps still queued. Pausing again while paused (the page hiding) keeps them.
      if (!paused) endSteps(stepQueue.splice(0), true)
    } else if (msg.type === 'step') {
      const req: StepRequest = { left: msg.steps ?? 1, done: 0, ...(msg.until !== undefined ? { until: msg.until } : {}), ...(msg.seq !== undefined ? { seq: msg.seq } : {}) }
      if (paused && world) stepQueue.push(req)
      else endSteps([req], true)
    } else if (msg.type === 'inspectCargo') {
      if (world) {
        const { ids, velocities } = world.cargoVelocities()
        const touching = [...world.cargoContacts()]
        post({ type: 'cargoDetail', seq: msg.seq, simTime: world.stepCount / world.hz, ids, velocities, touching }, [ids.buffer, velocities.buffer])
      } else {
        post({ type: 'cargoDetail', seq: msg.seq, simTime: 0, ids: new Uint32Array(0), velocities: new Float32Array(0), touching: [] })
      }
    } else if (msg.type === 'setTimeScale') {
      // applied live by the running loop on its next tick
      timeScale = msg.scale
    } else if (msg.type === 'setTags') {
      // PLC→part from the external PLCs' links: held beside the in-worker program's outputs for behaviors to read next step
      world?.setBehaviorLinkTags(msg.tags)
    } else if (msg.type === 'forceTag') {
      plc?.force(msg.name, msg.value)
    } else if (msg.type === 'setForces') {
      plc?.setForces(msg.forces)
    } else if (msg.type === 'resetScanTimes') {
      plc?.resetScanTimes()
    } else if (msg.type === 'setDrivenTags') {
      // output ownership: which global tags the attached controller drives (ctx.tagDriven)
      world?.setBehaviorDrivenTags(msg.tags)
    } else if (msg.type === 'dispense') {
      world?.dispense(msg.partId, msg.link)
    } else if (msg.type === 'usePart') {
      world?.usePart(msg.partId, msg.link) // C-interaction: pulse the part's ctx.used() next tick
    } else if (msg.type === 'runProgram') {
      // attach (or live re-attach): compile here and scan in the step loop. The main thread already
      // compiled this source for validation, so a failure is a backstop - report it and stay detached.
      try {
        if (walkerReady) await walkerReady
        // On a worker of its own when that gains something (plcThread.ts); the compile is awaited there, and the
        // messages behind this one wait with it. A program it cannot take (null) is compiled here.
        const kept = takeParked(msg.runs)
        const thread = kept ?? (plcThreadWanted(msg.runs, plcThreadMode) ? await startPlcThread(msg.runs, spawnPlcThread) : null)
        // A module may never return from a scan. On its own worker that ends one program, and here it would end the
        // simulation, so it does not fall back to this worker.
        if (!thread && msg.runs.some((r) => r.module)) throw new Error('a compiled program runs on a worker of its own, which this page could not start')
        const next = thread ?? new PlcGroup(msg.runs)
        dropPlc()
        plc = next
        plcRuns = msg.runs
        plcKept = kept !== null
        // a kept controller is the same object as the last run's: its table and its I/O are sent whole again
        if (kept) {
          watchSentFor = null
          plcIoSentFor = null
        }
      } catch (err) {
        dropPlc()
        post(plcFaultMsg(err))
      }
    } else if (msg.type === 'stopProgram') {
      dropPlc(true)
    } else if (msg.type === 'writePlcVars') {
      plc?.write(msg.values)
    } else if (msg.type === 'setScanPeriod') {
      plc?.setPeriod(msg.periodSec)
    } else if (msg.type === 'rebindProgram') {
      plc?.rebind(msg.wired, msg.controller ?? null)
    } else {
      stopLoop()
      paused = false
      stepQueue = []
      dropPlc(true)
      world?.dispose()
      world = null
      liveScene = null
      resetFrameWire()
    }
  } catch (err) {
    stopLoop()
    paused = false
    stepQueue = []
    dropPlc()
    // free the Jolt world and its behaviors; a throw from the teardown must not hide the error that got us here
    try {
      world?.dispose()
    } catch (disposeErr) {
      console.warn('[sim] dispose after a handler error threw', disposeErr)
    }
    world = null
    liveScene = null
    resetFrameWire()
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}

function startLoop(): void {
  // the world's own rate: startLoop only ever follows a fresh `new SimWorld` ('start'), which fixes it
  const hz = world?.hz ?? DEFAULT_SIM_HZ
  const stepMs = 1000 / hz
  const stepSec = 1 / hz
  let last = performance.now()
  let acc = 0
  // set while paused; consumed on the first step after a resume to resync the clock
  let wasPaused = false
  let aliveAt = 0
  intervalId = setInterval(() => {
    if (progress) Atomics.add(progress, 0, 1)
    const w = world
    if (!w) return
    // paused: keep the loop alive but don't step; bump `last` so time doesn't accrue
    if (paused) {
      last = performance.now()
      const justPaused = !wasPaused
      wasPaused = true
      if (!progress && last - aliveAt >= ALIVE_MS) {
        aliveAt = last
        post({ type: 'alive' })
      }
      if (stepQueue.length > 0) {
        heldDirty = false // the stepped frame shows any held edit too
        try {
          const ended: StepRequest[] = []
          const t0 = performance.now()
          while (stepQueue.length > 0) {
            const req = stepQueue[0]!
            if (req.until !== undefined ? w.stepCount / hz + 1e-9 >= req.until : req.left <= 0) {
              ended.push(stepQueue.shift()!)
              continue
            }
            if (performance.now() - t0 >= STEP_TICK_BUDGET_MS) break
            advance(w, stepSec)
            req.left--
            req.done++
          }
          postFrame(w, true, true)
          endSteps(ended, false)
        } catch (err) {
          stopLoop()
          post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
        }
        return
      }
      // Nothing steps, but a held edit still changed the world: a gizmo drag teleports a body, a live
      // edit adds or removes cargo, a promotion adopts one. Publish that unstepped, or the view, the
      // gizmo anchor and every live pick keep reading the pre-pause frame - the dragged box stays
      // put under a gizmo that won't follow, then jumps to where it was dropped the moment Play resumes.
      // A run just paused sends its variable table too: the last one sent is up to 1/WATCH_HZ old, which at 8x is
      // 0.8 s of sim time, and it is what every reader would show until the resume.
      const table = justPaused && plc !== null && w.stepCount > 0
      if (heldDirty || table) {
        heldDirty = false
        try {
          postFrame(w, true, table)
        } catch (err) {
          stopLoop()
          post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
        }
      }
      return
    }
    try {
      const now = performance.now()
      if (wasPaused) {
        // First step after a resume (typically a tab refocus). While the tab was hidden this
        // interval was throttled to ~1s, so (now - last) from the last paused tick would accrue
        // that whole gap here and lurch physics forward. Resync the clock so physics resumes
        // from the refocus instant with zero accrued backlog. The PLC scan interleaves on the
        // fixed step dt inside this loop (PlcHost), so it is co-timed by construction: no steps
        // accrued means no scans accrued. See controller.onAppOnScreen / docs/sim-clock.md.
        last = now
        acc = 0
        wasPaused = false
      }
      // scale real elapsed time by the speed multiplier: >1 accrues faster (more steps
      // per tick → fast-forward), <1 slower (fewer → slow-motion). Each step still feeds
      // Jolt the world's fixed dt, so the solver stays stable at any speed.
      acc += (now - last) * timeScale
      last = now
      // catch-up cap (anti death-spiral): ~50 ms of real-time headroom, scaled by the speed and the step
      // rate, so a sped-up or faster-stepping world can still run its extra steps but a machine that can't
      // keep up sheds backlog instead of spiralling (sim/catchUp.ts says why it must scale with the rate)
      const maxSteps = catchUpSteps(timeScale, hz)
      let steps = 0
      while (acc >= stepMs && steps < maxSteps) {
        advance(w, stepSec)
        acc -= stepMs
        steps++
      }
      if (acc >= stepMs) acc = 0
      if (steps === 0) return
      postFrame(w, false)
    } catch (err) {
      stopLoop()
      post({ type: 'error', message: err instanceof Error ? err.message : String(err) })
    }
  }, 8)
}

/** answer the step requests that asked for an answer (a `seq`) */
function endSteps(reqs: readonly StepRequest[], interrupted: boolean): void {
  const simTime = world ? world.stepCount / world.hz : 0
  for (const r of reqs) {
    if (r.seq === undefined) continue
    post({ type: 'stepped', seq: r.seq, simTime, steps: r.done, ...(interrupted ? { interrupted: true as const } : {}) })
  }
}

/** one fixed step: the PLC scans that fall due, then physics. The running loop and a paused Step both come here. */
function advance(w: SimWorld, stepSec: number): void {
  // Interleave the PLC scan before each step, on the fixed step dt (sim time): the scan reads
  // the tags behaviors wrote last step and its outputs apply to the step about to run. The
  // same lockstep as the headless project-test runner, exactly reproducible at any frame
  // rate or timeScale (see PlcHost). A runtime scan fault drops the program to STOP (detach +
  // report) without touching the physics loop, like a faulted PLC leaving the machine powered.
  if (plc) {
    const tp = performance.now()
    try {
      // a controller on its own worker was asked for these scans when the last step's parts had run (below)
      if (plc instanceof PlcThread) plc.beforeStep(w, stepSec)
      else plc.interleave(w, stepSec)
    } catch (err) {
      dropPlc()
      post(plcFaultMsg(err))
    }
    plcMsTotal += performance.now() - tp
  }
  const t0 = performance.now()
  // While running, a controller on its own worker scans for the next step beside this one's physics. A Step taken
  // while paused scans on its own turn instead, so the frame it posts shows that step's scan and no later one.
  const thread = plc instanceof PlcThread && !paused ? plc : null
  w.step(
    thread
      ? () => {
          try {
            thread.afterParts(w, stepSec)
          } catch (err) {
            dropPlc()
            post(plcFaultMsg(err))
          }
        }
      : undefined,
  )
  const dt = performance.now() - t0
  stepMsTotal += dt
  if (dt > stepMsMax) stepMsMax = dt
  stepsDone++
}

// partIds + dressings go out only when they changed (frameWire.ts); reset whenever the world is rebuilt or
// dropped, so a new world's first frame carries both in full
const frameWire = new FrameWireEncoder()
function resetFrameWire(): void {
  frameWire.reset()
  plcIoSentFor = null
}

/**
 * snapshot the world and ship it to the main thread. `held` = published while paused (a held edit or a Step);
 * `fullWatch` = carry the variable table even inside its 1/WATCH_HZ window, so a Step or a pause shows the values the
 * program has.
 */
function postFrame(w: SimWorld, held: boolean, fullWatch = false): void {
  const plcTransfer: Transferable[] = []
  const tf = performance.now()
  const f = w.frame()
  const flowFacts = w.drainFlowFacts()
  frameMsTotal += performance.now() - tf
  framesDone++
  post(
    {
      type: 'frame',
      count: f.count,
      simTime: f.simTime,
      ids: f.ids,
      positions: f.positions,
      quats: f.quats,
      halfExtents: f.halfExtents,
      colors: f.colors,
      kinds: f.kinds,
      caps: f.caps!,
      ...frameWire.encode(f.partIds, f.dressings, f.shapes, f.shapeRefs, f.loads),
      ...frameWire.encodeRecords(f),
      ...(held ? { paused: true as const } : {}),
      ...(plc ? { plc: plcFrame(plc, fullWatch, plcTransfer) } : {}),
      ...(flowFacts.length > 0 ? { flowFacts } : {}),
      stepStats: { totalMs: stepMsTotal, steps: stepsDone, maxMs: stepMsMax, frameTotalMs: frameMsTotal, frames: framesDone, plcTotalMs: plcMsTotal, ...(plc ? { plcSplit: { ...plc.perf } } : {}), ...(plc instanceof PlcThread ? { plcThread: true as const } : {}), ...(plc && plcKept ? { plcKept: true as const } : {}), worstStep: { ...w.worstStep }, overBudgetSteps: w.overBudgetSteps, ...(w.physicsErrors.steps > 0 ? { physicsErrors: { ...w.physicsErrors } } : {}), ...(w.perfParts ? { worstScriptCall: { ...w.worstScriptCall } } : {}), phases: { ...w.phaseMs, ...w.scriptPerf() }, scriptMsByPart: Object.fromEntries(w.scriptMsByPart), rigMsByPart: Object.fromEntries(w.rigMsByPart), ...w.bodyStats() },
    },
    [
      f.ids.buffer as ArrayBuffer,
      f.positions.buffer as ArrayBuffer,
      f.quats.buffer as ArrayBuffer,
      f.halfExtents.buffer as ArrayBuffer,
      f.colors.buffer as ArrayBuffer,
      f.kinds.buffer as ArrayBuffer,
      f.caps!.buffer as ArrayBuffer,
      ...plcTransfer,
    ],
  )
}

function stopLoop(): void {
  if (intervalId !== null) {
    clearInterval(intervalId)
    intervalId = null
  }
}

export {}
