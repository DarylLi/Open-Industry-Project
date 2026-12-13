// A follower (`mimic`) is posed at its leader's value × multiplier + offset, in the one resolver every host poses a
// rig through. It may follow a follower, and a joint that turns without end (a wrapping servo).
import { describe, expect, it } from 'vitest'
import { jointValue, measuredJointValue, qFromAxisAngle, rigLinkLocalPoseInto, rigWorldPoses } from './rigPose'
import type { RigGeometry, RigJoint } from '../parts/partPackage'
import { validatePartPackage } from '../parts/partValidate'

const TURN = 2 * Math.PI
const link = (name: string) => ({ name, shape: { kind: 'frame' as const }, offset: [0, 0, 0] as [number, number, number] })
const spin = (name: string, extra: Partial<RigJoint> = {}): RigJoint => ({ name, link: name, type: 'revolute', axis: [0, 1, 0], min: -1, max: 1, ...extra })
const rig = (joints: RigJoint[]): RigGeometry => ({ kind: 'rig', links: joints.map((j) => link(j.link)), joints })
/** the angle a revolute link of `geo` stands at about +Y, read back from its world pose */
const angleOf = (geo: RigGeometry, name: string, values: Record<string, number>): number => {
  const q = rigWorldPoses(geo, values).get(name)!.quat
  return 2 * Math.atan2(q[1], q[3])
}
/** the same turn, whatever whole turns apart */
const sameTurn = (a: number, b: number): void => {
  expect(Math.cos(a - b)).toBeCloseTo(1, 9)
}
const drum = spin('drum', { min: 0, max: TURN, servo: { maxVelocity: 10, maxAccel: 10, modulo: TURN } })

describe('a follower of a follower', () => {
  it('resolves down the chain, each held to its own limits on the way', () => {
    const geo = rig([spin('a'), spin('b', { min: -10, max: 10, mimic: { joint: 'a', multiplier: 2 } }), spin('c', { min: -10, max: 10, mimic: { joint: 'b', multiplier: -0.5, offset: 0.1 } })])
    expect(jointValue(geo.joints[2]!, { a: 0.4 }, geo)).toBeCloseTo(-0.3, 12)
    sameTurn(angleOf(geo, 'c', { a: 0.4 }), -0.3)
    // b is held to ±0.5, and c follows b as it is posed
    const held = rig([spin('a'), spin('b', { min: -0.5, max: 0.5, mimic: { joint: 'a', multiplier: 2 } }), spin('c', { min: -10, max: 10, mimic: { joint: 'b', multiplier: -0.5 } })])
    sameTurn(angleOf(held, 'b', { a: 0.4 }), 0.5)
    sameTurn(angleOf(held, 'c', { a: 0.4 }), -0.25)
  })

  it('poses from its own command when the chain comes back to itself, as validation refuses', () => {
    const geo = rig([spin('a', { mimic: { joint: 'b' } }), spin('b', { mimic: { joint: 'a' } })])
    sameTurn(angleOf(geo, 'a', { a: 0.3, b: -0.2 }), 0.3)
    sameTurn(angleOf(geo, 'b', { a: 0.3, b: -0.2 }), -0.2)
    const problems = validatePartPackage({ format: 7, id: 'user.m', name: 'm', params: {}, behavior: 'definePart({ params: {}, step(ctx) {} })', geometry: geo }).map((p) => p.message)
    expect(problems.some((m) => /go round in a loop/.test(m))).toBe(true)
  })
})

describe('a follower of a joint that turns without end', () => {
  // a pinion geared to a drum servo that wraps each turn, at a ratio that is not a whole number
  const pinion = spin('pinion', { min: 0, max: TURN, mimic: { joint: 'drum', multiplier: 3.3 } })
  const geo = rig([drum, pinion])

  it('turns on at the ratio past every turn of the leader, not held to its own limits', () => {
    // the drum's value is its travel (the servo poses it unwrapped): 10 rad is a turn and a half on
    sameTurn(angleOf(geo, 'drum', { drum: 10 }), 10)
    sameTurn(angleOf(geo, 'pinion', { drum: 10 }), 33)
    // and smoothly through a whole turn of the drum: no jump where its reported position wraps
    const before = angleOf(geo, 'pinion', { drum: TURN - 1e-3 })
    const after = angleOf(geo, 'pinion', { drum: TURN + 1e-3 })
    expect(Math.cos(after - before)).toBeGreaterThan(Math.cos(0.01))
  })

  it('reaches a follower of the follower, and the renderer\'s per-link pose', () => {
    const roll = spin('roll', { min: 0, max: TURN, mimic: { joint: 'pinion', multiplier: -2 } })
    const g = rig([drum, pinion, roll])
    sameTurn(angleOf(g, 'roll', { drum: 10 }), -66)
    const out = new Float64Array(7)
    rigLinkLocalPoseInto(out, g, 2, { drum: 10 }, undefined, {})
    const q = qFromAxisAngle([0, 1, 0], -66)
    expect(Math.abs(out[4]! * q[1] + out[6]! * q[3])).toBeCloseTo(1, 9)
  })

  it('slides a prismatic follower from its min to its max and starts again at min, one pitch at a time', () => {
    const slat: RigJoint = { name: 'slat', link: 'slat', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 0.1, mimic: { joint: 'drum', multiplier: 0.05 } }
    const g = rig([drum, slat])
    const x = (v: number) => rigWorldPoses(g, { drum: v }).get('slat')!.pos[0]
    expect(x(1)).toBeCloseTo(0.05, 12)
    expect(x(3)).toBeCloseTo(0.05, 12) // 0.15 m is a pitch and a half
    expect(x(5)).toBeCloseTo(0.05, 12)
    // without a wrapping leader a prismatic follower is held to its limits as before
    const held = rig([spin('lead', { min: -10, max: 10 }), { ...slat, mimic: { joint: 'lead', multiplier: 0.05 } }])
    expect(rigWorldPoses(held, { lead: 3 }).get('slat')!.pos[0]).toBeCloseTo(0.1, 12)
  })

  it('wraps a revolute follower limited to less than a turn within its limits, one pitch at a time', () => {
    // a helix of slats turned by one slat's angle, then back: the drawn slats look as if they run on without end
    const helix = spin('helix', { min: 0, max: 0.1, mimic: { joint: 'drum', multiplier: 0.05 } })
    const g = rig([drum, helix])
    sameTurn(angleOf(g, 'helix', { drum: 1 }), 0.05)
    sameTurn(angleOf(g, 'helix', { drum: 3 }), 0.05) // 0.15 rad is a pitch and a half
    sameTurn(angleOf(g, 'helix', { drum: 13 }), 0.05)
    // and a follower of it is held to its own limits, as a follower of any joint that does not turn on
    const tail = spin('tail', { min: -1, max: 1, mimic: { joint: 'helix', multiplier: 2 } })
    sameTurn(angleOf(rig([drum, helix, tail]), 'tail', { drum: 3 }), 0.1)
  })

  it('validates: a chain is accepted, and a sliding follower needs a pitch', () => {
    const problems = (g: RigGeometry) => validatePartPackage({ format: 7, id: 'user.m', name: 'm', params: {}, behavior: 'definePart({ params: {}, step(ctx) {} })', geometry: g }).map((p) => p.message)
    expect(problems(rig([drum, pinion, spin('roll', { mimic: { joint: 'pinion' } })]))).toEqual([])
    const flat: RigJoint = { name: 'slat', link: 'slat', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 0, mimic: { joint: 'drum' } }
    expect(problems(rig([drum, flat]))).toEqual([expect.stringMatching(/give it a max above its min/)])
  })

  it('reads back wrapped, as the servo reports its position', () => {
    expect(measuredJointValue(drum, 10)).toBeCloseTo(10 - TURN, 12)
    expect(measuredJointValue(drum, -1)).toBeCloseTo(TURN - 1, 12)
    expect(measuredJointValue(spin('a'), 3)).toBe(1) // any other joint, held to its limits
  })
})
