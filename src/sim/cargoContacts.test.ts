/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { FlowFact } from '../core/flow/flowFacts'
import { validateScene } from '../core/scene/scene'
import type { PartInstance } from '../core/types'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { faceGap } from './cargoContacts'
import { SimWorld } from './world'

// What a test run's cargo snapshot says each body touches (cargoContacts.ts), in a real SimWorld: the part under it,
// the case stacked on it, the floor, and nothing for a case still in the air. The cases come to rest first, since
// a body at rest is the one Jolt's own contact record can forget (it keeps none for a sleeping body).

const Jolt = await initJolt()
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const rig = JSON.parse(readFileSync(join(repo, 'examples', 'parts', 'box', 'rig.json'), 'utf8')) as { id: string; name: string; geometry: PackageManifest['geometry'] }
const box = buildPackage({ id: rig.id, name: rig.name, geometry: rig.geometry }, readFileSync(join(repo, 'examples', 'parts', 'box', 'behavior.ts'), 'utf8'))
const deck = buildPackage(
  { id: 'acme.deck', name: 'Deck', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [4, 0.1, 1.4] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 4, width: 1.4, top: 0.1 } } },
  'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0, y: 0, z: 0 }) } })',
)

const pallet = JSON.parse(readFileSync(join(repo, 'examples', 'parts', 'pallet', 'rig.json'), 'utf8')) as { id: string; name: string; geometry: PackageManifest['geometry'] }
const palletPkg = buildPackage({ id: pallet.id, name: pallet.name, geometry: pallet.geometry }, readFileSync(join(repo, 'examples', 'parts', 'pallet', 'behavior.ts'), 'utf8'))
const solid = (id: string, size: [number, number, number]): ReturnType<typeof buildPackage> =>
  buildPackage(
    { id, name: id, geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size }, offset: [0, size[1] / 2, 0] }], joints: [], bounds: { length: size[0], width: size[2], top: size[1] } } },
    'definePart({ step() {} })',
  )

const at = (id: string, x: number, y: number): PartInstance => ({ id, type: 'part', packageId: 'oip.box', position: [x, y, 0], rotationY: 0, params: {} })

describe('cargo contacts', () => {
  it('names the part, the cargo and the floor each body rests on, and nothing for one in the air', () => {
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [deck, box],
      parts: [{ id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, 1, 0], rotationY: 0, params: {} }, at('low', 0, 1.3), at('high', 0, 1.9), at('ground', 6, 0.3), at('falling', -6, 120)],
    })
    if (!res.ok) throw new Error(res.errors.join('; '))
    const w = new SimWorld(Jolt, res.scene)
    w.setBehaviorInputTags({})
    for (let i = 0; i < 240; i++) w.step()
    const f = w.frame()
    const idOf = (part: string): number => f.ids[f.partIds.indexOf(part)]!
    const touching = w.cargoContacts()
    expect(touching.get(idOf('low'))).toEqual([`cargo ${idOf('high')}`, 'deck'])
    expect(touching.get(idOf('high'))).toEqual([`cargo ${idOf('low')}`])
    expect(touching.get(idOf('ground'))).toEqual(['floor'])
    expect(touching.get(idOf('falling'))).toEqual([])
    w.dispose()
  })

  it('names the link touched on a part with more than one solid', () => {
    const machine = buildPackage(
      {
        id: 'acme.machine',
        name: 'Machine',
        geometry: {
          kind: 'rig',
          links: [
            { name: 'deck', shape: { kind: 'box', size: [4, 0.1, 1.4] }, offset: [0, -0.05, 0], conveys: true },
            { name: 'stop', shape: { kind: 'box', size: [0.1, 0.4, 1.4] }, offset: [0.36, 0.2, 0] },
          ],
          joints: [],
          bounds: { length: 4, width: 1.4, top: 0.4 },
        },
      },
      'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0, y: 0, z: 0 }) } })',
    )
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [machine, box],
      parts: [{ id: 'm', type: 'part', packageId: 'acme.machine', position: [0, 1, 0], rotationY: 0, params: {} }, at('case', -1, 1.3)],
    })
    if (!res.ok) throw new Error(res.errors.join('; '))
    const w = new SimWorld(Jolt, res.scene)
    w.setBehaviorInputTags({})
    for (let i = 0; i < 240; i++) w.step()
    const f = w.frame()
    expect(w.cargoContacts().get(f.ids[f.partIds.indexOf('case')]!)).toEqual(['m (deck)'])
    w.dispose()
  })

  it("names a solid whose square corner holds a pallet, though its rounded edges stand 12 mm off", () => {
    // a turned box hanging 4 mm below a conveyed pallet's top stops it on its square corner; Jolt's rounded-shape
    // distance puts the two 12 mm apart
    const moving = buildPackage(
      { id: 'acme.belt', name: 'Belt', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [6, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true }], joints: [], bounds: { length: 6, width: 0.8, top: 0.04 } } },
      'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0.4, y: 0, z: 0 }) } })',
    )
    const run = (drop: number): string[] | undefined => {
      const res = validateScene({
        version: SCENE_VERSION,
        packages: [moving, palletPkg, solid('acme.post', [0.43238, 0.67, 0.456])],
        parts: [
          { id: 'belt', type: 'part', packageId: 'acme.belt', position: [8, 0.4, -1.1], rotationY: 0, params: {} },
          { id: 'post', type: 'part', packageId: 'acme.post', position: [9.42819, 0.544 - drop, -1.39047], rotationY: 1.2549, params: {} },
          { id: 'pal', type: 'part', packageId: 'oip.pallet', position: [7.6, 0.472, -1.12], rotationY: 0, params: { size: '1200x800', height: 0.144 } },
        ],
      })
      if (!res.ok) throw new Error(res.errors.join('; '))
      const w = new SimWorld(Jolt, res.scene)
      w.setBehaviorInputTags({})
      for (let i = 0; i < 360; i++) w.step()
      const f = w.frame()
      const j = f.partIds.indexOf('pal')
      const x = f.positions[j * 3]!
      const out = x < 9 ? w.cargoContacts().get(f.ids[j]!) : undefined
      w.dispose()
      return out
    }
    expect(run(0.004)).toContain('post')
    expect(run(-0.008)).toBeUndefined()
  })

  it('reports a body a part spawns inside a deck, with how deep, and nothing for one spawned clear of it', () => {
    // a spawner whose item's centre lands 0.2 m below it: a 0.4 m case from a spawner 0.3 m over the deck top starts
    // with its underside 0.1 m into the deck
    const spawner = buildPackage(
      { id: 'acme.drop', name: 'Drop', geometry: { kind: 'rig', links: [{ name: 'head', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0] }], joints: [], bounds: { length: 0.2, width: 0.2, top: 0.33 } } },
      "let done = false; definePart({ step(ctx) { if (!done) { done = true; ctx.spawn({ offset: [0, -0.2, 0], size: [0.4, 0.4, 0.4] }) } } })",
    )
    const run = (over: number): FlowFact[] => {
      const res = validateScene({
        version: SCENE_VERSION,
        packages: [deck, spawner],
        parts: [
          { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, 1, 0], rotationY: 0, params: {} },
          { id: 'src', type: 'part', packageId: 'acme.drop', position: [0, 1 + over, 0], rotationY: 0, params: {} },
        ],
      })
      if (!res.ok) throw new Error(res.errors.join('; '))
      const w = new SimWorld(Jolt, res.scene)
      w.setBehaviorInputTags({})
      for (let i = 0; i < 30; i++) w.step()
      const facts = w.flowFactsOf().facts.filter((f) => f.kind === 'inside')
      w.dispose()
      return facts
    }
    const inside = run(0.3)
    expect(inside).toHaveLength(1)
    expect(inside[0]).toMatchObject({ part: 'src', against: ['deck'] })
    expect(inside[0]!.depth).toBeCloseTo(0.1, 2)
    expect(inside[0]!.message).toMatch(/started inside 'deck' \(100 mm\) when 'src' spawned it/)
    expect(run(0.402)).toEqual([])
  })

  it('names nothing beside a case that its square faces stand clear of', () => {
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [deck, box, solid('acme.wall', [0.1, 0.5, 1])],
      parts: [
        { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, 1, 0], rotationY: 0, params: {} },
        { ...at('case', 0, 1.3), params: { length: 0.4, width: 0.4, height: 0.3 } },
        { id: 'near', type: 'part', packageId: 'acme.wall', position: [0.252, 1, 0], rotationY: 0, params: {} },
        { id: 'far', type: 'part', packageId: 'acme.wall', position: [-0.28, 1, 0], rotationY: 0, params: {} },
      ],
    })
    if (!res.ok) throw new Error(res.errors.join('; '))
    const w = new SimWorld(Jolt, res.scene)
    w.setBehaviorInputTags({})
    for (let i = 0; i < 240; i++) w.step()
    const f = w.frame()
    expect(w.cargoContacts().get(f.ids[f.partIds.indexOf('case')]!)).toEqual(['deck', 'near'])
    w.dispose()
  })
})

describe('faceGap', () => {
  const square = (y: number, s = 1, dx = 0): [number, number, number][] => [
    [dx - s, y, -s],
    [dx + s, y, -s],
    [dx + s, y, s],
    [dx - s, y, s],
  ]
  it('measures facing faces along the axis, negative where they overlap', () => {
    expect(faceGap([0, 1, 0], square(0), square(0.01))).toBeCloseTo(0.01, 9)
    expect(faceGap([0, 1, 0], square(0), square(-0.004, 0.5))).toBeCloseTo(-0.004, 9)
  })
  it('takes the nearest point of a tilted face over the overlap only', () => {
    // face 2 rises 0.1 per metre along x and overlaps face 1 from x = 0.5 to 1
    const tilted: [number, number, number][] = [[0.5, 0.02, -1], [2.5, 0.22, -1], [2.5, 0.22, 1], [0.5, 0.02, 1]]
    expect(faceGap([0, 1, 0], square(0), tilted)).toBeCloseTo(0.02, 9)
  })
  it('is undefined for faces that miss each other, stand edge-on or are not polygons', () => {
    expect(faceGap([0, 1, 0], square(0), square(0.01, 1, 3))).toBeUndefined()
    expect(faceGap([1, 0, 0], square(0), square(0.01))).toBeUndefined()
    expect(faceGap([0, 1, 0], square(0).slice(0, 2), square(0.01))).toBeUndefined()
  })
})
