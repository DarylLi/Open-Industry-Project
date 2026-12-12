import { describe, expect, it } from 'vitest'
import { junitReport } from './junitReport'

const timing = { setupMs: 100, simMs: 400, checkMs: 0 }

describe('junitReport', () => {
  it('counts a failed check as a failure and a test that could not run as an error', () => {
    const xml = junitReport('Line', [
      { name: 'a.test.json', ok: true, checks: [{ ok: true, detail: 'Run = true at t=1s' }], timing },
      { name: 'b.test.json', title: 'Stops on a jam', ok: false, checks: [{ ok: true, detail: 'one' }, { ok: false, detail: 'Run = false at t=2s (was true)' }], timing },
      { name: 'c.test.json', ok: false, error: 'no part has the tag Eye' },
    ])
    expect(xml).toContain('<testsuite name="Line" tests="3" failures="1" errors="1" time="1.000">')
    expect(xml).toContain('<testcase name="b.test.json - Stops on a jam" classname="Line" time="0.500">')
    expect(xml).toContain('<failure message="1 of 2 checks failed: Run = false at t=2s (was true)">')
    expect(xml).toContain('<error message="no part has the tag Eye"/>')
    expect(xml).toContain('<system-out>ok  Run = true at t=1s</system-out>')
  })

  it('escapes what XML reserves and drops what it cannot hold', () => {
    const xml = junitReport('A & "B"', [{ name: '<x>', ok: false, checks: [{ ok: false, detail: "Count ≥ 3 & it's\u0001 done" }] }])
    expect(xml).toContain('name="A &amp; &quot;B&quot;"')
    expect(xml).toContain('name="&lt;x&gt;"')
    expect(xml).toContain('Count ≥ 3 &amp; it&apos;s done')
    expect(xml).not.toContain('\u0001')
  })
})
