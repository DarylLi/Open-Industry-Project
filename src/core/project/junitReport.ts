// A project test run as JUnit XML, the report most CI systems show on their own (GitHub, GitLab, Jenkins, Azure).
// One test case per project test, named by its file. A failed check is a <failure>, and a test that could not run is
// an <error>: the same split as test-project's exit codes 1 and 3. The checks of each test are its output, so a CI's
// page shows them all, passed ones too.

/** One test's record, as test-project's --json gives it. */
export interface JunitTestRecord {
  name: string
  title?: string
  ok: boolean
  project?: string
  duration?: number
  error?: string
  checks?: readonly { ok: boolean; detail: string; warning?: string }[]
  timing?: { setupMs: number; simMs: number; checkMs: number }
}

const escapeXml = (s: string): string =>
  // characters XML 1.0 cannot hold at all are dropped; the five it reserves are escaped
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)

const seconds = (t: JunitTestRecord['timing']): string => (t ? ((t.setupMs + t.simMs + t.checkMs) / 1000).toFixed(3) : '0')

/** The XML for the tests of one project folder, `suite` its name. */
export function junitReport(suite: string, records: readonly JunitTestRecord[]): string {
  const failures = records.filter((r) => r.error === undefined && !r.ok).length
  const errors = records.filter((r) => r.error !== undefined).length
  const total = records.reduce((sum, r) => sum + Number(seconds(r.timing)), 0)
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${escapeXml(suite)}" tests="${records.length}" failures="${failures}" errors="${errors}" time="${total.toFixed(3)}">`,
    `  <testsuite name="${escapeXml(suite)}" tests="${records.length}" failures="${failures}" errors="${errors}" time="${total.toFixed(3)}">`,
  ]
  for (const r of records) {
    const label = r.title && r.title !== r.name ? `${r.name} - ${r.title}` : r.name
    lines.push(`    <testcase name="${escapeXml(label)}" classname="${escapeXml(r.project ?? suite)}" time="${seconds(r.timing)}">`)
    if (r.error !== undefined) {
      lines.push(`      <error message="${escapeXml(r.error)}"/>`)
    } else {
      const checks = r.checks ?? []
      const failed = checks.filter((c) => !c.ok)
      if (failed.length > 0) {
        lines.push(`      <failure message="${escapeXml(`${failed.length} of ${checks.length} checks failed: ${failed[0]!.detail}`)}">${escapeXml(failed.map((c) => c.detail).join('\n'))}</failure>`)
      }
      const out = checks.map((c) => `${c.ok ? 'ok' : 'FAILED'}  ${c.detail}${c.warning ? `\n    ! ${c.warning}` : ''}`)
      if (out.length > 0) lines.push(`      <system-out>${escapeXml(out.join('\n'))}</system-out>`)
    }
    lines.push('    </testcase>')
  }
  lines.push('  </testsuite>', '</testsuites>', '')
  return lines.join('\n')
}
