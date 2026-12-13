// The behavior script of a robot part made by an import (a URDF arm): the params its controller reads, sized to the arm,
// and a step() that runs the host's controller. The controller itself is host code (robotController.ts), so this
// script is a declaration: a part made today runs tomorrow's controller.

import type { ParamSchema } from '../parts/partApi'
import { LINE_BLEND_MM, LINE_SPEED_MM, ROBOT_IO_COUNT, ROBOT_OP, robotUnit, type RobotDecl, type RobotJoint } from './robotController'
import { ROBOT_TOOL_DEFAULTS } from './robotTools'

const ON_OFF = [
  { value: 1, label: 'On' },
  { value: 0, label: 'Off' },
]
// a move's path and corner, the flags ROBOT_MOVE adds together
const PATH_OPTIONS = [
  { value: 0, label: 'Stop' },
  { value: 1, label: 'Blend' },
  { value: 2, label: 'Straight, stop' },
  { value: 3, label: 'Straight, blend' },
]
const ioOptions = (word: string, prefix: string) =>
  Array.from({ length: ROBOT_IO_COUNT }, (_, i) => ({ value: i, label: `${word} ${i + 1}`, param: `${prefix}${i + 1}Tag` }))

export interface RobotPartOptions {
  /** draw the app's tools on the arm */
  tools?: boolean
  /** the arm has a hand of its own (RobotDeclaration.hand): the tool choice offers it first, and starts on it */
  hand?: boolean
  /** the Home waypoint and idle pose, native units by joint name (robotIk.ts robotReadyPose); else every joint at 0 */
  ready?: Readonly<Record<string, number>> | null
  /** each joint's top speed by joint name (rad/s, m/s for a sliding joint), from the robot's description: the default
   *  of `jointSpeeds`. A joint absent here starts at 0 there, which leaves it at the Joint speed. */
  speeds?: Readonly<Record<string, number>>
}

/** The robot params for an arm whose controller drives `joints`, in waypoint column order. */
export function robotParams(joints: readonly RobotJoint[], opts: RobotPartOptions = {}): ParamSchema {
  const columns = joints.map((j, i) => `J${i + 1} ${j.type === 'prismatic' ? 'mm' : '°'}`)
  // the ready pose to a tenth of a degree (a tilt of the tool under 0.2°; + 0 turns a -0 into 0), else the pose URDF describes the arm in:
  // every joint at 0, or the nearest its limits allow
  const ready = opts.ready
  const home = joints.map((j) =>
    ready && ready[j.name] !== undefined
      ? Math.round(Math.min(Math.max(ready[j.name]!, j.min), j.max) * robotUnit(j.type) * 10) / 10 + 0
      : Math.round(Math.min(Math.max(0, j.min), j.max) * robotUnit(j.type) * 1000) / 1000,
  )
  const arity = joints.length
  // to the nearest whole degree (or millimetre) per second: a description gives 2.094395 rad/s for 120 °/s
  const speeds = joints.map((j) => {
    const v = opts.speeds?.[j.name]
    return v !== undefined && v > 0 ? Math.max(1, Math.round(v * robotUnit(j.type))) : 0
  })
  const ops = [
    {
      code: ROBOT_OP.move,
      label: 'Move',
      desc: 'Move the arm to a waypoint. Stop arrives exactly and stands still; Blend rounds the corner and carries on into the next move. Straight moves the tool along a straight line, as lowering into a case or onto a pick needs, where a plain move swings the joints and the tool can stray from the line; a line the arm cannot follow is a fault and the job stops there. Speed is a percent of the joint speed, or of the line speed on a straight path: lower it to come down onto a pick or a place.',
      args: [
        { kind: 'row', of: 'waypoints', label: 'To' },
        { kind: 'choice', label: 'Path', options: PATH_OPTIONS },
        { kind: 'number', label: 'Speed', unit: '%', min: 1, max: 100, step: 5, default: 100 },
      ],
    },
    {
      code: ROBOT_OP.moveIndexed,
      label: 'Move by index',
      desc: 'Move to the waypoint that many rows after the one named here, the number on the index tag when Execute started the job. Teach a row of places (the slots of a pallet, the lanes of a rack) as consecutive waypoints, and one job serves them all.',
      args: [
        { kind: 'row', of: 'waypoints', label: 'First' },
        { kind: 'choice', label: 'Path', options: PATH_OPTIONS },
        { kind: 'number', label: 'Speed', unit: '%', min: 1, max: 100, step: 5, default: 100 },
      ],
    },
    {
      code: ROBOT_OP.movePattern,
      label: 'Move in pattern',
      desc: 'Move to one slot of the pattern grid laid from the waypoint named here, the slot being the number on the index tag when Execute started the job. The tool keeps the turn it has at that waypoint, and the arm its configuration. A slot the arm cannot reach that way is a fault and the job stops there. Teach the first slot (and one above it for the approach) and one job stacks the whole pallet.',
      args: [
        { kind: 'row', of: 'waypoints', label: 'From' },
        { kind: 'choice', label: 'Path', options: PATH_OPTIONS },
        { kind: 'number', label: 'Speed', unit: '%', min: 1, max: 100, step: 5, default: 100 },
      ],
    },
    { code: ROBOT_OP.grip, label: 'Grip', desc: 'Close or open the gripper. The load is held from the step it closes to the step it opens. With Must hold, a closing grip that has nothing in it after a moment is a fault and the job stops there.', args: [{ kind: 'choice', options: ON_OFF }, { kind: 'choice', label: 'Check', options: [{ value: 0, label: 'No check' }, { value: 1, label: 'Must hold' }] }] },
    { code: ROBOT_OP.wait, label: 'Wait', desc: 'Stand still for a time. The clock stops while the robot is not enabled.', args: [{ kind: 'number', unit: 's', min: 0, step: 0.1, default: 0.5 }] },
    {
      code: ROBOT_OP.waitFor,
      label: 'Wait for',
      desc: 'Hold here until one of the robot inputs reads on (or off): a part in place, a zone clear. With a limit above 0, waiting longer than that is a fault and the job stops there.',
      args: [{ kind: 'choice', options: ioOptions('Input', 'in') }, { kind: 'choice', options: ON_OFF }, { kind: 'number', label: 'Limit', unit: 's', min: 0, step: 0.5, default: 0 }],
    },
    {
      code: ROBOT_OP.setOutput,
      label: 'Set',
      desc: 'Switch one of the robot outputs, to tell the PLC what the job has reached.',
      args: [{ kind: 'choice', options: ioOptions('Output', 'out') }, { kind: 'choice', options: ON_OFF }],
    },
  ]
  const tag = (dir: 'in' | 'out', stType: 'BOOL' | 'INT', label: string, desc: string, group = 'Comms') => ({ type: 'tag', dir, stType, default: '', label, group, desc })
  const params: Record<string, unknown> = {
    speed: { type: 'number', default: 60, min: 1, max: 360, step: 1, label: 'Joint speed (°/s)', group: 'Motion', desc: 'Top speed along the joint-space path, in degrees per second (millimetres for a sliding joint). Every joint is driven from one path, so they start and arrive together.' },
    accel: { type: 'number', default: 360, min: 10, max: 3000, step: 10, label: 'Joint accel (°/s²)', group: 'Motion', desc: 'How hard the arm ramps to and from the joint speed.' },
    jointSpeeds: { type: 'numberList', rows: 1, columns, arity, default: [speeds], label: 'Speed per joint (°/s)', group: 'Motion', desc: 'A top speed for each joint, where the arm has joints slower or faster than the rest. 0 leaves a joint at the Joint speed. A move runs as fast as its slowest joint allows.' },
    jointAccels: { type: 'numberList', rows: 1, columns, arity, default: [joints.map(() => 0)], label: 'Accel per joint (°/s²)', group: 'Motion', desc: 'An acceleration for each joint. 0 leaves a joint at the Joint accel.' },
    blendDeg: { type: 'number', unit: '°', default: 10, min: 0, max: 60, step: 1, label: 'Corner blend', group: 'Motion', desc: 'How far before a via point the arm starts cutting the corner. The arm caps it at a third of the move.' },
    lineSpeed: { type: 'number', default: LINE_SPEED_MM, min: 1, max: 2000, step: 10, label: 'Line speed (mm/s)', group: 'Motion', desc: 'Top speed of the tool along a straight-line move. The tool slows where a joint would pass its own speed.' },
    lineBlend: { type: 'number', unit: 'mm', default: LINE_BLEND_MM, min: 0, max: 500, step: 5, label: 'Line corner blend', group: 'Motion', desc: 'How far before the end of a straight-line move that blends the arm starts cutting the corner. The arm caps it at a third of the move.' },
    payload: { type: 'numberList', rows: 1, columns: ['Length mm', 'Height mm', 'Width mm'], arity: 3, default: [[0, 0, 0]], label: 'Payload size', group: 'Motion', desc: 'The size of what the grip carries, hanging from the tool: along the robot\'s X, its height, along its Z. check-layout and Solve pose sweep it through every move made with the grip closed. When a product reaches the conveyor the robot picks from, that product is checked instead. 0 in any column: no payload set.' },
    waypoints: { type: 'numberList', columns, arity, default: [home], rowNames: 'waypointNames', label: 'Waypoints', group: 'Motion', desc: 'The poses this robot knows, one row of joint positions each. Pose the arm with the viewport gizmo and use Capture Pose to add one.' },
    waypointNames: { type: 'string', default: 'Home', hidden: true, label: 'Waypoint names' },
    blendWaypoints: { type: 'numberList', rowsOf: 'waypoints', arity: 1, default: [], label: 'Pass-through waypoints (robots without jobs)', group: 'Motion', desc: 'For a robot with no jobs: the waypoints the arm only passes through, rounding the corner instead of stopping.' },
    jobs: { type: 'numberList', arity: 5, default: [], program: { names: 'jobNames', ops }, label: 'Jobs', desc: 'The robot\'s own programs. The PLC runs one by number (the command tag) and the robot does the whole thing: moves, grip, waits, and the signals it sends back. A step row starts with its job number, counted from 1 as the command tag counts it.' },
    jobNames: { type: 'string', default: '', hidden: true, label: 'Job names' },
    pattern: { type: 'numberList', rows: 1, columns: ['Along X', 'Along Z', 'Layers', 'Pitch X mm', 'Pitch Z mm', 'Layer mm', 'Turn °'], arity: 7, default: [[1, 1, 1, 0, 0, 0, 0]], label: 'Pattern', group: 'Motion', desc: 'A grid of places worked from one taught waypoint by Move in pattern steps: the slots of a pallet, layer on layer, or the cells of a rack. Counts along X and Z and the layers up, the pitch between slots, the layer height, and a turn about the vertical when the grid stands at an angle to the robot. X and Z are the robot\'s own axes. Slot 0 is the taught point; slots count along X first, then along Z, then up a layer. A negative pitch lays the grid the other way.' },
    pose: { type: 'numberList', rows: 1, columns, arity, default: [home], label: 'Idle pose', group: 'Start state', desc: 'The pose the robot rests in until its first command.' },
    commandTag: tag('in', 'INT', 'Command tag (job number)', 'Which job to run: 1 is the first job. With no tag here, Execute runs job 1. A robot with no jobs takes a waypoint row here instead (0 is the first). Set it before pulsing Execute.'),
    indexTag: tag('in', 'INT', 'Index tag (for Move by index)', 'How many waypoints past its first a Move by index step goes, or which slot a Move in pattern goes to: 0 is the first. The robot reads it when Execute starts the job, so the program can set the next one while the job runs. With no tag here the index is 0.'),
    executeTag: tag('in', 'BOOL', 'Execute tag (rising edge runs it)', 'Pulse this false to true to start the job. Holding it true does not repeat it.'),
    doneTag: tag('out', 'BOOL', 'Done tag (the last job has ended)', 'True once a job or a move has ended, until the robot takes the next Execute. False before the first one and while the robot is in fault. To hold a start until the robot can take it, read Ready.'),
    readyTag: tag('out', 'BOOL', 'Ready tag', 'True while the robot would take an Execute now: enabled, idle and not in fault.', 'Comms/Status'),
    busyTag: tag('out', 'BOOL', 'Busy tag', 'True from the Execute the robot takes until its job or move is over.', 'Comms/Status'),
    homeTag: tag('out', 'BOOL', 'At home tag', 'True while the arm stands still at its first waypoint.', 'Comms/Status'),
    faultTag: tag('out', 'BOOL', 'Fault tag', 'True once a step of a job has failed (a Move whose waypoint is gone, a Wait for past its limit, a Grip set to Must hold that closed on nothing) or the safety stop has opened. The job stops there, Done and Ready read false, and Execute is ignored until Reset.', 'Comms/Status'),
    resetTag: tag('in', 'BOOL', 'Reset tag (rising edge clears a fault)', 'Pulse this false to true to clear a fault. The robot stays where it stopped, so run a job that takes it home. With no tag here, the next Execute clears the fault and starts.', 'Comms/Status'),
    enableTag: { ...tag('in', 'BOOL', 'Enable tag', 'The robot moves only while this is true: drop it and the arm brakes to a stop and the job holds. Until a program drives it the robot is always enabled.'), onlyWhenDriven: true },
    stopTag: { ...tag('in', 'BOOL', 'Safety stop tag (true while the circuit is closed)', 'The robot\'s stop circuit, wired as an E-stop chain is: true while closed. When it opens the arm brakes to a stop, the job holds at the step it was on, and the stop latches: Fault and Stopped read true until the circuit is closed again and Reset rises. Closing it does not move the arm; the next Execute for that job takes it up again at that step, and an Execute for another job starts that one. Until a program drives it the circuit counts as closed.', 'Comms/Status'), onlyWhenDriven: true },
    stoppedTag: tag('out', 'BOOL', 'Stopped tag', 'True from the moment the safety stop opens until Reset clears it, so a program can tell a stop from a failed step.', 'Comms/Status'),
    gripperTag: tag('in', 'BOOL', 'Grip tag', 'For a robot with no jobs: close the gripper while this is true. A robot with jobs grips with its Grip steps.'),
  }
  for (let i = 1; i <= ROBOT_IO_COUNT; i++) {
    params[`in${i}Tag`] = tag('in', 'BOOL', `Input ${i} tag`, 'A signal a job can wait on (a Wait for step).', 'Comms/Robot signals')
    params[`out${i}Tag`] = tag('out', 'BOOL', `Output ${i} tag`, 'A signal a job switches (a Set step).', 'Comms/Robot signals')
  }
  if (opts.tools) {
    // the app's tools (robotTools.ts), drawn on the robot's tool mount and read by its grip zone
    params.tool = {
      type: 'enum',
      default: opts.hand ? 'hand' : 'vacuum',
      label: 'Tool',
      group: 'Tool',
      desc: opts.hand
        ? 'What the robot carries on its flange: its own hand, as its description has it, or in place of the hand a vacuum plate that lifts what is under it or a clamp gripper whose two paddles close on the sides of a load. The plate and the clamp pick a load of the tool size below.'
        : 'What the robot carries on its flange: a vacuum plate that lifts what is under it, or a clamp gripper whose two paddles close on the sides of a load. Both pick a load of the tool size below.',
      options: [
        ...(opts.hand ? [{ value: 'hand', label: 'Its own hand' }] : []),
        { value: 'vacuum', label: 'Vacuum plate' },
        { value: 'gripper', label: 'Clamp gripper' },
        { value: 'none', label: 'None' },
      ],
    }
    params.toolSizeX = { type: 'number', default: ROBOT_TOOL_DEFAULTS.toolSizeX, min: 0.1, max: 3, step: 0.01, label: 'Tool size X (m)', group: 'Tool', desc: 'Length of the vacuum plate, or the width of the load the clamp closes on. Size it to the product you pick: it is also the grab reach.' }
    params.toolSizeZ = { type: 'number', default: ROBOT_TOOL_DEFAULTS.toolSizeZ, min: 0.1, max: 3, step: 0.01, label: 'Tool size Z (m)', group: 'Tool', desc: 'Width of the vacuum plate, or how deep the clamp paddles are.' }
    params.cupPitchX = { type: 'number', default: ROBOT_TOOL_DEFAULTS.cupPitchX, min: 0.01, max: 0.5, step: 0.005, label: 'Cup pitch X (m)', group: 'Tool', desc: 'Centre-to-centre spacing of the suction cups along the plate length.' }
    params.cupPitchZ = { type: 'number', default: ROBOT_TOOL_DEFAULTS.cupPitchZ, min: 0.01, max: 0.5, step: 0.005, label: 'Cup pitch Z (m)', group: 'Tool', desc: 'Centre-to-centre spacing of the suction cups across the plate width.' }
    params.cupMarginX = { type: 'number', default: ROBOT_TOOL_DEFAULTS.cupMarginX, min: 0, max: 0.5, step: 0.005, label: 'Cup margin X (m)', group: 'Tool', desc: 'Inset from each end of the plate before the first cup.' }
    params.cupMarginZ = { type: 'number', default: ROBOT_TOOL_DEFAULTS.cupMarginZ, min: 0, max: 0.5, step: 0.005, label: 'Cup margin Z (m)', group: 'Tool', desc: 'Inset from each side of the plate before the first cup.' }
    params.cupsEnabled = { type: 'boolean', default: true, label: 'Suction cups', group: 'Tool', desc: 'Draw the cup grid under the plate. Appearance only.' }
  }
  return params as ParamSchema
}

/** The behavior of a robot part: its declaration, its params, and a step() that runs the host's controller. */
export function robotBehavior(partName: string, decl: RobotDecl, joints: readonly RobotJoint[], opts: RobotPartOptions = {}): string {
  // the name goes into a // comment, so a line break in it would end the comment
  const name = partName.replace(/[\r\n\u2028\u2029]+/g, ' ')
  const driven = [...(decl.joints ?? []), ...(decl.gripJoint ? [decl.gripJoint.name] : [])]
  const lines = [
    `// ${name} - a robot. The controller is the app's: it runs the jobs and waypoints set in the Inspector, takes the`,
    `// PLC's job number and Execute, and moves the arm. This script declares the robot and the settings it reads.`,
    `definePart({`,
    `  joints: ${JSON.stringify(driven)},`,
    ...(decl.gripper || decl.hand ? [`  grippers: ${JSON.stringify([decl.gripper, decl.hand?.gripper].filter((g) => g !== undefined))},`] : []),
    ...(decl.lamp ? [`  lamps: ${JSON.stringify([decl.lamp])},`] : []),
    `  robot: ${JSON.stringify(decl)},`,
    `  params: ${JSON.stringify(robotParams(joints, opts), null, 2).replace(/\n/g, '\n  ')},`,
    `  step(ctx) {`,
    `    ctx.robot.step()`,
    `  },`,
    `})`,
    ``,
  ]
  return lines.join('\n')
}
