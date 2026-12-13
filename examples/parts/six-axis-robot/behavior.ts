// Six-Axis robot — a pick-and-place arm, driven the way a real robot cell's PLC drives one. The robot owns its
// JOBS: short programs of steps (move to a waypoint, vacuum on or off, wait, wait for an input, set an output) that
// the author teaches in the Inspector. The PLC picks a job by number on the command tag, raises Execute, and waits
// for Done; the robot runs the whole job itself, and signals back on its outputs. Because the robot knows its next
// point, it blends through via points with no dependence on scan timing.
//
// The controller is the host's (`robot` below, run by ctx.robot.step(); src/core/robot/robotController.ts), the one
// every robot part runs. This script declares what it reads: the waypoints, jobs, motion and tag params, and the job
// steps' labels. A robot with NO jobs falls back to single moves: the command is a waypoint row, Execute moves there,
// the vacuum tag drives the gripper. With no tags named the arm holds its idle pose.
//
// The kinematics are a rig: a tree of transform-only 'frame' links (the joint pivots) carrying per-node 'mesh'
// links (the GLB linkages, geometry-only + placed by the rig), all wearing one shared ORM material built from the
// BaseColor + ORM textures. The tool is drawn by geometry() on the 'eoat' frame.
//
// This is the part's source. `npm run build-parts` writes behavior.ts (this script as the app ships it, with the
// _shared/ modules it imports joined in and `manifest` / `rig()` left out) and rig.json (the manifest, with the
// rig compiled from rig()).

// The clamp gripper's paddles ride these (the app draws the tool: src/core/robot/robotTools.ts). fingerA opens along
// +X, fingerB follows it along -X; the controller drives the joint with the grip: open while it is off, closed onto
// the load it holds (or fully, holding nothing) while it is on. Cosmetic, so
// the pose gizmo and the PLC panel leave it alone. FINGER_TRAVEL is the app's travel per finger.
const FINGER_TRAVEL = 0.05
// Overridden from the Inspector by the 'waypoints' param (its numberList grid, or captured by the editor's rig
// gizmo), which arrives already parsed + validated as number[][] — no JSON.parse, no try/catch, no fallback.
const DEFAULT_POSES = [
  [0, -45, 90, 25, 75, 0],   // 0 home
  [0, -15, 55, 0, 80, 0],    // 1 pick (reach down)
  [110, -15, 55, 0, 80, 0],  // 2 place (swing over)
]
const POSE_COLUMNS = ['J1 °', 'J2 °', 'J3 °', 'J4 °', 'J5 °', 'J6 °']

// The job step vocabulary. A step is the row [job, op, a, b, c]; the Inspector writes them from this declaration.
const MOVE = 1
const VACUUM = 2
const WAIT = 3
const WAIT_FOR = 4
const SET_OUT = 5
const MOVE_INDEXED = 6
const MOVE_PATTERN = 7
const IO_COUNT = 4
const ON_OFF = [{ value: 1, label: 'On' }, { value: 0, label: 'Off' }]
const ioOptions = (word, prefix) => Array.from({ length: IO_COUNT }, (_, i) => ({ value: i, label: word + ' ' + (i + 1), param: prefix + (i + 1) + 'Tag' }))
// a move's path and corner: 1 blends, 2 moves the tool along a straight line, added together
const PATH_OPTIONS = [{ value: 0, label: 'Stop' }, { value: 1, label: 'Blend' }, { value: 2, label: 'Straight, stop' }, { value: 3, label: 'Straight, blend' }]
const JOB_OPS = [
  { code: MOVE, label: 'Move', desc: 'Move the arm to a waypoint. Stop arrives exactly and stands still; Blend rounds the corner and carries on into the next move, for poses that are only on the way somewhere. Straight moves the tool along a straight line, as lowering into a case or onto a pick needs, where a plain move swings the joints and the tool can stray from the line; a line the arm cannot follow is a fault and the job stops there. Speed is a percent of the joint speed, or of the line speed on a straight path: lower it to come down onto a pick or a place.', args: [{ kind: 'row', of: 'waypoints', label: 'To' }, { kind: 'choice', label: 'Path', options: PATH_OPTIONS }, { kind: 'number', label: 'Speed', unit: '%', min: 1, max: 100, step: 5, default: 100 }] },
  { code: MOVE_INDEXED, label: 'Move by index', desc: 'Move to the waypoint that many rows after the one named here, the number on the index tag when Execute started the job. Teach a row of places (the slots of a pallet, the lanes of a rack) as consecutive waypoints, and one job serves them all. A row that runs past the last waypoint is a fault and the job stops there.', args: [{ kind: 'row', of: 'waypoints', label: 'First' }, { kind: 'choice', label: 'Path', options: PATH_OPTIONS }, { kind: 'number', label: 'Speed', unit: '%', min: 1, max: 100, step: 5, default: 100 }] },
  { code: MOVE_PATTERN, label: 'Move in pattern', desc: 'Move to one slot of the pattern grid laid from the waypoint named here, the slot being the number on the index tag when Execute started the job. The tool keeps the turn it has at that waypoint, and the arm its configuration. A slot the arm cannot reach that way is a fault and the job stops there. Teach the first slot (and one above it for the approach) and one job stacks the whole pallet.', args: [{ kind: 'row', of: 'waypoints', label: 'From' }, { kind: 'choice', label: 'Path', options: PATH_OPTIONS }, { kind: 'number', label: 'Speed', unit: '%', min: 1, max: 100, step: 5, default: 100 }] },
  { code: VACUUM, label: 'Vacuum', desc: 'Switch the tool vacuum. The load is held from the step it goes on to the step it goes off. With Must hold, a vacuum that has lifted nothing after a moment is a fault and the job stops there.', args: [{ kind: 'choice', options: ON_OFF }, { kind: 'choice', label: 'Check', options: [{ value: 0, label: 'No check' }, { value: 1, label: 'Must hold' }] }] },
  { code: WAIT, label: 'Wait', desc: 'Stand still for a time, to let a grip seal or a load settle. The clock stops while the robot is not enabled.', args: [{ kind: 'number', unit: 's', min: 0, step: 0.1, default: 0.5 }] },
  { code: WAIT_FOR, label: 'Wait for', desc: 'Hold here until one of the robot inputs reads on (or off). This is how a job waits on the cell: a pallet in place, a zone clear. With a limit above 0, waiting longer than that is a fault and the job stops there.', args: [{ kind: 'choice', options: ioOptions('Input', 'in') }, { kind: 'choice', options: ON_OFF }, { kind: 'number', label: 'Limit', unit: 's', min: 0, step: 0.5, default: 0 }] },
  { code: SET_OUT, label: 'Set', desc: 'Switch one of the robot outputs, to tell the PLC something the job has reached: clear of the table, load released.', args: [{ kind: 'choice', options: ioOptions('Output', 'out') }, { kind: 'choice', options: ON_OFF }] },
]
definePart({
  joints: ['j1', 'j2', 'j3', 'j4', 'j5', 'j6', 'grip'],
  grippers: ['gripper'],
  lamps: ['vacuumLamp'],
  // a robot: the host runs its controller (waypoints, jobs, the PLC handshake) over the six joints
  robot: { gripper: 'gripper', lamp: 'vacuumLamp', tool: 'eoat', gripJoint: { name: 'grip', open: FINGER_TRAVEL, closed: -FINGER_TRAVEL } },
  params: {
    speed: { type: 'number', default: 120, min: 5, max: 180, step: 1, label: 'Joint speed (°/s)', group: 'Motion', desc: 'Top speed along the joint-space path. All six joints are driven from one path parameter, so they start and arrive together instead of the fastest one finishing early.' },
    accel: { type: 'number', default: 720, min: 20, max: 2000, step: 10, label: 'Joint accel (°/s²)', group: 'Motion', desc: 'How hard the arm ramps to and from the joint speed. Lower it for a heavier or more delicate payload; a short move may never reach top speed at all.' },
    jointSpeeds: { type: 'numberList', rows: 1, columns: POSE_COLUMNS, arity: 6, default: [[0, 0, 0, 0, 0, 0]], label: 'Speed per joint (°/s)', group: 'Motion', desc: 'A top speed for each joint, for an arm whose wrist turns faster than its base. 0 leaves a joint at the Joint speed. A move runs as fast as its slowest joint allows, and all six still start and arrive together.' },
    jointAccels: { type: 'numberList', rows: 1, columns: POSE_COLUMNS, arity: 6, default: [[0, 0, 0, 0, 0, 0]], label: 'Accel per joint (°/s²)', group: 'Motion', desc: 'An acceleration for each joint. 0 leaves a joint at the Joint accel.' },
    scale: { type: 'number', default: 1, min: 0.1, max: 10, step: 0.1, label: 'Scale', desc: 'Uniform size multiplier on the whole robot, applied to its collision bodies as well as its appearance - so a scaled arm really does reach further, rather than just looking bigger.' },
    // EOAT (end-of-arm tooling): read by geometry() and the grab zone, never by step(). The orange rigSize dots resize it.
    tool: { type: 'enum', default: 'vacuum', label: 'Tool', group: 'EOAT', desc: 'What the robot carries on its flange: a vacuum plate that lifts what is under it, or a clamp gripper whose two paddles close on the sides of a load. Both pick a load of the tool size below, and the Vacuum steps and the vacuum tag work either one.', options: [{ value: 'vacuum', label: 'Vacuum plate' }, { value: 'gripper', label: 'Clamp gripper' }, { value: 'none', label: 'None' }] },
    toolSizeX: { type: 'number', default: 0.5, min: 0.5, max: 3, step: 0.01, label: 'Tool size X (m)', group: 'EOAT', handle: { kind: 'rigSize', link: 'eoat', axis: 'x', frameY: -0.075 }, desc: 'Length of the vacuum plate, or the width of the load the clamp closes on. The orange dots on the tool itself drag this in the viewport, and they ride the arm, so you can size the tool in whatever pose you are inspecting. Size it to the product you are picking - it is also the grab reach.' },
    toolSizeZ: { type: 'number', default: 0.5, min: 0.5, max: 3, step: 0.01, label: 'Tool size Z (m)', group: 'EOAT', handle: { kind: 'rigSize', link: 'eoat', axis: 'z', frameY: -0.075 }, desc: 'Width of the vacuum plate, or how deep the clamp paddles are, dragged by the same orange dots on the tool.' },
    cupPitchX: { type: 'number', default: 0.1, min: 0.01, max: 0.5, step: 0.005, label: 'Cup pitch X (m)', group: 'EOAT', desc: 'Centre-to-centre spacing of the suction cups along the plate length. The plate fits as many as the pitch allows, so tightening it adds cups rather than moving them.' },
    cupPitchZ: { type: 'number', default: 0.1, min: 0.01, max: 0.5, step: 0.005, label: 'Cup pitch Z (m)', group: 'EOAT', desc: 'Centre-to-centre spacing of the suction cups across the plate width.' },
    cupMarginX: { type: 'number', default: 0.05, min: 0, max: 0.5, step: 0.005, label: 'Cup margin X (m)', group: 'EOAT', desc: 'Inset from each end of the plate before the first cup, so the grid does not run off the edge.' },
    cupMarginZ: { type: 'number', default: 0.05, min: 0, max: 0.5, step: 0.005, label: 'Cup margin Z (m)', group: 'EOAT', desc: 'Inset from each side of the plate before the first cup.' },
    cupsEnabled: { type: 'boolean', default: true, label: 'Suction cups', group: 'EOAT', desc: 'Draw the cup grid under the plate. Appearance only - the grip itself comes from the vacuum tag, not from the cups being visible.' },
    commandTag: { type: 'tag', dir: 'in', stType: 'INT', default: '', label: 'Command tag (job number)', group: 'Comms', desc: 'Which job to run: 1 is the first job, 2 the second and so on. Set it BEFORE pulsing execute. Leave it empty on a robot with one job: Execute then runs job 1. A robot with no jobs takes a waypoint row here instead (0 is home). A number with no job or row behind it is ignored, and the arm stays put rather than guessing.' },
    indexTag: { type: 'tag', dir: 'in', stType: 'INT', default: '', label: 'Index tag (for Move by index)', group: 'Comms', desc: 'How many waypoints past its first a Move by index step goes, or which slot a Move in pattern goes to: 0 is the first. The robot reads it when Execute starts the job, so the program can set the next slot while the job runs. With no tag here the index is 0.' },
    executeTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Execute tag (rising edge runs it)', group: 'Comms', desc: 'Pulse this false-to-true to start the job. It is edge-triggered, so holding it true does NOT repeat - drop it and raise it again for each job.' },
    doneTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Done tag (the last job has ended)', group: 'Comms', desc: 'Handshake back to the program: true once a job has ended, until the robot takes the next Execute. False before the first job and while the robot is in fault. A job that ends on a Blend move reports done as it rounds that corner, so the next job can carry straight on. To hold a start until the robot can take it, read Ready.' },
    readyTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Ready tag', group: 'Comms/Status', desc: 'True while the robot would take an Execute now: enabled, idle and not in fault. Interlock on it before sending a job.' },
    busyTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Busy tag', group: 'Comms/Status', desc: 'True from the Execute the robot takes until its job or move is over.' },
    homeTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'At home tag', group: 'Comms/Status', desc: 'True while the arm stands still at its first waypoint (Home). A blend passing through it does not count.' },
    faultTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Fault tag', group: 'Comms/Status', desc: 'True once a step of a job has failed (a Move whose waypoint is gone, a Wait for past its limit, a Vacuum set to Must hold that lifted nothing) or the safety stop has opened. The job stops there, Done and Ready read false, and Execute is ignored until Reset. Outputs and the vacuum stay as the job left them.' },
    resetTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Reset tag (rising edge clears a fault)', group: 'Comms/Status', desc: 'Pulse this false-to-true to clear a fault. The robot stays where it stopped, so run a job that takes it home. With no tag here, the next Execute clears the fault and starts.' },
    enableTag: { type: 'tag', dir: 'in', stType: 'BOOL', onlyWhenDriven: true, default: '', label: 'Enable tag', group: 'Comms', desc: 'The robot moves only while this is true. Drop it and the arm brakes to a stop where it is and the job holds, timers and all; raise it and the job carries on. Wire it to the cell being safe to work in. Until a program drives it, or with it empty, the robot is always enabled, so a merely-typed tag does not hold it.' },
    stopTag: { type: 'tag', dir: 'in', stType: 'BOOL', onlyWhenDriven: true, default: '', label: 'Safety stop tag (true while the circuit is closed)', group: 'Comms/Status', desc: 'The robot\'s stop circuit, wired as an E-stop chain is: true while closed. When it opens the arm brakes to a stop, the job holds at the step it was on, and the stop latches: Fault and Stopped read true until the circuit is closed again and Reset rises. Closing it does not move the arm; the next Execute for that job takes it up again at that step, and an Execute for another job starts that one. Until a program drives it the circuit counts as closed.' },
    stoppedTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Stopped tag', group: 'Comms/Status', desc: 'True from the moment the safety stop opens until Reset clears it, so a program can tell a stop from a failed step.' },
    gripperTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Vacuum tag', group: 'Comms', desc: 'For a robot with no jobs: grip or release the load, read continuously, so hold it true for the whole carry. A robot with jobs switches its own vacuum with Vacuum steps and ignores this.' },
    in1Tag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Input 1 tag', group: 'Comms/Robot signals', desc: 'A signal a job can wait on (a Wait for step). Robots have banks of these; wire the ones your jobs use.' },
    in2Tag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Input 2 tag', group: 'Comms/Robot signals', desc: 'A signal a job can wait on (a Wait for step).' },
    in3Tag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Input 3 tag', group: 'Comms/Robot signals', desc: 'A signal a job can wait on (a Wait for step).' },
    in4Tag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '', label: 'Input 4 tag', group: 'Comms/Robot signals', desc: 'A signal a job can wait on (a Wait for step).' },
    out1Tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Output 1 tag', group: 'Comms/Robot signals', desc: 'A signal a job switches (a Set step), to tell the program where it has got to. It holds its last value between jobs.' },
    out2Tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Output 2 tag', group: 'Comms/Robot signals', desc: 'A signal a job switches (a Set step).' },
    out3Tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Output 3 tag', group: 'Comms/Robot signals', desc: 'A signal a job switches (a Set step).' },
    out4Tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Output 4 tag', group: 'Comms/Robot signals', desc: 'A signal a job switches (a Set step).' },
    waypoints: { type: 'numberList', columns: POSE_COLUMNS, arity: 6, default: DEFAULT_POSES, rowNames: 'waypointNames', label: 'Waypoints', group: 'Motion', desc: 'The poses this robot knows, one row of six JOINT angles each - not a position in space, so the arm reaches a pose exactly as taught with no ambiguity about elbow or wrist. Name them, and jobs move to them by name. Pose the arm with the viewport gizmo and use Capture Pose to add one rather than typing angles.' },
    waypointNames: { type: 'string', default: 'Home\nPick\nPlace', hidden: true, label: 'Waypoint names' },
    blendWaypoints: { type: 'numberList', rowsOf: 'waypoints', arity: 1, default: [], label: 'Pass-through waypoints (robots without jobs)', group: 'Motion', desc: 'For a robot with no jobs: which waypoints are VIA points. The arm reports done before it reaches one, so the next move can start while it is still running and the corner is rounded instead of braked to a stop. Jobs say this on each Move step instead.' },
    blendDeg: { type: 'number', unit: '°', default: 12, min: 0, max: 60, step: 1, label: 'Corner blend', group: 'Motion', desc: 'How many joint degrees before a via point the arm starts cutting the corner. Larger rounds the path more and strays further from the taught pose; the arm caps it at a third of the move.' },
    lineSpeed: { type: 'number', default: 250, min: 1, max: 2000, step: 10, label: 'Line speed (mm/s)', group: 'Motion', desc: 'Top speed of the tool along a straight-line move (a Move whose Path is Straight). The tool slows where a joint would pass its own speed.' },
    lineBlend: { type: 'number', unit: 'mm', default: 20, min: 0, max: 500, step: 5, label: 'Line corner blend', group: 'Motion', desc: 'How far before the end of a straight-line move that blends the arm starts cutting the corner. The arm caps it at a third of the move.' },
    jobs: { type: 'numberList', arity: 5, default: [], program: { names: 'jobNames', ops: JOB_OPS }, label: 'Jobs', desc: 'The robot\'s own programs. The PLC runs one by number (the command tag) and the robot does the whole thing: moves, vacuum, waits, and the signals it sends back. A step row starts with its job number, counted from 1 as the command tag counts it. While the scene runs, the step being run is highlighted.' },
    jobNames: { type: 'string', default: '', hidden: true, label: 'Job names' },
    pattern: { type: 'numberList', rows: 1, columns: ['Along X', 'Along Z', 'Layers', 'Pitch X mm', 'Pitch Z mm', 'Layer mm', 'Turn °'], arity: 7, default: [[1, 1, 1, 0, 0, 0, 0]], label: 'Pattern', group: 'Motion', desc: 'A grid of places worked from one taught waypoint by Move in pattern steps: the slots of a pallet, layer on layer, or the cells of a rack. Counts along X and Z and the layers up, the pitch between slots, the layer height, and a turn about the vertical when the grid stands at an angle to the robot. X and Z are the robot\'s own axes. Slot 0 is the taught point; slots count along X first, then along Z, then up a layer. A negative pitch lays the grid the other way.' },
    payload: { type: 'numberList', rows: 1, columns: ['Length mm', 'Height mm', 'Width mm'], arity: 3, default: [[0, 0, 0]], label: 'Payload size', group: 'Motion', desc: 'The size of what the grip carries, hanging from the tool: along the robot\'s X, its height, along its Z. check-layout and Solve pose sweep it through every move made with the grip closed. When a product reaches the conveyor the robot picks from, that product is checked instead. 0 in any column: no payload set.' },
    pose: { type: 'numberList', rows: 1, columns: POSE_COLUMNS, arity: 6, default: [DEFAULT_POSES[0]], label: 'Idle pose', group: 'Start state', desc: 'The pose a freshly placed robot rests in, and where one waiting for its first Execute sits. It is the arm you see in a stopped scene, so set it to something that reads as parked rather than mid-cycle.' },
  },
  // The controller is the host's (ctx.robot): it reads the params above by name, runs the jobs, moves the arm and
  // writes the joints, the gripper, the vacuum lamp and the tags.
  step(ctx) {
    ctx.robot.step()
  },
})
