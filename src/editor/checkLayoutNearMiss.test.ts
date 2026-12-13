// core/checkLayout.ts's near-miss warning against the real first-party conveyors: a conveyor placed close to mating
// another and not mated. A placement the snap gives must stay clean however it was made, so the cases seat a part
// with the snap, then move it off by hand.

import { beforeAll, describe, expect, it } from 'vitest'
import { checkLayout, formatLayoutFinding } from '../core/checkLayout'
import { clearPackages, getPackage, registerPackage } from '../core/parts/partRegistry'
import { PACKAGE_FORMAT } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { findSnap } from '../core/snap/snapFeatures'
import type { PartInstance } from '../core/types'
import { createPlcDemoScene } from './demo/demoScenes'
import { registerBundledPackages } from './parts/bundledExamples'

beforeAll(() => {
  clearPackages()
  registerBundledPackages()
})

const Y = 0.8
const place = (packageId: string, id: string, pos: [number, number, number], rotationY = 0): PartInstance =>
  ({ ...createSdkPart(getPackage(packageId)!, id, pos, rotationY), name: id }) as PartInstance
const nearMiss = (parts: PartInstance[]) => checkLayout(parts).filter((f) => f.kind === 'nearMiss')
const host = (): PartInstance => place('oip.roller-conveyor', 'host', [0, Y, 0])
/** `part` where the snap seats it against the host */
const seated = (part: PartInstance, onto: PartInstance): PartInstance => {
  const snap = findSnap(part, { position: part.position, rotationY: part.rotationY }, [onto])
  expect(snap).not.toBeNull()
  return { ...part, position: snap!.pose.position, rotationY: snap!.pose.rotationY } as PartInstance
}
const moved = (part: PartInstance, dx: number, dy: number, dz: number, turn = 0): PartInstance =>
  ({ ...part, position: [part.position[0] + dx, part.position[1] + dy, part.position[2] + dz], rotationY: part.rotationY + turn }) as PartInstance

describe('a conveyor close to mating another', () => {
  it('passes a butt join and a side merge the snap made, and the same poses typed in', () => {
    const next = seated(place('oip.roller-conveyor', 'next', [4.1, Y, 0]), host())
    expect(next.position[0]).toBeCloseTo(4, 6)
    const merge = seated(place('oip.spur-conveyor', 'merge', [0.2, Y, 1.6], Math.PI / 2), host())
    expect(nearMiss([host(), next, merge])).toEqual([])
    expect(nearMiss([host(), place('oip.roller-conveyor', 'typed', [4, Y, 0])])).toEqual([])
  })

  it('warns once a pair for a gap, a height step or a few degrees', () => {
    const next = seated(place('oip.roller-conveyor', 'next', [4.1, Y, 0]), host())
    for (const off of [moved(next, 0.04, 0, 0), moved(next, 0, 0.03, 0), moved(next, 0, 0, 0.05), moved(next, 0, 0, 0, (2 * Math.PI) / 180)]) {
      const found = nearMiss([host(), off])
      expect(found).toHaveLength(1)
      expect(found[0]!.severity).toBe('warning')
    }
    const [f] = nearMiss([host(), moved(next, 0.04, 0, 0)])
    expect(formatLayoutFinding(f!)).toContain('40 mm from mating')
  })

  it('passes conveyors that are apart, or side by side', () => {
    expect(nearMiss([host(), place('oip.roller-conveyor', 'far', [5, Y, 0])])).toEqual([])
    expect(nearMiss([host(), place('oip.roller-conveyor', 'beside', [0, Y, 1.524 + 0.02])])).toEqual([])
    expect(nearMiss([host(), place('oip.roller-conveyor', 'under', [4, Y - 1, 0])])).toEqual([])
  })

  it('finds none in the demo, which the snap laid out', () => {
    expect(nearMiss(createPlcDemoScene().parts)).toEqual([])
  })
})

// A part's fixed solid in another part's conveying lane: a robot pedestal placed 65 mm over a pallet conveyor's edge
// turned the first pallet 62 degrees, and the layout check passed it.
describe('a solid in a conveyor lane', () => {
  const inLane = (parts: PartInstance[]) => checkLayout(parts).filter((f) => f.kind === 'inLane')
  const bed = (): PartInstance => ({ ...place('oip.roller-conveyor', 'bed', [0, 0.4, 0]), params: { length: 2, width: 1, standHeight: 0.4 } }) as PartInstance
  const pedestal = (z: number): PartInstance =>
    ({ ...place('oip.platform', 'pedestal', [0, 0.5618, z]), params: { length: 0.5, width: 0.5, height: 0.5618, showRailings: false, showSupports: false } }) as PartInstance

  it('warns for a pedestal standing over the edge of the lane, and not once it stands clear', () => {
    // the lane's edge is 0.5 m from the bed's centre line: the pedestal's near edge at 0.435, then at 0.535
    const [f, ...rest] = inLane([bed(), pedestal(0.685)])
    expect(rest).toEqual([])
    expect(f!.partId).toBe('pedestal')
    expect(f!.severity).toBe('warning')
    expect(formatLayoutFinding(f!)).toMatch(/stands \d+ mm into the lane of bed \(bed\)/)
    expect(inLane([bed(), pedestal(0.785)])).toEqual([])
  })

  it('warns for a solid over a drawn belt, whose lane is its bed and not a deck', () => {
    // a belt 1 m wide at 0.5 m, its lane z -0.5..0.5 along x 0..4: the pedestal over its edge, then clear of it
    const belt = { ...place('oip.belt-conveyor', 'belt', [0, 0.5, 0]), params: { width: 1 } } as PartInstance
    const [f, ...rest] = inLane([belt, { ...pedestal(0.685), position: [2, 0.5618, 0.685] } as PartInstance])
    expect(rest).toEqual([])
    expect(f!.partId).toBe('pedestal')
    expect(formatLayoutFinding(f!)).toMatch(/stands \d+ mm into the lane of belt \(belt\) and/)
    expect(inLane([belt, { ...pedestal(0.785), position: [2, 0.5618, 0.785] } as PartInstance])).toEqual([])
  })

  it('warns for a solid hung lower than the product that reaches the lane, and not above it', () => {
    // a beam across the lane, its underside `gap` over the bed's top at 0.4 m
    registerPackage({
      format: PACKAGE_FORMAT,
      id: 'test.beam',
      name: 'Beam',
      params: {},
      behavior: 'definePart(() => ({}))',
      geometry: { kind: 'rig', links: [{ name: 'bar', shape: { kind: 'box', size: [0.2, 0.05, 1.4] }, offset: [0, 0.025, 0] }], joints: [], bounds: { length: 0.2, width: 1.4, top: 0.05, bottom: 0 } },
    })
    const beam = (gap: number): PartInstance => ({ ...place('test.beam', 'beam', [1, 0.4 + gap, 0]) }) as PartInstance
    // a feed of 0.4 m boxes dropping onto the bed
    const feed = place('oip.box-spawner', 'feed', [0.4, 0.4 + 0.2 + 0.2, 0])
    // with no product known, 0.2 m over the lane is overhead
    expect(inLane([bed(), beam(0.2)])).toEqual([])
    const [f, ...rest] = inLane([bed(), feed, beam(0.2)])
    expect(rest).toEqual([])
    expect(f!.partId).toBe('beam')
    expect(formatLayoutFinding(f!)).toMatch(/hangs 200 mm above the lane of bed \(bed\).*400 mm tall, reaches that conveyor/)
    expect(inLane([bed(), feed, beam(0.45)])).toEqual([])
    // a feed on another line does not reach it
    expect(inLane([bed(), { ...feed, position: [0.4, 0.8, 5] } as PartInstance, beam(0.2)])).toEqual([])
  })

  it('passes a sensor mounted on the bed, a conveyor joined to it, and the demo', () => {
    const eye = place('oip.diffuse-sensor', 'eye', [0.5, 0.45, 0.55], Math.PI)
    const next = seated(place('oip.roller-conveyor', 'next', [4.1, Y, 0]), host())
    expect(inLane([bed(), eye])).toEqual([])
    expect(inLane([host(), next])).toEqual([])
    expect(inLane(createPlcDemoScene().parts)).toEqual([])
  })
})

// The run builds a rig's beams, zones and bodies at the part's tilt. A conveyor's joins and guards stay level.
describe('a tilted conveyor', () => {
  const tilted = (parts: PartInstance[]) => checkLayout(parts).filter((f) => f.kind === 'tilted')

  it('passes a sensor pitched to look down', () => {
    const eye = place('oip.diffuse-sensor', 'eye', [0, 1.5, 0], Math.PI / 2)
    expect(tilted([{ ...eye, rotationX: Math.PI / 2 } as PartInstance])).toEqual([])
  })

  it('warns for a pitched conveyor, and not for a level one', () => {
    const bed = place('oip.roller-conveyor', 'bed', [0, 0.8, 0])
    expect(tilted([bed])).toEqual([])
    const [f, ...rest] = tilted([{ ...bed, rotationX: 0.2 } as PartInstance])
    expect(rest).toEqual([])
    expect(formatLayoutFinding(f!)).toContain('it conveys')
  })

  it('passes tilted cargo, and finds none in the demo', () => {
    expect(tilted([{ ...place('oip.box', 'case', [0, 1, 0]), rotationZ: 0.3 } as PartInstance])).toEqual([])
    expect(tilted(createPlcDemoScene().parts)).toEqual([])
  })
})
