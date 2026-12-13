import { describe, expect, it } from 'vitest'
import { boundsHolding } from './boundsFit'

describe('boundsHolding', () => {
  const bounds = { length: 0.848, width: 0.5, top: 1.4, centerX: 0.323 }

  it('moves out each side the model passes, and keeps the others with their margin', () => {
    // a robot on a taller stand with a longer tool: the model reaches x 0.796 and y 1.6
    expect(boundsHolding(bounds, { x: [-0.101, 0.796], y: [0, 1.6], z: [-0.2, 0.2] })).toEqual({ length: 0.897, width: 0.5, top: 1.6, centerX: 0.348 })
    // within the tolerance a side stays
    expect(boundsHolding(bounds, { x: [-0.1, 0.76], y: [0, 1.41], z: [-0.2, 0.2] })).toBeNull()
  })

  it('fits every side to the model when asked, a shrink too', () => {
    expect(boundsHolding(bounds, { x: [-0.1, 0.5], y: [-0.05, 1.2], z: [-0.3, 0.1] }, true)).toEqual({ length: 0.6, width: 0.4, top: 1.2, bottom: -0.05, centerX: 0.2, centerZ: -0.1 })
    expect(boundsHolding({ length: 1, width: 1, top: 1, bottom: 0 }, { x: [-0.5, 0.5], y: [0, 1], z: [-0.5, 0.5] }, true)).toBeNull()
  })

  it('makes bounds where there were none, and leaves bounds that follow params alone', () => {
    expect(boundsHolding(undefined, { x: [-1, 1], y: [0, 0.5], z: [-0.25, 0.25] })).toEqual({ length: 2, width: 0.5, top: 0.5 })
    expect(boundsHolding({ ...bounds, params: [{ field: 'length', param: 'length' }] }, { x: [-5, 5], y: [0, 5], z: [-5, 5] })).toBeNull()
  })
})
