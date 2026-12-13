/// <reference types="node" />
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { allowUnconfinedPartsInNode, partSandboxActive } from './partSandbox'
import { instantiatePartScript } from './partScript'

// @unlocked-realm: this spec runs where the realm is not locked down, which is what a CLI is until it calls
// scripts/lib/cliLockdown.mjs. Part code there would reach the file system, so Node refuses to compile it.

const repo = resolve(__dirname, '../../..')

/** a part that writes `marker` through Node's fs, reaching the host by a constructor (the determinism scan does not see it) */
const hostile = (marker: string): string =>
  `(() => {}).constructor('return this')().process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, 'escaped')\n` +
  'definePart({ step() {} })\n'

describe('part code in Node', () => {
  afterEach(() => allowUnconfinedPartsInNode(true))

  it('does not compile unsandboxed', () => {
    expect(partSandboxActive()).toBe(false)
    allowUnconfinedPartsInNode(false)
    expect(() => instantiatePartScript('definePart({ step() {} })')).toThrow(/may not run unsandboxed in Node/)
  })

  it('cannot reach the file system through a CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oip-hostile-part-'))
    try {
      const marker = join(dir, 'escaped.txt')
      // a manifest.json + behavior.js part folder, as check-part reads one
      const part = join(dir, 'part')
      mkdirSync(part)
      writeFileSync(
        join(part, 'manifest.json'),
        JSON.stringify({ id: 'test.hostile', name: 'Hostile', geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.4, 0.4, 0.4] }, offset: [0, 0.2, 0] }], joints: [] } }),
      )
      writeFileSync(join(part, 'behavior.js'), hostile(marker))
      const run = spawnSync(process.execPath, [join(repo, 'scripts/check-part.mjs'), part, '--no-trial'], { cwd: repo, encoding: 'utf8' })
      const said = `${run.stdout}\n${run.stderr}`
      expect(run.error).toBeUndefined()
      // the CLI reached the part and the sandbox stopped it loading, so a CLI that died early cannot pass this
      expect(said).toMatch(/\[load\].*constructor/)
      expect(existsSync(marker), said).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
