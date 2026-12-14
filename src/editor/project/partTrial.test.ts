import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartPackage, RigLink } from '../../core/parts/partPackage'
import { registerPackage } from '../../core/parts/partRegistry'
import { shippedParts } from '../../sim/shippedParts.node'
import { validatePart } from '../../sim/validatePart'
import { trialPart } from './partTrial'

const Jolt = await initJolt()
const parts = shippedParts()
for (const p of parts) registerPackage(p, true)
const get = (id: string): PartPackage => parts.find((p) => p.id === id)!
const cargo = [
  { name: 'case', pkg: get('oip.box') },
  { name: 'pallet', pkg: get('oip.pallet') },
]

describe('a conveying part tried alone', () => {
  it('a roller conveyor carries a case and a pallet from its infeed end out by its outfeed end', () => {
    const notes = trialPart(Jolt, get('oip.roller-conveyor'), cargo)
    expect(notes.map((n) => n.kind)).toEqual(['trial', 'trial'])
    for (const [i, name] of ['case', 'pallet'].entries()) {
      const text = notes[i]!.text
      expect(text).toContain(`a ${name} set on the deck "deck" at the infeed end with nothing wired rested on the deck top`)
      expect(text).toMatch(/moved [23]\.\d+ m toward \+X and left by the outfeed end after \d\.\d+ s/)
    }
  })

  it('names the solid a load ends against', () => {
    // the same conveyor with a wall across its deck
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const wall: RigLink = { name: 'wall', shape: { kind: 'box', size: [0.05, 0.3, 1] }, offset: [0.6, 0.15, 0] } as RigLink
    const blocked: PartPackage = { ...roller, id: 'test.blocked', geometry: { ...roller.geometry, links: [...roller.geometry.links, wall] } }
    const [first] = trialPart(Jolt, blocked, [cargo[0]!])
    expect(first!.text).toContain('ended on the deck "deck"')
    expect(first!.text).toContain('short of every outfeed')
    expect(first!.text).toMatch(/moved 1\.\d+ m toward \+X/)
    expect(first!.text).toContain('touching part (wall)')
    expect(first!.text).toContain('stalled')
  })

  it('holds one signal at a time from a program, so an interlock or a tagDriven gate does not hide a working drive', () => {
    const belt = validatePart(
      {
        id: 'test.belt',
        name: 'Belt',
        conveyor: { surface: 'belt', speedParam: 'speed' },
        geometry: { kind: 'rig', bounds: { length: 3, width: 0.8, top: 0.1, bottom: -0.8 }, links: [{ name: 'deck', shape: { kind: 'box', size: [3, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true }], joints: [] },
      } as unknown as PackageManifest,
      [
        'let v = 0',
        'definePart({',
        '  params: {',
        "    speed: { type: 'number', default: 0.4 },",
        "    runTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },",
        "    revTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },",
        "    lampTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },",
        '  },',
        '  step(ctx) {',
        '    const fwd = !!ctx.params.runTag && ctx.tagDriven(ctx.params.runTag) && ctx.readTag(ctx.params.runTag)',
        '    const rev = !!ctx.params.revTag && ctx.tagDriven(ctx.params.revTag) && ctx.readTag(ctx.params.revTag)',
        '    v = fwd === rev ? 0 : fwd ? ctx.params.speed : -ctx.params.speed',
        '    ctx.setSurfaceVelocity({ x: ctx.forward.x * v, y: 0, z: ctx.forward.z * v })',
        '  },',
        '})',
      ].join(String.fromCharCode(10)),
    )
    expect(belt.diagnostics.map((d) => d.message)).toEqual([])
    const texts = trialPart(Jolt, belt.package!, [cargo[0]!]).map((n) => n.text)
    expect(texts).toHaveLength(3)
    expect(texts[0]).toContain('with nothing wired rested on the deck top (y = 0), did not move')
    expect(texts[1]).toMatch(/with runTag held TRUE .* moved \d\.\d+ m toward \+X/)
    expect(texts[2]).toMatch(/with revTag held TRUE .* moved \d\.\d+ m toward -X/)
  })

  it('says so when no one signal moves the load', () => {
    const roller = get('oip.roller-conveyor')
    const still: PartPackage = { ...roller, id: 'test.still', params: { ...roller.params, speed: { ...roller.params!.speed!, default: 0 } } }
    const texts = trialPart(Jolt, still, [cargo[0]!]).map((n) => n.text)
    expect(texts[0]).toContain('did not move')
    expect(texts[texts.length - 1]).toMatch(/did not move with any one of .* held TRUE either/)
  })

  // The load comes in where cargo does, so a lane the guides pinch shorter than the deck is crossed, not skipped.
  it('runs a load into guides that pinch the lane, and one that fits between them out by the outfeed', () => {
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const guide = (name: string, z: number): RigLink => ({ name, shape: { kind: 'box', size: [1, 0.1, 0.02] }, offset: [0, 0.05, z] }) as RigLink
    const narrow: PartPackage = { ...roller, id: 'test.narrow', geometry: { ...roller.geometry, links: [...roller.geometry.links, guide('guideA', 0.13), guide('guideB', -0.13)] } }
    const box = get('oip.box')
    const sized = (length: number, width: number, height: number): PartPackage => {
      const params = { ...box.params! }
      for (const [k, v] of Object.entries({ length, width, height })) params[k] = { ...params[k]!, default: v }
      return { ...box, id: 'test.pack', params }
    }
    const texts = trialPart(Jolt, narrow, [cargo[0]!, { name: 'pack', pkg: sized(0.16, 0.22, 0.12) }]).map((n) => n.text)
    expect(texts).toHaveLength(2)
    expect(texts[0]).toMatch(/^a case set on the deck "deck" at the infeed end with nothing wired .* short of every outfeed, touching part \(guideA\), in the lane of "deck"; part \(guideB\), in the lane of "deck"/)
    expect(texts[1]).toMatch(/^a pack set on the deck "deck" at the infeed end .* left by the outfeed end/)
  })

  it('does not try a load set down in a solid at the infeed', () => {
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const length = roller.params!.length!.default as number
    const post: RigLink = { name: 'post', shape: { kind: 'box', size: [0.1, 0.3, 0.1] }, offset: [-length / 2 + 0.2, 0.15, 0] } as RigLink
    const posted: PartPackage = { ...roller, id: 'test.posted', geometry: { ...roller.geometry, links: [...roller.geometry.links, post] } }
    const [first] = trialPart(Jolt, posted, [cargo[0]!])
    expect(first!.text).toMatch(/^a case \(.* m\) does not fit on the deck "deck" at the infeed end: set down there it stands in "post", so it was not tried\. Try the load the part is made for with --load/)
  })

  it('says a load that does not fit was not tried', () => {
    const roller = get('oip.roller-conveyor')
    const narrow: PartPackage = { ...roller, id: 'test.narrow', params: { ...roller.params, width: { ...roller.params!.width!, default: 0.5 } } }
    const notes = trialPart(Jolt, narrow, cargo)
    expect(notes[1]!.text).toMatch(/^a pallet \(.* m\) does not fit the deck "deck"/)
  })

  /** a rig whose conveying decks all run along their own +X at 0.5 m/s */
  const driven = (id: string, links: unknown[], joints: unknown[], ports: unknown[]): PartPackage => {
    const built = validatePart(
      { id, name: id, ports, geometry: { kind: 'rig', links, joints } } as unknown as PackageManifest,
      'definePart({ step(ctx) { ctx.setSurfaceSpeed(0.5) } })',
    )
    expect(built.diagnostics.map((d) => d.message)).toEqual([])
    return built.package!
  }

  // The load goes in at the infeed and across every deck to the outfeed, not onto the largest deck alone.
  it('carries the load from the infeed port along a path that turns, out by the outfeed port', () => {
    const quarter = [0, -Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)]
    const pkg = driven(
      'test.ell',
      [
        { name: 'a', shape: { kind: 'box', size: [1.2, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true },
        // the larger deck, turned to run toward +Z, with a wall on its far side to turn the load
        { name: 'b', shape: { kind: 'box', size: [2.4, 0.04, 0.8] }, offset: [1.0, -0.02, 0.8], quat: quarter, conveys: true },
        { name: 'wall', shape: { kind: 'box', size: [0.1, 0.3, 2.4] }, offset: [1.45, 0.15, 0.8] },
      ],
      [],
      [
        { name: 'Infeed', at: [-0.6, 0, 0], out: [-1, 0], flow: 'in', width: 0.8 },
        { name: 'Outfeed', at: [1.0, 0, 2.0], out: [0, 1], flow: 'out', width: 0.8 },
      ],
    )
    const [first] = trialPart(Jolt, pkg, [cargo[0]!])
    expect(first!.text).toMatch(/^a case set on the deck "a" at the infeed "Infeed" with nothing wired .* left by the outfeed "Outfeed"/)
  })

  it('tries a turntable, whose only deck turns, from its infeed', () => {
    const pkg = driven(
      'test.turntable',
      [
        { name: 'turn', shape: { kind: 'frame' }, offset: [0, 0, 0] },
        { name: 'top', shape: { kind: 'box', size: [1.6, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true, parent: 'turn' },
      ],
      [{ name: 'turn', link: 'turn', type: 'revolute', axis: [0, 1, 0], min: 0, max: Math.PI / 2 }],
      [
        { name: 'Infeed', at: [-0.8, 0, 0], out: [-1, 0], flow: 'in', width: 0.8 },
        { name: 'Outfeed', at: [0.8, 0, 0], out: [1, 0], flow: 'out', width: 0.8 },
        { name: 'Right', at: [0, 0, -0.8], out: [0, -1], flow: 'out', width: 0.8 },
      ],
    )
    const [first] = trialPart(Jolt, pkg, [cargo[0]!])
    expect(first!.text).toMatch(/^a case set on the deck "top" at the infeed "Infeed" with nothing wired .* left by the outfeed "Outfeed"/)
  })

  it('has nothing to say about a part with no fixed deck', () => {
    expect(trialPart(Jolt, get('oip.fence'), cargo)).toEqual([])
    expect(trialPart(Jolt, get('oip.flex-conveyor'), cargo)).toEqual([])
  })
})
