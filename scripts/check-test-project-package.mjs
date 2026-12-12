// The standalone project-test runner (packages/test-project) runs a test as `npm run test-project` does. It is built
// into a folder of its own, copied away from the repository, and run from there with Node alone:
//   - every example project's tests give the records `npm run test-project` gives (what is timed left out)
//   - a controller module given with --module runs in place of the project's program, and one that does not
//     conform is refused with exit 3
//   - --junit writes the results as JUnit XML
// Exit 1 when any of it does not hold.
//
//   node scripts/check-test-project-package.mjs

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'oip-test-project-'))
let failures = 0
const check = (name, ok, info = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}
const node = (args, cwd = repo) => {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
// a record with what is timed taken out: the rest is the same run wherever it ran
const untimed = (out) => {
  const r = JSON.parse(out)
  return JSON.stringify({ ...r, tests: r.tests.map(({ timing: _timing, ...t }) => t) })
}

try {
  const built = node(['scripts/build-test-project.mjs', '--out', join(work, 'built')])
  check('it builds', built.code === 0, built.err.trim().split('\n').at(-1))
  // away from the repository: a file the bundle still needs from it would be missing here
  const alone = join(work, 'alone')
  cpSync(join(work, 'built'), alone, { recursive: true })
  const runner = join(alone, 'oip-test-project.mjs')
  check('...into one file, with the license texts of what is in it', existsSync(runner) && /jolt-physics/.test(readFileSync(join(alone, 'THIRD_PARTY_LICENSES.txt'), 'utf8')))

  const examples = join(repo, 'examples', 'projects')
  for (const name of readdirSync(examples)) {
    const folder = join(examples, name)
    if (!existsSync(join(folder, 'tests')) || !readdirSync(join(folder, 'tests')).some((f) => f.endsWith('.test.json'))) continue
    const ours = node(['scripts/test-project.mjs', folder, '--json'])
    const theirs = node([runner, folder, '--json'], alone)
    check(`${name}: the same records as npm run test-project`, ours.code === theirs.code && untimed(ours.out) === untimed(theirs.out), `exit ${ours.code} / ${theirs.code}`)
  }

  // a module, as a compiler's CI hands one over: the fixture's (src/plc/moduleFixture.ts) counts its scans
  const vite = await createServer({ configFile: false, root: repo, logLevel: 'error', appType: 'custom', optimizeDeps: { noDiscovery: true } })
  try {
    const { fixtureModule, fixtureManifest } = await vite.ssrLoadModule('/src/plc/moduleFixture.ts')
    const wasm = fixtureModule()
    writeFileSync(join(work, 'line.wasm'), wasm)
    writeFileSync(join(work, 'line.json'), JSON.stringify(fixtureManifest(createHash('sha256').update(wasm).digest('hex'))))
    writeFileSync(join(work, 'other.json'), JSON.stringify(fixtureManifest(createHash('sha256').update('another').digest('hex'))))
  } finally {
    await vite.close()
  }
  const project = join(work, 'project')
  cpSync(join(examples, 'start-stop-motor'), project, { recursive: true })
  writeFileSync(join(project, 'tests', 'module.test.json'), JSON.stringify({ name: 'The module given runs', duration: 1, checks: [{ eventually: true, tag: 'L1.Count', min: 50 }] }))
  const junit = join(work, 'module.xml')
  const ran = node([runner, project, '--only', 'module.test.json', '--module', join(work, 'line.wasm'), '--junit', junit], alone)
  check('a module given with --module runs in place of the program', ran.code === 0 && /✓ all 1 test/.test(ran.out), ran.out.trim().split('\n').at(-1))
  const without = node([runner, project, '--only', 'module.test.json'], alone)
  check('...which it does not without it', without.code !== 0)
  const refused = node([runner, project, '--module', join(work, 'line.wasm'), '--manifest', join(work, 'other.json')], alone)
  check('a module that does not conform is refused, with exit 3', refused.code === 3 && /--module: /.test(refused.err), refused.err.trim().split('\n').at(-1))
  const xml = existsSync(junit) ? readFileSync(junit, 'utf8') : ''
  check('--junit writes the results', /<testsuite name="Start\/Stop Motor" tests="1" failures="0" errors="0"/.test(xml) && /<testcase name="module.test.json - The module given runs"/.test(xml), xml.split('\n')[2] ?? 'no file')
} finally {
  rmSync(work, { recursive: true, force: true })
}
console.log(failures === 0 ? '\nall passed' : `\n${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
