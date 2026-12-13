import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT } from '../core/parts/partPackage'
import type { PartPackage } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { SCENE_VERSION } from '../core/types'
import type { SdkPart } from '../core/types'
import { deckCurves, type DeckPose } from './deckCurve'
import { SimWorld } from './world'

const Jolt = await initJolt()

/** yaw `h` about +Y (+ turns +X toward -Z), then a pitch `p` lifting +X */
function yawPitch(h: number, p: number): Quat {
  const cy = Math.cos(h / 2), sy = Math.sin(h / 2), cp = Math.cos(p / 2), sp = Math.sin(p / 2)
  // (0, sy, 0, cy) * (0, 0, sp, cp)
  return [sy * sp, sy * cp, cy * sp, cy * cp]
}

/** the slats of a left-hand helix about (0, -r) in plan, starting at the origin heading +X: `step` radians each */
function helixSlats(r: number, risePerTurn: number, turns: number, step: number): DeckPose[] {
  const grade = risePerTurn / (2 * Math.PI * r)
  const at = (phi: number): Vec3 => [r * Math.sin(phi), grade * r * phi, -r + r * Math.cos(phi)]
  const out: DeckPose[] = []
  for (let i = 0; i < Math.round((turns * 2 * Math.PI) / step); i++) {
    const a = at(i * step)
    const b = at((i + 1) * step)
    const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const len = Math.hypot(d[0], d[1], d[2])
    const h = Math.atan2(-d[2], d[0])
    const p = Math.atan2(d[1], Math.hypot(d[0], d[2]))
    out.push({ c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], q: yawPitch(h, p), hx: len / 2 })
  }
  return out
}

describe('decks laid along a curve', () => {
  it('a helix of pitched slats turns about its axis, at its pitch, with the straight ends left straight', () => {
    const r = 0.8
    const step = (5 * Math.PI) / 180
    const slats = helixSlats(r, 0.5, 1, step)
    // an infeed straight before the first slat and an outfeed after the last, listed out of path order
    const infeed: DeckPose = { c: [-0.5, 0, 0], q: [0, 0, 0, 1], hx: 0.5 }
    const last = slats[slats.length - 1]!
    const outfeed: DeckPose = { c: [last.c[0] + last.hx + 0.5, 0.5, 0], q: [0, 0, 0, 1], hx: 0.5 }
    const decks = [infeed, outfeed, ...slats]
    const curves = deckCurves(decks)
    expect(curves[0]).toBeNull()
    expect(curves[1]).toBeNull()
    const grade = 0.5 / (2 * Math.PI * r)
    // the chord of a 5 degree step sits inside the circle by r(1 - cos 2.5deg): its own radius
    const chordR = r * Math.cos(step / 2)
    for (let i = 1; i < slats.length - 1; i++) {
      const c = curves[i + 2]
      expect(c, `slat ${i}`).not.toBeNull()
      expect(c!.cx).toBeCloseTo(0, 2)
      expect(c!.cz).toBeCloseTo(-r, 2)
      // a turn of `step` per slat length, at the plan share of the speed
      const plan = 1 / Math.hypot(1, grade)
      expect(c!.omegaPerSpeed).toBeCloseTo((plan * step) / (2 * slats[i]!.hx * plan), 6)
      expect(c!.omegaPerSpeed * chordR).toBeCloseTo(plan, 2)
      // climbing grade x radius per radian
      expect(c!.rise).toBeCloseTo(grade * chordR, 3)
    }
  })

  it('a right-hand curve turns the other way', () => {
    const slats = helixSlats(0.8, 0, 0.25, (5 * Math.PI) / 180).map((d) => ({ ...d, c: [d.c[0], d.c[1], -d.c[2]] as Vec3, q: [-d.q[0], -d.q[1], d.q[2], d.q[3]] as Quat }))
    const c = deckCurves(slats)[5]!
    expect(c.omegaPerSpeed).toBeLessThan(0)
    expect(c.cz).toBeCloseTo(0.8, 2)
  })

  it('straight runs, a lone corner and decks that do not meet are not curves', () => {
    const along = (x: number, h = 0): DeckPose => ({ c: [x, 0, 0], q: yawPitch(h, 0), hx: 0.5 })
    expect(deckCurves([along(0), along(1), along(2)])).toEqual([null, null, null])
    // two 10 degree kinks the opposite way (an S), and belts 30 degrees apart (corners)
    const s = [along(0), { c: [1, 0, -0.04], q: yawPitch(0.17, 0), hx: 0.5 }, { c: [2, 0, -0.08], q: yawPitch(0, 0), hx: 0.5 }] as DeckPose[]
    expect(deckCurves(s)).toEqual([null, null, null])
    const corner = helixSlats(0.8, 0, 0.5, Math.PI / 6)
    expect(deckCurves(corner).every((c) => c === null)).toBe(true)
    // the same slats spread apart: they do not meet
    const apart = helixSlats(0.8, 0, 0.25, (5 * Math.PI) / 180).map((d) => ({ ...d, hx: d.hx * 0.5 }))
    expect(deckCurves(apart).every((c) => c === null)).toBe(true)
  })
})

// A spiral built of straight pitched slats, each running along its own +X (an imported model's helix), carries a
// carton round as a slat spiral does: square to the path, near the chain speed. Driven along each slat's +X alone it
// lagged the turn by 20 to 40 degrees and rode the outer rail (no rail here: it rode off).
describe('a carton up a helix of pitched slats', () => {
  afterEach(() => clearPackages())

  const R = 0.8
  const RISE = 0.5
  const STEP = (5 * Math.PI) / 180
  const T = 0.04 // slat thickness
  const SPEED = 0.5
  const PY = 0.8

  function spiralPkg(): PartPackage {
    const up = (q: Quat): Vec3 => {
      const [x, y, z, w] = q
      return [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)]
    }
    const slats = helixSlats(R, RISE, 1, STEP)
    const links = [
      { name: 'infeed', shape: { kind: 'box', size: [1, T, 0.5] }, offset: [-0.5, -T / 2, 0], conveys: true },
      { name: 'outfeed', shape: { kind: 'box', size: [1, T, 0.5] }, offset: [0.5, RISE - T / 2, 0], conveys: true },
      ...slats.map((d, i) => {
        const u = up(d.q)
        return { name: `slat${i}`, shape: { kind: 'box', size: [2 * d.hx, T, 0.5] }, offset: [d.c[0] - (u[0] * T) / 2, d.c[1] - (u[1] * T) / 2, d.c[2] - (u[2] * T) / 2], quat: d.q, conveys: true }
      }),
    ]
    return {
      format: PACKAGE_FORMAT,
      id: 'test.slat-spiral',
      name: 'Slat Spiral',
      params: {},
      behavior: `definePart({ params: {}, step(ctx) { ctx.setSurfaceSpeed(${SPEED}) } })`,
      geometry: { kind: 'rig', links, joints: [], bounds: { length: 3, width: 2, top: RISE + 0.1, bottom: -0.1 } },
    } as unknown as PartPackage
  }

  it('turns the carton with the path and carries it at the slat speed', { timeout: 60000 }, () => {
    registerPackage(spiralPkg())
    const part = { id: 'spiral', type: 'part', packageId: 'test.slat-spiral', position: [0, PY, 0], rotationY: 0, params: {} } as unknown as SdkPart
    const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts: [part] })
    const hx = 0.15, hy = 0.1, hz = 0.1
    world.spawnBoxAt(-0.6, PY + hy + 0.005, 0, hx, hy, hz, 0)
    const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a))
    let phi = 0 // turn round the helix so far, unwrapped
    let lastPhi = 0
    let worstYaw = 0
    let worstRadial = 0
    let tIn = NaN
    let tOut = NaN
    const hz60 = 60
    for (let i = 0; i < hz60 * 20 && Number.isNaN(tOut); i++) {
      world.step()
      const f = world.frame()
      const x = f.positions[0]!, z = f.positions[2]!
      const [qx, qy, qz, qw] = [f.quats[0]!, f.quats[1]!, f.quats[2]!, f.quats[3]!]
      const fx = 1 - 2 * (qy * qy + qz * qz)
      const fz = 2 * (qx * qz - qw * qy)
      const heading = Math.atan2(-fz, fx)
      if (x > 0 || phi > 0) {
        const p = Math.atan2(x, z + R)
        phi += wrap(p - lastPhi)
        lastPhi = p
      }
      if (phi > 0.3 && phi < 2 * Math.PI - 0.3) {
        if (Number.isNaN(tIn)) tIn = i / hz60
        // the carton is the same either way round
        const err = Math.abs(wrap(2 * (heading - phi)) / 2)
        worstYaw = Math.max(worstYaw, err)
        worstRadial = Math.max(worstRadial, Math.abs(Math.hypot(x, z + R) - R))
      } else if (phi >= 2 * Math.PI - 0.3 && Number.isNaN(tOut)) tOut = i / hz60
    }
    world.dispose()
    expect(tOut, 'reached the top of the turn').toBeGreaterThan(0)
    // measured 4.3 degrees and 3.5 cm over the turn (on slats along each one's +X alone: 200 degrees and 8.5 cm). The
    // yaw left comes from the flat slats: 2.1 degrees on 2.5 degree slats, 7.8 on 10.
    expect((worstYaw * 180) / Math.PI, 'yaw off the path').toBeLessThan(6)
    expect(worstRadial, 'off the centreline').toBeLessThan(0.05)
    // the centreline's plan arc at the slats' plan speed
    const plan = 1 / Math.hypot(1, RISE / (2 * Math.PI * R))
    const ideal = ((2 * Math.PI - 0.6) * R) / (SPEED * plan)
    expect((tOut - tIn) / ideal).toBeGreaterThan(0.97) // measured 1.001
    expect((tOut - tIn) / ideal).toBeLessThan(1.03)
  })
})
