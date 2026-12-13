import { describe, expect, it } from 'vitest'
import { completeSegment, suggestWatchNames, typedSegment, watchNameIndex } from './watchSuggest'

const index = watchNameIndex(['LineStart', 'LineStop', 'Count', 'Bins[1]', 'Bins[2]', 'Sorter.Motor', 'Sorter.Run'], ['count', 'Bins', 'MotorSpeed', 'Overrun'])
const none = new Set<string>()

describe('the Watch add box suggestions', () => {
  it('keeps each name once, whatever its case, in the order first given', () => {
    expect(index.names).toEqual(['LineStart', 'LineStop', 'Count', 'Bins[1]', 'Bins[2]', 'Sorter.Motor', 'Sorter.Run', 'Bins', 'MotorSpeed', 'Overrun'])
  })

  it('completes the name after the last separator only', () => {
    expect(typedSegment('Count, Go li')).toEqual({ head: 'Count, Go ', query: 'li' })
    expect(typedSegment('Lin')).toEqual({ head: '', query: 'Lin' })
    expect(typedSegment('Count, ')).toEqual({ head: 'Count, ', query: '' })
    expect(completeSegment('Count, li', 'LineStop')).toBe('Count, LineStop')
  })

  it('ranks a member whose last segment fits before a name that only contains the text', () => {
    expect(suggestWatchNames(index, 'run', none, 10).shown).toEqual(['Sorter.Run', 'Overrun'])
  })

  it('lists the top-level names when nothing is typed, and leaves out what is watched', () => {
    const r = suggestWatchNames(index, '', new Set(['COUNT']), 10)
    expect(r.shown).toEqual(['LineStart', 'LineStop', 'Bins', 'MotorSpeed', 'Overrun'])
  })

  it('shows at most the limit and counts the rest', () => {
    expect(suggestWatchNames(index, 'i', none, 2)).toEqual({ shown: ['Bins', 'Bins[1]'], more: 3 })
  })

  it('finds a name past the first thousands of a large table', () => {
    const big = watchNameIndex(Array.from({ length: 50000 }, (_, i) => `V${i}`), ['Wanted'])
    expect(suggestWatchNames(big, 'want', none, 5).shown).toEqual(['Wanted'])
  })
})
