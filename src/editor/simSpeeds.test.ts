import { describe, expect, it } from 'vitest'
import { SIM_SPEEDS, steppedSpeed } from './simSpeeds'

describe('steppedSpeed', () => {
  it('walks the ladder one rung at a time', () => {
    for (let i = 0; i + 1 < SIM_SPEEDS.length; i++) {
      expect(steppedSpeed(SIM_SPEEDS[i]!, 1)).toBe(SIM_SPEEDS[i + 1])
      expect(steppedSpeed(SIM_SPEEDS[i + 1]!, -1)).toBe(SIM_SPEEDS[i])
    }
  })

  it('stops at the ends instead of wrapping', () => {
    expect(steppedSpeed(SIM_SPEEDS[SIM_SPEEDS.length - 1]!, 1)).toBeNull()
    expect(steppedSpeed(SIM_SPEEDS[0]!, -1)).toBeNull()
  })

  it('steps a speed between rungs to the next rung in that direction', () => {
    expect(steppedSpeed(3, 1)).toBe(4)
    expect(steppedSpeed(3, -1)).toBe(2)
  })
})
