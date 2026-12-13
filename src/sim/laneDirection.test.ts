import { describe, expect, it } from 'vitest'
import { partAdvice } from '../core/parts/partAdvice'
import type { PackageManifest } from '../core/parts/partPackage'
import { validatePart } from './validatePart'

// check-part takes the way cargo runs on a deck from the part's ports and its straight bed, not from the deck's
// shape. A right-angle transfer declares one side port, and its straight run is the bed: a guide along the far side
// of the rollers is a wall for both.

const BEHAVIOR = `definePart({
  params: {
    length: { type: 'number', default: 0.7, min: 0.7, max: 0.7, hidden: true, handle: { kind: 'face', axis: 'x' } },
    width: { type: 'number', default: 0.4, min: 0.4, max: 0.4, hidden: true, handle: { kind: 'face', axis: 'z' } },
    speed: { type: 'number', default: 0.5 },
  },
  step() {},
})`

const transfer = (guide: { size: [number, number, number]; offset: [number, number, number] }, bed: boolean): PackageManifest =>
  ({
    id: 'test.transfer',
    name: 'Transfer',
    ...(bed ? { conveyor: { bed: 'straight', surface: 'roller', speedParam: 'speed' } } : {}),
    ports: [{ name: 'side', at: [0, 0, -0.2], out: [0, -1], flow: 'out', width: 0.4 }],
    geometry: {
      kind: 'rig',
      bounds: { length: 0.7, width: 0.4, top: 0.1, bottom: -0.8 },
      links: [
        { name: 'rollers', offset: [0, -0.02, 0], shape: { kind: 'box', size: [0.7, 0.04, 0.4] }, conveys: true },
        { name: 'guide', offset: guide.offset, shape: { kind: 'box', size: guide.size } },
      ],
      joints: [],
    },
  }) as unknown as PackageManifest

const laneWarnings = (m: PackageManifest): string[] => {
  const r = validatePart(m, BEHAVIOR)
  expect(r.diagnostics).toEqual([])
  return partAdvice(r.package!).warnings.filter((w) => w.includes('inside the lane'))
}

describe('the way cargo runs on a deck, for the lane check', () => {
  it('takes a straight bed as a run along X beside the ports', () => {
    // a guide along the far side, coming in 6 cm from the +Z edge
    const farGuide = { size: [0.668, 0.08, 0.14] as [number, number, number], offset: [0, 0.025, 0.21] as [number, number, number] }
    expect(laneWarnings(transfer(farGuide, true))).toEqual([])
    // with the side port alone the rollers run only along Z, and the guide spans both their ends
    expect(laneWarnings(transfer(farGuide, false))).toHaveLength(1)
  })
})
