import { describe, expect, it } from 'vitest'
import { Group, Quaternion, Vector3 } from 'three'
import { beamAim } from './rigBeams'

// beamAim reads a beam's origin and direction off its frame's world matrix. It must give what three's
// getWorldPosition + getWorldQuaternion gave, including under a scaled or mirrored parent.

function seeded(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

describe('beamAim', () => {
  it('matches getWorldPosition and getWorldQuaternion', () => {
    const rnd = seeded(7)
    const r = (a: number, b: number): number => a + (b - a) * rnd()
    for (let n = 0; n < 200; n++) {
      const root = new Group()
      const mid = new Group()
      const link = new Group()
      root.add(mid)
      mid.add(link)
      for (const g of [root, mid, link]) {
        g.position.set(r(-5, 5), r(-5, 5), r(-5, 5))
        g.rotation.set(r(-3, 3), r(-3, 3), r(-3, 3))
      }
      // one node scaled per case; a negative factor mirrors
      const scaled = [root, mid, link][n % 3]!
      scaled.scale.set(r(0.2, 3) * (n % 4 === 0 ? -1 : 1), r(0.2, 3), r(0.2, 3))
      root.updateWorldMatrix(true, true)

      const axis = new Vector3(r(-1, 1), r(-1, 1), r(-1, 1)).normalize()
      const offset = n % 2 === 0 ? new Vector3(r(-1, 1), r(-1, 1), r(-1, 1)) : null
      const origin = new Vector3()
      const dir = new Vector3()
      beamAim(link.matrixWorld, axis, offset, origin, dir)

      const wantOrigin = offset ? offset.clone().applyMatrix4(link.matrixWorld) : link.getWorldPosition(new Vector3())
      const wantDir = axis.clone().applyQuaternion(link.getWorldQuaternion(new Quaternion()))
      expect(origin.distanceTo(wantOrigin)).toBeLessThan(1e-9)
      expect(dir.distanceTo(wantDir)).toBeLessThan(1e-6)
    }
  })
})
