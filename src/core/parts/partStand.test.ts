// A legged deck's stand follows its pose when a part is placed or moved without the viewport: the agent door and the
// command lines (partStand.ts), through commitSnap and editPartPose.

import { beforeEach, describe, expect, it } from 'vitest'
import { carryStand, standOnFloor } from './partStand'
import { editPartPose } from './partEdit'
import { PACKAGE_FORMAT, type PartPackage } from './partPackage'
import { clearPackages, registerPackage } from './partRegistry'
import { commitSnap } from '../snap/snapCommit'
import type { SnapCandidate } from '../snap/snapFeatures'
import type { PartInstance } from '../types'

const LEGGED = 'acme.legged-belt'
const PLAIN = 'acme.box'

const pkg = (id: string, params: PartPackage['params']): PartPackage => ({
  format: PACKAGE_FORMAT,
  id,
  name: id,
  params,
  behavior: 'definePart(() => ({}))',
  geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0] }], joints: [], bounds: { length: 1, width: 1, top: 0.05, bottom: -0.1 } },
})

beforeEach(() => {
  clearPackages()
  registerPackage(pkg(LEGGED, { standHeight: { type: 'number', default: 2, min: 0.1, max: 3, rest: 'surfaceBelow' } } as PartPackage['params']))
  registerPackage(pkg(PLAIN, { size: { type: 'number', default: 1 } } as PartPackage['params']))
})

const part = (id: string, packageId: string, position: [number, number, number], params: Record<string, unknown> = {}): PartInstance =>
  ({ id, type: 'part', packageId, position, rotationY: 0, params }) as PartInstance
const standOf = (p: PartInstance | undefined): unknown => (p?.params as Record<string, unknown> | undefined)?.standHeight

describe('standOnFloor', () => {
  it('sets a legged deck placed at a height to stand on the floor', () => {
    expect(standOf(standOnFloor(part('a', LEGGED, [0, 0.8, 0])))).toBe(0.8)
  })

  it('keeps a stand the caller gave, and leaves a part with no stand param alone', () => {
    const given = part('a', LEGGED, [0, 0.8, 0], { standHeight: 1.5 })
    expect(standOnFloor(given, { standHeight: 1.5 })).toBe(given)
    const box = part('b', PLAIN, [0, 0.8, 0])
    expect(standOnFloor(box)).toBe(box)
  })
})

describe('carryStand', () => {
  it('grows the stand by the rise, from the package default when the saved part has none', () => {
    expect(standOf(carryStand(part('a', LEGGED, [0, 2.5, 0]), 0.5))).toBe(2.5)
    expect(standOf(carryStand(part('a', LEGGED, [0, 0.6, 0], { standHeight: 0.8 }), -0.2))).toBeCloseTo(0.6, 9)
  })

  it('never shortens a stand below 0.1', () => {
    expect(standOf(carryStand(part('a', LEGGED, [0, 0, 0], { standHeight: 0.3 }), -0.8))).toBe(0.1)
  })
})

describe('a move keeps a legged deck on the floor', () => {
  it('commitSnap carries the stand with the snap pose', () => {
    const parts = [part('belt', LEGGED, [0, 0.8, 0], { standHeight: 0.8 }), part('host', PLAIN, [2, 0.62, 0])]
    const c = { targetId: 'host', pose: { position: [1, 0.62, 0], rotationY: 0 } } as unknown as SnapCandidate
    expect(standOf(commitSnap(parts, 'belt', c).find((p) => p.id === 'belt'))).toBeCloseTo(0.62, 9)
    // the editor's drop passes pose: false and re-rests from the drawn scene
    expect(standOf(commitSnap(parts, 'belt', c, { pose: false }).find((p) => p.id === 'belt'))).toBe(0.8)
  })

  it('editPartPose carries the moved part, not what it carries', () => {
    const parts = [part('belt', LEGGED, [0, 0.8, 0], { standHeight: 0.8 }), { ...part('rider', LEGGED, [0, 1.2, 0], { standHeight: 0.4 }), parent: 'belt' } as PartInstance]
    const r = editPartPose(parts, 'belt', { at: [1, 1.0, 0] })
    expect(standOf(r.parts.find((p) => p.id === 'belt'))).toBeCloseTo(1.0, 9)
    expect(standOf(r.parts.find((p) => p.id === 'rider'))).toBe(0.4)
  })
})
