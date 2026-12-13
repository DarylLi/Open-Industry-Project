// Make a project folder's PLC program from .st files, headless:
//
//   npm run set-program -- <project-folder> <file.st...>
//
// The program becomes the files' text joined in the order given (core/project/projectFolder.ts joinProgramFiles, as
// the app joins a folder's files). It is checked as check-st checks it, and nothing is written when it has an error.
// Then it is written the way the app saves it (scripts/lib/projectProgramEdit.mjs): one file per POU under plc/,
// named for the POU, and project.json's `program` list in the same order. A file the old list named that the new one
// does not is removed. A given file under plc/ that the app named otherwise is left where it is, and named in the
// output, since it is now outside the program. Writing `program` in project.json by hand is the other way, and this
// one checks the program and splits it as the app does.
//
// Exit 0 = written, 1 = the program has errors or the project does not load, 2 = usage/IO error.

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { openProgramProject } from './lib/projectProgramEdit.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = splitEqualsArgs()
const usage = (why) => {
  if (why) console.error(`✗ ${why}`)
  console.error('usage: npm run set-program -- <project-folder> <file.st...>')
  process.exit(2)
}
for (const a of argv) if (a.startsWith('--')) usage(`unknown option ${a}`)
const [folder, ...files] = argv
if (!folder || files.length === 0) usage()

// a file is named from the working directory, else from the project's plc/ folder (`Main.st`)
const pathOf = (f) => {
  for (const p of [resolve(f), resolve(folder, 'plc', f), resolve(folder, f)]) {
    try {
      readFileSync(p)
      return p
    } catch {
      // not there: the next place
    }
  }
  return usage(`no such file: ${f}`)
}
const paths = files.map(pathOf)
const texts = paths.map((p) => readFileSync(p, 'utf8').replace(/^﻿/, ''))

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)

let exit = 0
try {
  const { compile, diagnostics } = await vite.ssrLoadModule('/src/plc/index.ts')
  const { StError } = await vite.ssrLoadModule('/src/plc/types.ts')
  const { isKnownDialect } = await vite.ssrLoadModule('/src/core/dialect.ts')
  const { joinProgramFiles, programFileOffset } = await vite.ssrLoadModule('/src/core/project/projectFolder.ts')
  const source = joinProgramFiles(texts)

  // the same two passes as check-st: the recovering checker, then the compile Play runs
  const errors = []
  const at = (offset, message) => {
    const place = programFileOffset(texts, offset)
    const before = texts[place.file].slice(0, place.offset)
    const line = before.split('\n').length
    errors.push(`${paths[place.file]}:${line}:${place.offset - before.lastIndexOf('\n')}: ${message}`)
  }
  const found = diagnostics(source)
  for (const d of found) if (d.severity !== 'warning') at(d.pos.offset, d.message)
  if (errors.length === 0) {
    try {
      compile(source)
    } catch (e) {
      if (e instanceof StError) at(e.pos.offset, e.message)
      else throw e
    }
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(e)
    throw Object.assign(new Error(`${errors.length} error(s): nothing written`), { exit: 1 })
  }

  const proj = await openProgramProject(vite, folder)
  const p = proj.project
  if (!isKnownDialect(p.stDialect)) throw Object.assign(new Error(`project.json marks the program as a dialect this version does not run ("${p.stDialect}")`), { exit: 1 })
  const written = proj.write({ ...p, stProgram: source })
  const manifest = JSON.parse(readFileSync(resolve(folder, 'project.json'), 'utf8'))
  const listed = (manifest.program ?? []).map((f) => resolve(folder, f).toLowerCase())
  console.log(`✓ the program is ${files.length} file(s), checked; project.json lists ${(manifest.program ?? []).join(', ') || 'no program file'}`)
  for (const w of written) console.log(`  wrote ${w}`)
  if (written.length === 0) console.log('  nothing changed: the project already holds this program')
  const plc = resolve(folder, 'plc').toLowerCase()
  for (const path of paths) {
    const low = path.toLowerCase()
    if (low.startsWith(plc) && !listed.includes(low)) console.log(`  note: ${relative(folder, path)} is not in the program now (the app names each file for its POU); delete it if it is a leftover`)
  }
  console.log(`\nnext: npm run check-wiring -- ${folder}   then   npm run test-project -- ${folder}`)
} catch (e) {
  console.error(`✗ ${e.message}`)
  exit = e.exit ?? 2
} finally {
  await vite.close()
}
process.exit(exit)
