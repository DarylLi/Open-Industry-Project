import { describe, expect, it } from 'vitest'
import { jsonEndsEarly, jsonEndsEarlyMessage } from './jsonArgs'
import { parseParamArgs } from './parts/partParamArgs'

describe('JSON a shell cut at a line break', () => {
  it('tells the first line of a JSON value from a complete one and from a malformed one', () => {
    // what cmd.exe hands on of `--links '[\n  {"name": "a",\n ...]'`
    expect(jsonEndsEarly('[')).toBe(true)
    expect(jsonEndsEarly('[{"name":"COL_Body_64",')).toBe(true)
    expect(jsonEndsEarly('{"position":[0,0.2')).toBe(true)
    expect(jsonEndsEarly('"an unclosed string')).toBe(true)
    expect(jsonEndsEarly('[{"name":"a\\"]"')).toBe(true) // an escaped quote leaves the string open
    expect(jsonEndsEarly('[{"name":"a"}]')).toBe(false)
    expect(jsonEndsEarly('[{"name":"a"}')).toBe(true)
    expect(jsonEndsEarly('[{"name":"a"]]')).toBe(false) // a bracket that matches nothing is another mistake
    expect(jsonEndsEarly('[1] [')).toBe(false) // closed, then something else
    expect(jsonEndsEarly('name=a')).toBe(false)
    expect(jsonEndsEarly('')).toBe(false)
  })

  it('says to pass the JSON from a file, and shows what arrived', () => {
    const m = jsonEndsEarlyMessage('--links', '[', '--links @<file>')
    expect(m).toContain('--links ends before its JSON does')
    expect(m).toContain('"["')
    expect(m).toContain('--links @<file>')
    expect(jsonEndsEarlyMessage('--sub-pose a', '{')).not.toContain('in a file')
  })

  it('reaches --params in both of its forms', () => {
    expect(() => parseParamArgs('{"width": 0.8,')).toThrow(/ends before its JSON does.*--params-file <file>/)
    expect(() => parseParamArgs('speed=1,waypoints=[[0,0,0],')).toThrow(/the value of waypoints ends before its JSON does/)
    expect(() => parseParamArgs('x=[1', '--defaults-file <file>')).toThrow(/--defaults-file <file>/)
    expect(() => parseParamArgs('{"width": 0.8,', null)).toThrow(/on one line$/)
    // complete text reads as before
    expect(parseParamArgs('{"width":0.8}')).toEqual({ width: 0.8 })
    expect(parseParamArgs('speed=1,waypoints=[[0,0,0]]')).toEqual({ speed: 1, waypoints: [[0, 0, 0]] })
    expect(() => parseParamArgs('{"width": 0.8}}')).toThrow(/is not JSON/)
  })
})
