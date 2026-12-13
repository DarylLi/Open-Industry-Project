// The robot controller every robot part runs: waypoints, jobs, coordinated motion and the PLC handshake, for an arm of
// any number of joints. The host builds one per part that declares `robot` in definePart, and the part's step() runs
// it with `ctx.robot.step()` (sim/embeddedBehavior.ts). Being host code, a fix here reaches every robot in every
// project, where a controller copied into each part's script would stay as it was copied.
//
// The model is a real robot cell's. The robot owns its jobs: short programs of steps (move to a waypoint, grip on or
// off, wait, wait for an input, set an output) taught in the Inspector. The PLC picks a job by number on the command
// tag, raises Execute, and waits for Done; the robot runs the whole job and signals back on its outputs. A robot with
// no jobs falls back to single moves: the command is a waypoint row, Execute moves there, the gripper tag holds the
// grip. With no tags named the arm rests in its idle pose. Like a real robot, it moves only when commanded.
//
// It also reports its state on tags of its own: Ready (it would take an Execute now), Busy (a job or a move is
// running), At home (it stands still at its first waypoint) and Fault. A step can fail: a Move whose waypoint is gone,
// a Wait for that ran past its limit, a Grip told to check its hold that closed on nothing. The job stops at that
// step. With a Fault or a Reset tag named the failure latches: Fault reads true, Done and Ready read false and Execute
// is ignored until Reset rises (with no Reset tag, the next Execute clears it and starts). With neither named the job
// just ends there. These rules are this controller's own.
//
// A robot with a Safety stop tag has a stop circuit, closed while the tag reads true (wired as an E-stop chain is).
// When it opens the arm brakes to a stop and the job ends, and the stop latches as a real robot's does: Fault and
// Stopped read true, and closing the circuit again does not move the arm. Reset, with the circuit closed, clears it,
// and the next Execute starts a job from where the arm stands. A machine that restarted on its own when a stop
// cleared would be unsafe, so a line program written against this one has to reset it as a real cell does.
//
// It reads its settings from the part's params by fixed names (ROBOT_PARAMS), which the part declares in definePart
// like any other params. Positions are in the Inspector's units: degrees for a revolute joint, millimetres for a
// prismatic one, so `speed` and `accel` are degrees (or millimetres) per second along the dominant joint.
// `jointSpeeds` and `jointAccels` (one row, a value per joint) give a joint a limit of its own in place of `speed` or
// `accel`. A move then runs as fast as its slowest joint allows: the joint that needs the longest sets the pace.
//
// Motion is one scalar per move driving every joint (coordinated: they start and arrive together) on a trapezoidal
// profile with tick-exact braking. A corner is blended by overlap: a move to a via point reports done early, the next
// move ramps up from the via pose while the old one runs on to its stop as a tail, and the arm sits at the sum. Each
// joint's speed hands over instead of jumping, which rounds the corner.
//
// A move step can ask for a straight line instead (ROBOT_MOVE.line in its corner value): the grip point travels the
// straight line to the target and the tool turns evenly on the way. The host solves the line to joint rows before the
// move starts (robotLine.ts), and the move's one scalar is then the grip point's distance along it, on the same
// trapezoidal profile, at a percent of `lineSpeed` (mm/s), slowed where a joint would pass its own speed or
// acceleration. A line the arm cannot follow fails the step with the reason; it never turns into a joint move.

import { hostCopy } from '../hostCopy'
import type { RobotDeclaration } from '../parts/partPackage'
import { programCountOf } from '../parts/programRows'

/** The job step vocabulary: a step is the row [job, op, a, b, c] of the `jobs` param, its job counted from 1 as the
 *  command tag counts it. A Move is [job, move, waypoint,
 *  corner, speed], its speed a percent of the `speed` param; a row with no fifth value, or one not above 0, moves at
 *  the whole of it, so a job written before a Move had a speed runs as it did. Its corner is 0 (stop) or 1 (blend),
 *  plus 2 for a straight line, whose speed is a percent of `lineSpeed` (ROBOT_MOVE); every Move kind takes it. A Grip is [job, grip, on, check]:
 *  with check 1 a closing grip must hold something within GRIP_SEC or the step fails. A Wait for is [job, waitFor,
 *  input, state, limit]: with a limit above 0 the step fails after that many seconds. A row without these values
 *  never fails. A Move by index is [job, moveIndexed, base, corner, speed]: a Move to waypoint base + the index, the
 *  number the index tag held when Execute rose, so one job serves a row of places (the slots of a pallet, the lanes
 *  of a rack) taught as consecutive waypoints. A Move in pattern is [job, movePattern, waypoint, corner, speed]: a
 *  Move to the index's slot of the `pattern` grid laid from that waypoint, solved by the host (robotPattern.ts). */
export const ROBOT_OP = { move: 1, grip: 2, wait: 3, waitFor: 4, setOutput: 5, moveIndexed: 6, movePattern: 7 } as const
/** The flags of a move step's `corner` value (its fourth number), added together: `blend` rounds the corner into the
 *  next move instead of stopping, `line` moves the grip point along a straight line (robotLine.ts) at a percent of
 *  `lineSpeed` instead of moving the joints on one profile at a percent of `speed`. So 0 is Stop, 1 Blend, 2 a
 *  straight line that stops, 3 a straight line that blends. */
export const ROBOT_MOVE = { blend: 1, line: 2 } as const
/** Does a move step's corner value ask for a straight line? */
export const robotMoveIsLine = (corner: number): boolean => corner === 2 || corner === 3
/** Does a move step's corner value ask for a blend? */
export const robotMoveBlends = (corner: number): boolean => corner === 1 || corner === 3
/** robot inputs and outputs, as `in1Tag`..`in4Tag` and `out1Tag`..`out4Tag` */
export const ROBOT_IO_COUNT = 4

/** The params the controller reads, by name, with the type each must have. */
export const ROBOT_PARAMS = {
  speed: 'number',
  accel: 'number',
  jointSpeeds: 'numberList',
  jointAccels: 'numberList',
  blendDeg: 'number',
  lineSpeed: 'number',
  lineBlend: 'number',
  payload: 'numberList',
  waypoints: 'numberList',
  waypointNames: 'string',
  blendWaypoints: 'numberList',
  jobs: 'numberList',
  jobNames: 'string',
  pattern: 'numberList',
  pose: 'numberList',
  commandTag: 'tag',
  indexTag: 'tag',
  executeTag: 'tag',
  doneTag: 'tag',
  enableTag: 'tag',
  gripperTag: 'tag',
  readyTag: 'tag',
  busyTag: 'tag',
  homeTag: 'tag',
  faultTag: 'tag',
  resetTag: 'tag',
  stopTag: 'tag',
  stoppedTag: 'tag',
  ...Object.fromEntries(Array.from({ length: ROBOT_IO_COUNT }, (_, i) => [[`in${i + 1}Tag`, 'tag'], [`out${i + 1}Tag`, 'tag']]).flat()),
} as Readonly<Record<string, 'number' | 'numberList' | 'string' | 'tag'>>

/** What a part declares in definePart to be a robot (documented with the SDK type). */
export type RobotDecl = RobotDeclaration

/** A part's `robot` declaration, copied and checked field by field (it is part code's), or null when it has none. */
export function robotDeclOf(raw: unknown): RobotDecl | null {
  const copied: unknown = hostCopy(raw)
  if (copied === undefined || copied === null || copied === false) return null
  if (copied === true) return {}
  if (typeof copied !== 'object') throw new Error('robot must be true or { joints?, gripper?, lamp?, gripJoint?, tool?, hand? }')
  const v = copied as Record<string, unknown>
  const str = (k: string): string | undefined => {
    const x = v[k]
    if (x === undefined) return undefined
    if (typeof x !== 'string' || x === '') throw new Error(`robot.${k} must be a non-empty name`)
    return x
  }
  const decl: RobotDecl = {}
  if (v.joints !== undefined) {
    if (!Array.isArray(v.joints) || v.joints.some((j) => typeof j !== 'string')) throw new Error('robot.joints must be joint names')
    decl.joints = v.joints as string[]
  }
  const gripper = str('gripper')
  if (gripper) decl.gripper = gripper
  const lamp = str('lamp')
  if (lamp) decl.lamp = lamp
  const tool = str('tool')
  if (tool) decl.tool = tool
  const gripJointOf = (g: unknown, at: string): NonNullable<RobotDecl['gripJoint']> => {
    const j = g as { name?: unknown; open?: unknown; closed?: unknown } | null
    if (typeof j !== 'object' || j === null || typeof j.name !== 'string' || !Number.isFinite(j.open) || !Number.isFinite(j.closed)) {
      throw new Error(`${at} must be { name, open, closed }`)
    }
    return { name: j.name, open: j.open as number, closed: j.closed as number }
  }
  if (v.gripJoint !== undefined) decl.gripJoint = gripJointOf(v.gripJoint, 'robot.gripJoint')
  if (v.hand !== undefined) {
    const h = v.hand as { gripper?: unknown; gripJoint?: unknown } | null
    if (typeof h !== 'object' || h === null || typeof h.gripper !== 'string' || h.gripper === '') throw new Error('robot.hand must be { gripper, gripJoint }')
    decl.hand = { gripper: h.gripper, gripJoint: gripJointOf(h.gripJoint, 'robot.hand.gripJoint') }
  }
  return decl
}

/** Does the robot grip with its own hand (`decl.hand`) under these params, rather than the tool its `tool` param picks? */
export function robotUsesHand(decl: RobotDecl, params: Readonly<Record<string, unknown>> | undefined): boolean {
  return decl.hand !== undefined && (params?.tool ?? 'hand') === 'hand'
}

/** A rig joint as the controller needs it: limits in the joint's own units (rad, or m for prismatic). */
export interface RobotJoint {
  name: string
  type: 'revolute' | 'prismatic'
  min: number
  max: number
  servo?: unknown
  cosmetic?: boolean
  mimic?: unknown
}

type TagValue = number | boolean
/** The part context the controller drives: what it reads (params, tags) and writes (joints, grips, lamps, tags). */
export interface RobotIo {
  readonly params: Readonly<Record<string, unknown>>
  readonly dt: number
  joints: Record<string, number>
  grips: Record<string, boolean>
  lamps: Record<string, boolean>
  rising(tag: string): boolean
  readNumber(tag: string): number
  readTag(tag: string): boolean
  tagDriven(tag: string): boolean
  writeTag(tag: string, value: TagValue): void
  report(param: string, value: TagValue): void
  approach(current: number, target: number, maxDelta: number): number
}

/** What the host tells the controller beyond the part's ctx. */
export interface RobotHost {
  /** how far the load `gripper` holds reaches from it along its X, either side (m); undefined when it holds none */
  heldReach?(gripper: string): number | undefined
  /** the part holds the robot this tick (`ctx.robot.step({ hold: true })`): it acts as it does with Enable off */
  hold?: boolean
  /** whether `tag` has a value yet. A program's outputs reach the parts a step after its first scan, so a tag it
   *  drives has none before then. A host without it answers yes. */
  hasValue?(tag: string): boolean
  /** a job step failed and ended its job: which step, and why. The sim records it as a flow fact, since a Fault tag
   *  alone does not say which step or why. */
  failed?(message: string): void
  /** the joint row that puts the grip on slot `index` of the pattern laid from waypoint row `row`, or why none does
   *  (robotPattern.ts). A host without it fails every Move in pattern. */
  slot?(row: readonly number[], index: number): { row: number[] } | { error: string }
  /** the joint rows that move the grip point along the straight line from where row `from` puts it to where row `to`
   *  does, or why the arm cannot follow it (robotLine.ts). A host without it fails every straight-line move. */
  line?(from: readonly number[], to: readonly number[]): { path: RobotPath } | { error: string }
}

/** A straight line solved to joint rows: `count` rows (this controller's units) evenly spaced along `length` mm of the
 *  grip point's path, the first the move's start and the last its end, and the most each joint turns per mm of it. */
export interface RobotPath {
  length: number
  count: number
  rows: Float64Array
  rate: readonly number[]
}

export interface Robot {
  /** the joints driven, in column order */
  readonly joints: readonly string[]
  /** one tick: take a command, run the job, move the arm, and write joints, grip and tags. `host` is what the sim knows
   *  that the part does not: how far a held load reaches across the gripper, which a clamp closes onto */
  step(io: RobotIo, host?: RobotHost): void
}

/** A command or job reports busy for at least this long, so the Execute/Done handshake can't miss it at any scan rate. */
const MIN_MOVE_SEC = 0.1
/** the most steps that complete in one tick (instant steps chain on in the same tick) */
const MAX_STEPS_PER_TICK = 64
/** how long the grip joint takes to open or close, in seconds, and how long a checked Grip waits for a hold */
const GRIP_SEC = 0.3
/** how near its first waypoint a joint must stand for At home, in Inspector units (degrees or millimetres) */
const HOME_TOLERANCE = 0.05
/** the grip point's top speed on a straight line (mm/s) and its corner blend window (mm), for a robot whose part
 *  declares no `lineSpeed` or `lineBlend` */
export const LINE_SPEED_MM = 250
export const LINE_BLEND_MM = 20

/** the joints a robot drives when its declaration names none */
export function defaultRobotJoints(joints: readonly RobotJoint[]): string[] {
  return joints.filter((j) => !j.servo && !j.cosmetic && !j.mimic).map((j) => j.name)
}

/** A joint's Inspector unit per native unit: degrees per radian, millimetres per metre. */
export const robotUnit = (type: RobotJoint['type']): number => (type === 'prismatic' ? 1000 : 180 / Math.PI)

// limits in Inspector units, rounded so a limit authored as 180° reads 180 and not 179.9999998 after its radian trip
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6

const splitNames = (s: unknown): string[] => (typeof s === 'string' && s !== '' ? s.split('\n') : [])
const numberRows = (v: unknown): number[][] => (Array.isArray(v) ? (v as number[][]) : [])
const tagName = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Can a step of these jobs fail on its own terms: a Grip that checks its hold, or a Wait for with a limit? */
export function robotJobCanFail(rows: readonly (readonly number[])[]): boolean {
  return rows.some((r) => (r[1] === ROBOT_OP.grip && r[2] === 1 && r[3] === 1) || (r[1] === ROBOT_OP.waitFor && (r[4] ?? 0) > 0))
}

/** How many jobs there are: up to the highest one a step belongs to, and every one that has a name. Jobs count from
 *  1, as the command tag does. */
export function robotJobCount(rows: readonly (readonly number[])[], names: unknown): number {
  return programCountOf(rows, splitNames(names).length)
}

/** One move: its start pose, the signed change per joint, the dominant joint's distance, progress and path speed,
 *  and the share of the robot's joint speed it may reach (1 = all of it). A straight-line move carries its solved
 *  `path`: its distance, progress and speed are then the grip point's, in mm, and `scale` a share of `lineSpeed`. */
interface Segment {
  scale: number
  from: number[]
  span: number[]
  len: number
  prog: number
  vel: number
  path?: RobotPath
}

/** joint `i` of a straight-line move's row at fraction `u` of its path, between the two solved rows around it */
export function robotPathJoint(p: RobotPath, n: number, i: number, u: number): number {
  const f = Math.min(Math.max(u, 0), 1) * (p.count - 1)
  const k = Math.min(Math.floor(f), p.count - 2)
  if (k < 0) return p.rows[i]!
  const w = f - k
  return p.rows[k * n + i]! + (p.rows[(k + 1) * n + i]! - p.rows[k * n + i]!) * w
}

/** Build the controller for `decl` over the rig's `rigJoints`. Throws when the declaration names a joint the rig lacks. */
export function createRobot(decl: RobotDecl, rigJoints: readonly RobotJoint[]): Robot {
  const byName = new Map(rigJoints.map((j) => [j.name, j]))
  const names = decl.joints ? [...decl.joints] : defaultRobotJoints(rigJoints)
  const spec = names.map((n) => {
    const j = byName.get(n)
    if (!j) throw new Error(`robot joint "${n}" is not a joint of the rig`)
    const unit = robotUnit(j.type)
    // back to native units by multiplying, as the six-axis script always did (deg * (PI / 180)), so poses match to the bit
    const toNative = j.type === 'prismatic' ? 0.001 : Math.PI / 180
    return { name: n, toNative, revolute: j.type !== 'prismatic', min: round6(j.min * unit), max: round6(j.max * unit) }
  })
  const n = spec.length
  const toolGrip = decl.gripJoint && byName.has(decl.gripJoint.name) ? decl.gripJoint : null
  const handGrip = decl.hand && byName.has(decl.hand.gripJoint.name) ? decl.hand.gripJoint : null

  let seeded = false
  let cur = new Array<number>(n).fill(0)
  let moving = false
  // a job or a move has ended since the last start was taken: what Done reports. False before the first one, so a
  // program that pulses Execute and waits for Done never reads a Done left from before.
  let ended = false
  let gripClosed = false
  // each grip joint's position: the tool's and the arm's own hand's, the one not gripping standing open
  const gripAt = new Map<string, number>()
  const outputs = new Array<boolean>(ROBOT_IO_COUNT).fill(false)
  const segment = (start: readonly number[], scale = 1): Segment => ({ scale, from: start.slice(), span: new Array<number>(n).fill(0), len: 0, prog: 0, vel: 0 })
  let seg = segment(cur)
  // moves still finishing under the active one (a via-point move that handed off early)
  let tails: Segment[] = []
  // single-move mode: the waypoint row being moved to
  let target = 0
  // job mode: the job running, from 1 (-1 = none), its steps with their row index, the next step, whether it has started,
  // and the seconds a Wait has left
  let job = -1
  let steps: { row: number; values: readonly number[] }[] = []
  let pc = 0
  let started = false
  let waitLeft = 0
  let busySec = 0
  // the index tag's value when the job started: a Move by index reads this, so a PLC that moves on to the next
  // slot while the job runs does not change where it goes
  let index = 0
  // a step failed and the failure is latched (only with a Fault or a Reset tag named)
  let fault = false
  // the safety stop opened and is latched, until the circuit is closed again and Reset rises
  let stopped = false
  // the job the safety stop cut off: the next Execute for that job takes it up again at the step it was on
  let cut: { job: number; steps: typeof steps; pc: number; index: number } | null = null

  // The landing angle nearest `from` that is congruent to `to` (mod 360°): a 350° command from 0 turns -10°.
  const shortestPath = (from: number, to: number): number => {
    let diff = ((to - from + 180) % 360) - 180
    if (diff < -180) diff += 360
    return from + diff
  }

  // Trapezoidal profile of one move: accel-limited, capped at vMax, always able to brake to a stop at its end. vStop
  // counts the braking limit in whole ticks: the continuous sqrt(2·a·remain) ignores the distance the tick itself
  // covers, so the arm reached the pose still moving and stopped dead on the last tick.
  const advance = (s: Segment, vMax: number, accel: number, dt: number, io: RobotIo): void => {
    const h = (accel * dt) / 2
    const vStop = Math.sqrt(h * h + 2 * accel * Math.max(s.len - s.prog, 0)) - h
    s.vel = io.approach(s.vel, Math.min(vMax, vStop), accel * dt)
    s.prog += s.vel * dt
    if (s.prog >= s.len) {
      s.prog = s.len
      s.vel = 0
    }
  }
  const fraction = (s: Segment): number => (s.len > 1e-6 ? s.prog / s.len : 1)

  // Start a move to `tgt`, planned from where the previous move ENDS: a move still running becomes a tail and covers
  // the difference. With `line`, the grip point goes there along a straight line the host solves; a line it cannot
  // solve starts nothing, and its reason comes back.
  const startMove = (tgt: readonly number[], scale = 1, line?: NonNullable<RobotHost['line']>): string | null => {
    const start = seg.from.map((f, i) => f + seg.span[i]!)
    const goal = new Array<number>(n)
    for (let i = 0; i < n; i++) {
      const s = spec[i]!
      // A joint goes to the angle taught, so a joint with more than a turn of range ends on the turn it was taught on
      // and the next move starts from there. A taught angle outside the limits lands on the same angle a whole turn
      // away when that is inside them, and is clamped otherwise: the host clamps the drawn joint anyway, and planning
      // past a limit would time out on travel it lacks.
      const raw = tgt[i] ?? start[i]!
      const inside = (v: number): boolean => v >= s.min && v <= s.max
      const wrapped = s.revolute ? shortestPath(start[i]!, raw) : raw
      goal[i] = inside(raw) ? raw : inside(wrapped) ? wrapped : Math.min(Math.max(raw, s.min), s.max)
    }
    let path: RobotPath | undefined
    if (line) {
      const solved = line(start, goal)
      if ('error' in solved) return solved.error
      path = solved.path
    }
    if (seg.prog < seg.len) tails.push(seg)
    seg = segment(start, scale)
    if (path) {
      // the line's end is the goal, or a revolute joint a whole turn from it where the arm gets there that way
      seg.path = path
      seg.len = path.length
      for (let i = 0; i < n; i++) seg.span[i] = path.rows[(path.count - 1) * n + i]! - start[i]!
    } else {
      for (let i = 0; i < n; i++) {
        seg.span[i] = goal[i]! - start[i]!
        seg.len = Math.max(seg.len, Math.abs(seg.span[i]!))
      }
    }
    return null
  }
  const noLine = (): { error: string } => ({ error: 'this host does not solve straight lines' })

  // The most a move's dominant joint may do (a speed or an acceleration) so that no joint passes its own limit.
  // `own` is the joints' own limits (a value not above 0 stands for `all`). Every joint covers its share of the
  // move in the same time, so a joint with a small share may let the dominant one run faster than `all`, never the
  // other way round with no limits given: the dominant joint's share is 1.
  const moveLimit = (s: Segment, own: readonly number[] | undefined, all: number): number => {
    if (!own || s.len <= 0) return all
    let most = Infinity
    for (let i = 0; i < n; i++) {
      const share = Math.abs(s.span[i]!)
      if (share <= 0) continue
      const v = own[i]
      most = Math.min(most, ((typeof v === 'number' && v > 0 ? v : all) * s.len) / share)
    }
    return Number.isFinite(most) ? most : all
  }

  // The most a straight-line move's grip point may do (mm/s, or mm/s²) so that no joint passes its own limit, taking
  // `line` as its own cap: a joint that turns `rate` per mm of the line turns rate × v at a grip speed v, so near a
  // singularity, where a wrist joint turns fast for little travel, the grip slows.
  const pathLimit = (p: RobotPath, own: readonly number[] | undefined, all: number, line: number): number => {
    let most = line
    for (let i = 0; i < n; i++) {
      const rate = p.rate[i]!
      if (rate <= 0) continue
      const v = own?.[i]
      most = Math.min(most, (typeof v === 'number' && v > 0 ? v : all) / rate)
    }
    return Number.isFinite(most) ? most : all
  }

  // A move is over at a via point once inside the blend window (capped at a third of the move, so a short via leg
  // can't hand off before it has begun), and at a stop once everything is still. A straight line's window is in mm.
  const moveOver = (via: boolean, blend: number, lineBlend: number): boolean => {
    const remain = seg.len - seg.prog
    return via ? remain <= Math.min(seg.path ? lineBlend : blend, seg.len / 3) : remain <= 0 && tails.length === 0
  }

  // Run the active job's steps as far as this tick allows: instant steps (grip, set) chain on, a move, a wait or a
  // wait-for holds the job until it is done.
  const runJob = (io: RobotIo, poses: readonly (readonly number[])[], blend: number, lineBlend: number, host: RobotHost | undefined): void => {
    // a failed step ends the job there, and latches when the part names a tag that shows or clears it
    const fail = (what: string, why: string): void => {
      host?.failed?.(`job ${job} step ${pc + 1} (${what}) failed: ${why}. The job ended there`)
      pc = steps.length
      started = false
      fault = tagName(io.params.faultTag) !== '' || tagName(io.params.resetTag) !== ''
    }
    for (let guard = 0; guard < MAX_STEPS_PER_TICK && pc < steps.length; guard++) {
      const [, op, a = 0, b = 0, c = 0] = steps[pc]!.values
      if (op === ROBOT_OP.move || op === ROBOT_OP.moveIndexed) {
        if (!started) {
          const to = op === ROBOT_OP.moveIndexed ? a + index : a
          const pose = poses[to]
          const what = `${op === ROBOT_OP.moveIndexed ? `move to waypoint ${a} + index ${index}` : `move to waypoint ${a}`}${robotMoveIsLine(b) ? ' in a straight line' : ''}`
          // a step whose waypoint is gone fails: the arm stays put rather than guessing a pose
          if (!Number.isInteger(to) || !pose) return fail(what, `the robot has no waypoint ${to} (it has ${poses.length})`)
          const why = startMove(pose, c > 0 ? Math.min(c, 100) / 100 : 1, robotMoveIsLine(b) ? (host?.line ?? noLine) : undefined)
          if (why !== null) return fail(what, why)
          started = true
        }
        if (!moveOver(robotMoveBlends(b), blend, lineBlend)) return
      } else if (op === ROBOT_OP.movePattern) {
        if (!started) {
          const what = `move to slot ${index} of the pattern from waypoint ${a}${robotMoveIsLine(b) ? ' in a straight line' : ''}`
          const taught = Number.isInteger(a) ? poses[a] : undefined
          if (!taught) return fail(what, `the robot has no waypoint ${a} (it has ${poses.length})`)
          const slot = host?.slot ? host.slot(taught, index) : { error: 'this host does not solve patterns' }
          if ('error' in slot) return fail(what, slot.error)
          const why = startMove(slot.row, c > 0 ? Math.min(c, 100) / 100 : 1, robotMoveIsLine(b) ? (host?.line ?? noLine) : undefined)
          if (why !== null) return fail(what, why)
          started = true
        }
        if (!moveOver(robotMoveBlends(b), blend, lineBlend)) return
      } else if (op === ROBOT_OP.grip) {
        gripClosed = a === 1
        // A checked grip waits for the hold, which the host reports a tick or two after the grip closes, and fails
        // when GRIP_SEC passes without one. A host that cannot say what is held leaves the step unchecked.
        const ownHand = robotUsesHand(decl, io.params)
        const gripper = ownHand ? decl.hand?.gripper : decl.gripper
        if (a === 1 && b === 1 && gripper && host?.heldReach) {
          if (!started) {
            waitLeft = GRIP_SEC
            started = true
          }
          if (host.heldReach(gripper) === undefined) {
            if (waitLeft > 1e-9) return
            return fail('checked grip', `the gripper held nothing ${GRIP_SEC} s after it closed`)
          }
        }
      } else if (op === ROBOT_OP.wait) {
        if (!started) {
          waitLeft = a
          started = true
        }
        if (waitLeft > 1e-9) return
      } else if (op === ROBOT_OP.waitFor) {
        const tag = tagName(io.params[`in${a + 1}Tag`])
        if (!started) {
          waitLeft = c
          started = true
        }
        if ((tag ? io.readTag(tag) : false) !== (b === 1)) {
          if (c > 0 && waitLeft <= 1e-9) return fail(`wait for input ${a + 1}${tag ? ` ${tag}` : ''} ${b === 1 ? 'on' : 'off'}`, `it was not ${b === 1 ? 'on' : 'off'} within the ${c} s limit`)
          return
        }
      } else if (op === ROBOT_OP.setOutput) {
        if (a >= 0 && a < ROBOT_IO_COUNT) outputs[a] = b === 1
      }
      pc++
      started = false
    }
  }

  const step = (io: RobotIo, host?: RobotHost): void => {
    const P = io.params
    const num = (k: string, d: number): number => (typeof P[k] === 'number' && Number.isFinite(P[k]) ? (P[k] as number) : d)
    const poses = numberRows(P.waypoints)
    const jobRows = numberRows(P.jobs)
    const jobs = robotJobCount(jobRows, P.jobNames)
    const enableTag = tagName(P.enableTag)
    // The safety stop: the circuit is closed while its tag reads true, and until a program drives it and has written
    // it (the parts' first step comes before any program output, and must not latch the stop). When it opens the arm
    // brakes to a stop, the job is held at the step it was on, and the stop latches. Closing the circuit does not move
    // the arm: Reset clears the stop, and the next Execute takes the job up again at that step, as a robot controller
    // keeps its place in a program through a stop. An Execute for another job starts that job instead.
    const stopTag = tagName(P.stopTag)
    const circuitOpen = stopTag !== '' && io.tagDriven(stopTag) && host?.hasValue?.(stopTag) !== false && !io.readTag(stopTag)
    if (circuitOpen && !stopped) {
      stopped = true
      fault = true
      if (moving) host?.failed?.(`the safety stop ${stopTag} opened: ${job >= 0 ? `job ${job} held at step ${Math.min(pc + 1, steps.length)}; after Reset, Execute takes it up there` : 'the move ended'} and the robot waits for Reset`)
      cut = moving && job >= 0 && pc < steps.length ? { job, steps, pc, index } : null
      moving = false
      ended = false
      job = -1
      steps = []
      pc = 0
      started = false
    }
    const enabled = !stopped && host?.hold !== true && (!io.tagDriven(enableTag) || io.readTag(enableTag))
    const dt = io.dt
    const blend = num('blendDeg', 12)
    const lineBlend = num('lineBlend', LINE_BLEND_MM)

    // the first tick seeds the arm at its idle pose, so a placed robot and one waiting for its first Execute rest
    // where the author set it
    if (!seeded) {
      seeded = true
      const idle = numberRows(P.pose)[0]
      if (idle && idle.length === n) cur = idle.slice()
      seg = segment(cur)
    }

    // io.rising diffs the begin-of-tick snapshot, so an edge held over the async tag bus can't be lost
    const resetTag = tagName(P.resetTag)
    const execute = io.rising(tagName(P.executeTag))
    // Reset clears a fault. A robot with no Reset tag clears it on the next Execute, which then starts. A safety stop
    // clears only with its circuit closed, and the arm stands where it braked until an Execute takes the job up again.
    if (fault && !circuitOpen && (resetTag === '' ? execute : io.rising(resetTag))) {
      fault = false
      // the job that failed did not finish
      ended = false
      if (stopped) {
        stopped = false
        seg = segment(cur)
        tails = []
      }
    }
    if (execute && !moving && !fault) {
      // A robot with jobs and no command tag runs its first job: a cell with one program has a start signal and no
      // program number. With a tag named, the number it reads is the job, and 0 is none.
      const commandTag = tagName(P.commandTag)
      const cmd = commandTag === '' && jobs > 0 ? 1 : Math.round(io.readNumber(commandTag))
      // a command with nothing behind it ignores the edge: stay put, Done stays as it was
      if (jobs > 0 && cmd >= 1 && cmd <= jobs) {
        job = cmd
        if (cut?.job === cmd) {
          // the job the safety stop cut off, from the step it was on (a move goes on from where the arm stands, a Wait
          // starts its time again), with the index it started with
          steps = cut.steps
          pc = cut.pc
          index = cut.index
        } else {
          const indexTag = tagName(P.indexTag)
          index = indexTag === '' ? 0 : Math.round(io.readNumber(indexTag))
          steps = []
          jobRows.forEach((values, row) => {
            if (values[0] === job) steps.push({ row, values })
          })
          pc = 0
        }
        cut = null
        started = false
        moving = true
        ended = false
        busySec = 0
      } else if (jobs === 0 && cmd >= 0 && cmd < poses.length) {
        cut = null
        target = cmd
        startMove(poses[target]!)
        moving = true
        ended = false
        busySec = 0
      }
    }
    if (jobs === 0) gripClosed = io.readTag(tagName(P.gripperTag))
    if (job >= 0 && enabled) runJob(io, poses, blend, lineBlend, host)

    // Each move is capped at its own share of `speed` (a straight line at its share of `lineSpeed`, slowed where a
    // joint would pass its own limit). The tails' speeds come off the new move's cap, so no joint passes that through a
    // blend. Not enabled, every move brakes to a stop where it is.
    const accel = num('accel', 720)
    const speed = num('speed', 120)
    const lineSpeed = num('lineSpeed', LINE_SPEED_MM)
    const ownSpeeds = numberRows(P.jointSpeeds)[0]
    const ownAccels = numberRows(P.jointAccels)[0]
    const capOf = (s: Segment): number => (s.path ? pathLimit(s.path, ownSpeeds, speed, lineSpeed) : moveLimit(s, ownSpeeds, speed))
    const accelOf = (s: Segment): number => (s.path ? pathLimit(s.path, ownAccels, accel, Infinity) : moveLimit(s, ownAccels, accel))
    const vMaxOf = (s: Segment): number => (enabled ? capOf(s) : 0)
    // A blend that involves a straight line counts each tail as the share of its own cap it is running at, since a
    // line's speed is in mm/s and a joint move's in joint units; between joint moves the speeds share their unit.
    const mixed = seg.path !== undefined || tails.some((t) => t.path !== undefined)
    let tailVel = 0
    for (const t of tails) {
      advance(t, vMaxOf(t) * t.scale, accelOf(t), dt, io)
      const cap = mixed ? capOf(t) : 0
      tailVel += mixed ? (cap > 0 ? (t.vel / cap) * capOf(seg) : 0) : t.vel
    }
    advance(seg, Math.max(vMaxOf(seg) * seg.scale - tailVel, 0), accelOf(seg), dt, io)
    const u = fraction(seg)
    if (seg.path) for (let i = 0; i < n; i++) cur[i] = robotPathJoint(seg.path, n, i, u)
    else for (let i = 0; i < n; i++) cur[i] = seg.from[i]! + seg.span[i]! * u
    for (const t of tails) {
      const tu = fraction(t)
      if (t.path) for (let i = 0; i < n; i++) cur[i] = cur[i]! + robotPathJoint(t.path, n, i, tu) - (t.from[i]! + t.span[i]!)
      else for (let i = 0; i < n; i++) cur[i] = cur[i]! + t.span[i]! * (tu - 1)
    }
    tails = tails.filter((t) => t.prog < t.len)

    if (moving) busySec += dt
    if (enabled && job >= 0) waitLeft -= dt

    // Done once the job has run its last step (a job ending on a pass-through move hands off as it rounds it), or the
    // single move is over. MIN_MOVE_SEC keeps one that would finish inside a PLC scan visible.
    const over = job >= 0 ? pc >= steps.length : moveOver(numberRows(P.blendWaypoints).some((r) => r[0] === target), blend, lineBlend)
    if (moving && over && busySec >= MIN_MOVE_SEC) {
      moving = false
      ended = true
      job = -1
    }

    for (let i = 0; i < n; i++) io.joints[spec[i]!.name] = cur[i]! * spec[i]!.toNative
    const ownHand = robotUsesHand(decl, P)
    const gripper = ownHand ? decl.hand!.gripper : decl.gripper
    for (const j of [toolGrip, handGrip]) {
      if (!j) continue
      const closing = gripClosed && (j === handGrip) === ownHand
      // a clamp closes onto what it holds: its pads stand `toolSizeX` apart at joint 0 and the joint moves each one
      // outward, so a load reaching `reach` either side wants reach - toolSizeX / 2. Holding nothing, it closes
      // fully, and so does a hand, whose fingers are not sized by toolSizeX
      const reach = closing && j === toolGrip && gripper ? host?.heldReach?.(gripper) : undefined
      const size = num('toolSizeX', Number.NaN)
      const onLoad = reach !== undefined && Number.isFinite(size) ? reach - size / 2 : undefined
      const lo = Math.min(j.open, j.closed)
      const hi = Math.max(j.open, j.closed)
      const goal = !closing ? j.open : onLoad !== undefined ? Math.min(hi, Math.max(lo, onLoad)) : j.closed
      const at = io.approach(gripAt.get(j.name) ?? j.open, goal, (Math.abs(j.open - j.closed) / GRIP_SEC) * dt)
      gripAt.set(j.name, at)
      io.joints[j.name] = at
    }
    if (decl.gripper) io.grips[decl.gripper] = gripClosed && !ownHand
    if (decl.hand) io.grips[decl.hand.gripper] = gripClosed && ownHand
    // the lamp is the tool's: a hand gripping leaves it dark
    if (decl.lamp) io.lamps[decl.lamp] = gripClosed && !ownHand
    const doneTag = tagName(P.doneTag)
    if (doneTag) io.writeTag(doneTag, ended && !moving && !fault)
    const readyTag = tagName(P.readyTag)
    if (readyTag) io.writeTag(readyTag, enabled && !moving && !fault)
    const busyTag = tagName(P.busyTag)
    if (busyTag) io.writeTag(busyTag, moving)
    const faultTag = tagName(P.faultTag)
    if (faultTag) io.writeTag(faultTag, fault)
    const stoppedTag = tagName(P.stoppedTag)
    if (stoppedTag) io.writeTag(stoppedTag, stopped)
    const homeTag = tagName(P.homeTag)
    if (homeTag) {
      // standing still at the first waypoint: a blend passing through it is not at home. A revolute joint a whole turn
      // away from the taught angle stands in the same place.
      const home = poses[0] ?? numberRows(P.pose)[0]
      const still = seg.prog >= seg.len && tails.length === 0
      const at = (i: number): boolean => {
        const d = Math.abs(cur[i]! - home![i]!)
        return (spec[i]!.revolute ? Math.abs(((d + 180) % 360) - 180) : d) <= HOME_TOLERANCE
      }
      io.writeTag(homeTag, still && home !== undefined && home.length === n && spec.every((_, i) => at(i)))
    }
    for (let i = 0; i < ROBOT_IO_COUNT; i++) {
      const tag = tagName(P[`out${i + 1}Tag`])
      if (tag) io.writeTag(tag, outputs[i]!)
    }
    // the job row being run, for the Inspector to highlight (-1 = none)
    if ('jobs' in P) io.report('jobs', job >= 0 && pc < steps.length ? steps[pc]!.row : -1)
  }

  return { joints: names, step }
}
