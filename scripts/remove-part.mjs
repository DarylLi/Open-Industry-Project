// Headless REMOVE of parts placed in a project: take them out of its scene.
//
//   npm run remove-part -- <project-folder> <partId...>
//
// A part soft-parented under a removed one goes with it, as Delete in the editor and the agent door's delete_parts
// do. It prints what went, and names every part left behind that still refers to a removed id in a param (a spawner
// held with a removed conveyor), since that reference now points at nothing.
//
// Why this exists: add-part and edit-part place and change parts, and without this the only way to take one out is a
// hand edit of scene.json.
//
// Exit 0 = written, 1 = the project does not load, 2 = usage, IO, or an unknown part id (the ids are listed).

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { openProjectForEdit } from './lib/projectLibrary.mjs'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = splitEqualsArgs()
const usage = (why) => {
  if (why) console.error(`✗ ${why}`)
  console.error('usage: npm run remove-part -- <project-folder> <partId...>')
  process.exit(2)
}
const unknown = argv.find((a) => a.startsWith('--'))
if (unknown) usage(`unknown option ${unknown}`)
const [folder, ...ids] = argv
if (!folder || ids.length === 0) usage()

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
  let lib
  try {
    lib = await openProjectForEdit(vite, folder)
  } catch (e) {
    console.error(`✗ ${e.message}`)
    exit = e.exit ?? 2
    throw e
  }
  const { scene } = lib
  const missing = ids.filter((id) => !scene.parts.some((p) => p.id === id))
  if (missing.length) {
    console.error(`✗ no part ${missing.map((id) => `"${id}"`).join(', ')} in ${lib.scenePath}. Its parts:`)
    for (const p of scene.parts) console.error(`    ${p.id.padEnd(24)} ${p.packageId ?? p.type}${p.name ? `  "${p.name}"` : ''}`)
    exit = 2
    throw new Error('unknown id')
  }
  const { subtreeIds } = await vite.ssrLoadModule('/src/core/scene/hierarchy.ts')
  const gone = new Set(subtreeIds(scene.parts, ids))
  const removed = scene.parts.filter((p) => gone.has(p.id))
  scene.parts = scene.parts.filter((p) => !gone.has(p.id))
  lib.save()
  await lib.writeGuide()
  for (const p of removed) console.log(`- ${p.id} (${p.packageId ?? p.type})${ids.includes(p.id) ? '' : `  (under ${p.parent})`}`)
  // a param that holds a removed id (a partRef: a spawner's conveyor, a device's host) now names nothing
  for (const p of scene.parts) {
    for (const [key, value] of Object.entries(p.params ?? {})) {
      if (typeof value === 'string' && gone.has(value)) console.error(`⚠ ${p.id}: param ${key} still names "${value}", which is removed. Clear or change it: npm run edit-part -- ${folder} ${p.id} --params ${key}=`)
    }
  }
  console.log(`
next: npm run check-layout -- ${folder}   then   npm run check-wiring -- ${folder}`)
} catch (e) {
  if (exit === 0) {
    console.error(`✗ ${e.message}`)
    exit = 2
  }
} finally {
  await vite.close()
}
process.exit(exit)
