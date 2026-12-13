// Agent tools for robots: teach a waypoint by position, and read where a pose puts the tool. Waypoints, jobs and the
// tool are ordinary params, so update_part writes them; what an agent cannot do from a param list is turn a point in
// the scene into joint angles, which these do with core's inverse kinematics (core/robot/robotIk.ts).

import { getPackage } from '../../core/parts/partRegistry'
import { placedRobotOf, robotRowColumns, robotStartRow, robotToolAt, RobotPoseError, solveRobotPoseFor, type PlacedRobot } from '../../core/robot/robotPoseSolve'
import type { Vec3 } from '../../core/rig/rigPose'
import { robotKinematics } from '../../core/robot/robotIk'
import { rowClashJudge, rowPassesThrough } from '../../core/robot/robotClearance'
import { robotLoadOf } from '../../core/checkLayout'
import type { SdkPart } from '../../core/types'
import { AgentToolError, assertEditable, findPart, optBool, optNum, str, type AgentTool, type AgentToolContext } from './toolKit'
import { addNewPart } from '../controller/partAuthoring'
import { XacroError, xacroArgChoices } from '../../core/xacro'
import { URDF_TOOL_AXES, type UrdfToolAxis } from '../../core/urdfToolAxis'

/** core's answer, with a question it cannot answer as asked turned into the tool's own error */
function asked<T>(f: () => T): T {
  try {
    return f()
  } catch (e) {
    if (e instanceof RobotPoseError) throw new AgentToolError(e.message)
    throw e
  }
}

function placedRobot({ store }: AgentToolContext, id: string): PlacedRobot {
  const part = findPart(store.getState().scene, id)
  const pkg = part.type === 'part' ? getPackage((part as SdkPart).packageId) : undefined
  return asked(() => placedRobotOf(id, pkg, part as SdkPart))
}

/** what the arm passes through at `row`, as the answer's `passesThrough` (left out when clear) */
function clearance({ store }: AgentToolContext, id: string, row: readonly number[]): { passesThrough?: string[] } {
  const scene = store.getState().scene
  const through = rowPassesThrough(findPart(scene, id), row, scene.parts)
  return through.length > 0 ? { passesThrough: through } : {}
}

const vec = (args: Record<string, unknown>, key: string): Vec3 => {
  const v = args[key]
  if (!Array.isArray(v) || v.length !== 3 || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new AgentToolError(`${key} must be [x, y, z] in metres`)
  return [v[0], v[1], v[2]]
}

export const solveRobotPose: AgentTool = {
  name: 'solve_robot_pose',
  description:
    "The joint row that puts a robot's grip point (where its tool takes a load: the vacuum cups' rim, the clamp pads, a hand's TCP) at a point in the scene, " +
    'by inverse kinematics. Use it to teach waypoints by position: put the row into the robot\'s `waypoints` (and a name into `waypointNames`) with update_part, ' +
    'then build `jobs` from them. By default the tool points straight down, as for a pick from above; `down: false` leaves its direction free. ' +
    '`yawDeg` also sets which way the tool faces, as `yawDeg` in the answer reads it: the heading of its X axis (the plate\'s length, the clamp\'s closing direction), degrees counter-clockwise seen from above from world +X (90 = -Z). ' +
    'A palletizer that lays a case turned a quarter from how it picked it sets the place yaw 90 from the pick\'s. A plate or clamp turned 180 is the same tool: if a joint runs short, try the yaw 180 off. Without it the tool faces however the nearest pose has it. ' +
    'It answers only a configuration that passes through nothing: its pose, and the moves the jobs make into and out of `waypoint` (default `from`), with the load under the tool where a job carries one, clear of every other part\'s solids. ' +
    'Of the clear ones it keeps the start\'s (`from`, a waypoint index, else the idle pose): elbow up stays elbow up and the wrist keeps its side, unless that one cannot reach the point (`changedFor: reach`) or passes through something (`changedFor: clearance`, `avoided` saying what). ' +
    'When no configuration that reaches the point is clear, `clear` is false, `passesThrough` says what the least bad one hits, and the row is not one to teach: move the robot, or the point. ' +
    'Answers `reached` (within 2 mm and 1°), `clear`, the miss and `configuration`: kept or changed. Nothing is changed.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'the robot part id' },
      target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'where the grip point goes, world [x, y, z] in metres (y is up)' },
      down: { type: 'boolean', description: 'point the tool straight down (default true)' },
      from: { type: 'number', description: 'the waypoint row to start from (default the idle pose)' },
      yawDeg: { type: 'number', description: 'which way the tool faces: its X axis heading, degrees counter-clockwise from world +X seen from above (default free)' },
      waypoint: { type: 'number', description: 'the waypoint index the row is for, so the moves into and out of it are judged (default `from`; neither = the pose alone)' },
    },
    required: ['id', 'target'],
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const r = placedRobot(ctx, str(args, 'id'))
    const yawDeg = optNum(args, 'yawDeg')
    const from = optNum(args, 'from')
    const scene = ctx.store.getState().scene
    const robot = findPart(scene, str(args, 'id'))
    const judge = rowClashJudge(robot, scene.parts, optNum(args, 'waypoint') ?? from, robotLoadOf(scene.parts, robot.id))
    const result = asked(() => solveRobotPoseFor(r, { target: vec(args, 'target'), down: optBool(args, 'down'), from, yawDeg, judge }))
    if (!result.reached) return { ...result, note: 'not reachable in any arm configuration: this is the closest pose. Check the point is within reach, or try down: false or another yaw.' }
    if (result.clear === false) return { ...result, note: 'every arm configuration that reaches the point passes through another part (passesThrough): do not teach this row. Move the robot, or the point, and ask again.' }
    return result
  },
}

export const getRobotPose: AgentTool = {
  name: 'get_robot_pose',
  description:
    "Where a robot's grip point is in the scene for a joint row, and which way its tool points (`approach`, a world direction; `tiltFromDownDeg` 0 = straight down). " +
    'Give `row` (degrees, millimetres for a sliding joint, in the waypoint columns), or `waypoint` (an index into its waypoints); neither = its idle pose. ' +
    '`passesThrough` lists the solids of other parts the arm stands in at that pose. Nothing is changed.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'the robot part id' },
      row: { type: 'array', items: { type: 'number' }, description: 'joint values in the waypoint columns' },
      waypoint: { type: 'number', description: 'a waypoint index' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const r = placedRobot(ctx, str(args, 'id'))
    const given = args.row
    if (given !== undefined && (!Array.isArray(given) || !given.every((x) => typeof x === 'number' && Number.isFinite(x)))) throw new AgentToolError('row must be numbers')
    const row = Array.isArray(given) ? (given as number[]) : asked(() => robotStartRow(r, optNum(args, 'waypoint')))
    return { row, columns: robotRowColumns(r), ...asked(() => robotToolAt(r, row)), ...clearance(ctx, str(args, 'id'), row) }
  },
}

export const importRobot: AgentTool = {
  name: 'import_robot',
  description:
    'Make a new robot part from a URDF or xacro file on this computer, as Import part > A robot (unzipped folder)... does: a rig link per URDF link, a joint per moving joint, ' +
    'its meshes (STL, COLLADA, OBJ) in one model, its <collision> as hidden colliders, and the robot controller (waypoints, jobs, PLC tags). ' +
    "The meshes are the files it names (a xacro's includes and YAML too), read from its ROS package and those it finds with $(find). " +
    'A xacro file is expanded first, with `args` set (its <xacro:arg> values; defaults otherwise). When an argument names a model the package lacks ' +
    "(a UR description's ur_type), the call is refused with the values it can take: call again with args set to one. " +
    "The answer's `switches` are the on/off arguments that add or remove links (an arm's own hand), with the value used: set one with args { \"hand\": \"true\" }. " +
    'An arm with no hand of its own carries the app\'s tools (`tool`: vacuum plate or clamp gripper). ' +
    'Answers the new part id (place it with add_part), and what was not imported as written. One part in the library; nothing placed.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'absolute path of the .urdf or .xacro file' },
      args: { type: 'object', additionalProperties: { type: 'string' }, description: 'a xacro file\'s arguments, by name (e.g. { "ur_type": "ur5e" })' },
      toolAxis: {
        type: 'string',
        enum: [...URDF_TOOL_AXES],
        description: "the tool frame's axis that points out of the flange, away from the wrist (default '+z', as ROS-Industrial's tool0). Set it when the robot's documentation names another, or the tool shows inside the wrist",
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    assertEditable(ctx.store)
    const readModel = ctx.shell?.readModel
    if (!readModel) throw new AgentToolError('importing a robot needs the desktop app')
    const path = str(args, 'path')
    if (!/\.(urdf|xacro)$/i.test(path)) throw new AgentToolError('give the robot as a .urdf or .xacro file')
    const given = args.args ?? {}
    if (typeof given !== 'object' || Array.isArray(given) || !Object.values(given as object).every((v) => typeof v === 'string')) throw new AgentToolError('args must be an object of strings')
    const xacroArgs = given as Record<string, string>
    const toolAxis = args.toolAxis
    if (toolAxis !== undefined && !URDF_TOOL_AXES.includes(toolAxis as UrdfToolAxis)) throw new AgentToolError(`toolAxis must be one of ${URDF_TOOL_AXES.join(', ')}`)
    const file = await readModel(path)
    if ('error' in file) throw new AgentToolError(file.error)
    const files = new Map<string, Blob>((file.files ?? [{ path: file.name, bytes: file.bytes }]).map((f) => [f.path, new Blob([f.bytes as Uint8Array<ArrayBuffer>])]))
    const { importUrdf } = await import('../urdfImport')
    let result: Awaited<ReturnType<typeof importUrdf>>
    try {
      result = await importUrdf(files, file.root ?? file.name, xacroArgs, undefined, toolAxis as UrdfToolAxis | undefined)
    } catch (e) {
      if (e instanceof XacroError) {
        const choose = xacroArgChoices(e, [...files.keys()])
        if (choose) throw new AgentToolError(`the argument ${choose.arg} is '${choose.value}', a model the package does not have: call again with args { "${choose.arg}": one of ${choose.choices.join(', ')} }`)
        throw new AgentToolError(`could not expand ${file.name}: ${e.message}`)
      }
      throw new AgentToolError(`could not import ${file.name}: ${(e as Error).message}`)
    }
    const id = addNewPart(ctx.store, {
      name: result.name,
      geometry: result.geometry,
      assets: result.assets,
      materials: result.materials,
      ...(result.behavior ? { behavior: result.behavior } : {}),
    })
    const pkg = getPackage(id)!
    const kin = pkg.geometry.kind === 'rig' ? robotKinematics(pkg.geometry, pkg.behavior) : null
    return {
      id,
      name: result.name,
      links: result.stats.links,
      joints: result.stats.joints,
      ...(kin ? { robot: { waypointColumns: kin.joints.map((j) => `${j.name} ${j.type === 'prismatic' ? 'mm' : '°'}`), gripPoint: kin.end, tools: 'tool' in pkg.params } } : {}),
      triangles: result.stats.triangles,
      ...(result.missing.length ? { missingMeshes: result.missing } : {}),
      ...(result.unreadable.length ? { unreadableMeshes: result.unreadable } : {}),
      ...(result.notes.length ? { notes: result.notes } : {}),
      ...(Object.keys(result.args).length ? { args: result.args } : {}),
      ...(Object.keys(result.switches).length ? { switches: result.switches } : {}),
    }
  },
}
