import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { FrameBeamHit } from '../core/frame'
import { CARGO_KIND_PALLET } from '../core/frame'
import { palletCollider, PALLET_SIZE } from '../core/pallet'
import { SCENE_VERSION } from '../core/types'
import type { CargoRegistry } from './cargoRegistry'
import { SimWorld } from './world'

const Jolt = await initJolt()

// A running sensor casts its beam against a pallet's own pieces, so a photo-eye at block height reads the blocks and
// sees through the fork channels, and one at the deck reads the deck.

type Vec = [number, number, number]
interface Inside {
  cargo: CargoRegistry
  sensors: { castBeam(origin: Vec, dir: Vec, range: number): FrameBeamHit }
}

describe('a beam across a pallet', () => {
  it('reads the blocks and the deck, and sees through a fork channel', () => {
    const w = new SimWorld(Jolt, { version: SCENE_VERSION, parts: [] })
    const inside = w as unknown as Inside
    const [L, H, W] = PALLET_SIZE
    const c = palletCollider(L, W, H)
    // standing on the floor, its underside at y 0
    inside.cargo.createDynamicBox(0, H / 2, 0, L / 2, H / 2, W / 2, 0, 20, 0.5, CARGO_KIND_PALLET, null)
    w.step()
    const y = w.frame().positions[1]! - H / 2 // the underside where it settled
    const pocket = y + (H - c.deckThickness + Math.max(...c.runners.map((r) => r.thickness))) / 2
    const outer = Math.max(...c.blocks.map((b) => b.x))
    const centre = c.blocks.find((b) => b.x === 0 && b.z === 0)!
    const channelX = (centre.hx + outer - c.blocks.find((b) => b.x === outer)!.hx) / 2
    const s = inside.sensors
    expect(s.castBeam([channelX, pocket, -2], [0, 0, 1], 4).hit).toBe(false)
    const block = s.castBeam([0, pocket, -2], [0, 0, 1], 4)
    expect(block.hit).toBe(true)
    expect(block.distance).toBeGreaterThan(2 - W / 2)
    const deck = s.castBeam([channelX, y + H - c.deckThickness / 2, -2], [0, 0, 1], 4)
    expect(deck.hit).toBe(true)
    expect(deck.distance).toBeCloseTo(2 - W / 2, 2)
    w.dispose()
  })
})
