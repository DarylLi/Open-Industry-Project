// Teach a robot by position, headless: the joint row that puts a placed robot's grip point at a point in the scene,
// or where a row puts it. The same solver as the MCP tools solve_robot_pose and get_robot_pose
// (core/robot/robotPoseSolve.ts). It writes nothing: put the row into the robot's `waypoints` with edit-part.
//
//   npm run solve-robot-pose -- <project-folder> <robotId> --at x,y,z [--free] [--yaw <deg>] [--from <n> | --start a,b,...] [--waypoint <n>] [--json]
//   npm run solve-robot-pose -- <project-folder> <robotId> [--row a,b,... | --from <n>] [--json]
//
//   --at x,y,z      where the grip point goes, world metres, y up. Without it, the command says where the tool is
//                   for --row, for waypoint --from, or else for every waypoint.
//   --free          leave the tool's direction free (default: pointing straight down, as for a pick from above)
//   --yaw <deg>     which way the tool faces: its X axis heading, degrees counter-clockwise from world +X seen from
//                   above (90 = -Z)
//   --from <n>      start from waypoint n: of the configurations that pass through the least, the one nearest it
//                   (elbow up stays elbow up, the wrist keeps its side). The moves into and out of waypoint n are
//                   judged too, unless --waypoint names another
//   --start a,...   start from this row instead (degrees, millimetres for a sliding joint). Teach an elbow-up pose
//                   with it before any waypoint is elbow up.
//   --waypoint <n>  the waypoint the row is for: the moves the jobs make into and out of it are judged, with the load
//                   under the tool where a job carries one (default --from; neither = the pose alone)
//   --row a,...     with no --at: where this row puts the tool
//
// Exit 0 = reached clear of every other part (or a pose read), 1 = not reached, or reached only through another part
// (the closest pose is printed), or the project does not load, 2 = usage, IO, an unknown part id, or a question the robot cannot answer.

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
  console.error('usage: npm run solve-robot-pose -- <project-folder> <robotId> --at x,y,z [--free] [--yaw <deg>] [--from <n> | --start a,b,...] [--waypoint <n>] [--json]')
  console.error('       npm run solve-robot-pose -- <project-folder> <robotId> [--row a,b,... | --from <n>] [--json]')
  process.exit(2)
}
const numbers = (flag, v, n) => {
  const xs = v.split(',').map((x) => (x.trim() === '' ? NaN : Number(x)))
  if (xs.some((x) => !Number.isFinite(x)) || (n !== undefined && xs.length !== n)) usage(`${flag} wants ${n === 3 ? 'x,y,z in metres' : 'numbers separated by commas'}, not "${v}"`)
  return xs
}
const positional = []
const o = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--free') o.free = true
  else if (a === '--json') o.json = true
  else if (['--at', '--yaw', '--from', '--start', '--row', '--waypoint'].includes(a)) {
    const v = argv[++i]
    if (v === undefined) usage(`${a} wants a value`)
    if (a === '--at') o.at = numbers(a, v, 3)
    else if (a === '--start') o.start = numbers(a, v)
    else if (a === '--row') o.row = numbers(a, v)
    else {
      const [d] = numbers(a, v, 1)
      if (a !== '--yaw' && !(Number.isInteger(d) && d >= 0)) usage(`${a} wants a waypoint index (0, 1, ...), not "${v}"`)
      o[a === '--yaw' ? 'yaw' : a === '--from' ? 'from' : 'waypoint'] = d
    }
  } else if (a.startsWith('--')) usage(`unknown option ${a}`)
  else positional.push(a)
}
const [folder, robotId, ...extra] = positional
if (!folder || !robotId) usage()
if (extra.length) usage(`one robot at a time (got ${[robotId, ...extra].join(', ')})`)
if (o.from !== undefined && o.start) usage('--from and --start both name the start: give one')
if (o.at) {
  if (o.row) usage('--row reads a pose; with --at, keep a configuration with --start')
} else if (o.free || o.yaw !== undefined || o.start || o.waypoint !== undefined) usage('--free, --yaw, --start and --waypoint shape a solve: give --at too')
else if (o.row && o.from !== undefined) usage('--row and --from both name the pose to read: give one')

const vite = await createServer({
  configFile: false,
  root: repo,
  logLevel: 'error',
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
})
await lockDownForParts(vite)

const fmtRow = (row) => `[${row.join(', ')}]`
const fmtVec = (v) => v.map((x) => x.toFixed(3)).join(', ')

let exit = 0
try {
  let lib
  try {
    lib = await openProjectForEdit(vite, folder, { log: () => {} })
  } catch (e) {
    console.error(`✗ ${e.message}`)
    exit = e.exit ?? 2
    throw e
  }
  const part = lib.scene.parts.find((p) => p.id === robotId)
  if (!part) {
    const robots = lib.scene.parts.filter((p) => p.type === 'part')
    console.error(`✗ no part "${robotId}" in ${lib.scenePath}. Its parts:`)
    for (const p of robots) console.error(`    ${p.id.padEnd(24)} ${p.packageId}${p.name ? `  "${p.name}"` : ''}`)
    exit = 2
    throw new Error('unknown id')
  }
  const { getPackage } = await vite.ssrLoadModule('/src/core/parts/partRegistry.ts')
  const solve = await vite.ssrLoadModule('/src/core/robot/robotPoseSolve.ts')
  const { rowClashJudge, rowPassesThrough } = await vite.ssrLoadModule('/src/core/robot/robotClearance.ts')
  const { robotLoadOf } = await vite.ssrLoadModule('/src/core/checkLayout.ts')
  // the solids of other parts the arm stands in at a row: the run moves it through them without stopping
  const through = (row) => rowPassesThrough(part, row, lib.scene.parts)
  const throughLine = (list) => `  ! the arm stands in other parts' solids: ${list.join('; ')}. The run moves it through them without stopping: teach another pose, or move the robot`
  const answer = (f) => {
    try {
      return f()
    } catch (e) {
      if (!(e instanceof solve.RobotPoseError)) throw e
      console.error(`✗ ${robotId}: ${e.message}`)
      exit = 2
      throw e
    }
  }
  const robot = answer(() => solve.placedRobotOf(robotId, part.type === 'part' ? getPackage(part.packageId) : undefined, part))
  const columns = solve.robotRowColumns(robot)
  const toolLine = (t) =>
    `grip at ${fmtVec(t.grip)}${t.tiltFromDownDeg !== undefined ? `, tool ${t.tiltFromDownDeg}° from straight down` : ''}${t.yawDeg !== undefined ? `, facing yaw ${t.yawDeg}°` : ''}`

  if (o.at) {
    const judge = rowClashJudge(part, lib.scene.parts, o.waypoint ?? o.from, robotLoadOf(lib.scene.parts, part.id))
    const solved = answer(() => solve.solveRobotPoseFor(robot, { target: o.at, down: !o.free, from: o.from, start: o.start, yawDeg: o.yaw, judge }))
    const r = solved
    if (o.json) console.log(JSON.stringify(r, null, 2))
    else {
      const start = o.start ? `the row ${fmtRow(o.start)}` : o.from !== undefined ? `waypoint ${o.from}` : 'the idle pose'
      console.log(`${r.reached && r.clear !== false ? '✓' : '✗'} ${robotId}: ${fmtRow(r.row)}   (${columns.join(', ')})`)
      console.log(`  ${toolLine(r)}; misses ${fmtVec(o.at)} by ${r.missMm} mm`)
      if (r.reached && r.configuration === 'kept') console.log(`  arm configuration: kept from ${start}`)
      else if (r.reached && r.changedFor === 'reach') console.log(`  arm configuration: changed from ${start}'s, which cannot reach the point`)
      else if (r.reached) console.log(`  arm configuration: changed from ${start}'s, which passes through ${r.avoided.join('; ')}`)
      else console.log(`  not reachable in any arm configuration: this is the closest pose. Check the point is within reach, or try --free or another --yaw.`)
      if (r.reached && r.clear === false) console.log(`  ✗ every arm configuration that reaches the point passes through other parts. The least: ${r.passesThrough.join('; ')}. The run moves it through them without stopping: do not teach this row. Move the robot, or the point`)
    }
    if (!r.reached || r.clear === false) exit = 1
  } else {
    const waypoints = Array.isArray(robot.params.waypoints) ? robot.params.waypoints : []
    const names = typeof robot.params.waypointNames === 'string' ? robot.params.waypointNames.split('\n') : []
    const asked =
      o.row ? [{ label: 'row', row: o.row }]
      : o.from !== undefined ? [{ label: `waypoint ${o.from}${names[o.from] ? ` ${names[o.from].trim()}` : ''}`, row: answer(() => solve.robotStartRow(robot, o.from)) }]
      : waypoints.length ? waypoints.map((row, i) => ({ label: `waypoint ${i}${names[i] ? ` ${names[i].trim()}` : ''}`, row }))
      : [{ label: 'idle pose', row: solve.robotStartRow(robot, undefined) }]
    const poses = asked.map((a) => {
      const clash = through(a.row)
      return { ...a, ...answer(() => solve.robotToolAt(robot, a.row)), ...(clash.length ? { passesThrough: clash } : {}) }
    })
    if (o.json) console.log(JSON.stringify({ columns, poses }, null, 2))
    else {
      console.log(`${robotId}: columns ${columns.join(', ')}`)
      for (const p of poses) {
        console.log(`  ${p.label.padEnd(20)} ${fmtRow(p.row)}  ${toolLine(p)}`)
        if (p.passesThrough) console.log(`  ${throughLine(p.passesThrough)}`)
      }
    }
  }
} catch (e) {
  if (exit === 0) {
    console.error(`✗ ${e?.stack ?? e}`)
    exit = 2
  }
} finally {
  await vite.close()
}
process.exit(exit)
