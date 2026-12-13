/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { CARGO_KIND_TOTE, unitPieces } from '../core/frame'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { partDiagnosticsFor, clearPartDiagnostics } from '../core/parts/partDiagnostics'
import { validateScene } from '../core/scene/scene'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import type { PartPackage } from '../core/parts/partPackage'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { SimWorld } from './world'

// Spawning a product (ctx.spawn({ part, params })) and counting one (ctx.zone(zone, { part | kind })), through the
// shipped Spawner and Despawner: a spawned tote is the Tote part as if placed, at the size its settings pick, and a
// sink set to count totes counts a tote carrying a case once.

const Jolt = await initJolt()
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function example(dir: string): PartPackage {
  const rig = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as { id: string; name: string; category?: string; geometry: PackageManifest['geometry']; materials?: PackageManifest['materials'] }
  const behavior = readFileSync(join(repo, 'examples', 'parts', dir, 'behavior.ts'), 'utf8')
  return buildPackage({ id: rig.id, name: rig.name, category: rig.category, geometry: rig.geometry, ...(rig.materials ? { materials: rig.materials } : {}) }, behavior)
}

/** A part of the Containers library (libraries/containers), from its source. */
function containersPart(dir: string): PartPackage {
  const manifest = JSON.parse(readFileSync(join(repo, 'libraries', 'containers', dir, 'manifest.json'), 'utf8')) as PackageManifest
  return buildPackage(manifest, readFileSync(join(repo, 'libraries', 'containers', dir, 'behavior.js'), 'utf8'))
}

function world(packages: PartPackage[], parts: object[]): SimWorld {
  const res = validateScene({ version: SCENE_VERSION, packages, parts: parts as never })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return new SimWorld(Jolt, res.scene)
}

const run = (w: SimWorld, seconds: number): void => {
  for (let i = 0; i < Math.round(seconds * 60); i++) w.step()
}

describe('spawning and counting products', () => {
  let w: SimWorld | null = null
  afterEach(() => {
    w?.dispose()
    w = null
    clearPackages()
    clearPartDiagnostics()
  })

  it('the Spawner drops the Tote part at the size its product settings pick, as if placed', () => {
    w = world([example('box-spawner'), containersPart('tote'), example('box')], [
      { id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [0, 5, 0], rotationY: 0, params: { boxesPerMinute: 60, product: 'oip.tote', productSettings: '{"size":"400x300x220","color":"#d9a020"}' } },
    ])
    run(w, 0.1)
    const f = w.frame()
    expect(f.count).toBe(1)
    expect(f.kinds[0]).toBe(CARGO_KIND_TOTE)
    expect([0, 1, 2].map((k) => Math.round(f.halfExtents[k]! * 1000))).toEqual([200, 110, 150])
    // its own colour, not the spawner's cardboard one
    expect([0, 1, 2].map((k) => Math.round(f.colors[k]! * 255))).toEqual([0xd9, 0xa0, 0x20])
  })

  it('a product that is not in the run spawns nothing and says so on the spawner', () => {
    w = world([example('box-spawner')], [
      { id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [0, 5, 0], rotationY: 0, params: { product: 'acme.nothing' } },
    ])
    run(w, 0.1)
    expect(w.frame().count).toBe(0)
    expect(partDiagnosticsFor('sp').map((d) => d.message)).toEqual(["spawn of 'acme.nothing' skipped: no such part in this project"])
  })

  it('a Despawner set to count totes counts a tote carrying a case once, and still removes both', () => {
    const H = 0.32
    const tote = { id: 't1', type: 'part', packageId: 'oip.tote', position: [0, H / 2, 0], rotationY: 0, params: {} }
    const kase = { id: 'c1', type: 'part', packageId: 'oip.box', position: [0, H / 2 - H / 2 + 0.023 + 0.1 + 0.005, 0], rotationY: 0, params: { length: 0.2, width: 0.2, height: 0.2 } }
    const sink = (id: string, x: number, countOnly: string) => ({ id, type: 'part', packageId: 'oip.despawner', position: [x, 0, 0], rotationY: 0, params: { length: 1, width: 1, height: 1, countOnly } })
    const at = (p: { id: string; position: number[] }, x: number) => ({ ...p, id: `${p.id}_${x}`, position: [x, p.position[1], p.position[2]] })
    w = world([example('despawner'), containersPart('tote'), example('box')], [
      sink('all', 0, ''), at(tote, 0), at(kase, 0),
      sink('totes', 5, 'oip.tote'), at(tote, 5), at(kase, 5),
    ])
    run(w, 0.2)
    const displays = (w.frame().displays ?? {}) as Record<string, Record<string, unknown>>
    const count = (id: string): unknown => displays[id]?.count
    expect(count('all')).toBe(2)
    expect(count('totes')).toBe(1)
    expect(w.frame().count).toBe(0)
  })

  it('a Despawner set to count unit loads counts a pallet and its cases as one load', () => {
    const load = (id: string, x: number) => ({ id, type: 'part', packageId: 'oip.unit-load', position: [x, 0, 0], rotationY: 0, params: { courses: 1 } })
    const sink = (id: string, x: number, countOnly: string) => ({ id, type: 'part', packageId: 'oip.despawner', position: [x, 0, 0], rotationY: 0, params: { length: 2, width: 2, height: 2, countOnly } })
    w = world([example('despawner'), example('unit-load'), example('pallet'), example('box')], [
      sink('all', 0, ''), load('l1', 0),
      sink('loads', 5, 'oip.unit-load'), load('l2', 5),
      sink('pallets', 10, 'oip.pallet'), load('l3', 10),
    ])
    run(w, 0.2)
    const displays = (w.frame().displays ?? {}) as Record<string, Record<string, unknown>>
    // a pallet and one course of five cases
    expect(displays.all?.count).toBe(6)
    expect(displays.loads?.count).toBe(1)
    expect(displays.pallets?.count).toBe(1)
    expect(w.frame().count).toBe(0)
  })

  it('a unit load given a mass shares it over its cases, the pallet keeping its own', () => {
    const load = (id: string, params: object) => ({ id, type: 'part', packageId: 'oip.unit-load', position: [0, 0, 0], rotationY: 0, params })
    w = world([example('unit-load'), example('pallet'), example('box')], [])
    const cases = (params: object): unknown[] => unitPieces([], load('l', params) as never).slice(1).map((p) => (p as { params: { mass?: number } }).params.mass)
    // 600 kg on a 1200 x 800 pallet with four courses of four: 580 kg over 16 cases
    expect(cases({ courses: 4, size: '1200x800', mass: 600 })).toEqual(new Array(16).fill(36.25))
    expect(cases({ courses: 1 })).toEqual(new Array(5).fill(undefined))
    // a load lighter than its pallet: each case at the box part's least mass
    expect(cases({ courses: 1, mass: 10 })).toEqual(new Array(5).fill(0.01))
  })
})

// Where the Spawner puts an item, and the light items and small sinks the parts allow.
describe('the Spawner drop point, light items and a small Despawner', () => {
  let w: SimWorld | null = null
  afterEach(() => {
    w?.dispose()
    w = null
    clearPackages()
    clearPartDiagnostics()
  })

  /** the lowest underside among the bodies in the frame, after the first step (the item has fallen ~3 mm) */
  const lowestUnderside = (sw: SimWorld): number => {
    const f = sw.frame()
    let low = Infinity
    for (let i = 0; i < f.count; i++) low = Math.min(low, f.positions[i * 3 + 1]! - f.halfExtents[i * 3 + 1]!)
    return low
  }
  const spawner = (params: object) => ({ id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [0, 5, 0], rotationY: 0, params: { boxesPerMinute: 60, ...params } })

  it('drops every product with its underside at the tip of its drop cone, 0.4 m below its origin', () => {
    const cone = example('box-spawner').geometry
    const tip = cone.kind === 'rig' ? cone.links.find((l) => l.name === 'dropCone') : undefined
    expect(tip && tip.shape.kind === 'cone' ? tip.offset[1] - tip.shape.height / 2 : NaN).toBeCloseTo(-0.4, 9)
    const products: [string, object][] = [
      ['box 0.4 m tall', { length: 0.6, width: 0.4, height: 0.4 }],
      ['box 0.12 m tall', { length: 0.16, width: 0.22, height: 0.12 }],
      ['tote', { product: 'oip.tote' }],
      ['unit load', { product: 'oip.unit-load', productSettings: '{"courses":2}' }],
    ]
    for (const [what, params] of products) {
      w = world([example('box-spawner'), example('box'), containersPart('tote'), example('unit-load'), example('pallet')], [spawner(params)])
      w.step()
      expect(w.frame().count, what).toBeGreaterThan(0)
      expect(lowestUnderside(w), what).toBeGreaterThan(5 - 0.4 - 0.005)
      expect(lowestUnderside(w), what).toBeLessThan(5 - 0.4 + 0.001)
      w.dispose()
      w = null
      clearPackages()
    }
  })

  it('a 0.3 kg and a 10 g pack ride a running belt end to end, and a 0.16 m Despawner takes each one', () => {
    const beltRig = JSON.parse(readFileSync(join(repo, 'examples', 'parts', 'belt-conveyor', 'rig.json'), 'utf8')) as PackageManifest & { conveyor?: PackageManifest['conveyor'] }
    const belt = buildPackage({ id: beltRig.id, name: beltRig.name, geometry: beltRig.geometry, ...(beltRig.materials ? { materials: beltRig.materials } : {}), ...(beltRig.conveyor ? { conveyor: beltRig.conveyor } : {}) }, readFileSync(join(repo, 'examples', 'parts', 'belt-conveyor', 'behavior.ts'), 'utf8'))
    for (const mass of [0.3, 0.01]) {
      const res = validateScene({
        version: SCENE_VERSION,
        packages: [belt, example('box-spawner'), example('box'), example('despawner')],
        parts: [
          { id: 'b', type: 'part', packageId: 'oip.belt-conveyor', position: [0, 1, 0], rotationY: 0, params: { segments: [[4, 0]], width: 0.4, height: 0.2, speed: 1, fpmUnits: false, leftGuard: false, rightGuard: false, legs: false } },
        ] as never,
      })
      if (!res.ok) throw new Error(res.errors.join('; '))
      registerPackage(belt)
      const ends = conveyorEndsOf(res.scene.parts[0]!)
      const [a, b] = [ends[0]!, ends[1]!]
      const dir = Math.sign(b.x - a.x)
      // the spawner's cone tip 5 mm over the deck at one end, a sink 0.16 m square at each end
      const sink = (id: string, x: number) => ({ id, type: 'part', packageId: 'oip.despawner', position: [x, a.y, 0], rotationY: 0, params: { length: 0.16, width: 0.16, height: 0.2 } })
      w = world([belt, example('box-spawner'), example('box'), example('despawner')], [
        ...res.scene.parts,
        { id: 'sp', type: 'part', packageId: 'oip.box-spawner', position: [(a.x + b.x) / 2, a.y + 0.405, (a.z + b.z) / 2], rotationY: 0, params: { boxesPerMinute: 30, length: 0.16, width: 0.22, height: 0.12, mass } },
        sink('sinkA', a.x + dir * 0.1),
        sink('sinkB', b.x - dir * 0.1),
      ])
      let lowest = Infinity
      for (let i = 0; i < 60 * 7; i++) {
        w.step()
        const f = w.frame()
        for (let k = 0; k < f.count; k++) lowest = Math.min(lowest, f.positions[k * 3 + 1]! - f.halfExtents[k * 3 + 1]!)
      }
      const displays = (w.frame().displays ?? {}) as Record<string, Record<string, number>>
      const removed = (displays.sinkA?.count ?? 0) + (displays.sinkB?.count ?? 0)
      // four dropped in 7 s at the middle of a 4 m belt at 1 m/s: the first three have reached an end and gone
      expect(displays.sp?.spawned, `${mass} kg`).toBe(4)
      expect(removed, `${mass} kg`).toBeGreaterThanOrEqual(3)
      // none ever sank into the deck or fell off it
      expect(lowest, `${mass} kg`).toBeGreaterThan(a.y - 0.01)
      w.dispose()
      w = null
      clearPackages()
    }
  })

  it('keeps a mass down to 10 g on a spawner and on a placed box, where a scene used to repair it to 10 kg', () => {
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [example('box-spawner'), example('box')],
      parts: [spawner({ mass: 0.01 }), { id: 'b', type: 'part', packageId: 'oip.box', position: [0, 1, 0], rotationY: 0, params: { mass: 0.3 } }] as never,
    })
    expect(res.ok && res.scene.parts.map((p) => (p as { params: { mass?: number } }).params.mass)).toEqual([0.01, 0.3])
  })

  it('keeps a Despawner down to 0.05 m on a side, where a scene used to repair it to 0.2 m', () => {
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [example('despawner')],
      parts: [{ id: 's', type: 'part', packageId: 'oip.despawner', position: [0, 0, 0], rotationY: 0, params: { length: 0.16, width: 0.05, height: 0.1 } }] as never,
    })
    const p = res.ok ? (res.scene.parts[0] as { params: Record<string, unknown> }).params : {}
    expect([p.length, p.width, p.height]).toEqual([0.16, 0.05, 0.1])
  })
})
