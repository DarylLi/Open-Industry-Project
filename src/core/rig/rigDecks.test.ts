import { describe, expect, it } from 'vitest'
import { laneObstructions, laneSolids, portsOffDeck, straightBedMisfit } from './rigDecks'
import type { RigGeometry, RigJoint, RigLink } from '../parts/partPackage'

// a deck 2 m long and 0.6 m wide with its top at y = 0.4
const deck: RigLink = { name: 'deck', shape: { kind: 'box', size: [2, 0.1, 0.6] }, offset: [0, 0.35, 0], conveys: true }
const rig = (links: RigLink[], joints: RigJoint[] = []): RigGeometry => ({ kind: 'rig', links: [deck, ...links], joints })
const box = (name: string, size: [number, number, number], offset: [number, number, number], more: Partial<RigLink> = {}): RigLink => ({ name, shape: { kind: 'box', size }, offset, ...more })

describe('laneObstructions', () => {
  it('reports a fixed solid that stands above the deck inside its lane', () => {
    // a machine body boxed 13 mm taller than the belt it holds
    const found = laneObstructions(rig([box('body', [1, 0.413, 0.5], [0, 0.2065, 0])]), {})
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ link: 'body', deck: 'deck' })
    expect(found[0]!.surfaceY).toBeCloseTo(0.4, 9)
    expect(found[0]!.topY).toBeCloseTo(0.413, 9)
    expect(found[0]!.inset).toBeCloseTo(0.5, 9)
  })

  it('passes a solid at or under the deck top, beside the deck, or hung above it', () => {
    expect(laneObstructions(rig([box('frame', [2, 0.39, 0.6], [0, 0.195, 0])]), {})).toEqual([])
    // a body 1.5 mm proud, stopping short of the deck's ends, is ridden over
    expect(laneObstructions(rig([box('seam', [1.9, 0.4015, 0.6], [0, 0.20075, 0])]), {})).toEqual([])
    // a side frame touching the deck's edge
    expect(laneObstructions(rig([box('side', [2, 0.6, 0.05], [0, 0.3, 0.315])]), {})).toEqual([])
    // a portal beam the cargo passes under
    expect(laneObstructions(rig([box('portal', [0.1, 0.1, 0.8], [0, 0.95, 0])]), {})).toEqual([])
  })

  it('reports a solid just under the deck top that reaches past an end of the deck', () => {
    // a frame 2 mm under the deck top, reaching 5 mm past each end and 5 cm out past the side: a pallet coming on
    // catches its end, and the side is not where cargo comes on
    const found = laneObstructions(rig([box('frame', [2.01, 0.398, 0.3], [0, 0.199, 0.2])]), {})
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ link: 'frame', deck: 'deck' })
    expect(found[0]!.past).toBeCloseTo(0.005, 9)
    // ending at the deck's ends, cargo riding a few mm into the deck still meets its end face
    const flush = laneObstructions(rig([box('flush', [2, 0.398, 0.3], [0, 0.199, 0.2])]), {})
    expect(flush).toHaveLength(1)
    expect(flush[0]!.past).toBeCloseTo(0, 9)
    // stopping short of the ends and out past the side, it is a frame beside and under the deck
    expect(laneObstructions(rig([box('side', [1.9, 0.398, 0.3], [0, 0.199, 0.2])]), {})).toEqual([])
    // 10 mm under the deck top the cargo clears it
    expect(laneObstructions(rig([box('low', [2.01, 0.39, 0.3], [0, 0.195, 0.2])]), {})).toEqual([])
    // a second deck in line covers the end, so nothing sticks out
    const next: RigLink = { name: 'next', shape: { kind: 'box', size: [1, 0.1, 0.6] }, offset: [1.5, 0.35, 0], conveys: true }
    expect(laneObstructions(rig([next, box('under', [2.4, 0.398, 0.2], [0.7, 0.199, 0])]), {})).toEqual([])
  })

  it('passes what is in the lane on purpose', () => {
    const stop = box('stop', [0.02, 0.2, 0.5], [0.9, 0.45, 0])
    const joint: RigJoint = { name: 'raise', link: 'stop', type: 'prismatic', axis: [0, 1, 0], min: -0.2, max: 0 }
    expect(laneObstructions(rig([stop, box('pad', [0.02, 0.05, 0.4], [0, 0.1, 0], { parent: 'stop' })], [joint]), {})).toEqual([])
    expect(laneObstructions(rig([box('wall', [2, 0.3, 0.05], [0, 0.45, 0.25], { sideGuard: 'left' })]), {})).toEqual([])
    expect(laneObstructions(rig([box('ghost', [1, 0.5, 0.5], [0, 0.25, 0], { collision: 'none' })]), {})).toEqual([])
    expect(laneObstructions(rig([box('option', [1, 0.5, 0.5], [0, 0.25, 0], { showParam: 'fitted' })]), { fitted: false })).toEqual([])
  })

  it('measures a turned solid by where it stands', () => {
    // 0.4 m long, along the lane as drawn and across it once turned a quarter about Y
    const bar = box('bar', [0.4, 0.5, 0.1], [0, 0.25, 0], { rotation: [0, Math.PI / 2, 0] })
    expect(laneObstructions(rig([bar]), {})[0]!.inset).toBeCloseTo(0.1, 6)
  })

  it('passes a wall that comes in from the deck edge, and reports a low lip there', () => {
    // a frame member 6 cm into the deck: 85 mm high it guides the cargo, 5 mm high it catches it
    expect(laneObstructions(rig([box('member', [0.3, 0.485, 0.2], [0, 0.2425, 0.34])]), {})).toEqual([])
    expect(laneObstructions(rig([box('lip', [0.3, 0.405, 0.2], [0, 0.2025, 0.34])]), {})).toHaveLength(1)
    // the same wall standing clear of every edge blocks the lane
    expect(laneObstructions(rig([box('post', [0.3, 0.485, 0.2], [0, 0.2425, 0])]), {})).toHaveLength(1)
    // a side frame over the deck's edge along its whole length is still a wall
    expect(laneObstructions(rig([box('rail', [2.1, 0.485, 0.2], [0, 0.2425, 0.34])]), {})).toEqual([])
  })

  it('reports a solid that reaches only the ends of the deck, or across both its sides', () => {
    // a frame box running the deck's length and past its ends, down the middle of the lane
    expect(laneObstructions(rig([box('spine', [2.1, 0.47, 0.27], [0, 0.235, 0])]), {})).toHaveLength(1)
    // a bar across the whole width
    expect(laneObstructions(rig([box('bar', [0.1, 0.485, 0.7], [0, 0.2425, 0])]), {})).toHaveLength(1)
  })

  it('takes the way cargo runs from the ports, not the deck shape', () => {
    // a deck 0.6 m along X and 2 m across, fed along X: its ports say X, its longer side says Z
    const wide: RigLink = { name: 'deck', shape: { kind: 'box', size: [0.6, 0.1, 2] }, offset: [0, 0.35, 0], conveys: true }
    const geo = (links: RigLink[]): RigGeometry => ({ kind: 'rig', links: [wide, ...links], joints: [] })
    const ports = [
      { at: [-0.3, 0.4, 0] as const, out: [-1, 0] as const, width: 1.8 },
      { at: [0.3, 0.4, 0] as const, out: [1, 0] as const, width: 1.8 },
    ]
    // a motor box coming in 5 cm from the infeed end, in the middle of the lane
    const motor = box('motor', [0.2, 0.485, 0.4], [-0.35, 0.2425, 0])
    expect(laneObstructions(geo([motor]), {})).toEqual([])
    expect(laneObstructions(geo([motor]), {}, ports).map((o) => o.link)).toEqual(['motor'])
    // a guide coming in from the side is still a wall
    expect(laneObstructions(geo([box('guide', [0.6, 0.485, 0.2], [0, 0.2425, 0.95])]), {}, ports)).toEqual([])
    // a port well above the deck is not on it
    const high = ports.map((p) => ({ ...p, at: [p.at[0], 1.2, p.at[2]] as const }))
    expect(laneObstructions(geo([motor]), {}, high)).toEqual([])
  })

  it('checks the lane of a pitched deck turned in plan, as a helix slat is', () => {
    // a slat 0.4 m along its run and 0.4 m wide, turned 30 deg in plan and pitched 12 deg, its centre at y = 1
    const yaw = Math.PI / 6
    const pitch = (12 * Math.PI) / 180
    const q = (ax: [number, number, number], a: number): [number, number, number, number] => [ax[0] * Math.sin(a / 2), ax[1] * Math.sin(a / 2), ax[2] * Math.sin(a / 2), Math.cos(a / 2)]
    const [x1, y1, z1, w1] = q([0, 1, 0], yaw)
    const [x2, y2, z2, w2] = q([0, 0, 1], pitch)
    const quat: [number, number, number, number] = [w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2, w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2, w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2, w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2]
    const slat: RigLink = { name: 'slat', shape: { kind: 'box', size: [0.4, 0.04, 0.4] }, offset: [0, 0.98, 0], quat, conveys: true }
    const geo = (links: RigLink[]): RigGeometry => ({ kind: 'rig', links: [slat, ...links], joints: [] })
    // a bed block along the part's axes, standing 5 cm up through the middle of the slat
    expect(laneObstructions(geo([box('block', [0.1, 0.1, 0.1], [0, 1.0, 0])]), {}).map((o) => o.link)).toEqual(['block'])
    // a rail turned with the slat along its outer edge guides the cargo
    expect(laneObstructions(geo([box('rail', [0.4, 0.12, 0.03], [0, 0.04, 0.19], { parent: 'slat' })]), {})).toEqual([])
    // a frame under the low end of a pitched slat, reaching on past that end: along the slat's axes its box rises
    // above the slat top beyond the end, but nowhere over the slat does it reach the top
    const incline: RigLink = { name: 'slat', shape: { kind: 'box', size: [0.4, 0.04, 0.4] }, offset: [0, 1, 0], quat: [0, 0, Math.sin(pitch / 2), Math.cos(pitch / 2)], conveys: true }
    expect(laneObstructions({ kind: 'rig', links: [incline, box('frame', [0.4, 0.1, 0.6], [-0.3, 0.92, 0])], joints: [] }, {})).toEqual([])
  })

  it('reports a thin plate wholly inside the lane, and not one that only touches the edge', () => {
    expect(laneObstructions(rig([box('plate', [0.01, 0.5, 0.3], [0, 0.25, 0])]), {})).toHaveLength(1)
    expect(laneObstructions(rig([box('strip', [2, 0.405, 0.05], [0, 0.2025, 0.315])]), {})).toEqual([])
  })

  it('reports a solid hanging low over the lane, with the gap under it', () => {
    // a frame beam across the lane 45 mm over the deck top
    const found = laneObstructions(rig([box('beam', [0.2, 0.1, 0.8], [0, 0.495, 0])]), {})
    expect(found.map((o) => o.link)).toEqual(['beam'])
    expect(found[0]!.hang).toBeCloseTo(0.045, 9)
    // 0.15 m over it every case the app makes passes under
    expect(laneObstructions(rig([box('beam', [0.2, 0.1, 0.8], [0, 0.6, 0])]), {})).toEqual([])
  })

  it('reports a solid hanging lower than the load is tall', () => {
    const beam = box('beam', [0.2, 0.1, 0.8], [0, 0.6, 0])
    // 0.15 m over the deck: a 0.2 m high load runs into it, a 0.12 m one passes under
    expect(laneObstructions(rig([beam]), {}, [], { width: 0.3, height: 0.2 })[0]!.hang).toBeCloseTo(0.15, 9)
    expect(laneObstructions(rig([beam]), {}, [], { width: 0.3, height: 0.12 })).toEqual([])
  })

  it('reports a wall from one side that leaves less of the lane than the load is wide', () => {
    // a guide 0.1 m into the 0.6 m lane leaves 0.5 m
    const guide = box('guide', [0.4, 0.2, 0.2], [0, 0.5, 0.3])
    const wide = laneObstructions(rig([guide]), {}, [], { width: 0.55, height: 0.3 })
    expect(wide.map((o) => o.link)).toEqual(['guide'])
    expect(wide[0]!.free).toBeCloseTo(0.5, 9)
    expect(laneObstructions(rig([guide]), {}, [], { width: 0.45, height: 0.3 })).toEqual([])
    // with no load, a lane narrowed to less than half: the box drawn round a curved rail, from the side edge to 5 cm
    // short of the other
    expect(laneObstructions(rig([box('arc', [0.3, 0.485, 0.6], [0, 0.2425, 0.05])]), {}).map((o) => o.link)).toEqual(['arc'])
  })

  it('takes the walls on both sides of the lane together where they stand beside each other', () => {
    // two guides 0.12 m in, one from each side: 0.36 m left between them, and none where they stand apart
    const a = box('a', [0.4, 0.2, 0.2], [0, 0.5, 0.28])
    const b = box('b', [0.4, 0.2, 0.2], [0, 0.5, -0.28])
    expect(laneObstructions(rig([a, b]), {}, [], { width: 0.4, height: 0.3 }).map((o) => [o.link, Math.round(o.free! * 1000)])).toEqual([
      ['a', 360],
      ['b', 360],
    ])
    expect(laneObstructions(rig([a, b]), {}, [], { width: 0.34, height: 0.3 })).toEqual([])
    const apart = box('b', [0.4, 0.2, 0.2], [0.6, 0.5, -0.28])
    expect(laneObstructions(rig([a, apart]), {}, [], { width: 0.4, height: 0.3 })).toEqual([])
  })

  it('measures a turned solid only where it is over the deck', () => {
    // a bar turned 45 deg in plan over the deck's corner: its box along the deck's axes reaches far into the lane, the
    // bar itself only at the corner
    const corner = box('corner', [0.4, 0.2, 0.05], [1.0, 0.5, 0.3], { rotation: [0, Math.PI / 4, 0] })
    const [s] = laneSolids(rig([corner]), {}, [], { width: 0.3, height: 0.3 })
    expect(s!.inset).toBeLessThan(0.05)
  })

  it('judges a deck a joint turns with the frame it turns with, at rest', () => {
    // a turntable: the deck and its frame boxes on a table a revolute joint turns, and a fixed post beside the table
    const turntable = (more: RigLink[]): RigGeometry => ({
      kind: 'rig',
      links: [{ name: 'table', shape: { kind: 'frame' }, offset: [0, 0, 0] }, box('top', [1.6, 0.04, 0.8], [0, 0.38, 0], { conveys: true, parent: 'table' }), ...more],
      joints: [{ name: 'turn', link: 'table', type: 'revolute', axis: [0, 1, 0], min: 0, max: Math.PI / 2 }],
    })
    // a frame box 3.8 mm proud of the deck top, turning with it
    const proud = box('rim', [1.6, 0.1038, 0.1], [0, 0.3519, 0.3], { parent: 'table' })
    expect(laneObstructions(turntable([proud]), {}).map((o) => o.link)).toEqual(['rim'])
    // a solid the table does not carry moves apart from the deck, as a stop blade does
    expect(laneObstructions(turntable([box('post', [0.1, 0.5, 0.1], [0, 0.25, 0])]), {})).toEqual([])
  })
})

describe('laneSolids', () => {
  it('lists a wall the lane check passes, with how far across the lane it reaches, the lane it leaves and how high over the deck it starts', () => {
    // a guide hung 45 mm over the deck, 94 mm in from its side
    const walls = laneSolids(rig([box('guide', [0.4, 0.1, 0.1], [0, 0.495, 0.256])]), {})
    expect(walls).toHaveLength(1)
    expect(walls[0]).toMatchObject({ link: 'guide', deck: 'deck', wall: true })
    expect(walls[0]!.inset).toBeCloseTo(0.094, 9)
    expect(walls[0]!.free).toBeCloseTo(0.506, 9)
    expect(walls[0]!.hang).toBeCloseTo(0.045, 9)
    expect(laneObstructions(rig([box('guide', [0.4, 0.1, 0.1], [0, 0.495, 0.256])]), {})).toEqual([])
  })
})

describe('straightBedMisfit', () => {
  const at = (x: number, y: number, z: number, len = 2): RigGeometry => ({ kind: 'rig', links: [box('deck', [len, 0.1, 0.6], [x, y - 0.05, z], { conveys: true })], joints: [] })

  it('passes decks centred on the origin with their top at y = 0', () => {
    expect(straightBedMisfit(at(0, 0, 0), {}, 2)).toBeNull()
    expect(straightBedMisfit({ kind: 'rig', links: [box('frame', [2, 0.4, 0.6], [0, -0.3, 0])], joints: [] }, {}, 2)).toBeNull()
  })

  it('gives the shift that puts a model with its own origin on the bed', () => {
    // the model's origin is the floor under the bed, 0.2 m off to one side
    const m = straightBedMisfit(at(0.03, 0.8, -0.2), {}, 2)!
    expect(m.offCentre).toBe(true)
    expect(m.wrongLength).toBe(false)
    expect(m.shift[0]).toBeCloseTo(-0.03, 9)
    expect(m.shift[1]).toBeCloseTo(-0.8, 9)
    expect(m.shift[2]).toBeCloseTo(0.2, 9)
  })

  it('takes decks in a row as one bed, and reports a length the bed does not have', () => {
    const row: RigGeometry = { kind: 'rig', links: [box('a', [1, 0.1, 0.6], [-0.5, -0.05, 0], { conveys: true }), box('b', [1, 0.1, 0.6], [0.5, -0.05, 0], { conveys: true })], joints: [] }
    expect(straightBedMisfit(row, {}, 2)).toBeNull()
    expect(straightBedMisfit(row, {}, 3)).toMatchObject({ offCentre: false, wrongLength: true, length: 2 })
  })
})

describe('portsOffDeck', () => {
  // the shared deck: x -1..1, z -0.3..0.3, top at y = 0.4
  it('passes a port on the deck edge, at its top', () => {
    expect(portsOffDeck(rig([]), {}, [{ name: 'side', at: [0, 0.4, -0.3] }, { name: 'near', at: [0.5, 0.43, -0.31] }])).toEqual([])
  })

  it('reports a port away from the deck in plan, and one off its top', () => {
    const off = portsOffDeck(rig([]), {}, [{ name: 'far', at: [0, 0.4, -0.5] }, { name: 'high', at: [0, 0.6, -0.3] }])
    expect(off.map((o) => o.port)).toEqual(['far', 'high'])
    expect(off[0]).toMatchObject({ deck: 'deck' })
    expect(off[0]?.gap).toBeCloseTo(0.2)
    expect(off[1]?.rise).toBeCloseTo(0.2)
  })

  it('passes a port a turning deck reaches at a pose its joint can take, and not one it never reaches', () => {
    // a turntable: a 1.6 x 0.8 m deck on a frame turned about Y, its side ports where the deck's ends come turned a quarter
    const table = (max: number): RigGeometry => ({
      kind: 'rig',
      links: [{ name: 'turn', shape: { kind: 'frame' }, offset: [0, 0, 0] }, box('top', [1.6, 0.04, 0.8], [0, 0.38, 0], { conveys: true, parent: 'turn' })],
      joints: [{ name: 'turn', link: 'turn', type: 'revolute', axis: [0, 1, 0], min: 0, max }],
    })
    const ports = [{ name: 'Infeed', at: [-0.8, 0.4, 0] as const }, { name: 'Right', at: [0, 0.4, -0.8] as const }]
    expect(portsOffDeck(table(Math.PI / 2), {}, ports)).toEqual([])
    // turning at most 0.3 rad, the deck's end never comes to the side port
    expect(portsOffDeck(table(0.3), {}, ports).map((o) => o.port)).toEqual(['Right'])
  })

  it('takes a deck a joint lifts at the top of its travel, and says nothing of a rig with no conveying box', () => {
    const lifted = box('bank', [0.4, 0.05, 1], [0, 0.1, 0], { conveys: true })
    const joints: RigJoint[] = [{ name: 'lift', link: 'bank', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 0.3 }]
    expect(portsOffDeck(rig([lifted], joints), {}, [{ name: 'side', at: [0, 0.4, -0.5] }])).toEqual([])
    expect(portsOffDeck({ kind: 'rig', links: [box('body', [1, 1, 1], [0, 0, 0])], joints: [] }, {}, [{ name: 'side', at: [5, 5, 5] }])).toEqual([])
  })
})
