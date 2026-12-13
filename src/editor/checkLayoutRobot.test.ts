// core/checkLayout.ts's robot clearance warning (core/robot/robotClearance.ts): a robot whose arm passes through
// another part's solids at rest, at a waypoint or on a move its jobs make. The run drives an arm through a frame or a
// guard without a word, so a line built like that passed every other check and its tests.

import { beforeAll, describe, expect, it } from 'vitest'
import { checkLayout } from '../core/checkLayout'
import { clearPackages, getPackage, registerPackage } from '../core/parts/partRegistry'
import { parseUrdf } from '../core/urdf'
import { urdfToRig } from '../core/urdfRig'
import { robotBehavior } from '../core/robot/robotPart'
import { ROBOT_TOOL_MATERIALS, TOOL_GRIP_Y } from '../core/robot/robotTools'
import { robotClashes, rowClashJudge, rowPassesThrough } from '../core/robot/robotClearance'
import { createSdkPart } from '../core/scene/scene'
import type { PartInstance } from '../core/types'
import { buildPackage } from '../sim/buildPackage'
import { createPlcDemoScene } from './demo/demoScenes'
import { registerBundledPackages } from './parts/bundledExamples'

// A one-joint arm imported from a URDF, its link a fat collision box: 0.6 m out along +X at 0.5 m up, 0.5 m thick
const FAT_ARM = `<robot name="fat">
  <link name="base"/>
  <link name="arm"><collision><origin xyz="0.3 0 0"/><geometry><box size="0.6 0.5 0.5"/></geometry></collision></link>
  <link name="tool0"/>
  <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><origin xyz="0 0 0.5"/><axis xyz="0 0 1"/><limit lower="-3.1" upper="3.1"/></joint>
  <joint name="flange" type="fixed"><parent link="arm"/><child link="tool0"/><origin xyz="0.6 0 0" rpy="3.14159 0 0"/></joint>
</robot>`

// A slim arm with no collider: one yaw joint 0.5 m up, its tool 0.6 m out pointing straight down. Its skeleton is one
// level box at 0.5 m, so what hangs from the tool below that is the load alone.
const SLIM_ARM = `<robot name="slim">
  <link name="base"/><link name="arm"/><link name="tool0"/>
  <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><origin xyz="0 0 0.5"/><axis xyz="0 0 1"/><limit lower="-3.1" upper="3.1"/></joint>
  <joint name="flange" type="fixed"><parent link="arm"/><child link="tool0"/><origin xyz="0.6 0 0" rpy="3.14159 0 0"/></joint>
</robot>`

// A long slim arm: one yaw joint 0.5 m up, its tool 1.6 m out. A 5° step of its joint moves its tip 14 cm.
const LONG_ARM = SLIM_ARM.replace('name="slim"', 'name="long"').replace('xyz="0.6 0 0"', 'xyz="1.6 0 0"')

beforeAll(() => {
  clearPackages()
  registerBundledPackages()
  const rig = urdfToRig(parseUrdf(FAT_ARM), { drawn: new Set() })
  const arm = rig.robot!.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)
  const slim = urdfToRig(parseUrdf(SLIM_ARM), { drawn: new Set() })
  const slimJoints = slim.robot!.joints!.map((n) => slim.geometry.joints.find((j) => j.name === n)!)
  registerPackage(buildPackage({ id: 'user.slim-arm', name: 'slim arm', geometry: slim.geometry, materials: ROBOT_TOOL_MATERIALS }, robotBehavior('slim', slim.robot!, slimJoints, { tools: true })))
  const long = urdfToRig(parseUrdf(LONG_ARM), { drawn: new Set() })
  const longJoints = long.robot!.joints!.map((n) => long.geometry.joints.find((j) => j.name === n)!)
  registerPackage(buildPackage({ id: 'user.long-arm', name: 'long arm', geometry: long.geometry, materials: ROBOT_TOOL_MATERIALS }, robotBehavior('long', long.robot!, longJoints, { tools: true })))
  // a thin fixed plate: 0.2 m long, 0.3 m tall, 1 cm thick
  registerPackage(buildPackage({ id: 'user.plate', name: 'plate', geometry: { kind: 'rig', links: [{ name: 'plate', offset: [0, 0.15, 0], rotation: [0, 0, 0], shape: { kind: 'box', size: [0.2, 0.3, 0.01] } }], joints: [], bounds: { length: 0.2, width: 0.01, top: 0.3 } } } as never, 'definePart({ step() {} })'))
  registerPackage(buildPackage({ id: 'user.fat-arm', name: 'fat arm', geometry: rig.geometry, materials: ROBOT_TOOL_MATERIALS }, robotBehavior('fat', rig.robot!, arm, { tools: true })))
  // every bundled part and two robot packages: 16 s when the whole suite runs at once
}, 60_000)

const place = (packageId: string, id: string, pos: [number, number, number], rotationY = 0, params: Record<string, unknown> = {}): PartInstance => {
  const p = createSdkPart(getPackage(packageId)!, id, pos, rotationY) as PartInstance & { params: Record<string, unknown> }
  return { ...p, name: id, params: { ...p.params, ...params } } as PartInstance
}
const clashes = (parts: PartInstance[]) => checkLayout(parts).filter((f) => f.kind === 'robotClash')
/** a short roller conveyor, its deck top at y */
const conveyor = (id: string, pos: [number, number, number], rotationY = 0) => place('oip.roller-conveyor', id, pos, rotationY, { length: 1, width: 0.5 })

// The built-in six-axis robot declares no collider on its arm (it draws it from the model), so its skeleton is posed.
// At its idle pose the shoulder rises from the base at the origin to (-0.73, 0.55, 0); its Pick and Place waypoints
// hold the grip point 1.4 m out at 2.66 m up, Place 110 degrees round the base from Pick.
describe("a robot's arm against the parts around it", () => {
  it('passes a robot with its neighbours clear of where it goes', () => {
    const robot = place('oip.six-axis-robot', 'rb', [0, 0, 0])
    expect(clashes([robot, conveyor('far', [3, 0.8, 0])])).toEqual([])
    expect(robotClashes(robot, [robot])).toEqual([])
  })

  it('warns when the arm stands in a conveyor at rest', () => {
    const robot = place('oip.six-axis-robot', 'rb', [0, 0, 0])
    const found = clashes([robot, conveyor('through', [-0.4, 0.35, 0], Math.PI / 2)])
    expect(found).toHaveLength(1)
    expect(found[0]!.partId).toBe('rb')
    expect(found[0]!.severity).toBe('warning')
    expect(found[0]!.detail).toContain('through (through) at rest')
  })

  it('warns at a waypoint the arm is taught to, and not when the arm never goes there', () => {
    // over the grip point at Place only
    const over = conveyor('over', [0.47, 2.75, 1.32])
    const robot = place('oip.six-axis-robot', 'rb', [0, 0, 0])
    const [f] = clashes([robot, over])
    expect(f!.detail).toContain('at waypoint 2 (Place)')
    const pickOnly = place('oip.six-axis-robot', 'rb', [0, 0, 0], 0, { waypoints: [[0, -45, 90, 25, 75, 0], [0, -15, 55, 0, 80, 0]], waypointNames: 'Home\nPick' })
    expect(clashes([pickOnly, over])).toEqual([])
  })

  it("judges a row by what it makes the robot pass through, not by clashes elsewhere in its motion", () => {
    // the conveyor stands where waypoint 2 (Place) puts the arm: a row for waypoint 1 is not to blame for it
    const over = conveyor('over', [0.47, 2.75, 1.32])
    const robot = place('oip.six-axis-robot', 'rb', [0, 0, 0])
    const params = robot.params as { waypoints: number[][] }
    expect(rowClashJudge(robot, [robot, over], 1, null)(params.waypoints[1]!)).toEqual([])
    expect(rowClashJudge(robot, [robot, over], 2, null)(params.waypoints[2]!).join('\n')).toContain('at waypoint 2 (Place)')
    // the pose alone, with no waypoint
    expect(rowClashJudge(robot, [robot, over], undefined, null)(params.waypoints[2]!).length).toBeGreaterThan(0)
  })

  it('warns on a move that sweeps the arm through a conveyor clear of every waypoint', () => {
    // half way round from Pick to Place, where only the swing passes
    const between = conveyor('between', [-0.8, 2.72, 1.15])
    const still = place('oip.six-axis-robot', 'rb', [0, 0, 0])
    expect(clashes([still, between])).toEqual([])
    const moving = place('oip.six-axis-robot', 'rb', [0, 0, 0], 0, { jobs: [[1, 1, 1, 0, 0], [1, 1, 2, 0, 0]] })
    const [f] = clashes([moving, between])
    expect(f!.detail).toMatch(/moving from waypoint \d \((Pick|Place)\) to waypoint \d \((Pick|Place)\) in job 1/)
  })

  // Pick and Place hold the grip point 1.4 m out, 110 degrees apart: a joint move swings it round the arc, through a
  // conveyor half way round, and a straight line takes it along the chord, 0.8 m out at its middle, clear of it.
  it('reads a straight-line move along its line, not the joint swing', () => {
    const between = conveyor('between', [-0.8, 2.72, 1.15])
    const jobs = (corner: number) => [[1, 1, 1, 0, 0], [1, 1, 2, corner, 0], [1, 1, 1, corner, 0]]
    expect(clashes([place('oip.six-axis-robot', 'rb', [0, 0, 0], 0, { jobs: jobs(0) }), between])[0]!.detail).toContain('moving from waypoint 1 (Pick) to waypoint 2 (Place) in job 1')
    expect(clashes([place('oip.six-axis-robot', 'rb', [0, 0, 0], 0, { jobs: jobs(2) }), between])).toEqual([])
  })

  it('says where a job asks for a straight line the arm cannot follow', () => {
    // one yaw joint: its grip point can only go round a circle
    const robot = place('user.slim-arm', 'arm', [0, 0, 0], 0, { pose: [[0]], waypoints: [[0], [90]], waypointNames: 'Pick\nPlace', jobs: [[1, 1, 0, 0, 0], [1, 1, 1, 2, 0]] })
    const found = checkLayout([robot]).filter((x) => x.kind === 'robotLine')
    expect(found).toHaveLength(1)
    expect(found[0]!.detail).toMatch(/^job 1, step 2: the straight line from waypoint 0 \(Pick\) to waypoint 1 \(Place\) cannot be followed/)
  })

  it('samples a move so close that a thin plate between two of its old 5° samples is still met', () => {
    // the arm swings 10° in yaw; a radial plate at 2.5°, 1.4 to 1.6 m out, stands 6 cm or more from its centre line at
    // both 0° and 5°, so sampling every 5° passed it. The plate's centre is 0.5 m up, the arm's height.
    const a = (2.5 * Math.PI) / 180
    const plate = { ...place('user.plate', 'plate', [1.5 * Math.cos(a), 0.35, -1.5 * Math.sin(a)], a) }
    const still = place('user.long-arm', 'rb', [0, 0, 0], 0, { waypoints: [[0], [10]], pose: [[0]] })
    expect(clashes([still, plate])).toEqual([])
    const swinging = place('user.long-arm', 'rb', [0, 0, 0], 0, { waypoints: [[0], [10]], pose: [[0]], jobs: [[1, 1, 0, 0, 0], [1, 1, 1, 0, 0]] })
    const [f] = clashes([swinging, plate])
    expect(f!.detail).toMatch(/moving from waypoint \d.* to waypoint \d.* in job 1/)
  })

  it("takes the arm's own collision boxes where it has them, not its skeleton", () => {
    // the arm's box reaches 0.25 m down from its centre line at 0.5 m: a deck topped 0.17 m under it is in it, though
    // a skeleton's 0.05 m would pass over; with its guards (0.15 m) the deck must stand lower than that to pass
    const robot = place('user.fat-arm', 'fat', [0, 0, 0], 0, { pose: [[0]], waypoints: [[0]], waypointNames: 'Home' })
    const under = conveyor('under', [0.3, 0.33, 0], Math.PI / 2)
    const [f] = clashes([robot, under])
    expect(f!.detail).toContain('under (under) at rest')
    expect(f!.detail).toMatch(/link "arm[^"]*"/)
    expect(clashes([robot, conveyor('lower', [0.3, 0.05, 0], Math.PI / 2)])).toEqual([])
  })

  it('answers what a single joint row stands in, for teaching a pose', () => {
    const robot = place('oip.six-axis-robot', 'rb', [0, 0, 0])
    const parts = [robot, conveyor('through', [-0.4, 0.35, 0], Math.PI / 2)]
    expect(rowPassesThrough(robot, [0, -45, 90, 25, 75, 0], parts).join()).toContain(`in through's`)
    expect(rowPassesThrough(robot, [180, -45, 90, 25, 75, 0], parts)).toEqual([])
  })

  it("finds none in the demo, whose palletizer's jobs keep clear of its cell", () => {
    const scene = createPlcDemoScene()
    for (const p of scene.packages ?? []) registerPackage(p)
    const parts = scene.parts as PartInstance[]
    expect(parts.some((p) => p.type === 'part' && p.packageId === 'oip.six-axis-robot')).toBe(true)
    expect(clashes(parts)).toEqual([])
  })

  // The slim arm picks a box from a conveyor under its tool at yaw 0 and swings it a quarter turn to yaw 90. Its grip
  // point, where the box's top is held, is TOOL_GRIP_Y under the flange. Half way round a conveyor stands 0.1 m under
  // the grip point: under the arm, and in the path of a box taller than that.
  const GRIP = 0.5 - TOOL_GRIP_Y
  const loadCell = (grip: boolean, height = 0.2) => {
    const jobs = grip ? [[1, 1, 0, 0, 0], [1, 2, 1, 0, 0], [1, 1, 1, 0, 0], [1, 2, 0, 0, 0]] : [[1, 1, 0, 0, 0], [1, 1, 1, 0, 0]]
    const robot = place('user.slim-arm', 'arm', [0, 0, 0], 0, { pose: [[0]], waypoints: [[0], [90]], waypointNames: 'Pick\nPlace', jobs })
    const deck = GRIP - height
    const pickConv = place('oip.roller-conveyor', 'pickConv', [0.6, deck, 0], 0, { length: 1, width: 0.5, leftGuard: false, rightGuard: false })
    const feed = place('oip.box-spawner', 'feed', [0.9, deck + 0.2 + height / 2 + 0.05, 0], 0, { product: 'oip.box', length: 0.2, width: 0.2, height })
    const low = place('oip.roller-conveyor', 'low', [0.42, GRIP - 0.1, -0.42], 0, { length: 0.3, width: 0.3, leftGuard: false, rightGuard: false })
    return [robot, pickConv, feed, low]
  }

  it('warns when the load a robot carries passes through a part its arm clears', () => {
    const found = clashes(loadCell(true))
    expect(found).toHaveLength(1)
    expect(found[0]!.detail).toContain('the load it carries passes through')
    expect(found[0]!.detail).toContain('of low (low)')
    expect(found[0]!.detail).toContain('carrying its load')
  })

  it('passes the same swing with the grip open, or with a load short enough to clear', () => {
    expect(clashes(loadCell(false))).toEqual([])
    expect(clashes(loadCell(true, 0.06))).toEqual([])
  })

  // The pick conveyor runs on into a line that a feed of taller cargo also joins, downstream of the pick. That cargo
  // never reaches the pick, so the robot never holds it.
  it('carries only what flows into the part it picks from, not what joins the line after it', () => {
    const cell = loadCell(true, 0.06)
    const deck = GRIP - 0.06
    const down = place('oip.roller-conveyor', 'down', [1.6, deck, 0], 0, { length: 1, width: 0.5, leftGuard: false, rightGuard: false })
    const tall = place('oip.box-spawner', 'tallFeed', [1.9, deck + 0.2 + 0.1 + 0.05, 0], 0, { product: 'oip.box', length: 0.2, width: 0.2, height: 0.2 })
    expect(clashes([...cell, down, tall])).toEqual([])
    // the same taller feed upstream of the pick is carried, and its load meets the low conveyor
    const up = place('oip.roller-conveyor', 'up', [-0.4, deck, 0], 0, { length: 1, width: 0.5, leftGuard: false, rightGuard: false })
    const tallUp = place('oip.box-spawner', 'tallFeed', [-0.6, deck + 0.2 + 0.1 + 0.05, 0], 0, { product: 'oip.box', length: 0.2, width: 0.2, height: 0.2 })
    expect(clashes([...cell, up, tallUp])[0]?.detail).toContain('the load it carries passes through')
  })

  // A robot taught in a cell with no feed yet: nothing reaches its pick, so its own payload is what it carries.
  it('checks the payload a robot declares when no product reaches its pick, and a product over it when one does', () => {
    const [robot, pickConv, , low] = loadCell(true)
    expect(clashes([robot!, pickConv!, low!])).toEqual([])
    const withPayload = { ...robot!, params: { ...robot!.params, payload: [[200, 200, 200]] } } as PartInstance
    expect(clashes([withPayload, pickConv!, low!])[0]?.detail).toContain('the load it carries passes through')
    // a payload with a column left 0 is no payload
    const unset = { ...robot!, params: { ...robot!.params, payload: [[200, 0, 200]] } } as PartInstance
    expect(clashes([unset, pickConv!, low!])).toEqual([])
    // a short product reaching the pick wins over a tall declared payload
    const [, , shortFeed] = loadCell(true, 0.06)
    const shortCell = loadCell(true, 0.06)
    expect(clashes([withPayload, shortCell[1]!, shortFeed!, shortCell[3]!])).toEqual([])
  })
})
