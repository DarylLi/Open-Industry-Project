// Build the standalone project-test runner (packages/test-project): packages/test-project/main.mjs and everything it
// imports in one file for Node, dist/oip-test-project.mjs, with the license texts of the third-party code in it.
//
//   npm run build-test-project [-- --out <folder>]
//
// The built-in parts and Jolt's wasm are inside the file, so a run needs no other file of this repository.

import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { bundledLicenses } from './lib/bundled-licenses.mjs'
import { cliArgs } from './lib/cliArgs.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const args = cliArgs({ valued: ['--out'] }, 'usage: npm run build-test-project [-- --out <folder>]')
const at = args.indexOf('--out')
const outDir = resolve(at >= 0 ? args[at + 1] : join(repo, 'packages', 'test-project', 'dist'))
const FILE = 'oip-test-project.mjs'

await build({
  configFile: false,
  root: repo,
  publicDir: false,
  logLevel: 'warn',
  plugins: [bundledLicenses({ emit: true })],
  build: {
    ssr: 'packages/test-project/main.mjs',
    outDir,
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    rollupOptions: { output: { format: 'es', entryFileNames: FILE, codeSplitting: false, banner: '#!/usr/bin/env node' } },
  },
  // everything goes in the one file; only Node's own modules stay outside it
  ssr: { noExternal: true },
})

// the version is the app's: a project the app of that version opens is one this runs
const version = JSON.parse(readFileSync(join(repo, 'apps', 'desktop', 'package.json'), 'utf8')).version
const out = join(outDir, FILE)
writeFileSync(out, readFileSync(out, 'utf8').replace('#!/usr/bin/env node', `#!/usr/bin/env node\n// oip-test-project ${version}`))
chmodSync(out, 0o755)
console.log(`built ${out}`)
