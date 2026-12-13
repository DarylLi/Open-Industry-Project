// Decks laid along a curve: a chain of straight `conveys` links, each running along its own +X, that turns as it goes
// (the slats of an imported spiral, a ring of short belts). Driven along each deck's +X, cargo follows the path but
// keeps its heading: it lags the turn, rides the outer rail and arrives crosswise. A real chain or slat spiral turns
// the load with the slat it stands on. So each deck inside such a curve is driven as a turn about the curve's centre
// (an arc facet, which also spins what it carries), the way a swept deck's curved row is (sweepPath.ts sweepRowDrive).
// The curve is found from the decks' rest poses, once, when the part is built.
import type { Quat, Vec3 } from '../core/rig/rigPose'

/** a static conveying deck as built: its world centre and orientation, and its half length along its local +X */
export interface DeckPose {
  c: Vec3
  q: Quat
  hx: number
}

/** how a deck inside a curve is driven, per m/s of commanded deck speed along its +X */
export interface DeckCurve {
  /** the centre of turn, world X/Z */
  cx: number
  cz: number
  /** rad/s of turn per m/s of deck speed (+ = counter-clockwise seen from above) */
  omegaPerSpeed: number
  /** the height the deck climbs per radian of turn (its pitch) */
  rise: number
}

/** the most two neighbouring decks of a curve may turn from one to the next. The slats of a modelled spiral turn 5 to
 *  10 degrees each; two belts meeting at a larger angle are a corner, and a corner does not turn the load. */
export const CURVE_MAX_JOINT_TURN = (20 * Math.PI) / 180
/** a joint turning less than this is straight */
const CURVE_MIN_JOINT_TURN = (0.5 * Math.PI) / 180

function rot(q: Quat, x: number, y: number, z: number): Vec3 {
  const [qx, qy, qz, qw] = q
  const tx = 2 * (qy * z - qz * y)
  const ty = 2 * (qz * x - qx * z)
  const tz = 2 * (qx * y - qy * x)
  return [x + qw * tx + (qy * tz - qz * ty), y + qw * ty + (qz * tx - qx * tz), z + qw * tz + (qx * ty - qy * tx)]
}

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a))
}

interface Facts {
  f: Vec3
  /** the plan heading of +X: atan2(-fz, fx), + turns left */
  h: number
  /** the plan share of +X */
  plan: number
  start: Vec3
  end: Vec3
  len: number
}

/**
 * The curve each deck lies in, or null for a deck that is not inside one. Two decks are neighbours when one's end
 * meets the other's start (within a quarter of the shorter deck's length) and they run the same way within
 * {@link CURVE_MAX_JOINT_TURN}; each deck takes at most one neighbour at either end, the nearest, and only when that
 * deck takes it back. A deck inside a curve has a neighbour at both ends and turns the same way at both joints. It
 * turns by half of each joint's turn over its own length, so the decks at the two ends of a chain (an infeed and an
 * outfeed straight) stay straight.
 */
export function deckCurves(decks: readonly (DeckPose | null)[]): (DeckCurve | null)[] {
  const facts: (Facts | null)[] = decks.map((d) => {
    if (!d) return null
    const f = rot(d.q, 1, 0, 0)
    const up = rot(d.q, 0, 1, 0)
    const plan = Math.hypot(f[0], f[2])
    if (up[1] < 0.5 || plan < 0.5) return null // stood on its edge or steeper than 60 degrees: never a curve's deck
    return {
      f,
      h: Math.atan2(-f[2], f[0]),
      plan,
      start: [d.c[0] - f[0] * d.hx, d.c[1] - f[1] * d.hx, d.c[2] - f[2] * d.hx],
      end: [d.c[0] + f[0] * d.hx, d.c[1] + f[1] * d.hx, d.c[2] + f[2] * d.hx],
      len: 2 * d.hx,
    }
  })
  const n = facts.length
  const out: (DeckCurve | null)[] = new Array<DeckCurve | null>(n).fill(null)
  if (n < 3) return out
  const gap = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
  const joins = (a: Facts, b: Facts): number => {
    if (Math.abs(wrap(b.h - a.h)) > CURVE_MAX_JOINT_TURN) return Infinity
    const d = gap(a.end, b.start)
    return d <= 0.25 * Math.min(a.len, b.len) ? d : Infinity
  }
  // each deck's nearest next and previous deck
  const next = new Array<number>(n).fill(-1)
  const prev = new Array<number>(n).fill(-1)
  const nextGap = new Array<number>(n).fill(Infinity)
  const prevGap = new Array<number>(n).fill(Infinity)
  for (let i = 0; i < n; i++) {
    const a = facts[i]
    if (!a) continue
    for (let j = 0; j < n; j++) {
      const b = facts[j]
      if (j === i || !b) continue
      const d = joins(a, b)
      if (d < nextGap[i]!) {
        nextGap[i] = d
        next[i] = j
      }
      if (d < prevGap[j]!) {
        prevGap[j] = d
        prev[j] = i
      }
    }
  }
  for (let i = 0; i < n; i++) {
    const a = facts[i]
    const p = prev[i]!
    const s = next[i]!
    if (!a || p < 0 || s < 0 || next[p] !== i || prev[s] !== i) continue
    const turnIn = wrap(a.h - facts[p]!.h)
    const turnOut = wrap(facts[s]!.h - a.h)
    if (Math.abs(turnIn) < CURVE_MIN_JOINT_TURN || Math.abs(turnOut) < CURVE_MIN_JOINT_TURN || Math.sign(turnIn) !== Math.sign(turnOut)) continue
    // turn per metre of plan travel over this deck
    const k = (turnIn + turnOut) / 2 / (a.len * a.plan)
    const c = decks[i]!.c
    const fx = a.f[0] / a.plan
    const fz = a.f[2] / a.plan
    // the centre lies to the deck's left at 1/k: omega x (p - centre) at the deck's centre is then the plan speed
    // along its +X (omega = plan speed x k)
    out[i] = { cx: c[0] + fz / k, cz: c[2] - fx / k, omegaPerSpeed: a.plan * k, rise: a.f[1] / (a.plan * k) }
  }
  return out
}
