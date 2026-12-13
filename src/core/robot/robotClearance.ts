// Robot clearance: does a robot's arm pass through the solids of the parts around it, where its taught motion takes
// it? The layout check's solid tests leave out links a joint moves, and a run does not stop an arm at a conveyor's
// frame or guard (the arm is driven, not pushed), so an arm placed or taught through its neighbours passed every
// check and every test. This poses the arm's own collision boxes where it goes: its idle pose, each waypoint, each
// slot of its pattern, and the joint-space moves its jobs make between them. A move is cut into stretches, each read
// as the arm at its start grown by the farthest any point of the arm or its load can travel over it (jointReach); only
// a stretch whose grown boxes meet a solid is sampled finely, so that no point travels more than SAMPLE_STEP between
// two samples. Nothing a move passes through is missed, and a move clear of everything costs a few stretches. It is
// static: no physics, no program.

import { getPackage } from '../parts/partRegistry'
import { isCargoPackage, type PartPackage } from '../parts/partPackage'
import type { ParamValue } from '../parts/partApi'
import { resolvePartParams } from '../parts/partScript'
import { bedView } from '../parts/partGeometry'
import { beltDeckSubsLocal } from '../geometry/collisionShapes'
import { beltGuardWalls } from '../guards/beltGuards'
import { movedBy, restDecks } from '../rig/rigDecks'
import { jointLimits, qApply, rigWorldPoses, type Quat, type RigParams, type Vec3 } from '../rig/rigPose'
import { rigSolids } from '../rig/rigSolids'
import type { PartInstance } from '../types'
import { ROBOT_OP, robotMoveIsLine, robotUnit, type RobotDecl, type RobotPath } from './robotController'
import { robotDeclOfScript, robotKinematicsOf, type RobotKinematics } from './robotIk'
import { robotLineSolver, robotPathRow } from './robotLine'
import { robotPatternOf, robotPatternSlots, robotSlotSolver } from './robotPattern'

/** a box in the world: centre, half extents along its own axes, and those axes */
interface Obb {
  c: Vec3
  he: Vec3
  axes: [Vec3, Vec3, Vec3]
}

/** a solid the arm may run into: which part and which of its solids */
interface Obstacle {
  partId: string
  solid: string
  box: Obb
  /** the world box around it, for a quick test first */
  min: Vec3
  max: Vec3
}

/** a robot link may touch a solid this deep (m) before it counts: an arm resting on its pedestal touches it */
const TOUCH = 0.005
/** the most (m) any point of the arm or its load travels between two samples of a move. A solid passes another
 *  unseen only when the two are together thinner than this along the move, and an arm's boxes and the guards and
 *  frames it meets are thicker: a skeleton box is 10 cm across. Sampling by joint angle let a 1 m arm move 9 cm
 *  between samples, past a guard */
const SAMPLE_STEP = 0.02
/** the most samples of one move (a full turn of a 2 m arm is about 650) */
const MAX_SAMPLES = 2000
/** the most (m) any point travels over one stretch of a move, read whole before it is sampled finely: a few stretches
 *  a move, and boxes grown by this still clear the solids an arm works beside */
const STRETCH = 0.25
/** the most pattern slots read per Move in pattern */
const MAX_SLOTS = 64

/** One place the arm stands, as the check names it. */
export interface RobotPose {
  /** e.g. 'at rest', 'at waypoint 2 (Pick)', 'moving from rest to waypoint 1 (Above pick) in job 1' */
  where: string
  /** a joint row in Inspector units (degrees, millimetres) */
  row: number[]
  /** the grip is closed here: a job carries what it picked */
  holding?: boolean
  /** a stretch of a move that starts here: the farthest (m) any point travels over it, and where it runs, to sample
   *  it finely when the arm grown by `sweep` meets a solid */
  sweep?: number
  stretch?: Stretch
}

/** A part of a move, from fraction t0 to t1 of it: joint-interpolated from `from` to `goal`, or along a straight-line
 *  move's solved `path`. */
interface Stretch {
  from: readonly number[]
  goal: readonly number[]
  path?: RobotPath
  t0: number
  t1: number
}

/** the joint row a stretch's move stands at, at fraction `t` of the move */
const stretchRow = (s: Stretch, t: number): number[] => (s.path ? robotPathRow(s.path, t) : s.from.map((f, i) => f + (s.goal[i]! - f) * t))

/** the `link` of a clash made by the load the robot carries, not by the arm */
export const ROBOT_LOAD = '(load)'

/** One clash: a robot link inside another part's solid, at a pose. */
export interface RobotClash {
  partId: string
  /** the other part's solid (its link name, or 'deck', 'guard') */
  solid: string
  /** the robot's link */
  link: string
  where: string
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

function obb(c: Vec3, he: Vec3, quat: Quat): Obb {
  return { c, he, axes: [qApply(quat, [1, 0, 0]), qApply(quat, [0, 1, 0]), qApply(quat, [0, 0, 1])] }
}

function extentOf(b: Obb): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [0, 0, 0]
  const max: Vec3 = [0, 0, 0]
  for (let k = 0; k < 3; k++) {
    const r = Math.abs(b.axes[0][k]!) * b.he[0] + Math.abs(b.axes[1][k]!) * b.he[1] + Math.abs(b.axes[2][k]!) * b.he[2]
    min[k] = b.c[k]! - r
    max[k] = b.c[k]! + r
  }
  return { min, max }
}

/** do two boxes overlap (the separating axis test over their 15 axes) */
function overlaps(a: Obb, b: Obb): boolean {
  const d = sub(b.c, a.c)
  const radius = (o: Obb, axis: Vec3): number => o.he[0] * Math.abs(dot(o.axes[0], axis)) + o.he[1] * Math.abs(dot(o.axes[1], axis)) + o.he[2] * Math.abs(dot(o.axes[2], axis))
  const separates = (axis: Vec3): boolean => {
    const len = Math.hypot(axis[0], axis[1], axis[2])
    if (len < 1e-9) return false
    return Math.abs(dot(d, axis)) > radius(a, axis) + radius(b, axis)
  }
  for (const axis of a.axes) if (separates(axis)) return false
  for (const axis of b.axes) if (separates(axis)) return false
  for (const x of a.axes) for (const y of b.axes) if (separates(cross(x, y))) return false
  return true
}

/** a part-local point in the world: turned by the part's yaw, then placed at its position */
function placeOf(part: PartInstance): { at: (v: Vec3) => Vec3; quat: Quat } {
  const yaw = part.rotationY ?? 0
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  const p = part.position
  return {
    at: (v) => [p[0] + c * v[0] + s * v[2], p[1] + v[1], p[2] - s * v[0] + c * v[2]],
    quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
  }
}

const qMul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
]

function obstacle(partId: string, solid: string, box: Obb): Obstacle {
  return { partId, solid, box, ...extentOf(box) }
}

/** The solids of a part at rest, in the world: a rig's link bodies and level decks, a drawn belt's deck and guards.
 *  Other drawn parts (a curve, a spiral, a spawner's volume) are left out: they are not measured here. */
function obstaclesOf(part: PartInstance, pkg: PartPackage): Obstacle[] {
  const place = placeOf(part)
  const out: Obstacle[] = []
  if (pkg.geometry.kind === 'rig') {
    const geo = pkg.geometry
    const params = resolvePartParams(pkg.params, (part.params ?? {}) as Record<string, ParamValue>) as unknown as RigParams
    for (const s of rigSolids(geo, params, params as unknown as Record<string, unknown>)) {
      if (s.posable) continue
      out.push(obstacle(part.id, s.link, obb(place.at(s.pos), s.he, qMul(place.quat, s.quat))))
    }
    for (const d of restDecks(geo, params)) {
      const c: Vec3 = [(d.box.min[0] + d.box.max[0]) / 2, (d.box.min[1] + d.box.max[1]) / 2, (d.box.min[2] + d.box.max[2]) / 2]
      const he: Vec3 = [(d.box.max[0] - d.box.min[0]) / 2, (d.box.max[1] - d.box.min[1]) / 2, (d.box.max[2] - d.box.min[2]) / 2]
      out.push(obstacle(part.id, d.name, obb(place.at(c), he, place.quat)))
    }
    return out
  }
  const belt = bedView(part, 'path')
  if (!belt) return out
  for (const s of beltDeckSubsLocal(belt.segments, belt.height, belt.width)) {
    if (!s.box) continue
    out.push(obstacle(part.id, 'deck', obb(place.at([s.lx, s.ly, s.lz]), [s.box.hx, s.box.hy, s.box.hz], qMul(place.quat, [s.qx, s.qy, s.qz, s.qw]))))
  }
  for (const w of beltGuardWalls(part, pkg)) out.push(obstacle(part.id, 'guard', obb(w.pos, [w.halfLen, w.hy, w.hz], w.quat)))
  return out
}

/** A robot part as this check reads it, or null for a part that is not a robot. */
interface Arm {
  part: PartInstance
  pkg: PartPackage & { geometry: { kind: 'rig' } }
  kin: RobotKinematics
  params: Record<string, ParamValue>
  scale: number
}

// a package's robot declaration, read once: reading it runs the part script's top level, and this check asks of every
// part on every scene edit
const declOf = new WeakMap<PartPackage, RobotDecl | null>()

function armOf(part: PartInstance): Arm | null {
  if (part.type !== 'part') return null
  const pkg = getPackage(part.packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || pkg.geometry.joints.length === 0) return null
  let decl = declOf.get(pkg)
  if (decl === undefined) declOf.set(pkg, (decl = robotDeclOfScript(pkg.behavior)))
  if (!decl) return null
  const params = resolvePartParams(pkg.params, (part.params ?? {}) as Record<string, ParamValue>)
  const kin = robotKinematicsOf(pkg.geometry, decl, params)
  if (!kin) return null
  const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
  return { part, pkg: pkg as Arm['pkg'], kin, params, scale }
}

const rowsOf = (v: unknown): number[][] => (Array.isArray(v) ? (v as number[][]).filter((r) => Array.isArray(r)) : [])

/** one of the arm's collision boxes at a pose, in the robot's own frame, scaled and shrunk by TOUCH */
interface LocalSolid {
  link: string
  c: Vec3
  he: Vec3
  quat: Quat
}

/** The arm's collision boxes at a joint row, in the robot's own frame: the bodies of the links its joints move, or,
 *  for an arm drawn from a model with no collider on them (the built-in six-axis robot), its skeleton. */
function armSolidsLocal(arm: Arm, row: readonly number[]): LocalSolid[] {
  const values = Object.fromEntries(arm.kin.joints.map((j, i) => [j.name, (row[i] ?? 0) / robotUnit(j.type)]))
  const k = arm.scale
  const geo = arm.pkg.geometry
  const moves = movedBy(geo)
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const bodies = rigSolids(geo, arm.params as RigParams, arm.params as Record<string, unknown>, values)
  if (!bodies.some((b) => moves(byName.get(b.link)!))) return skeleton(arm, values)
  return bodies.map((s) => ({
    link: s.link,
    c: [s.pos[0] * k, s.pos[1] * k, s.pos[2] * k],
    he: [Math.max(s.he[0] * k - TOUCH, 0), Math.max(s.he[1] * k - TOUCH, 0), Math.max(s.he[2] * k - TOUCH, 0)],
    quat: s.quat,
  }))
}

/** how far either side of its centre line a skeleton box reaches (m): slimmer than any arm, so it reports only an
 *  arm that is truly in a solid */
const SKELETON_RADIUS = 0.05

/** the rotation that turns +X onto the unit vector `d` */
function fromX(d: Vec3): Quat {
  const w = 1 + d[0]
  if (w < 1e-9) return [0, 0, 1, 0]
  const q: Quat = [0, -d[2], d[1], w]
  const n = Math.hypot(q[0], q[1], q[2], q[3])
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n]
}

/** An arm's skeleton: a slim box from each of its joints to the next, and from the last to its grip point. */
function skeleton(arm: Arm, values: Record<string, number>): LocalSolid[] {
  const poses = rigWorldPoses(arm.pkg.geometry, values, undefined, arm.scale, arm.params as RigParams)
  const points = [...arm.kin.joints.map((j) => ({ link: j.link, at: poses.get(j.link)?.pos })), { link: arm.kin.end, at: poses.get(arm.kin.end)?.pos }]
  const out: LocalSolid[] = []
  let from: { link: string; at: Vec3 } | null = null
  for (const p of points) {
    if (!p.at) continue
    const at: Vec3 = [p.at[0], p.at[1], p.at[2]]
    if (from) {
      const d = sub(at, from.at)
      const len = Math.hypot(d[0], d[1], d[2])
      if (len > 1e-3) {
        out.push({
          link: from.link,
          c: [(at[0] + from.at[0]) / 2, (at[1] + from.at[1]) / 2, (at[2] + from.at[2]) / 2],
          he: [len / 2, SKELETON_RADIUS, SKELETON_RADIUS],
          quat: fromX([d[0] / len, d[1] / len, d[2] / len]),
        })
      }
    }
    from = { link: p.link, at }
  }
  return out
}

/** the rotation that turns +Y onto the unit vector `d` */
function fromY(d: Vec3): Quat {
  const w = 1 + d[1]
  if (w < 1e-9) return [1, 0, 0, 0]
  const q: Quat = [d[2], 0, -d[0], w]
  const n = Math.hypot(q[0], q[1], q[2], q[3])
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n]
}

/**
 * The load a closed grip carries at a joint row, in the robot's own frame: a box of `size` (x, height, z) hanging from
 * the grip point along the tool's approach (straight down without a tool frame). Which way the load turns under the
 * tool is not known here, so its plan is a square of its longer side.
 */
function loadLocal(arm: Arm, row: readonly number[], size: Vec3): LocalSolid {
  const values = Object.fromEntries(arm.kin.joints.map((j, i) => [j.name, (row[i] ?? 0) / robotUnit(j.type)]))
  const poses = rigWorldPoses(arm.pkg.geometry, values, undefined, arm.scale, arm.params as RigParams)
  const grip = poses.get(arm.kin.end)!.pos
  const ap = arm.kin.approach ? poses.get(arm.kin.approach.link) : undefined
  const dir: Vec3 = ap && arm.kin.approach ? qApply(ap.quat, arm.kin.approach.axis) : [0, -1, 0]
  const h = size[1]
  const side = Math.max(size[0], size[2])
  return {
    link: ROBOT_LOAD,
    c: [grip[0] + (dir[0] * h) / 2, grip[1] + (dir[1] * h) / 2, grip[2] + (dir[2] * h) / 2],
    he: [Math.max(side / 2 - TOUCH, 0), Math.max(h / 2 - TOUCH, 0), Math.max(side / 2 - TOUCH, 0)],
    quat: fromY([-dir[0], -dir[1], -dir[2]]),
  }
}

/** the arm's boxes at a pose, and its load's when the grip holds one and its size is known */
function poseSolidsLocal(arm: Arm, pose: RobotPose, load: Vec3 | null): LocalSolid[] {
  const solids = armSolidsLocal(arm, pose.row)
  if (pose.holding && load) solids.push(loadLocal(arm, pose.row, load))
  return solids
}

/** those boxes where the robot stands */
function placed(arm: Arm, local: readonly LocalSolid[]): { link: string; box: Obb; min: Vec3; max: Vec3 }[] {
  const place = placeOf(arm.part)
  return local.map((s) => {
    const box = obb(place.at(s.c), s.he, qMul(place.quat, s.quat))
    return { link: s.link, box, ...extentOf(box) }
  })
}

/**
 * How far (m) a point of the arm, or of the load it carries, can travel per radian of each controller joint (per metre
 * of a sliding joint, 1): the farthest it can stand from that joint's axis in any pose. For each joint, the distances
 * from it to each joint after it along the chain, plus how far that joint's own solids (and the grip's load) reach from
 * it. Those distances are fixed by the links, whatever the pose, so the bound holds all along a move.
 */
function jointReach(arm: Arm, load: Vec3 | null): number[] {
  const geo = arm.pkg.geometry
  const joints = arm.kin.joints
  const zero = joints.map(() => 0)
  const poses = rigWorldPoses(geo, {}, undefined, arm.scale, arm.params as RigParams)
  const parent = new Map(geo.links.map((l) => [l.name, l.parent]))
  const jointOf = new Map(joints.map((j, i) => [j.link, i]))
  // the last controller joint above a link: the one whose turn moves it with nothing after it
  const ownJoint = (link: string): number => {
    for (let l: string | undefined = link; l !== undefined; l = parent.get(l)) {
      const i = jointOf.get(l)
      if (i !== undefined) return i
    }
    return -1
  }
  const origin = (i: number): Vec3 => {
    const p = poses.get(joints[i]!.link)?.pos
    return p ? [p[0], p[1], p[2]] : [0, 0, 0]
  }
  const len = (v: Vec3): number => Math.hypot(v[0], v[1], v[2])
  const own = joints.map(() => 0)
  for (const sol of armSolidsLocal(arm, zero)) {
    const i = ownJoint(sol.link)
    if (i >= 0) own[i] = Math.max(own[i]!, len(sub(sol.c, origin(i))) + len(sol.he) + TOUCH * 2)
  }
  const grip = poses.get(arm.kin.end)?.pos
  const gi = ownJoint(arm.kin.end)
  if (grip && gi >= 0) own[gi] = Math.max(own[gi]!, len(sub([grip[0], grip[1], grip[2]], origin(gi))) + (load ? len(load) : 0))
  return joints.map((_, i) => {
    let best = own[i]!
    let along = 0
    for (let k = i + 1; k < joints.length; k++) {
      along += len(sub(origin(k), origin(k - 1)))
      best = Math.max(best, along + own[k]!)
    }
    return best
  })
}

/**
 * The poses a robot's taught motion takes it through: its idle pose, every waypoint, every slot of a Move in pattern,
 * and the moves of each job, sampled. A job's first move is taken from the idle pose and from where each job ends,
 * since a program may run them in any order. A Move by index is read at its base waypoint only: the index is the
 * program's. A move made after a Grip closes and before it opens is `holding`, and so is where it ends. A straight-line
 * move is read along the path the controller solves for it (robotLine.ts); one the arm cannot follow goes into
 * `unfollowable`, naming its job and step, and is not sampled.
 */
export function robotPoses(arm: Arm, load: Vec3 | null = null, unfollowable: string[] = []): RobotPose[] {
  const { kin, params } = arm
  const reach = jointReach(arm, load)
  const n = kin.joints.length
  const waypoints = rowsOf(params.waypoints)
  const names = typeof params.waypointNames === 'string' ? params.waypointNames.split('\n') : []
  const wpName = (i: number): string => `waypoint ${i}${names[i] ? ` (${names[i]})` : ''}`
  const rest = rowsOf(params.pose)[0] ?? new Array<number>(n).fill(0)
  const out: RobotPose[] = [{ where: 'at rest', row: [...rest] }]
  waypoints.forEach((row, i) => out.push({ where: `at ${wpName(i)}`, row: [...row] }))

  const decl = declOf.get(arm.pkg) ?? robotDeclOfScript(arm.pkg.behavior)
  const slot = decl ? robotSlotSolver(arm.pkg.geometry, decl, params) : null
  const line = decl ? robotLineSolver(arm.pkg.geometry, decl, params) : null
  const pattern = robotPatternOf(params)
  const slots = pattern ? Math.min(robotPatternSlots(pattern), MAX_SLOTS) : 0
  const limits = kin.joints.map((j) => {
    const [lo, hi] = jointLimits(j, params as RigParams)
    const u = robotUnit(j.type)
    return { lo: lo * u, hi: hi * u, revolute: j.type !== 'prismatic' }
  })
  /** where a joint lands moving from `from` toward `to`, as the controller plans it (robotController startMove) */
  const landing = (from: readonly number[], to: readonly number[]): number[] =>
    from.map((f, i) => {
      const raw = to[i] ?? f
      const l = limits[i]!
      const inside = (v: number): boolean => v >= l.lo && v <= l.hi
      let diff = ((raw - f + 180) % 360) - 180
      if (diff < -180) diff += 360
      const wrapped = l.revolute ? f + diff : raw
      return inside(raw) ? raw : inside(wrapped) ? wrapped : Math.min(Math.max(raw, l.lo), l.hi)
    })

  // each job's targets in order, one list per pattern slot when the job moves in a pattern
  const jobs = new Map<number, number[][]>()
  for (const r of rowsOf(params.jobs)) {
    const job = r[0]!
    if (!jobs.has(job)) jobs.set(job, [])
    jobs.get(job)!.push(r)
  }
  /** a place a job moves to; `line` when the move there runs straight, with the job step that asks for it (from 1) */
  type Target = { row: number[]; name: string; holding?: boolean; line?: number }
  const runs: { job: number; label: string; targets: Target[] }[] = []
  for (const [job, steps] of [...jobs].sort((a, b) => a[0] - b[0])) {
    const patterned = steps.some((s) => s[1] === ROBOT_OP.movePattern)
    for (let index = 0; index < (patterned ? Math.max(slots, 1) : 1); index++) {
      const targets: Target[] = []
      let holding = false
      for (const [k, [, op, a = 0, corner = 0]] of steps.entries()) {
        const straight = robotMoveIsLine(corner) ? { line: k + 1 } : {}
        if (op === ROBOT_OP.grip) holding = a === 1
        if (op === ROBOT_OP.move || op === ROBOT_OP.moveIndexed) {
          const row = waypoints[a]
          if (row) targets.push({ row, name: wpName(a), holding, ...straight })
        } else if (op === ROBOT_OP.movePattern && slot) {
          const taught = waypoints[a]
          if (!taught) continue
          const s = slot(taught, index)
          if ('row' in s) {
            targets.push({ row: s.row, name: `slot ${index} of ${wpName(a)}`, holding, ...straight })
            if (index > 0) out.push({ where: `at slot ${index} of ${wpName(a)}`, row: s.row })
          }
        }
      }
      if (targets.length > 0) runs.push({ job, label: patterned ? `job ${job}, slot ${index}` : `job ${job}`, targets })
    }
  }
  // a job starts with its grip open, wherever it starts from
  const starts: Target[] = [{ row: [...rest], name: 'rest' }]
  for (const run of runs) starts.push({ ...run.targets[run.targets.length - 1]!, holding: false })
  /** the farthest (m) any point travels from row a to row b: each joint's turn (radians, or metres) times its reach */
  const travelOf = (a: readonly number[], b: readonly number[]): number => {
    let travel = 0
    b.forEach((g, i) => {
      const d = Math.abs(g - (a[i] ?? 0))
      travel += kin.joints[i]!.type === 'prismatic' ? d / 1000 : ((d * Math.PI) / 180) * reach[i]!
    })
    return travel
  }
  const sample = (from: Target, to: Target, label: string): number[] => {
    let goal = landing(from.row, to.row)
    // a straight-line move runs the solved path; one the arm cannot follow fails at that step when the job runs
    let path: RobotPath | undefined
    if (to.line !== undefined && line) {
      const solved = line(from.row, goal)
      if ('error' in solved) {
        unfollowable.push(`${label}, step ${to.line}: the straight line from ${from.name} to ${to.name} cannot be followed (${solved.error})`)
        return goal
      }
      path = solved.path
      goal = robotPathRow(path, 1)
    }
    // along a line, the joints' travel between its solved rows, summed
    let travel = path ? 0 : travelOf(from.row, goal)
    if (path) {
      let prev = robotPathRow(path, 0)
      for (let k = 1; k < path.count; k++) {
        const row = robotPathRow(path, k / (path.count - 1))
        travel += travelOf(prev, row)
        prev = row
      }
    }
    const stretches = Math.min(MAX_SAMPLES, Math.max(1, Math.ceil(travel / STRETCH)))
    const carrying = to.holding === true
    const where = carrying ? `moving from ${from.name} to ${to.name} in ${label}, carrying its load` : `moving from ${from.name} to ${to.name} in ${label}`
    const whole: Stretch = { from: from.row, goal, ...(path ? { path } : {}), t0: 0, t1: 1 }
    const at = (t: number): number[] => stretchRow(whole, t)
    for (let s = 0; s < stretches; s++) {
      const t0 = s / stretches
      const t1 = (s + 1) / stretches
      out.push({ where, row: at(t0), sweep: travel / stretches, stretch: { ...whole, t0, t1 }, ...(carrying ? { holding: true } : {}) })
    }
    // a move that carries a load is checked where it ends too: the waypoints are listed without it
    if (carrying) out.push({ where, row: at(1), holding: true })
    return goal
  }
  const seen = new Set<string>()
  for (const run of runs) {
    for (const start of starts) {
      const key = `${start.row.join(',')}>${run.targets[0]!.row.join(',')}`
      if (seen.has(key)) continue
      seen.add(key)
      sample(start, run.targets[0]!, run.label)
    }
    let at = run.targets[0]!
    for (const to of run.targets.slice(1)) {
      const key = `${at.row.join(',')}>${to.row.join(',')}`
      const goal = seen.has(key) ? to.row : sample(at, to, run.label)
      seen.add(key)
      at = { row: goal, name: to.name, holding: to.holding }
    }
  }
  return out
}

/** a pose's boxes in the robot's frame, and, once a stretch from it has been sampled finely, those samples' */
interface LocalPose {
  pose: RobotPose
  solids: LocalSolid[]
  fine?: LocalSolid[][]
}
type Posed = { pose: RobotPose; solids: ReturnType<typeof placed>; local?: LocalPose }[]
// Kept per object a scene edit replaces only for the parts it touches: Problems runs this check on every edit. The
// arm's poses (most of the cost: a pattern's slots are solved by inverse kinematics) are kept by its params object
// and package, so dragging the robot only places them again, and a part's solids by the part and its package.
const posedOf = new WeakMap<object, { pkg: PartPackage; load: string; local: LocalPose[]; unfollowable: string[] }>()
const obstaclesKept = new WeakMap<PartInstance, { pkg: PartPackage; solids: Obstacle[] }>()

function keptObstacles(part: PartInstance, pkg: PartPackage): Obstacle[] {
  const kept = obstaclesKept.get(part)
  if (kept && kept.pkg === pkg) return kept.solids
  const solids = obstaclesOf(part, pkg)
  obstaclesKept.set(part, { pkg, solids })
  return solids
}

/** Every clash of a robot's arm with the solids of the other parts, over `poses`. */
function clashesOver(arm: Arm, poses: readonly RobotPose[], parts: readonly PartInstance[]): RobotClash[] {
  return clashesOfPosed(arm, poses.map((p) => ({ pose: p, solids: placed(arm, poseSolidsLocal(arm, p, null)) })), parts, null)
}

function clashesOfPosed(arm: Arm, all: Posed, parts: readonly PartInstance[], load: Vec3 | null): RobotClash[] {
  // the space the arm sweeps, to leave out parts nowhere near it
  const reachMin: Vec3 = [Infinity, Infinity, Infinity]
  const reachMax: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const { pose, solids } of all) {
    const grow = pose.sweep ?? 0
    for (const s of solids) {
      for (let k = 0; k < 3; k++) {
        reachMin[k] = Math.min(reachMin[k]!, s.min[k]! - grow)
        reachMax[k] = Math.max(reachMax[k]!, s.max[k]! + grow)
      }
    }
  }
  const apart = (aMin: Vec3, aMax: Vec3, bMin: Vec3, bMax: Vec3): boolean =>
    aMin[0] > bMax[0] || bMin[0] > aMax[0] || aMin[1] > bMax[1] || bMin[1] > aMax[1] || aMin[2] > bMax[2] || bMin[2] > aMax[2]
  const near: Obstacle[] = []
  for (const other of parts) {
    if (other === arm.part || other.type !== 'part') continue
    const pkg = getPackage(other.packageId)
    if (!pkg || isCargoPackage(pkg)) continue
    for (const o of keptObstacles(other, pkg)) if (!apart(o.min, o.max, reachMin, reachMax)) near.push(o)
  }
  const out: RobotClash[] = []
  if (near.length === 0) return out
  const test = (solids: ReturnType<typeof placed>, where: string): void => {
    for (const s of solids) {
      for (const o of near) {
        if (apart(s.min, s.max, o.min, o.max) || !overlaps(s.box, o.box)) continue
        out.push({ partId: o.partId, solid: o.solid, link: s.link, where })
      }
    }
  }
  for (const { pose, solids, local } of all) {
    const grow = pose.sweep ?? 0
    if (grow <= SAMPLE_STEP || !pose.stretch) {
      test(solids, pose.where)
      continue
    }
    // the stretch whole: every point of it lies within `grow` of where it starts
    const meets = solids.some((s) => {
      const lo: Vec3 = [s.min[0] - grow, s.min[1] - grow, s.min[2] - grow]
      const hi: Vec3 = [s.max[0] + grow, s.max[1] + grow, s.max[2] + grow]
      const grown: Obb = { c: s.box.c, he: [s.box.he[0] + grow, s.box.he[1] + grow, s.box.he[2] + grow], axes: s.box.axes }
      return near.some((o) => !apart(lo, hi, o.min, o.max) && overlaps(grown, o.box))
    })
    if (!meets) continue
    // near a solid: sample it finely, kept with the pose (the samples are in the robot's frame, so a drag reuses them)
    const { t0, t1 } = pose.stretch
    let fine = local?.fine
    if (!fine) {
      const n = Math.min(MAX_SAMPLES, Math.ceil(grow / SAMPLE_STEP))
      fine = []
      for (let j = 0; j < n; j++) {
        const t = t0 + ((t1 - t0) * j) / n
        fine.push(poseSolidsLocal(arm, { where: pose.where, row: stretchRow(pose.stretch, t), ...(pose.holding ? { holding: true } : {}) }, load))
      }
      if (local) local.fine = fine
    }
    for (const f of fine) test(placed(arm, f), pose.where)
  }
  return out
}

/** Where a robot's taught motion takes its arm, or the load it carries, through another part's solids: one entry per
 *  robot link (or {@link ROBOT_LOAD}), solid and pose. `load` is the size (x, height, z, m) of what its grip carries,
 *  the product that reaches it; without one the load is not checked. Empty for a part that is not a robot. */
export function robotClashes(robot: PartInstance, parts: readonly PartInstance[], load: Vec3 | null = null): RobotClash[] {
  const arm = armOf(robot)
  if (!arm) return []
  const kept = keptPoses(arm, load)
  return clashesOfPosed(arm, kept.local.map((p) => ({ pose: p.pose, solids: placed(arm, p.solids), local: p })), parts, load)
}

function keptPoses(arm: Arm, load: Vec3 | null): { local: LocalPose[]; unfollowable: string[] } {
  const key: object = arm.part.params ?? arm.part
  const loadKey = load ? load.join(',') : ''
  let kept = posedOf.get(key)
  if (!kept || kept.pkg !== arm.pkg || kept.load !== loadKey) {
    const unfollowable: string[] = []
    const local = robotPoses(arm, load, unfollowable).map((p) => ({ pose: p, solids: poseSolidsLocal(arm, p, load) }))
    kept = { pkg: arm.pkg, load: loadKey, local, unfollowable }
    posedOf.set(key, kept)
  }
  return kept
}

/** The straight-line moves a robot's jobs make that its arm cannot follow, one line each naming the job and step. The
 *  run fails that step; this says so where the job is taught. Empty for a part that is not a robot. */
export function robotUnfollowableLines(robot: PartInstance, load: Vec3 | null = null): string[] {
  const arm = armOf(robot)
  return arm ? keptPoses(arm, load).unfollowable : []
}

/** Where one joint row puts a robot's arm through another part's solids (solve-robot-pose's answer). */
export function robotRowClashes(robot: PartInstance, row: readonly number[], parts: readonly PartInstance[], where = 'at the solved pose'): RobotClash[] {
  const arm = armOf(robot)
  return arm ? clashesOver(arm, [{ where, row: [...row] }], parts) : []
}

/** What a joint row's arm stands in, one line per robot link and solid: `"link_3" in sideBelt's "guard"`. Empty when
 *  the pose is clear, or the part is not a robot. */
export function rowPassesThrough(robot: PartInstance, row: readonly number[], parts: readonly PartInstance[]): string[] {
  const lines = robotRowClashes(robot, row, parts).map((c) => `"${c.link}" in ${c.partId}'s "${c.solid}"`)
  return [...new Set(lines)]
}

/**
 * What `row`, taught as waypoint `waypoint`, makes a robot pass through: the clashes of {@link robotClashes} at that
 * waypoint, at the pattern slots built on it, and on every move its jobs make into or out of it, with the load hung
 * under the tool on a move that carries one. Clashes elsewhere in its motion are not the row's and are left out.
 * Without a waypoint, the pose alone. One line per robot link, solid and place, as `"link_3" in sideBelt's "guard"
 * moving from waypoint 0 to waypoint 1 in job 1`. Empty = the row is clear. The solver takes only a row that answers
 * empty (robotPoseSolve.ts).
 */
export function rowClashJudge(robot: PartInstance, parts: readonly PartInstance[], waypoint: number | undefined, load: Vec3 | null): (row: readonly number[]) => string[] {
  const others = parts.filter((p) => p.id !== robot.id)
  const line = (c: RobotClash): string => `"${c.link}" in ${c.partId}'s "${c.solid}" ${c.where}`
  if (waypoint === undefined) return (row) => [...new Set(robotRowClashes(robot, row, [robot, ...others]).map(line))]
  // a place that names this waypoint: "waypoint 1" and "waypoint 1 (Above pick)", not "waypoint 12"
  const mine = new RegExp(`\\bwaypoint ${waypoint}(?!\\d)`)
  return (row) => {
    const waypoints = rowsOf((robot.params as Record<string, unknown> | undefined)?.waypoints).map((r) => [...r])
    waypoints[waypoint] = [...row]
    const taught = { ...robot, params: { ...robot.params, waypoints } } as PartInstance
    // the taught robot stands in the parts in place of the robot, so the line graph still joins it to what it serves
    return [...new Set(robotClashes(taught, [taught, ...others], load).filter((c) => mine.test(c.where)).map(line))]
  }
}

/** Is this part a robot this check reads (a rig that declares the robot controller)? */
export const isRobot = (part: PartInstance): boolean => armOf(part) !== null
