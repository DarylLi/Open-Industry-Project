import { describe, expect, it } from 'vitest'
import type Jolt from 'jolt-physics'
import type { PartPackage } from '../core/parts/partPackage'
import { buildRigBodies, type RigBodySink } from './rigBuild'

type RigGeo = Extract<PartPackage['geometry'], { kind: 'rig' }>

/** a sink that records which constructor each body came from */
function recordingSink(): { sink: RigBodySink; made: string[] } {
  const made: string[] = []
  let n = 0
  const body = (kind: string): Jolt.Body => {
    made.push(kind)
    const id = n++
    return { GetID: () => ({ GetIndexAndSequenceNumber: () => id }) } as unknown as Jolt.Body
  }
  return {
    made,
    sink: {
      kinematicBoxQuat: () => body('box'),
      kinematicCylinderQuat: (r, hh) => body(`cylinder ${r} ${hh}`),
      staticBox: () => body('staticBox'),
      staticBoxQuat: () => body('staticBox'),
      registerConveyor: () => {},
    },
  }
}

describe('buildRigBodies', () => {
  // A turntable's deck is a disc. Built as a box it reached its corners out to radius·√2 as it turned, through the
  // frames of the conveyors butted to its rim.
  it('builds a cylinder link as a cylinder body, not its bounding box', () => {
    const geo = {
      kind: 'rig',
      links: [
        { name: 'disc', shape: { kind: 'cylinder', radius: 1.2, height: 0.1 }, offset: [0, 0, 0] },
        { name: 'plate', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0.2, 0] },
      ],
      joints: [{ name: 'turn', link: 'disc', type: 'revolute', axis: [0, 1, 0] }],
    } as unknown as RigGeo
    const { sink, made } = recordingSink()
    buildRigBodies(sink, geo, [0, 0, 0], 0)
    expect(made).toContain('cylinder 1.2 0.05')
    expect(made.filter((k) => k === 'box')).toHaveLength(1)
  })
})
