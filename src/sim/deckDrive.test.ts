import { describe, expect, it } from 'vitest'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { driveDeckEntries } from './deckDrive'
import type { BehaviorOutput } from './embeddedBehavior'
import type { BehaviorRecord } from './worldTypes'

// a yaw-only body, as a conveying deck is
const yawBody = (yaw: number): unknown => {
  const q = { GetX: () => 0, GetY: () => Math.sin(yaw / 2), GetZ: () => 0, GetW: () => Math.cos(yaw / 2) }
  return { GetRotation: () => q }
}

function drive(entries: ConveyorEntry[], deckSpeed: number, yaw = 0): void {
  const b = {
    conveyorEntries: entries,
    deckBodies: entries.map(() => yawBody(yaw)),
    fwd: [Math.cos(yaw), 0, -Math.sin(yaw)],
  } as unknown as BehaviorRecord
  driveDeckEntries(b, { deckSpeed } as unknown as BehaviorOutput, undefined)
}

describe('driveDeckEntries: a swept deck commands a belt speed', () => {
  it("a curved row's turn rate comes from the speed, so the part computes no rotation", () => {
    // 0.8 m radius, 1 m of rise a turn: the host's own figure for rad/s per m/s (sweepRowDrive)
    const per = 1 / Math.hypot(1, 1 / (Math.PI * 2 * 0.8)) / 0.8
    const e: ConveyorEntry = { kind: 'arc', cx: 2, cz: -3, omega: 0, rise: 1 / (Math.PI * 2), omegaPerSpeed: per }
    drive([e], 1.5)
    expect(e.kind).toBe('arc')
    if (e.kind !== 'arc') throw new Error('arc')
    expect(e.omega).toBeCloseTo(per * 1.5, 12)
    expect([e.cx, e.cz]).toEqual([2, -3]) // the centre of turn is the deck's geometry, not the command
    drive([e], -1.5)
    expect(e.omega).toBeCloseTo(-per * 1.5, 12)
  })

  it("a straight row runs its own way, not the part's forward, and carries its climb", () => {
    // a ramp running world -X at a 0.25 grade, on a part whose forward is +X: the row's way, not the part's
    const k = 1 / Math.hypot(1, 0.25)
    const e: ConveyorEntry = { kind: 'linear', vx: 0, vy: 0, vz: 0, dir: { x: -k, y: 0.25 * k, z: 0 } }
    drive([e], 2)
    expect(e.kind).toBe('linear')
    if (e.kind !== 'linear') throw new Error('linear')
    expect(e.vx).toBeCloseTo(-2 * k, 12)
    expect(e.vz).toBeCloseTo(0, 12)
    expect(e.vy).toBeCloseTo(2 * 0.25 * k, 12) // up the slope
    expect(Math.hypot(e.vx, e.vy, e.vz)).toBeCloseTo(2, 12)
  })

  it('a deck that declares neither still runs along its own local +X', () => {
    const e: ConveyorEntry = { kind: 'linear', vx: 0, vy: 0, vz: 0 }
    drive([e], 2, Math.PI / 2)
    if (e.kind !== 'linear') throw new Error('linear')
    expect(e.vx).toBeCloseTo(0, 12)
    expect(e.vz).toBeCloseTo(-2, 12)
    expect(e.vy).toBeCloseTo(0, 12)
  })
})

describe('driveDeckEntries: a deck with a drive of its own', () => {
  const lin = (): ConveyorEntry => ({ kind: 'linear', vx: 0, vy: 0, vz: 0 })
  function rec(entries: ConveyorEntry[], links: string[], yaws: number[]): BehaviorRecord {
    return { conveyorEntries: entries, deckBodies: yaws.map(yawBody), deckLinks: links, fwd: [1, 0, 0] } as unknown as BehaviorRecord
  }

  it('outranks every part-wide command for that deck, and the others keep theirs', () => {
    // a sorter: main bed, a centre deck and a spur turned 90 degrees; the spurs run on the part's deck speeds, the
    // centre deck pushes toward the spur in world terms
    const [main, centre, spur] = [lin(), lin(), lin()]
    const b = rec([main, centre, spur], ['main', 'centre', 'spur'], [0, 0, Math.PI / 2])
    const out = { deckSpeed: [0.5, 0.5, 0.8], deckDrives: { centre: { kind: 'velocity', vx: 0, vy: 0, vz: -0.4 } } } as unknown as BehaviorOutput
    driveDeckEntries(b, out, [9, 0, 9])
    expect(main).toMatchObject({ kind: 'linear', vx: 0.5, vz: 0 })
    expect(centre).toMatchObject({ kind: 'linear', vx: 0, vy: 0, vz: -0.4 })
    if (spur.kind !== 'linear') throw new Error('linear')
    expect(spur.vx).toBeCloseTo(0, 12)
    expect(spur.vz).toBeCloseTo(-0.8, 12)
    // over a part-wide arc too: the arc turns the decks without one of their own
    const arcOut = { arc: { cx: 0, cz: -5, omega: 0.1 }, deckDrives: { centre: { kind: 'speed', speed: 0.3 } } } as unknown as BehaviorOutput
    driveDeckEntries(b, arcOut, undefined)
    expect(main).toMatchObject({ kind: 'arc', cx: 0, cz: -5, omega: 0.1 })
    expect(centre).toMatchObject({ kind: 'linear', vx: 0.3 })
    // and a deck's own arc
    driveDeckEntries(b, { deckSpeed: 1, deckDrives: { spur: { kind: 'arc', cx: 1, cz: 2, omega: -0.5 } } } as unknown as BehaviorOutput, undefined)
    expect(spur).toMatchObject({ kind: 'arc', cx: 1, cz: 2, omega: -0.5 })
    expect(centre).toMatchObject({ kind: 'linear', vx: 1 })
  })

  it('a deck inside a curve of decks turns about the curve at its speed, and a part-wide arc drops its climb', () => {
    const e = lin()
    const b = { conveyorEntries: [e], deckBodies: [yawBody(0)], deckLinks: ['slat'], deckCurves: [{ cx: 0, cz: -0.8, omegaPerSpeed: 1.25, rise: 0.08 }], fwd: [1, 0, 0] } as unknown as BehaviorRecord
    driveDeckEntries(b, { deckSpeed: 0.4 } as unknown as BehaviorOutput, undefined)
    expect(e).toMatchObject({ kind: 'arc', cx: 0, cz: -0.8, rise: 0.08 })
    if (e.kind !== 'arc') throw new Error('arc')
    expect(e.omega).toBeCloseTo(0.5, 12)
    // its own speed takes the same curve
    driveDeckEntries(b, { deckDrives: { slat: { kind: 'speed', speed: -0.8 } } } as unknown as BehaviorOutput, undefined)
    expect(e.omega).toBeCloseTo(-1, 12)
    driveDeckEntries(b, { arc: { cx: 3, cz: 3, omega: 0.2 } } as unknown as BehaviorOutput, undefined)
    expect(e).toMatchObject({ kind: 'arc', cx: 3, cz: 3, omega: 0.2 })
    expect(e.rise).toBeUndefined()
  })
})
