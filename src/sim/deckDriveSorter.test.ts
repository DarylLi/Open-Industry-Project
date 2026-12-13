import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT } from '../core/parts/partPackage'
import type { PartPackage } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { SCENE_VERSION } from '../core/types'
import type { SdkPart } from '../core/types'
import { SimWorld } from './world'

// A pop-up wheel sorter: the main bed and a side spur run at their own speeds (ctx.setSurfaceSpeed), and the centre
// deck, while it diverts, drives toward the spur in world terms (ctx.setDeckDrive). With part-wide commands alone the
// centre deck could only run along its own +X or join one arc that also turned the spur.

const Jolt = await initJolt()
const T = 0.04
const PY = 0.8
const S45 = Math.SQRT1_2

function sorterPkg(divert: boolean): PartPackage {
  const deck = (name: string, length: number, x: number, z = 0, quat?: number[]): object => ({ name, shape: { kind: 'box', size: [length, T, 0.5] }, offset: [x, -T / 2, z], ...(quat ? { quat } : {}), conveys: true })
  const own = divert ? "ctx.setDeckDrive('centre', { velocity: { x: 0, y: 0, z: -0.5 } })" : ''
  return {
    format: PACKAGE_FORMAT,
    id: 'test.wheel-sorter',
    name: 'Wheel Sorter',
    params: {},
    // decks in link order: infeed, centre, outfeed, spur
    behavior: `definePart({ params: {}, step(ctx) { ctx.setSurfaceSpeed([0.5, 0.5, 0.5, 0.6]); ${own} } })`,
    geometry: {
      kind: 'rig',
      links: [deck('infeed', 1, -0.8), deck('centre', 0.6, 0), deck('outfeed', 1, 0.8), deck('spur', 1, 0, -0.75, [0, S45, 0, S45])],
      joints: [],
      bounds: { length: 2.6, width: 1.8, top: 0.05, bottom: -0.1 },
    },
  } as unknown as PartPackage
}

function run(divert: boolean): { x: number; z: number } {
  registerPackage(sorterPkg(divert))
  const part = { id: 'sorter', type: 'part', packageId: 'test.wheel-sorter', position: [0, PY, 0], rotationY: 0, params: {} } as unknown as SdkPart
  const world = new SimWorld(Jolt, { version: SCENE_VERSION, parts: [part] })
  world.spawnBoxAt(-1, PY + 0.105, 0, 0.15, 0.1, 0.15, 0)
  for (let i = 0; i < 60 * 4; i++) world.step()
  const f = world.frame()
  const at = { x: f.positions[0]!, z: f.positions[2]! }
  world.dispose()
  return at
}

describe('a deck driven on its own', () => {
  afterEach(() => clearPackages())

  it('the centre deck sends a carton down the spur, which carries it on at its own speed', { timeout: 60000 }, () => {
    const at = run(true)
    expect(Math.abs(at.x)).toBeLessThan(0.25) // on the spur, whose lane is x -0.25 to 0.25
    expect(at.z).toBeLessThan(-1) // carried down the spur, not merely pushed onto its end
  })

  it('without it the carton runs straight through', { timeout: 60000 }, () => {
    const at = run(false)
    expect(at.x).toBeGreaterThan(0.6)
    expect(Math.abs(at.z)).toBeLessThan(0.05)
  })
})
