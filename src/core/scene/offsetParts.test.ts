import { describe, expect, it } from 'vitest'
import type { PartInstance } from '../types'
import { poseParts, translateParts, yawParts } from './offsetParts'

const part = (id: string, x: number, z: number, extra: Partial<PartInstance> = {}): PartInstance =>
  ({ id, type: 'group', position: [x, 0, z], rotationY: 0, ...extra }) as PartInstance

describe('translateParts', () => {
  it('moves the selection and its descendants, nothing else', () => {
    const parts = [part('a', 0, 0), part('child', 1, 0, { parent: 'a' }), part('b', 5, 5)]
    const out = translateParts(parts, ['a'], [1.2, 0, 0])
    expect(out.map((p) => p.position[0])).toEqual([1.2, 2.2, 5])
    expect(out[2]).toBe(parts[2])
  })
})

describe('yawParts', () => {
  it('turns the selection about its centre and carries a child', () => {
    const parts = [part('a', -1, 0), part('b', 1, 0), part('child', 1, 1, { parent: 'b' })]
    const out = yawParts(parts, ['a', 'b'], Math.PI / 2)
    // +X by +90deg maps to -Z (core/transforms convention), about the pivot (0, 0)
    expect(out[0]!.position[0]).toBeCloseTo(0, 12)
    expect(out[0]!.position[2]).toBeCloseTo(1, 12)
    expect(out[1]!.position[2]).toBeCloseTo(-1, 12)
    expect(out[2]!.position[0]).toBeCloseTo(1, 12)
    expect(out[2]!.position[2]).toBeCloseTo(-1, 12)
    for (const p of out) expect(p.rotationY).toBeCloseTo(Math.PI / 2, 12)
  })

  it('turns a lone part in place', () => {
    const out = yawParts([part('a', 3, 4)], ['a'], 1)
    expect(out[0]!.position).toEqual([3, 0, 4])
    expect(out[0]!.rotationY).toBeCloseTo(1, 12)
  })
})

describe('poseParts', () => {
  it('carries a group\'s children when its position is typed', () => {
    const parts = [part('g', 1, 1), part('c', 2, 1, { parent: 'g' }), part('gc', 2, 3, { parent: 'c' }), part('x', 9, 9)]
    const out = poseParts(parts, ['g'], (p) => ({ ...p, position: [99, 0, 1] }))
    expect(out.map((p) => p.position)).toEqual([[99, 0, 1], [100, 0, 1], [100, 0, 3], [9, 0, 9]])
    expect(out[3]).toBe(parts[3])
  })

  it('turns the children about the group\'s origin when its yaw is typed', () => {
    const parts = [part('g', 0, 0), part('c', 1, 0, { parent: 'g' })]
    const out = poseParts(parts, ['g'], (p) => ({ ...p, rotationY: Math.PI / 2 }))
    expect(out[1]!.position[0]).toBeCloseTo(0, 12)
    expect(out[1]!.position[2]).toBeCloseTo(-1, 12)
    expect(out[1]!.rotationY).toBeCloseTo(Math.PI / 2, 12)
    expect(out[1]!.rotationX).toBeUndefined()
  })

  it('tilts the children rigidly when the group\'s X rotation is typed', () => {
    const parts = [part('g', 0, 0), part('c', 0, 1, { parent: 'g' })]
    const out = poseParts(parts, ['g'], (p) => ({ ...p, rotationX: Math.PI / 2 }))
    // +90deg about +X takes +Z to -Y
    expect(out[1]!.position[1]).toBeCloseTo(-1, 12)
    expect(out[1]!.position[2]).toBeCloseTo(0, 12)
    expect(out[1]!.rotationX).toBeCloseTo(Math.PI / 2, 12)
  })

  it('gives a selected child its own typed value, not its parent\'s offset', () => {
    const parts = [part('g', 0, 0), part('c', 1, 0, { parent: 'g' }), part('gc', 1, 2, { parent: 'c' })]
    const out = poseParts(parts, ['g', 'c'], (p) => ({ ...p, position: [5, 0, p.position[2]] }))
    expect(out.map((p) => p.position[0])).toEqual([5, 5, 5])
  })
})
