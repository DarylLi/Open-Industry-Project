// Layout check: does every part that is meant to sit on something actually sit on something?
//
// `validate-project`, `check-wiring` and `test-project` say nothing about geometry, so a scene can pass them
// all and still have every part misplaced. That is the most common failure in scene JSON written by an agent.
//
// It reports disconnection, not collision: on the correct demo scene a naive AABB overlap test flags 303 pairs,
// since the building encloses everything, cargo rides conveyors and much contact is intended (a blade stop seats
// inside a roller bed, a sensor overlaps its belt). The parts that legitimately overlap are the ones that declare
// the relationship (`snap.track`, `snap.mounts`, ...), and that declaration makes absence reportable: a part that
// says it seats onto a host, with no host near it, is wrong. No heuristics, no tolerance tuning.
//
// The collisions reported are a part standing in an interior building column (`columnSpacing`,
// core/building/buildingColumns.ts): solid floor-to-roof, nothing is ever meant to overlap it. Cargo is exempt, and so is
// anything flat on the floor (markings). The other is a solid in a conveying lane (the sixth warning below).
//
// The rest are warnings, never errors. The first: a conveyor's end placed against a spur's side. A spur is itself a merge and
// takes end joins only, so its guard stays closed there (endJoinSideFindings).
//
// The second: a box feed (a part with a `keepSpacing` param: the box spawner) dropping onto a belt
// whose run tag something drives, without being held with that belt. A program that stops the belt (accumulation, a
// release, Stop) then gets boxes stacked on the stopped belt at the drop point, or one dropped the instant it
// restarts onto the box still under the drop; see feedFindings. It needs to know which tags are driven (the
// program's outputs, a part's `out` tags), which only the caller can say, so it runs only when given `drivenTags`:
// a belt nobody drives runs on its own and is fine.
//
// The third: a conveyor's end placed close to mating another's end and not mated (a gap, a height step, a few
// degrees off). The snap engine is asked where the part would seat against its neighbour from where it stands, so
// a part placed by coordinates passes when the coordinates are the ones the snap gives (nearMissFindings).
//
// The fourth: a tilted conveyor. The run honours a part's pitch and roll for a rig's beams, zones and bodies, but a
// conveyor's joins, guards and flow are worked out level (tiltFindings).
//
// The fifth: two conveyors mated end to end that both discharge there. Cargo from each stops against the other's
// (found in nearMissFindings, which already asks the snap engine about each pair; flow/lineGraph.ts lists the same joins).
//
// The sixth: a fixed solid of one part standing in another's conveying lane, such as a pedestal placed over a
// conveyor's edge (laneFindings). Cargo runs into it, and a run shows only a jam or a load turned askew.
//
// The seventh: a robot whose arm passes through another part's solids at rest, at a waypoint or on a move its jobs
// make (robotFindings; core/robot/robotClearance.ts). The run drives an arm through a frame or a guard without a word.
//
// Not reported: `chain` and `edges` (peer relationships; one lone fence is not an error) and `surfaces` (the host
// half needs no guest).
//
// Registry-dependent: footprint and snap declaration resolve per package, so the scene's packages must be
// registered (true anywhere a scene is loaded).

import { getPackage } from './parts/partRegistry'
import { isCargoPackage } from './parts/partPackage'
import { packageParamSpecs, switchValue, visibleWhenHolds } from './packageParams'
import { bedOf, conveyorEndsOf, isConveyorLike, partFootprint, toLocalXZ, toWorldXZ } from './parts/partGeometry'
import { commsOn } from './conveyor/conveyorDirection'
import { INTERIOR_COLUMN_SIZE, interiorColumnHeight, interiorColumns } from './building/buildingColumns'
import { cargoView } from './frame'
import { isOutputEnd, snapConveyor } from './snap/snapConveyor'
import { dropTarget, lineGraph, MATED_MOVE, MATED_TURN } from './flow/lineGraph'
import { itemSize, namedProducts } from './heldStock'
import type { ParamValue } from './parts/partApi'
import { resolvePartParams } from './parts/partScript'
import { movedBy, restDecks } from './rig/rigDecks'
import { qApply, type RigParams } from './rig/rigPose'
import { rigSolids } from './rig/rigSolids'
import { isRobot, robotClashes, robotUnfollowableLines, ROBOT_LOAD } from './robot/robotClearance'
import type { PartInstance, SdkPartParams } from './types'

/**
 * Snap kinds that make a part a guest: it is placed onto a host, so having no host is a defect.
 * Read off the package's own declaration, which is why this needs no per-part-type special-casing.
 */
const GUEST_SNAPS = ['mounts', 'track', 'edgeMount'] as const

/** Human phrasing per guest kind, so the finding says what the part expected rather than naming a field. */
const EXPECTED: Record<(typeof GUEST_SNAPS)[number], string> = {
  mounts: 'mounts onto a host surface',
  track: 'seats into a conveyor bed',
  edgeMount: 'seats on a host deck edge',
}

/**
 * How close a host has to be to count as one. Generous: this check catches a part
 * placed nowhere near anything and ignores millimetre gaps. A tight tolerance would make it as noisy as a
 * collision test.
 */
const CONTACT_XZ = 0.15
const CONTACT_Y = 0.4

export interface LayoutFinding {
  partId: string
  partName?: string
  /** the package for a package part, else the part's type */
  packageId: string
  /** 'unseated': declares a host and has none. 'column': stands in an interior building column. 'feed': a box feed
   *  drops onto a driven belt without being held with it (a warning). 'endJoinSide': a conveyor's end meets the side
   *  of a bed that takes end joins only, a spur (a warning). 'nearMiss': a conveyor stands close to mating another
   *  and is not mated (a warning). 'tilted': a conveyor is pitched or rolled, and its joins, guards and
   *  flow are worked out level (a warning). 'headOn': two conveyors mated end to end both discharge there (a
   *  warning). 'inLane': a fixed solid stands in another part's conveying lane (a warning). 'robotClash': a robot's
   *  arm passes through another part's solids where its taught motion takes it (a warning). 'robotLine': a robot's job
   *  moves in a straight line its arm cannot follow, so the job stops at that step (a warning). */
  kind: 'unseated' | 'column' | 'feed' | 'endJoinSide' | 'nearMiss' | 'tilted' | 'headOn' | 'inLane' | 'robotClash' | 'robotLine'
  /** 'error' fails the CLI; 'warning' is reported and does not (unless --strict) */
  severity: 'error' | 'warning'
  detail: string
}

interface WorldBox {
  part: PartInstance
  x0: number
  x1: number
  z0: number
  z1: number
  y0: number
  y1: number
}

/**
 * A part's world-space bounding box. The footprint is local (and may be off-centre via `cx`), so the
 * four corners are taken through the part's own transform and re-bounded: an axis-aligned box of a
 * rotated part, which is what a proximity test wants.
 *
 * Null for anything with no footprint at all: groups, annotations, and any package that will not
 * resolve. A part we cannot measure must never become a finding, to avoid false positives.
 */
function worldBox(part: PartInstance): WorldBox | null {
  let fp: ReturnType<typeof partFootprint>
  try {
    fp = partFootprint(part)
  } catch {
    return null
  }
  if (!fp || (fp.hx === 0 && fp.hz === 0 && fp.y0 === 0 && fp.y1 === 0)) return null
  const cx = fp.cx ?? 0
  const cz = fp.cz ?? 0
  const xs: number[] = []
  const zs: number[] = []
  for (const lx of [cx - fp.hx, cx + fp.hx]) {
    for (const lz of [cz - fp.hz, cz + fp.hz]) {
      const w = toWorldXZ(part, lx, lz)
      xs.push(w.x)
      zs.push(w.z)
    }
  }
  const baseY = part.position?.[1] ?? 0
  return {
    part,
    x0: Math.min(...xs),
    x1: Math.max(...xs),
    z0: Math.min(...zs),
    z1: Math.max(...zs),
    y0: baseY + fp.y0,
    y1: baseY + fp.y1,
  }
}

/** Near enough to be a host: footprints meet or nearly meet in XZ, and the parts are at similar height. */
function inContact(a: WorldBox, b: WorldBox): boolean {
  const xzTouch =
    a.x0 - CONTACT_XZ < b.x1 && b.x0 - CONTACT_XZ < a.x1 && a.z0 - CONTACT_XZ < b.z1 && b.z0 - CONTACT_XZ < a.z1
  if (!xzTouch) return false
  // vertical: overlapping ranges, or a gap small enough to read as "resting on"
  const gap = Math.max(a.y0 - b.y1, b.y0 - a.y1)
  return gap < CONTACT_Y
}

/** The guest kinds this part's package declares, or an empty array. */
function guestKinds(part: PartInstance): (typeof GUEST_SNAPS)[number][] {
  if (part.type !== 'part' || typeof part.packageId !== 'string') return []
  const snap = getPackage(part.packageId)?.snap
  if (!snap) return []
  return GUEST_SNAPS.filter((k) => snap[k] !== undefined)
}

/**
 * Can this part be a host? Two exclusions, both found against the real demo scene:
 *
 * The building encloses the whole scene, so with it eligible nothing is ever reported (a blade stop displaced
 * 20 m from its conveyor came back clean). Cargo is passing traffic: a sensor isn't seated because a box slid
 * under it.
 *
 * Everything else is eligible, including parts that declare nothing: requiring `snap.surfaces` flagged demo
 * sensors seated at zero gap on posts built from `oip.shape`. The declaration says what the guest needs, not
 * what may carry it.
 */
function canHost(part: PartInstance): boolean {
  if (part.type === 'building') return false
  return cargoView(part) === null
}

export interface LayoutCheckOptions {
  /** Tags something drives: the program's outputs and parts' `out` tags (plc/wiring.ts `WiredTag` writers /
   *  programWrites). Given, the box-feed check runs; omitted, it is skipped, since a belt's run tag gates it only
   *  once driven and without this a merely-named tag would read as a stopping belt. */
  drivenTags?: ReadonlySet<string>
  /** Was the program seen driving `feedTag` on while `beltTag` was off? True is evidence ({@link exerciseProgram},
   *  as scripts/check-layout.mjs runs it); false or undefined says nothing was seen. A feed gated by
   *  its own tag, different from its belt's, is reported only on that evidence: its tag may well imply the belt's
   *  (the demo's `LoadFlex` is on only while the line, and so the flex, runs), which no static read can tell. */
  feedRunsWithoutBelt?: (feedTag: string, beltTag: string) => boolean | undefined
}

/** What {@link exerciseProgram} drives: a compiled program's link (plc/link/plcLink.ts LocalPlcLink), structurally. */
export interface ExercisableProgram {
  readonly inputs: readonly string[]
  /** the program's variables by the scene's tag names. Each read may build every value the program holds. */
  readonly tagView: Readonly<Record<string, unknown>>
  /** reads just `names` from the program's memory, in their order (LocalPlcLink.tagReader); null when it cannot */
  tagReader?(names: readonly string[]): (() => readonly unknown[]) | null
  step(inputs: Readonly<Record<string, boolean | number>>, dt: number): unknown
}

/** what one scan saw of a recorded tag */
const ON = 1
const OFF = 2

/**
 * Run a program for `scans` scans with its BOOL and numeric inputs flipped at random (seeded, so a run repeats; each
 * input changes about every 3 s of scans, so timers get to run out between changes) and answer, from what was seen,
 * whether it ever drove tag `a` on while tag `b` was off: the {@link LayoutCheckOptions.feedRunsWithoutBelt}
 * evidence. A "no" means nothing was seen, not that it cannot happen. Mutates the program's state: give it a link of
 * its own.
 *
 * Only the tags in `record` are kept, read each scan from the program's memory. Recording every value instead took
 * 70 times as long as the scans themselves on a program of 13,000 values, and a site program holds half a million. A
 * tag left out of `record` was never seen, so a question about it answers false. The layout check asks only about
 * driven tags, so it records those.
 */
export function exerciseProgram(link: ExercisableProgram, scanSeconds: number, record: Iterable<string>, scans = 4000): (a: string, b: string) => boolean {
  let seed = 0x2545f491
  const rnd = (): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296
  const inputs: Record<string, boolean | number> = {}
  // one read of the view for all of them: each read may build the whole table
  const start = link.tagView
  for (const name of link.inputs) {
    const v = start[name]
    if (typeof v === 'boolean' || typeof v === 'number') inputs[name] = v
  }
  const flipped = Object.keys(inputs)
  const tags = [...new Set(record)]
  const column = new Map(tags.map((name, i) => [name, i]))
  const read = link.tagReader?.(tags) ?? null
  // scan i's tag j is at i * tags.length + j: ON, OFF, or 0 for anything else
  const seen = new Uint8Array(scans * tags.length)
  for (let i = 0; i < scans; i++) {
    for (const name of flipped) {
      if (rnd() >= 0.03) continue
      inputs[name] = typeof inputs[name] === 'boolean' ? !inputs[name] : Math.round(rnd() * 100) / 10
    }
    link.step(inputs, scanSeconds)
    const values: readonly unknown[] = read ? read() : tagsOf(link.tagView, tags)
    for (let j = 0; j < tags.length; j++) seen[i * tags.length + j] = values[j] === true ? ON : values[j] === false ? OFF : 0
  }
  const memo = new Map<string, boolean>()
  return (a, b) => {
    const ja = column.get(a)
    const jb = column.get(b)
    if (ja === undefined || jb === undefined) return false
    const key = `${a}\u0000${b}`
    let hit = memo.get(key)
    if (hit === undefined) {
      hit = false
      for (let i = 0; i < scans && !hit; i++) hit = seen[i * tags.length + ja] === ON && seen[i * tags.length + jb] === OFF
      memo.set(key, hit)
    }
    return hit
  }
}

/** `names`' values from one read of a view */
function tagsOf(view: Readonly<Record<string, unknown>>, names: readonly string[]): unknown[] {
  return names.map((name) => view[name])
}

/**
 * Report every part that declares it seats onto a host and has none (and, given `drivenTags`, every box feed that
 * is not held with the driven belt it drops onto).
 *
 * A part's own children/parent are not excluded: soft parenting follows a mount rather than replacing
 * it, so a mounted sensor is still expected to be geometrically near the thing it is parented to.
 */
/** The size (x, height, z, m) of what a robot's grip carries, as check-layout's robot check hangs it under the tool:
 *  the tallest product of the lines it picks from, else the robot's own `payload` param. Null when neither names one. */
export function robotLoadOf(parts: readonly PartInstance[], robotId: string): [number, number, number] | null {
  const robot = parts.find((p) => p.id === robotId)
  return productReach(parts).carried(robotId)?.size ?? (robot ? robotPayload(robot) : null)
}

/** a robot's `payload` param as a size in m (x, height, z), or null when it sets none (any column 0) */
function robotPayload(robot: PartInstance): [number, number, number] | null {
  const raw = robot.type === 'part' ? (robot.params as Record<string, unknown> | undefined)?.payload : undefined
  const row = Array.isArray(raw) && Array.isArray(raw[0]) ? (raw[0] as unknown[]) : null
  if (!row || row.length < 3 || !row.slice(0, 3).every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)) return null
  return [(row[0] as number) / 1000, (row[1] as number) / 1000, (row[2] as number) / 1000]
}

export function checkLayout(parts: readonly PartInstance[], options: LayoutCheckOptions = {}): LayoutFinding[] {
  const boxes: WorldBox[] = []
  for (const p of parts) {
    const b = worldBox(p)
    if (b) boxes.push(b)
  }

  const findings: LayoutFinding[] = []
  for (const box of boxes) {
    const kinds = guestKinds(box.part)
    if (kinds.length === 0) continue // guestKinds already proved this is a package part
    const hosted = boxes.some((other) => other !== box && canHost(other.part) && inContact(box, other))
    if (hosted) continue
    const name = typeof box.part.name === 'string' && box.part.name !== '' ? box.part.name : undefined
    findings.push({
      partId: box.part.id,
      ...(name !== undefined ? { partName: name } : {}),
      packageId: (box.part as { packageId: string }).packageId,
      kind: 'unseated',
      severity: 'error',
      detail: `${EXPECTED[kinds[0]!]}, but nothing is within reach of it`,
    })
  }
  findings.push(...columnFindings(parts))
  findings.push(...endJoinSideFindings(parts))
  findings.push(...nearMissFindings(boxes))
  findings.push(...tiltFindings(parts))
  const products = productReach(parts)
  findings.push(...laneFindings(parts, boxes, products))
  findings.push(...robotFindings(parts, products))
  if (options.drivenTags) findings.push(...feedFindings(parts, options.drivenTags, options.feedRunsWithoutBelt))
  return findings.sort((a, b) => a.partId.localeCompare(b.partId) || a.kind.localeCompare(b.kind))
}

/** a pitch or roll under this (rad) is level */
const LEVEL = 1e-3

/**
 * Every tilted conveyor. The run builds a rig's beams, zones, bodies and decks at the part's pitch and roll
 * (rotationX, rotationZ), so a tilted sensor or machine works as drawn. A conveyor is the exception: its joins,
 * guard runs and flow are worked out level, and a part that is not a rig is built from its yaw alone. Cargo is
 * exempt: its body carries its full orientation.
 */
function tiltFindings(parts: readonly PartInstance[]): LayoutFinding[] {
  const out: LayoutFinding[] = []
  for (const p of parts) {
    if (p.type !== 'part' || (Math.abs(p.rotationX ?? 0) < LEVEL && Math.abs(p.rotationZ ?? 0) < LEVEL)) continue
    const pkg = getPackage(p.packageId)
    if (!pkg || isCargoPackage(pkg)) continue
    const rig = pkg.geometry.kind === 'rig'
    if (pkg.geometry.kind === 'rig' && !pkg.geometry.links.some((l) => l.conveys)) continue
    const name = typeof p.name === 'string' && p.name !== '' ? p.name : undefined
    out.push({
      partId: p.id,
      ...(name !== undefined ? { partName: name } : {}),
      packageId: p.packageId,
      kind: 'tilted',
      severity: 'warning',
      detail: rig
        ? 'is pitched or rolled, and it conveys: its deck is built at the tilt, but its joins, guards and flow are worked out level. Slope a conveyor with its own params'
        : 'is pitched or rolled, and the run builds this part from its position and yaw only, so it works as if level. Shape it with its own params',
    })
  }
  return out
}

/** past this snap cost (m moved at the mating end, plus the engine's weights for a turn and a height step) the two
 *  are apart on purpose */
const NEAR_MISS = 0.15

/**
 * Every pair of conveyors that stand close to mating and are not mated. For each conveyor near another, the
 * conveyor engine answers where it would seat against that neighbour from its own pose. No answer, or a costly
 * one, means they are apart. An answer that leaves it where it is means they are mated. A cheap answer that moves
 * it is the finding: cargo crosses a gap or a step there, and the guards do not open for a join that is not one.
 * A body standing over the other's bed (an overlap the engine treats by its own rule) is left alone, and so is an
 * end at another's flank. One finding a pair, on the part the smaller move would fix.
 */
function nearMissFindings(boxes: readonly WorldBox[]): LayoutFinding[] {
  const conveyors = boxes.filter((b) => isConveyorLike(b.part))
  const best = new Map<string, { part: PartInstance; other: PartInstance; cost: number; move: number; turn: number; join: string }>()
  // mated end to end with both ends discharging: cargo from each stops against the other's
  const headOn = new Map<string, { part: PartInstance; other: PartInstance; at: string }>()
  for (const a of conveyors) {
    for (const b of conveyors) {
      if (a === b || !inContact(a, b)) continue
      const p = a.part
      let c: ReturnType<typeof snapConveyor>
      try {
        c = snapConveyor(p, { position: [p.position[0], p.position[1], p.position[2]], rotationY: p.rotationY }, b.part)
      } catch {
        continue
      }
      // end to end only: how far a merging end stands off a flank is the layout's choice (a guard, a flange)
      if (c === null || c.override || c.cost > NEAR_MISS || c.join?.includes('flank')) continue
      const move = Math.hypot(c.pose.position[0] - p.position[0], c.pose.position[1] - p.position[1], c.pose.position[2] - p.position[2])
      const d = (c.pose.rotationY - p.rotationY) % (2 * Math.PI)
      const turn = Math.abs(d > Math.PI ? d - 2 * Math.PI : d < -Math.PI ? d + 2 * Math.PI : d)
      const key = p.id < b.part.id ? `${p.id}\u0000${b.part.id}` : `${b.part.id}\u0000${p.id}`
      // mated from either side is mated: the pair is then never a finding
      if (move <= MATED_MOVE && turn <= MATED_TURN) {
        best.set(key, { part: p, other: b.part, cost: -1, move, turn, join: '' })
        const ends = /^(front|back) -> end:(front|back)$/.exec(c.join ?? '')
        if (ends && isOutputEnd(p, ends[1] as 'front' | 'back') && isOutputEnd(b.part, ends[2] as 'front' | 'back') && !headOn.has(key)) {
          const [first, second] = p.id < b.part.id ? [p, b.part] : [b.part, p]
          headOn.set(key, { part: first, other: second, at: [c.junction.x, c.junction.y, c.junction.z].map((v) => Math.round(v * 1000) / 1000 || 0).join(', ') })
        }
        continue
      }
      const had = best.get(key)
      if (had === undefined || (had.cost >= 0 && c.cost < had.cost)) best.set(key, { part: p, other: b.part, cost: c.cost, move, turn, join: c.join ?? '' })
    }
  }
  const out: LayoutFinding[] = []
  for (const f of headOn.values()) {
    const name = typeof f.part.name === 'string' && f.part.name !== '' ? f.part.name : undefined
    const otherName = typeof f.other.name === 'string' && f.other.name !== '' ? `${f.other.name} (${f.other.id})` : f.other.id
    out.push({
      partId: f.part.id,
      ...(name !== undefined ? { partName: name } : {}),
      packageId: f.part.type === 'part' ? f.part.packageId : f.part.type,
      kind: 'headOn',
      severity: 'warning',
      detail: `discharges into the discharging end of ${otherName} at (${f.at}): cargo from each stops against the other's. Turn one of them round, or reverse it`,
    })
  }
  for (const f of best.values()) {
    if (f.cost < 0) continue
    const name = typeof f.part.name === 'string' && f.part.name !== '' ? f.part.name : undefined
    const otherName = typeof f.other.name === 'string' && f.other.name !== '' ? `${f.other.name} (${f.other.id})` : f.other.id
    const off = [`${Math.round(f.move * 1000)} mm`, ...(f.turn > MATED_TURN ? [`${Math.round((f.turn * 1800) / Math.PI) / 10} deg`] : [])].join(' and ')
    out.push({
      partId: f.part.id,
      ...(name !== undefined ? { partName: name } : {}),
      packageId: f.part.type === 'part' ? f.part.packageId : f.part.type,
      kind: 'nearMiss',
      severity: 'warning',
      detail: `stands ${off} from mating ${otherName}${f.join ? ` (${f.join})` : ''}: snap it onto that conveyor, or move it further off if the gap is meant`,
    })
  }
  return out
}

/** a solid reaching less than this into a deck in plan touches its edge (m) */
const LANE_INSET = 0.02
/** a solid whose top is this little above the deck top is ridden over like a seam (m) */
const LANE_RISE = 0.002
/** a solid starting higher than this above the deck top spans the lane overhead rather than standing in it, when no
 *  product taller than this is known to reach the lane (m) */
const LANE_STANDS = 0.05

interface TallestProduct {
  id: string
  height: number
  /** its size: x, height, z (m) */
  size: [number, number, number]
}

/**
 * The tallest product named anywhere in the scene, and a lookup of the tallest one that reaches each conveying part.
 * A product reaches every part of the line its feed or magazine is on: the parts the line graph joins to it, through
 * conveyors, ports, robots and sinks. Products are what the parts' product params name (a spawner's, a magazine's),
 * at their stored settings. The lookup builds the line graph the first time it is asked. `carried` is what a robot's
 * grip takes: the tallest product that flows into a part it picks from.
 */
function productReach(parts: readonly PartInstance[]): { tallest: number; of: (partId: string) => TallestProduct | null; carried: (robotId: string) => TallestProduct | null } {
  const sizes = new Map<string, [number, number, number] | null>()
  const sizeOf = (id: string, params: SdkPartParams): [number, number, number] | null => {
    const key = `${id}\u0000${JSON.stringify(params)}`
    if (!sizes.has(key)) sizes.set(key, itemSize(id, params))
    return sizes.get(key)!
  }
  const named = new Map<string, TallestProduct>()
  let tallest = 0
  for (const p of parts) {
    if (p.type !== 'part') continue
    const pkg = getPackage(p.packageId)
    if (!pkg) continue
    for (const product of namedProducts(p, pkg)) {
      const size = sizeOf(product.id, product.params)
      const height = size?.[1] ?? null
      if (height === null || height <= (named.get(p.id)?.height ?? 0)) continue
      named.set(p.id, { id: product.id, height, size: size! })
      tallest = Math.max(tallest, height)
    }
  }
  let joins: ReturnType<typeof lineGraph>['joins'] | null = null
  /** the tallest product per part, over the groups the joins make: what one feed makes reaches its group */
  const tallestBy = (): Map<string, TallestProduct> => {
    joins ??= lineGraph(parts).joins
    const up = new Map<string, string>()
    const root = (id: string): string => {
      let r = id
      while (up.has(r) && up.get(r) !== r) r = up.get(r)!
      up.set(id, r)
      return r
    }
    for (const j of joins) {
      const a = root(j.from)
      const b = root(j.to)
      if (a !== b) up.set(a, b)
    }
    const byRoot = new Map<string, TallestProduct>()
    for (const [id, t] of named) {
      const r = root(id)
      if (t.height > (byRoot.get(r)?.height ?? 0)) byRoot.set(r, t)
    }
    const out = new Map<string, TallestProduct>()
    for (const p of parts) {
      const t = byRoot.get(root(p.id))
      if (t) out.set(p.id, t)
    }
    return out
  }
  let byPart: Map<string, TallestProduct> | null = null
  const of = (partId: string): TallestProduct | null => (byPart ??= tallestBy()).get(partId) ?? null
  // What a robot's grip takes: the products that flow into the parts it picks from, following the joins the way cargo
  // travels (through other robots too). Not the whole line the pick part is on: cargo leaves a cell on lines the
  // robot never picks from (the cases it fills, the pallet they go on), and those products are not in its grip.
  let upstream: Map<string, string[]> | null = null
  const fedBy = new Map<string, TallestProduct | null>()
  const into = (partId: string): TallestProduct | null => {
    if (fedBy.has(partId)) return fedBy.get(partId)!
    joins ??= lineGraph(parts).joins
    if (!upstream) {
      upstream = new Map()
      for (const j of joins) upstream.set(j.to, [...(upstream.get(j.to) ?? []), j.from])
    }
    let best: TallestProduct | null = null
    const seen = new Set([partId])
    const queue = [partId]
    while (queue.length > 0) {
      const id = queue.shift()!
      const t = named.get(id)
      if (t && t.height > (best?.height ?? 0)) best = t
      for (const from of upstream.get(id) ?? []) {
        if (seen.has(from)) continue
        seen.add(from)
        queue.push(from)
      }
    }
    fedBy.set(partId, best)
    return best
  }
  const carried = (robotId: string): TallestProduct | null => {
    joins ??= lineGraph(parts).joins
    let best: TallestProduct | null = null
    for (const j of joins) {
      if (j.kind !== 'picks' || j.to !== robotId) continue
      const t = into(j.from)
      if (t && t.height > (best?.height ?? 0)) best = t
    }
    return best
  }
  return { tallest, of, carried }
}

/** a part's pose taken without its tilt, which is level for every part this check reads */
const level = (p: PartInstance): boolean => Math.abs(p.rotationX ?? 0) < LEVEL && Math.abs(p.rotationZ ?? 0) < LEVEL

/** A rig part's fixed collision solids at rest, each as its eight world corners. Left out: side guards and rails
 *  (a neighbour's guard at a join is trimmed by the run), links a joint moves (a pusher, a robot's arm), posable rows. */
function fixedSolids(part: PartInstance): { link: string; corners: [number, number, number][] }[] {
  if (part.type !== 'part') return []
  const pkg = getPackage(part.packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return []
  const geo = pkg.geometry
  const params = resolvePartParams(pkg.params, (part.params ?? {}) as Record<string, ParamValue>) as unknown as RigParams
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const moves = movedBy(geo)
  const out: { link: string; corners: [number, number, number][] }[] = []
  for (const s of rigSolids(geo, params, params as unknown as Record<string, unknown>)) {
    const l = byName.get(s.link)
    if (!l || l.sideGuard || l.sideRail || s.posable || moves(l)) continue
    const corners: [number, number, number][] = []
    for (let i = 0; i < 8; i++) {
      const c = qApply(s.quat, [i & 1 ? s.he[0] : -s.he[0], i & 2 ? s.he[1] : -s.he[1], i & 4 ? s.he[2] : -s.he[2]])
      const w = toWorldXZ(part, c[0] + s.pos[0], c[2] + s.pos[2])
      corners.push([w.x, part.position[1] + c[1] + s.pos[1], w.z])
    }
    out.push({ link: s.link, corners })
  }
  return out
}

/** the spacing of the points a drawn conveyor's surface is read at under a solid (m) */
const LANE_STEP = 0.05

/**
 * Every part with a fixed solid standing in another part's conveying lane: a pedestal, a frame or a machine placed
 * so it reaches over a conveyor's deck. Cargo riding the deck runs into it, and the run shows only a jam or a load
 * turned askew. The lane is each level `conveys` deck of a rig at rest, in plan, from its top up. A conveyor drawn
 * from its bed (a built-in belt) has no decks, and its lane is its bed's conveying surface, read every LANE_STEP under
 * the solid. A solid counts when it rises above the deck top, reaches more than LANE_INSET into the deck in plan, and
 * starts within LANE_STANDS of the top, or higher but under the tallest product that reaches the conveyor
 * ({@link productReach}). Which parts reach a lane is read from their solids, not their footprint: a machine from a
 * model has the plan of its bed as its footprint, and its body (an operator panel) can stand well outside it.
 * check-part reports the same of a part's own solids (rig/rigDecks.ts laneObstructions). Left out: cargo, a part that
 * seats onto a host (a sensor, a blade stop or a transfer seated in a bed declares that it belongs there), and what
 * {@link fixedSolids} leaves out.
 */
function laneFindings(parts: readonly PartInstance[], boxes: readonly WorldBox[], products: ReturnType<typeof productReach>): LayoutFinding[] {
  const boxOf = new Map(boxes.map((b) => [b.part.id, b]))
  const out: LayoutFinding[] = []
  /** whether a solid starting `gap` above a lane's top stands in it: under LANE_STANDS always, and under the tallest
   *  product that reaches `host`. The line graph is built only when a solid hangs in between. */
  const blocks = (host: PartInstance, gap: number): boolean =>
    gap <= LANE_STANDS || (gap < products.tallest && gap < (products.of(host.id)?.height ?? 0))
  // a part's fixed solids and the world box around them, worked out once
  const reachOf = new Map<string, { solids: ReturnType<typeof fixedSolids>; box: WorldBox | null }>()
  const reach = (other: PartInstance): { solids: ReturnType<typeof fixedSolids>; box: WorldBox | null } => {
    let r = reachOf.get(other.id)
    if (r) return r
    const solids = fixedSolids(other)
    let box: WorldBox | null = null
    for (const s of solids) {
      for (const c of s.corners) {
        box ??= { part: other, x0: c[0], x1: c[0], z0: c[2], z1: c[2], y0: c[1], y1: c[1] }
        box.x0 = Math.min(box.x0, c[0])
        box.x1 = Math.max(box.x1, c[0])
        box.z0 = Math.min(box.z0, c[2])
        box.z1 = Math.max(box.z1, c[2])
        box.y0 = Math.min(box.y0, c[1])
        box.y1 = Math.max(box.y1, c[1])
      }
    }
    reachOf.set(other.id, (r = { solids, box }))
    return r
  }
  for (const host of parts) {
    if (host.type !== 'part' || !level(host)) continue
    const pkg = getPackage(host.packageId)
    if (!pkg || isCargoPackage(pkg)) continue
    const hb = boxOf.get(host.id)
    if (!hb) continue
    // a rig's level decks; with none, a drawn conveyor's bed
    const rigged = pkg.geometry.kind === 'rig' && pkg.geometry.links.some((l) => l.conveys)
    const params = rigged ? (resolvePartParams(pkg.params, (host.params ?? {}) as Record<string, ParamValue>) as unknown as RigParams) : null
    const decks = rigged && pkg.geometry.kind === 'rig' ? restDecks(pkg.geometry, params!) : []
    const bed = !rigged ? bedOf(host) : null
    if (decks.length === 0 && !bed) continue
    for (const other of parts) {
      if (other === host || other.type !== 'part' || !level(other) || guestKinds(other).length > 0) continue
      if (!boxOf.has(other.id) || cargoView(other) !== null) continue
      const { solids, box: ob } = reach(other)
      if (!ob || !inContact(hb, ob)) continue
      const hit = (() => {
        for (const s of solids) {
          // the solid's box in the host's frame, where its decks are boxes
          const min = [Infinity, Infinity, Infinity]
          const max = [-Infinity, -Infinity, -Infinity]
          for (const c of s.corners) {
            const l = toLocalXZ(host, c[0], c[2])
            const p = [l.x, c[1] - host.position[1], l.z]
            for (let k = 0; k < 3; k++) {
              min[k] = Math.min(min[k]!, p[k]!)
              max[k] = Math.max(max[k]!, p[k]!)
            }
          }
          for (const d of decks) {
            const top = d.box.max[1]
            if (max[1]! <= top + LANE_RISE) continue
            const ix = Math.min(max[0]!, d.box.max[0]) - Math.max(min[0]!, d.box.min[0])
            const iz = Math.min(max[2]!, d.box.max[2]) - Math.max(min[2]!, d.box.min[2])
            if (ix <= LANE_INSET || iz <= LANE_INSET || !blocks(host, min[1]! - top)) continue
            return { link: s.link, deck: `deck "${d.name}"`, inset: Math.min(ix, iz), top: max[1]! - top, gap: min[1]! - top }
          }
          if (bed) {
            // the surface under the solid, LANE_INSET in from its sides, so a solid that only touches the edge of
            // the lane is left out as a deck's is
            const x0 = min[0]! + LANE_INSET, x1 = max[0]! - LANE_INSET
            const z0 = min[2]! + LANE_INSET, z1 = max[2]! - LANE_INSET
            if (x0 > x1 || z0 > z1) continue
            const nx = Math.min(Math.ceil((x1 - x0) / LANE_STEP), 200)
            const nz = Math.min(Math.ceil((z1 - z0) / LANE_STEP), 200)
            let rise: number | null = null
            let gap = Infinity
            for (let i = 0; i <= nx; i++) {
              for (let k = 0; k <= nz; k++) {
                const lx = nx === 0 ? x0 : x0 + ((x1 - x0) * i) / nx
                const lz = nz === 0 ? z0 : z0 + ((z1 - z0) * k) / nz
                const surface = bed.surfaceAt(host, lx, lz)
                if (!surface) continue
                const top = surface.y - host.position[1]
                if (max[1]! <= top + LANE_RISE || !blocks(host, min[1]! - top)) continue
                rise = Math.max(rise ?? 0, max[1]! - top)
                gap = Math.min(gap, min[1]! - top)
              }
            }
            if (rise !== null) {
              // how far it reaches in, as for a deck: its overlap with the bed's plan, the less of the two ways
              const fp = bed.footprint(host)
              const ix = Math.min(max[0]!, (fp.cx ?? 0) + fp.hx) - Math.max(min[0]!, (fp.cx ?? 0) - fp.hx)
              const iz = Math.min(max[2]!, (fp.cz ?? 0) + fp.hz) - Math.max(min[2]!, (fp.cz ?? 0) - fp.hz)
              return { link: s.link, deck: '', inset: Math.min(ix, iz), top: rise, gap }
            }
          }
        }
        return null
      })()
      if (!hit) continue
      const overhead = hit.gap > LANE_STANDS ? products.of(host.id) : null
      const name = typeof other.name === 'string' && other.name !== '' ? other.name : undefined
      const hostName = typeof host.name === 'string' && host.name !== '' ? `${host.name} (${host.id})` : host.id
      const mm = (v: number): string => `${Math.round(v * 1000)} mm`
      out.push({
        partId: other.id,
        ...(name !== undefined ? { partName: name } : {}),
        packageId: other.packageId,
        kind: 'inLane',
        severity: 'warning',
        detail: overhead
          ? `its solid "${hit.link}" hangs ${mm(hit.gap)} above the lane of ${hostName}${hit.deck ? ` (${hit.deck})` : ''}, ${mm(hit.inset)} into it, and ${getPackage(overhead.id)?.name ?? overhead.id} (${overhead.id}), ${mm(overhead.height)} tall, reaches that conveyor: it runs into the solid. Raise it clear of the product or move it out of the lane`
          : `its solid "${hit.link}" stands ${mm(hit.inset)} into the lane of ${hostName}${hit.deck ? ` (${hit.deck})` : ''} and ${mm(hit.top)} above its top: cargo riding that conveyor runs into it. Move it clear of the lane`,
      })
    }
  }
  return out
}

/**
 * Every robot whose arm passes through another part's solids where its taught motion takes it: its idle pose, a
 * waypoint, a pattern slot or a move between them (core/robot/robotClearance.ts), and every robot that carries its
 * load through one: the tallest product of the lines it picks from (its `payload` param when none reaches it), on the
 * moves its jobs make while the grip is closed. One finding per robot, naming each part it hits with the first pose that does. The run drives
 * the arm, and the load it holds, through the solid without a word, so only this check and a picture show it.
 */
function robotFindings(parts: readonly PartInstance[], products: ReturnType<typeof productReach>): LayoutFinding[] {
  const out: LayoutFinding[] = []
  for (const robot of parts) {
    if (robot.type !== 'part' || !level(robot) || !isRobot(robot)) continue
    // what reaches it on the line graph is what it carries; with nothing reaching it, its declared payload
    const load = products.carried(robot.id)?.size ?? robotPayload(robot)
    const clashes = robotClashes(robot, parts, load)
    const name = typeof robot.name === 'string' && robot.name !== '' ? robot.name : undefined
    const lines = robotUnfollowableLines(robot, load)
    if (lines.length > 0) {
      out.push({
        partId: robot.id,
        ...(name !== undefined ? { partName: name } : {}),
        packageId: robot.packageId,
        kind: 'robotLine',
        severity: 'warning',
        detail: `${lines.join('; ')}. The job stops at that step when it runs: teach the waypoint where the arm can reach it along the line, or make the move a joint move`,
      })
    }
    if (clashes.length === 0) continue
    const byPart = new Map<string, typeof clashes>()
    for (const c of clashes) {
      const list = byPart.get(c.partId) ?? []
      list.push(c)
      byPart.set(c.partId, list)
    }
    const nameOf = (id: string): string => {
      const p = parts.find((q) => q.id === id)
      return typeof p?.name === 'string' && p.name !== '' ? `${p.name} (${id})` : id
    }
    const each = [...byPart].map(([id, list]) => {
      const first = list[0]!
      const poses = new Set(list.map((c) => c.where)).size
      const who = first.link === ROBOT_LOAD ? 'the load it carries passes' : `its link "${first.link}" passes`
      return `${who} through the solid "${first.solid}" of ${nameOf(id)} ${first.where}${poses > 1 ? ` (and in ${poses - 1} more ${poses - 1 === 1 ? 'pose' : 'poses'} of its motion)` : ''}`
    })
    out.push({
      partId: robot.id,
      ...(name !== undefined ? { partName: name } : {}),
      packageId: robot.packageId,
      kind: 'robotClash',
      severity: 'warning',
      detail: `${each.join('; ')}. The run moves the arm and its load through it without stopping: move the robot clear, or teach a rest pose and waypoints that keep them out of it`,
    })
  }
  return out
}

/** a part must clear a column face by more than this to be reported; touching is not standing in it */
const COLUMN_TOUCH = 0.01
/** thinner than this (m) and a part is flat on the floor - a marking under a column is not a clash */
const FLAT = 0.05

/**
 * Every part whose footprint an interior column passes through. Tested in the part's frame, not with
 * axis-aligned world boxes: a conveyor run diagonally across a bay has a world box covering most of the bay
 * and would otherwise be reported against columns it passes metres away from.
 */
function columnFindings(parts: readonly PartInstance[]): LayoutFinding[] {
  const building = parts.find((p) => p.type === 'building')
  if (!building || building.type !== 'building') return []
  const cols = interiorColumns(building)
  if (cols.length === 0) return []
  const baseY = building.position[1]
  const topY = baseY + interiorColumnHeight(building)
  const world = cols.map((c) => toWorldXZ(building, c.x, c.z))
  const half = INTERIOR_COLUMN_SIZE / 2 - COLUMN_TOUCH
  const out: LayoutFinding[] = []
  for (const part of parts) {
    if (part.type === 'building' || cargoView(part) !== null) continue
    let fp: ReturnType<typeof partFootprint>
    try {
      fp = partFootprint(part)
    } catch {
      continue
    }
    if (!fp || fp.y1 - fp.y0 < FLAT) continue
    const py = part.position?.[1] ?? 0
    if (py + fp.y1 <= baseY || py + fp.y0 >= topY) continue
    const cx = fp.cx ?? 0
    const cz = fp.cz ?? 0
    // separating-axis test of two rectangles in the part's frame: the footprint, and the column square
    // turned by the difference of the two yaws
    const th = building.rotationY - part.rotationY
    const c = Math.abs(Math.cos(th))
    const sn = Math.abs(Math.sin(th))
    const colReach = half * (c + sn) // the column's half-extent along either part axis
    const hit = world.find((w) => {
      const l = toLocalXZ(part, w.x, w.z)
      const dx = l.x - cx
      const dz = l.z - cz
      if (Math.abs(dx) >= fp.hx + colReach || Math.abs(dz) >= fp.hz + colReach) return false
      // ...and along the column's own axes, where the footprint's reach depends on the turn
      const ca = Math.cos(th)
      const sa = Math.sin(th)
      const du = dx * ca - dz * sa
      const dv = dx * sa + dz * ca
      return Math.abs(du) < half + fp.hx * c + fp.hz * sn && Math.abs(dv) < half + fp.hx * sn + fp.hz * c
    })
    if (!hit) continue
    const name = typeof part.name === 'string' && part.name !== '' ? part.name : undefined
    out.push({
      partId: part.id,
      ...(name !== undefined ? { partName: name } : {}),
      packageId: part.type === 'part' ? part.packageId : part.type,
      kind: 'column',
      severity: 'error',
      detail: `stands in the building column at (${hit.x.toFixed(1)}, ${hit.z.toFixed(1)})`,
    })
  }
  return out
}

/** an end faces into a bed's side when its outward direction is within this of the side's inward normal (cos 45°) */
const FACING = Math.SQRT1_2

/**
 * Conveyor ends placed against the side of a bed that takes end joins only (ConveyorBed.endJoinsOnly: a spur, which is
 * itself a merge). Its guard stays closed where another conveyor's end meets its side (guardOpenings.ts), and cargo
 * fed there stops at the guard. The snap engine never seats a side merge there, so this is a part placed by hand or
 * by a script. A warning, since the layout may be meant as a sketch.
 */
function endJoinSideFindings(parts: readonly PartInstance[]): LayoutFinding[] {
  const out: LayoutFinding[] = []
  for (const spur of parts) {
    const bed = bedOf(spur)
    if (!bed?.endJoinsOnly) continue
    const host = bed.guardHost(spur)
    if (!host) continue
    for (const other of parts) {
      if (other === spur || !isConveyorLike(other)) continue
      const meets = conveyorEndsOf(other).some((e) => {
        const at = toLocalXZ(spur, e.x, e.z)
        const side = at.z < 0 ? -1 : 1
        if (Math.abs(Math.abs(at.z) - host.hw) > CONTACT_XZ) return false
        const [lo, hi] = side < 0 ? host.sides.left : host.sides.right
        if (at.x / host.slope < lo - CONTACT_XZ || at.x / host.slope > hi + CONTACT_XZ) return false
        if (Math.abs(e.y - spur.position[1]) > CONTACT_Y) return false
        // the end points into the bed, across its side, not along it (a bed parked alongside)
        const tip = toLocalXZ(spur, e.x + e.outX, e.z + e.outZ)
        return (tip.z - at.z) * side < -FACING
      })
      if (!meets) continue
      const name = typeof other.name === 'string' && other.name !== '' ? other.name : undefined
      const spurName = typeof spur.name === 'string' && spur.name !== '' ? `${spur.name} (${spur.id})` : spur.id
      out.push({
        partId: other.id,
        ...(name !== undefined ? { partName: name } : {}),
        packageId: other.type === 'part' ? other.packageId : other.type,
        kind: 'endJoinSide',
        severity: 'warning',
        detail: `its end meets the side of ${spurName}, a ${bed.kind} conveyor that takes end joins only, so its guard stays closed there: merge onto a straight or a belt instead`,
      })
    }
  }
  return out
}

/** A param's value on the instance, else its package default. */
function paramOf(part: PartInstance, key: string): unknown {
  if (part.type !== 'part') return undefined
  const v = (part.params as Record<string, unknown> | undefined)?.[key]
  if (v !== undefined) return v
  return (getPackage(part.packageId)?.params[key] as { default?: unknown } | undefined)?.default
}

/** The run tag a part's program gate reads, when its comms are on and it names one; else ''. */
function runTagOf(part: PartInstance): string {
  const t = paramOf(part, 'runTag')
  return typeof t === 'string' && commsOn(part) ? t.trim() : ''
}

/**
 * Box feeds that drop onto a belt something drives (so the belt stops and starts) without being held with it.
 * The box spawner holds while its `conveyorId` conveyor is stopped, or while a driven `runTag` is off; while held,
 * `keepSpacing` off lets its interval run down to zero, so the first box after the hold drops at once. Three cases:
 *
 *   - nothing holds it (no `conveyorId`, no driven `runTag`): boxes stack on the belt whenever it stops;
 *   - its own `runTag` differs from the belt's and the program was seen driving it on with the belt off: the same,
 *     whenever that happens (an agent's merge: feed = Running, belt = Running AND NOT eye);
 *   - held with the belt explicitly (`conveyorId` = the belt, or the belt's own run tag) but `keepSpacing` off: the
 *     first box after a restart lands on the one the stopped belt still carries under the drop. Explicit pairing
 *     only: through program logic (a copy, an implication) this check cannot tell a belt stopped every cycle from
 *     one stopped by an E-stop, and the box spawner's own doc names this pairing as where keepSpacing belongs.
 *
 * A spawner on its own tag that drops On each enable is dispensing to order: the program asks for each item, and an
 * item put on a stopped conveyor is how a load is built on a pallet. The second case does not apply to it.
 *     Not while `keepSpacing` is switched out (the spawner's On each enable release, which drops at every enable on
 *     purpose and ignores it): then it is neither the cause nor the fix.
 */
function feedFindings(parts: readonly PartInstance[], driven: ReadonlySet<string>, seen: LayoutCheckOptions['feedRunsWithoutBelt']): LayoutFinding[] {
  const byId = new Map(parts.map((p) => [p.id, p]))
  const out: LayoutFinding[] = []
  for (const feed of parts) {
    if (feed.type !== 'part') continue
    const pkg = getPackage(feed.packageId)
    if (!pkg || !('keepSpacing' in pkg.params)) continue
    if (paramOf(feed, 'disable') === true || paramOf(feed, 'boxesPerMinute') === 0) continue
    const belt = dropTarget(feed, parts)
    if (!belt) continue
    const beltTag = runTagOf(belt)
    if (beltTag === '' || !driven.has(beltTag)) continue // a belt nobody drives runs on its own params
    const beltName = typeof belt.name === 'string' && belt.name !== '' ? `${belt.name} (${belt.id})` : belt.id
    const refId = paramOf(feed, 'conveyorId')
    const ref = typeof refId === 'string' && refId !== '' ? byId.get(refId) : undefined
    // its interlock names this belt, or a conveyor switched by the same tag
    const interlocked = ref !== undefined && (ref.id === belt.id || runTagOf(ref) === beltTag)
    const feedTag = runTagOf(feed)
    const gated = feedTag !== '' && driven.has(feedTag) // a merely-named tag gates nothing (the spawner's runTag doc)
    // keepSpacing counts only while its switch shows it, the rule the Inspector shows it by
    const specs = packageParamSpecs(pkg)
    const vw = specs.find((s) => s.key === 'keepSpacing')?.visibleWhen
    const spacing = visibleWhenHolds(vw, vw ? switchValue(specs, feed.params, vw.param) : undefined)
    const keep = paramOf(feed, 'keepSpacing') === true
    const fix = spacing
      ? `Fix: conveyorId = "${belt.id}"${keep ? '' : ' and keepSpacing = true'} (holds the feed while the belt is stopped, and keeps one pitch between boxes across the stop)`
      : `Fix: conveyorId = "${belt.id}" (holds the feed while the belt is stopped)`
    let detail: string
    if (interlocked || (gated && feedTag === beltTag)) {
      if (keep || !spacing) continue
      detail =
        `holds with ${beltName} (${interlocked ? `conveyorId "${ref!.id}"` : `runTag "${beltTag}"`}) but keepSpacing is off: ` +
        'while held its interval runs down, so the first box after the belt restarts drops at once, onto the box ' +
        'still under the drop. Fix: keepSpacing = true'
    } else if (!gated) {
      detail = `drops boxes onto ${beltName}, whose runTag "${beltTag}" is driven, and nothing holds it (no conveyorId, no driven runTag): whenever the belt stops, boxes stack at the drop point. ${fix}`
    } else if (!spacing) {
      continue // On each enable on its own tag: each item is the program's order, onto a stopped belt or not
    } else if (seen?.(feedTag, beltTag) === true) {
      detail = `drops boxes onto ${beltName} but runs on its own runTag "${feedTag}", which the program drives on while the belt's "${beltTag}" is off: whenever it does, boxes stack at the drop point. ${fix}`
    } else continue
    const name = typeof feed.name === 'string' && feed.name !== '' ? feed.name : undefined
    out.push({ partId: feed.id, ...(name !== undefined ? { partName: name } : {}), packageId: feed.packageId, kind: 'feed', severity: 'warning', detail })
  }
  return out
}

/** One finding as a CLI line. */
export function formatLayoutFinding(f: LayoutFinding): string {
  const who = f.partName !== undefined ? `${f.partName} (${f.partId})` : f.partId
  return `${who} [${f.packageId}]: ${f.detail}`
}
