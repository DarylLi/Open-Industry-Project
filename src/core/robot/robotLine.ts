// A robot's straight-line move: the grip point travels the straight line from where the move starts to where the
// waypoint puts it, and the tool turns evenly from the one orientation to the other (slerp). A joint move (the
// default) runs every joint on one profile, and its grip point follows whatever curve the joints trace, which can
// stray tens of millimetres from the line between two close poses. A line is what lowering into a case needs.
//
// The line is solved once per move, before the arm sets off: the robot's IK (robotIk.ts) at points SAMPLE_MM apart
// along it, each solve starting from the one before, so the arm keeps the configuration it starts in. The controller
// then runs a trapezoidal profile on the path's length and reads the joints off the solved rows (robotController.ts),
// so a step costs a lookup and not a solve. A line the arm cannot follow (a point out of reach, a joint at its limit,
// a point too near a singularity where a joint would have to spin, or an end in another configuration than the
// waypoint was taught in) is refused with the reason, and the step fails: the arm never falls back to a joint move
// the author did not ask for.

import type { RigGeometry } from '../parts/partPackage'
import { jointLimits, qApply, rigWorldPoses, type Quat, type RigParams, type Vec3 } from '../rig/rigPose'
import { robotPathJoint, robotUnit, type RobotDecl, type RobotPath } from './robotController'
import { robotKinematicsOf, solveRobotIk, type RobotIkGoal } from './robotIk'

/** The solved rows lie this far apart along the line (mm). A joint row between two is interpolated, which strays
 *  from the line by a few micrometres at this spacing. */
const SAMPLE_MM = 5
/** the most rows a line is solved at: a longer line spaces them further apart */
const MAX_SAMPLES = 600
/** a solved point that misses the line by more than this (m), or turns the tool by more (rad), is out of reach */
const LINE_MISS = 0.0005
const LINE_TURN = (0.5 * Math.PI) / 180
/** a joint that would turn faster than this along the line (degrees, or millimetres, per millimetre of the line) means
 *  the line passes through or beside a singularity */
const SINGULAR_RATE = 2
/** the end of the solved line must stand this close to the taught row in every joint (degrees, or millimetres) */
const END_MATCH = 1
/** The turn of the tool counts as the distance a point this far from the grip travels (m per rad), so a move that only
 *  turns the tool has a length to time. */
const TURN_RADIUS = 0.1
/** lines kept per robot; past this the cache starts again */
const CACHE_SIZE = 256

/** A straight line solved, or why the arm cannot follow it. */
export type RobotLine = { path: RobotPath } | { error: string }

/** The joint row (the controller's units) a straight-line move stands at a fraction `u` of the way along its path, as
 *  the controller reads it: for a check that samples the moves a job makes. */
export function robotPathRow(path: RobotPath, u: number): number[] {
  const n = path.rows.length / path.count
  return Array.from({ length: n }, (_, i) => robotPathJoint(path, n, i, u))
}

const X_AXIS: Vec3 = [1, 0, 0]
const Z_AXIS: Vec3 = [0, 0, 1]

function slerp(a: Quat, b: Quat, t: number): Quat {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
  const s: Quat = d < 0 ? [-b[0], -b[1], -b[2], -b[3]] : b
  d = Math.abs(d)
  if (d > 0.9995) {
    const q: Quat = [a[0] + (s[0] - a[0]) * t, a[1] + (s[1] - a[1]) * t, a[2] + (s[2] - a[2]) * t, a[3] + (s[3] - a[3]) * t]
    const l = Math.hypot(q[0], q[1], q[2], q[3])
    return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]
  }
  const th = Math.acos(d)
  const k0 = Math.sin((1 - t) * th) / Math.sin(th)
  const k1 = Math.sin(t * th) / Math.sin(th)
  return [a[0] * k0 + s[0] * k1, a[1] * k0 + s[1] * k1, a[2] * k0 + s[2] * k1, a[3] * k0 + s[3] * k1]
}

/** the angle between two orientations (rad) */
const quatAngle = (a: Quat, b: Quat): number => 2 * Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3])))

/**
 * The straight-line solver for a robot rig: `(from row, to row)` in the controller's units to the joint rows along the
 * line between the grip points they give, or why the arm cannot follow it. Null when the rig has no robot joints.
 * Answers are kept, so a line a job runs again is solved once (its params do not change: an edit builds a new one).
 *
 * The tool's orientation is held along the line on an arm of six joints or more. An arm with fewer cannot hold it
 * whole, so it holds only the way the tool points (when it has a tool), or nothing.
 */
export function robotLineSolver(geometry: RigGeometry, decl: RobotDecl, params: Readonly<Record<string, unknown>>): ((from: readonly number[], to: readonly number[]) => RobotLine) | null {
  const kin = robotKinematicsOf(geometry, decl, params)
  if (!kin) return null
  const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
  const rig = params as RigParams
  const joints = kin.joints
  const n = joints.length
  const units = joints.map((j) => robotUnit(j.type))
  // the link whose orientation the line holds, and the axes held: the tool's approach and a second axis square to it
  const link = kin.approach?.link ?? kin.end
  const pointAxis = kin.approach?.axis ?? Z_AXIS
  const holdWhole = n >= 6
  const holdPoint = holdWhole || kin.approach !== null
  const label = (i: number): string => `joint ${i + 1} (${joints[i]!.name})`
  const cache = new Map<string, RobotLine>()

  const native = (row: readonly number[]): Record<string, number> => Object.fromEntries(joints.map((j, i) => [j.name, (row[i] ?? 0) / units[i]!]))
  const toolOf = (values: Record<string, number>): { pos: Vec3; quat: Quat } | null => {
    const poses = rigWorldPoses(geometry, values, undefined, scale, rig)
    const grip = poses.get(kin.end)
    const held = poses.get(link)
    return grip && held ? { pos: grip.pos, quat: held.quat } : null
  }

  const solve = (from: readonly number[], to: readonly number[]): RobotLine => {
    const v0 = native(from)
    const a = toolOf(v0)
    const b = toolOf(native(to))
    if (!a || !b) return { error: 'the robot has no grip point to move along a line' }
    const span: Vec3 = [b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2]]
    const distance = Math.hypot(span[0], span[1], span[2])
    const turn = holdPoint ? quatAngle(a.quat, b.quat) : 0
    const lengthM = Math.max(distance, turn * TURN_RADIUS)
    const length = lengthM * 1000
    const count = Math.min(MAX_SAMPLES, Math.max(1, Math.ceil(length / SAMPLE_MM)))
    const rows = new Float64Array((count + 1) * n)
    for (let i = 0; i < n; i++) rows[i] = from[i] ?? 0
    const rate = new Array<number>(n).fill(0)
    const goal: Omit<RobotIkGoal, 'seed' | 'target'> = { geometry, params: rig, scale, joints: joints.map((j) => j.name), end: kin.end }
    let values = v0
    const spacing = length / count
    for (let k = 1; k <= count; k++) {
      const t = k / count
      const q = slerp(a.quat, b.quat, t)
      const target: Vec3 = [a.pos[0] + span[0] * t, a.pos[1] + span[1] * t, a.pos[2] + span[2] * t]
      // each point starts from the one before, moved on by the joint move's share of a step, which keeps an arm with a
      // joint to spare on the joint move's way through its family of poses
      const seed: Record<string, number> = { ...values }
      joints.forEach((j, i) => {
        seed[j.name] = values[j.name]! + ((to[i] ?? 0) - (from[i] ?? 0)) / units[i]! / count
      })
      const r = solveRobotIk({
        ...goal,
        target,
        seed,
        ...(holdPoint ? { approach: { link, axis: pointAxis, toward: qApply(q, pointAxis) } } : {}),
        ...(holdWhole ? { face: { link, axis: X_AXIS, toward: qApply(q, X_AXIS) } } : {}),
      })
      const along = Math.round(spacing * k)
      if (r.miss > LINE_MISS || r.turn > LINE_TURN) {
        // a joint stopped at its limit is the usual reason a point in reach of the arm is out of reach of the line
        const stuck = joints.findIndex((j) => {
          const [lo, hi] = jointLimits(j, rig)
          const v = r.values[j.name]!
          return v <= lo + 1e-6 || v >= hi - 1e-6
        })
        const why = stuck >= 0 ? `${label(stuck)} is at its limit` : 'the arm cannot reach it in the configuration it starts in'
        return { error: `the straight line leaves the arm's reach ${along} mm along it (${why}; the grip misses the line by ${(r.miss * 1000).toFixed(1)} mm${r.turn > LINE_TURN ? `, the tool by ${((r.turn * 180) / Math.PI).toFixed(1)}°` : ''})` }
      }
      for (let i = 0; i < n; i++) {
        const v = r.values[joints[i]!.name]! * units[i]!
        const step = Math.abs(v - rows[(k - 1) * n + i]!)
        if (spacing > 0 && step / spacing > SINGULAR_RATE) {
          return { error: `the straight line passes too near a singularity ${along} mm along it: ${label(i)} would turn ${step.toFixed(1)}${joints[i]!.type === 'prismatic' ? ' mm' : '°'} in ${spacing.toFixed(1)} mm of the line` }
        }
        rows[k * n + i] = v
        if (spacing > 0) rate[i] = Math.max(rate[i]!, step / spacing)
      }
      values = r.values
    }
    // the line ends where the waypoint puts the grip, and must end in the pose taught there: the same angles, or a
    // revolute joint a whole turn away (the same place), which it ends on
    for (let i = 0; i < n; i++) {
      const at = rows[count * n + i]!
      const want = to[i] ?? 0
      let d = at - want
      if (joints[i]!.type !== 'prismatic') d -= 360 * Math.round(d / 360)
      if (Math.abs(d) > END_MATCH) {
        return { error: `the straight line ends in another arm configuration than the waypoint was taught in (${label(i)} at ${at.toFixed(1)} where it was taught at ${want.toFixed(1)}): teach the waypoint in the configuration the arm starts in, or move to it with a joint move` }
      }
      rows[count * n + i] = at - d
    }
    return { path: { length, count: count + 1, rows, rate } }
  }

  return (from, to) => {
    const key = `${from.join(',')}>${to.join(',')}`
    const known = cache.get(key)
    if (known) return known
    if (cache.size >= CACHE_SIZE) cache.clear()
    const out = solve(from, to)
    cache.set(key, out)
    return out
  }
}
