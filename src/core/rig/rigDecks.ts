// Checks of a rig's conveying decks, for check-part. Each is a mistake an imported model makes, and
// none stops the part loading.
//
// A solid in a conveying lane that cargo riding the deck runs into, so the run looks like a jam: a machine body boxed
// a centimetre taller than its belt, a box drawn round a curved rail that reaches across the lane the rail only
// edges, a beam hung lower than the cargo is tall, guides closer together than the cargo is wide. It is judged
// against the size of the cargo the part is made for, and a turntable's deck with the frame that turns with it. A
// solid that stops just under the deck top and reaches past the deck's edge is reported too: cargo coming on from a neighbour
// dips as it crosses the seam and catches on the solid's end.
//
// Decks that are not where the part's declared straight bed is: neighbours snap to the bed, not to the decks.
//
// A port no conveying link reaches at any pose the rig's joints can take: a neighbour seated there gets no cargo.

import type { RigGeometry, RigJoint, RigLink } from '../parts/partPackage'
import { linkHalfExtents, qApply, qConjugate, qMul, rigWorldPoses, type LinkPose, type Quat, type RigParams, type Vec3 } from './rigPose'
import { rigLinkEmitsBody } from './rigLinkBody'

export interface LaneObstruction {
  /** the solid link */
  link: string
  /** the conveying link it stands in */
  deck: string
  /** the deck's top, in part space (m) */
  surfaceY: number
  /** the solid's top, in part space (m) */
  topY: number
  /** how far the solid reaches into the deck in plan, on the shorter of the two axes (m) */
  inset: number
  /** set when the solid stops under the deck top: how far it reaches past the deck's end in plan, negative when it stops that short of it (m) */
  past?: number
  /** set when the solid hangs over the deck: the gap between the deck's top and the solid's underside (m) */
  hang?: number
  /** set for a wall from one side of the lane: the width of lane it leaves, less any wall from the other side beside it (m) */
  free?: number
}

export interface Box {
  min: Vec3
  max: Vec3
}

/** a step this low is ridden over like a seam between two conveyors */
const RISE = 0.002
/** a solid that only touches the deck's edge in plan is a frame or a guard beside it */
const INSET = 0.02
/** a solid rising more than this from the deck's edge is a wall cargo is guided along; lower is a lip it catches on */
const WALL = 0.03
/** cargo crossing a seam onto the deck dips this far under the deck top. A pallet coming off a roller conveyor
 *  caught on a frame 2 mm under the deck and passed one 10 mm under it. */
const DIP = 0.005
/** the height of cargo a lane is judged for when no load is given: the smallest case the app makes (m) */
const HANG = 0.1

function grow(min: Vec3, max: Vec3, p: Vec3): void {
  min[0] = Math.min(min[0], p[0])
  min[1] = Math.min(min[1], p[1])
  min[2] = Math.min(min[2], p[2])
  max[0] = Math.max(max[0], p[0])
  max[1] = Math.max(max[1], p[1])
  max[2] = Math.max(max[2], p[2])
}

function worldBox(half: Vec3, pose: LinkPose): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < 8; i++) {
    const c = qApply(pose.quat, [i & 1 ? half[0] : -half[0], i & 2 ? half[1] : -half[1], i & 4 ? half[2] : -half[2]])
    grow(min, max, [c[0] + pose.pos[0], c[1] + pose.pos[1], c[2] + pose.pos[2]])
  }
  return { min, max }
}

export interface RestDeck {
  /** the conveying link */
  name: string
  /** its box at rest, in part space (m) */
  box: Box
}

/** which links a joint moves: the joint's own link and everything under it */
export function movedBy(geo: RigGeometry): (l: RigLink) => boolean {
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const jointed = new Set(geo.joints.map((j) => j.link))
  return (l) => {
    for (let at: RigLink | undefined = l, n = 0; at && n <= geo.links.length; at = at.parent ? byName.get(at.parent) : undefined, n++) {
      if (jointed.has(at.name)) return true
    }
    return false
  }
}

/** The joints that carry a link, named by the links they drive from the root down: '' for a fixed link. Two links
 *  with the same key move together. */
function carriedBy(geo: RigGeometry): (l: RigLink) => string {
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const jointed = new Set(geo.joints.map((j) => j.link))
  return (l) => {
    const chain: string[] = []
    for (let at: RigLink | undefined = l, n = 0; at && n <= geo.links.length; at = at.parent ? byName.get(at.parent) : undefined, n++) {
      if (jointed.has(at.name)) chain.unshift(at.name)
    }
    return chain.join('/')
  }
}

/** A rig's fixed, level decks at rest: each `conveys` box link that lies flat, is not arrayed and no joint moves. */
export function restDecks(geo: RigGeometry, params: RigParams, poses = rigWorldPoses(geo, {}, undefined, 1, params)): RestDeck[] {
  const moves = movedBy(geo)
  const decks: RestDeck[] = []
  for (const l of geo.links) {
    const pose = poses.get(l.name)
    if (!l.conveys || l.array || l.shape.kind !== 'box' || !pose || moves(l)) continue
    // a deck stood on its edge or tilted has no level top to stand above
    if (qApply(pose.quat, [0, 1, 0])[1] < 0.999) continue
    decks.push({ name: l.name, box: worldBox(linkHalfExtents(l, params), pose) })
  }
  return decks
}

export interface PortOffDeck {
  /** the port's name */
  port: string
  /** the conveying link nearest the port */
  deck: string
  /** how far the port is from that link's edge in plan (m); 0 when it is over the link */
  gap: number
  /** the port's height above the link's top (m, negative below) */
  rise: number
}

/** revolute joints are tried at least every this many radians across their limits */
const TURN_STEP = Math.PI / 8
/** prismatic joints are tried at this many evenly spaced points across their limits, the ends included */
const SLIDE_STEPS = 5
/** with more driving joints than this, each is swept alone with the others at rest, and all at each end together */
const GRID_JOINTS = 2

/** The values one joint is tried at: its ends, its rest (0 when inside the limits) and evenly between. */
function jointStops(j: RigJoint): number[] {
  const lo = Math.min(j.min, j.max)
  const hi = Math.max(j.min, j.max)
  if (!(hi > lo)) return [lo]
  const n = j.type === 'revolute' ? Math.max(1, Math.ceil((hi - lo) / TURN_STEP)) : SLIDE_STEPS - 1
  const out = Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n)
  if (lo < 0 && hi > 0) out.push(0)
  return out
}

/**
 * The joint values to judge the links `under` at: every pose the joints that carry them can take, sampled. Only the
 * joints that move one of those links count, and a follower (`mimic`) takes its leader's value through the pose
 * resolver, so it is not swept itself. With no such joint the one answer is the rest pose.
 */
export function jointPoseSamples(geo: RigGeometry, under: (l: RigLink) => boolean): Record<string, number>[] {
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const carriers = new Set<string>()
  for (const l of geo.links) {
    if (!under(l)) continue
    for (let at: RigLink | undefined = l, n = 0; at && n <= geo.links.length; at = at.parent ? byName.get(at.parent) : undefined, n++) carriers.add(at.name)
  }
  const driving = geo.joints.filter((j) => !j.mimic && carriers.has(j.link))
  if (driving.length === 0) return [{}]
  const stops = driving.map(jointStops)
  if (driving.length <= GRID_JOINTS) {
    let grid: Record<string, number>[] = [{}]
    driving.forEach((j, k) => (grid = grid.flatMap((g) => stops[k]!.map((v) => ({ ...g, [j.name]: v })))))
    return grid
  }
  const out: Record<string, number>[] = [{}]
  driving.forEach((j, k) => {
    for (const v of stops[k]!) out.push({ [j.name]: v })
  })
  out.push(Object.fromEntries(driving.map((j) => [j.name, Math.min(j.min, j.max)])), Object.fromEntries(driving.map((j) => [j.name, Math.max(j.min, j.max)])))
  return out
}

/**
 * The ports cargo cannot reach: each point more than 2 cm in plan, or 5 cm in height, from every level conveying
 * box of the rig at every pose its joints can take (a turntable's deck reaches its side ports turned, a lift's at the
 * top of its travel). The nearest miss is the one reported. Empty when the rig has no conveying box, because its
 * surface is then made some other way.
 */
export function portsOffDeck(geo: RigGeometry, params: RigParams, ports: readonly { name: string; at: readonly [number, number, number] }[]): PortOffDeck[] {
  const off: PortOffDeck[] = []
  const conveying = geo.links.filter((l) => l.conveys && !l.array && l.shape.kind === 'box')
  if (conveying.length === 0 || ports.length === 0) return off
  const best = new Map<string, PortOffDeck>()
  const reached = new Set<string>()
  for (const values of jointPoseSamples(geo, (l) => conveying.includes(l))) {
    const poses = rigWorldPoses(geo, values, undefined, 1, params)
    for (const l of conveying) {
      const pose = poses.get(l.name)
      if (!pose || qApply(pose.quat, [0, 1, 0])[1] < 0.999) continue
      const box = worldBox(linkHalfExtents(l, params), pose)
      for (const p of ports) {
        if (reached.has(p.name)) continue
        const [x, y, z] = p.at
        const gap = Math.hypot(Math.max(box.min[0] - x, 0, x - box.max[0]), Math.max(box.min[2] - z, 0, z - box.max[2]))
        const rise = y - box.max[1]
        if (gap <= 0.02 && Math.abs(rise) <= 0.05) {
          reached.add(p.name)
          continue
        }
        const was = best.get(p.name)
        if (!was || gap + Math.abs(rise) < was.gap + Math.abs(was.rise)) best.set(p.name, { port: p.name, deck: l.name, gap, rise })
      }
    }
  }
  for (const p of ports) {
    const miss = best.get(p.name)
    if (!reached.has(p.name) && miss) off.push(miss)
  }
  return off
}

export interface BedMisfit {
  /** what to add to every top-level link's offset so the decks sit where the bed is (m) */
  shift: Vec3
  /** the decks' length along X and width along Z, taken together (m) */
  length: number
  width: number
  /** true when the decks are not where a bed centred on the origin, with its top at y = 0, expects them */
  offCentre: boolean
  /** true when the decks' length differs from the bed's */
  wrongLength: boolean
}

/**
 * How a rig's fixed decks sit against a straight bed of `length`, or null when they fit or the rig has none.
 * A straight bed is centred on the part's origin with its surface at y = 0, and neighbours butt its two ends. A
 * model that keeps its own origin (the floor under one end) has its decks somewhere else, so a neighbour snaps to
 * a point the cargo never reaches.
 */
export function straightBedMisfit(geo: RigGeometry, params: RigParams, length: number): BedMisfit | null {
  const decks = restDecks(geo, params)
  if (decks.length === 0) return null
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const d of decks) {
    grow(min, max, d.box.min)
    grow(min, max, d.box.max)
  }
  const TOL = 0.01
  const shift: Vec3 = [-(min[0] + max[0]) / 2, -max[1], -(min[2] + max[2]) / 2]
  const offCentre = shift.some((v) => Math.abs(v) > TOL)
  const wrongLength = Math.abs(max[0] - min[0] - length) > 2 * TOL
  if (!offCentre && !wrongLength) return null
  return { shift, length: max[0] - min[0], width: max[2] - min[2], offCentre, wrongLength }
}

/** A port as the lane check reads it, in part space: where cargo crosses, the way it leaves in plan ([x, z]) and the
 *  width of the conveying face there (m, default 0.5 as PartPort's). */
export interface LanePort {
  at: readonly [number, number, number]
  out: readonly [number, number]
  width?: number
}

/** a port this far above or below a deck's top is not on that deck (m), as portsOffDeck takes it */
const PORT_RISE = 0.05

/**
 * The axes cargo runs along on a deck in plan. A port's line of travel runs through the part along its `out`, as wide
 * as the port, so the decks in a row between an infeed and an outfeed port all run that way. A deck at the port's
 * height that the line crosses takes its axis. A deck no port's line crosses runs along its longer side, and both
 * ways when it is square (a transfer).
 */
function runsOf(deck: RestDeck, ports: readonly LanePort[]): (0 | 2)[] {
  const runs = new Set<0 | 2>()
  for (const p of ports) {
    if (Math.abs(p.at[1] - deck.box.max[1]) > PORT_RISE) continue
    const axis = Math.abs(p.out[0]) >= Math.abs(p.out[1]) ? 0 : 2
    const across = axis === 0 ? 2 : 0
    const half = (p.width ?? 0.5) / 2
    if (Math.min(p.at[across] + half, deck.box.max[across]) - Math.max(p.at[across] - half, deck.box.min[across]) > INSET) runs.add(axis)
  }
  if (runs.size > 0) return ([0, 2] as const).filter((a) => runs.has(a))
  const lx = deck.box.max[0] - deck.box.min[0]
  const lz = deck.box.max[2] - deck.box.min[2]
  return ([0, 2] as const).filter((axis) => (axis === 0 ? lx : lz) >= 0.9 * (axis === 0 ? lz : lx))
}

/** How far a box reaches past the ends of the decks at this height (m), along the ways `deck` runs ({@link runsOf}):
 *  cargo comes on across an end, not a side. Negative when it stops short of every end, by how far; -Infinity when
 *  no deck at this height overlaps it. */
function pastDecks(box: Box, deck: RestDeck, decks: readonly RestDeck[], top: number, runs: readonly (0 | 2)[]): number {
  const level = decks.filter((d) => Math.abs(d.box.max[1] - top) <= RISE)
  let past = -Infinity
  for (const axis of runs) {
    const other = axis === 0 ? 2 : 0
    // the decks the box overlaps across the other axis are the ones that could cover it along this one
    const over = level.filter((d) => Math.min(box.max[other], d.box.max[other]) - Math.max(box.min[other], d.box.min[other]) > INSET)
    if (over.length === 0) continue
    past = Math.max(past, Math.min(...over.map((d) => d.box.min[axis])) - box.min[axis], box.max[axis] - Math.max(...over.map((d) => d.box.max[axis])))
  }
  return past
}

/** a deck tilted further than this from level (its local up from world up) has no top cargo rides on */
const STEEP = Math.cos(Math.PI / 4)

/** A conveying box as the lane check reads it: its pose, half size and the inverse of its turn, to read other boxes in its frame. */
interface LaneDeck {
  name: string
  pose: LinkPose
  half: Vec3
  inv: Quat
  /** its top faces up: ports and neighbouring decks at its height tell which ways it runs */
  level: boolean
  /** the joints that carry it ({@link carriedBy}) */
  carrier: string
}

/** the box (half size, pose) as seen in `d`'s frame, the smallest box along d's axes that holds it */
function boxIn(d: LaneDeck, half: Vec3, pose: LinkPose): Box {
  const rel: LinkPose = { pos: qApply(d.inv, [pose.pos[0] - d.pose.pos[0], pose.pos[1] - d.pose.pos[1], pose.pos[2] - d.pose.pos[2]]), quat: qMul(d.inv, pose.quat) }
  return worldBox(half, rel)
}

/**
 * The box along the axes that holds the part of a turned box (half size, pose, in the frame of `region`) inside
 * `region`, or null when the two do not overlap. The corners of the overlap are where three of the twelve faces
 * meet inside both boxes.
 */
export function clipBox(half: Vec3, pose: LinkPose, region: Box): Box | null {
  const u = [qApply(pose.quat, [1, 0, 0]), qApply(pose.quat, [0, 1, 0]), qApply(pose.quat, [0, 0, 1])]
  const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  // each face as n . x <= c
  const faces: [Vec3, number][] = []
  for (let i = 0; i < 3; i++) {
    const n = u[i]!
    const at = dot(n, pose.pos)
    faces.push([n, at + half[i]!], [[-n[0], -n[1], -n[2]], -at + half[i]!])
    const e: Vec3 = [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0]
    faces.push([e, region.max[i]!], [[-e[0], -e[1], -e[2]], -region.min[i]!])
  }
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let a = 0; a < faces.length; a++) {
    for (let b = a + 1; b < faces.length; b++) {
      const ab = cross(faces[a]![0], faces[b]![0])
      for (let c = b + 1; c < faces.length; c++) {
        const det = dot(faces[c]![0], ab)
        if (Math.abs(det) < 1e-9) continue
        const bc = cross(faces[b]![0], faces[c]![0])
        const ca = cross(faces[c]![0], faces[a]![0])
        const [ka, kb, kc] = [faces[a]![1], faces[b]![1], faces[c]![1]]
        const x: Vec3 = [(ka * bc[0] + kb * ca[0] + kc * ab[0]) / det, (ka * bc[1] + kb * ca[1] + kc * ab[1]) / det, (ka * bc[2] + kb * ca[2] + kc * ab[2]) / det]
        if (faces.some(([n, k]) => dot(n, x) > k + 1e-7)) continue
        grow(min, max, x)
      }
    }
  }
  return Number.isFinite(min[0]) ? { min, max } : null
}

/**
 * The solids of a rig that stand in a conveying lane at rest, at these params, for cargo of `load`'s size.
 *
 * A deck is a `conveys` box link whose top faces up at rest, level or pitched (a helix's slats, an incline), turned
 * any way in plan. Each deck is judged in its own frame. A solid counts when it is a collision body that the same
 * joints carry as the deck (none, for a fixed deck; the turning table, for a turntable's deck), and the part of it
 * over the deck's outline, below the load's height, stands in the way of the load. Left out, since they are in the
 * lane on purpose or move apart from the deck: a link other joints move (a stop blade, a pusher), a side guard or
 * rail, an arrayed link, and another deck. Which ways a level deck runs, and so which are its sides and which its
 * ends, comes from the part's `ports` where one's line crosses the deck ({@link runsOf}). A pitched deck runs along
 * its own X, the way a conveying link drives.
 *
 * A wall that comes in from one side of the deck and stands more than WALL above it is a guide or a frame member
 * narrowing the lane: it counts when the lane it leaves, less any wall from the other side beside it, is narrower than
 * the load (`free`). Any other solid in that space counts. With no load, the load is the smallest case the app makes
 * (HANG high) and a lane narrowed to less than half its width counts.
 *
 * On a level deck, a solid that stops within DIP under the deck's top counts as well when it reaches to within
 * INSET of an end of the deck where no other deck covers it, or past it, with `past` set (negative when it stops
 * short). Cargo rides up to DIP into a deck, so cargo coming on from a neighbour meets that end face.
 */
export function laneObstructions(geo: RigGeometry, params: RigParams, ports: readonly LanePort[] = [], load?: LaneLoad): LaneObstruction[] {
  return laneSolids(geo, params, ports, load).filter((s) => !s.wall)
}

/** the size of the cargo a lane is judged for: across the way it runs, and its height (m) */
export interface LaneLoad {
  width: number
  height: number
}

export interface LaneSolid extends LaneObstruction {
  /** a wall from one side of the lane that leaves the load room, which {@link laneObstructions} passes */
  wall?: boolean
}

/** a wall from one side of a deck's lane, as the lane check collects it */
interface LaneWall {
  solid: LaneSolid
  deck: LaneDeck
  /** the axis it comes in along, and from which edge */
  axis: 0 | 2
  edge: -1 | 1
  /** where it stands along the lane, in the deck's frame */
  from: number
  to: number
}

/** What {@link laneObstructions} reports, and the walls it passes, each solid once. `inset` is how far a wall reaches
 *  across the lane, and `free` the lane it leaves. */
export function laneSolids(geo: RigGeometry, params: RigParams, ports: readonly LanePort[] = [], load?: LaneLoad): LaneSolid[] {
  const high = load?.height ?? HANG
  const poses = rigWorldPoses(geo, {}, undefined, 1, params)
  const carrierOf = carriedBy(geo)
  const decks: LaneDeck[] = []
  for (const l of geo.links) {
    const pose = poses.get(l.name)
    if (!l.conveys || l.array || l.shape.kind !== 'box' || !pose) continue
    const up = qApply(pose.quat, [0, 1, 0])[1]
    if (up < STEEP) continue
    decks.push({ name: l.name, pose, half: linkHalfExtents(l, params), inv: qConjugate(pose.quat), level: up >= 0.999, carrier: carrierOf(l) })
  }
  if (decks.length === 0) return []
  // each deck's own outline, and the level decks as each level deck sees them
  const own = (d: LaneDeck): RestDeck => ({ name: d.name, box: { min: [-d.half[0], -d.half[1], -d.half[2]], max: [d.half[0], d.half[1], d.half[2]] } })
  const portsIn = (d: LaneDeck): LanePort[] =>
    ports.map((p) => {
      const at = qApply(d.inv, [p.at[0] - d.pose.pos[0], p.at[1] - d.pose.pos[1], p.at[2] - d.pose.pos[2]])
      const out = qApply(d.inv, [p.out[0], 0, p.out[1]])
      return { at, out: [out[0], out[2]] as const, ...(p.width !== undefined ? { width: p.width } : {}) }
    })
  const seen = new Map<LaneDeck, { runs: (0 | 2)[]; level: RestDeck[] }>()
  const viewOf = (d: LaneDeck): { runs: (0 | 2)[]; level: RestDeck[] } => {
    let v = seen.get(d)
    if (!v) {
      const level = d.level ? decks.filter((o) => o.level && o.carrier === d.carrier).map((o) => (o === d ? own(d) : { name: o.name, box: boxIn(d, o.half, o.pose) })) : [own(d)]
      v = { runs: d.level ? runsOf(own(d), portsIn(d)) : [0], level }
      seen.set(d, v)
    }
    return v
  }
  const blocked = new Map<string, LaneSolid>()
  const walls: LaneWall[] = []
  const order: string[] = []
  for (const l of geo.links) {
    const pose = poses.get(l.name)
    if (!pose || l.conveys || l.array || l.sideGuard || l.sideRail || !rigLinkEmitsBody(l, params)) continue
    const half = linkHalfExtents(l, params)
    const carrier = carrierOf(l)
    order.push(l.name)
    for (const d of decks) {
      if (d.carrier !== carrier) continue
      const rel: LinkPose = { pos: qApply(d.inv, [pose.pos[0] - d.pose.pos[0], pose.pos[1] - d.pose.pos[1], pose.pos[2] - d.pose.pos[2]]), quat: qMul(d.inv, pose.quat) }
      const box = worldBox(half, rel)
      const top = d.half[1]
      const surfaceY = qApply(d.pose.quat, [0, top, 0])[1] + d.pose.pos[1]
      const topY = worldBox(half, pose).max[1]
      if (box.max[1] <= top + RISE) {
        // under the deck top: only its end faces, where cargo comes on, catch a load
        if (!d.level || box.max[1] <= top - DIP) continue
        const ix = Math.min(box.max[0], d.half[0]) - Math.max(box.min[0], -d.half[0])
        const iz = Math.min(box.max[2], d.half[2]) - Math.max(box.min[2], -d.half[2])
        if (!(ix > INSET || (ix > 0 && ix >= box.max[0] - box.min[0] - 1e-9)) || !(iz > INSET || (iz > 0 && iz >= box.max[2] - box.min[2] - 1e-9))) continue
        const { runs, level } = viewOf(d)
        const past = pastDecks(box, own(d), level, top, runs)
        if (past <= -INSET) continue
        blocked.set(l.name, { link: l.name, deck: d.name, surfaceY, topY, inset: Math.min(ix, iz), past })
        break
      }
      if (box.min[1] >= top + high) continue
      // the part of the solid in the space a load rides through: over the deck's outline, up to the load's height
      const c = clipBox(half, rel, { min: [-d.half[0], top + RISE, -d.half[2]], max: [d.half[0], top + high, d.half[2]] })
      if (!c) continue
      const ix = c.max[0] - c.min[0]
      const iz = c.max[2] - c.min[2]
      // reaching in less than INSET is an edge touch, unless the solid is that thin and wholly inside
      if (!(ix > INSET || (ix > 0 && ix >= box.max[0] - box.min[0] - 1e-6)) || !(iz > INSET || (iz > 0 && iz >= box.max[2] - box.min[2] - 1e-6))) continue
      const hang = c.min[1] > top + RISE + 1e-6 ? c.min[1] - top : undefined
      const { runs } = viewOf(d)
      // a wall comes in from one side of the lane; a solid that reaches only the deck's ends, or both its sides,
      // stands across the way the cargo runs
      const sides = ([0, 2] as const).filter((a) => runs.length === 2 || !runs.includes(a))
      const edgeOf = (a: 0 | 2): -1 | 1 | 0 => {
        const lo = c.min[a] <= -d.half[a] + 1e-6
        const hi = c.max[a] >= d.half[a] - 1e-6
        return lo === hi ? 0 : lo ? -1 : 1
      }
      const side = sides.find((a) => edgeOf(a) !== 0)
      if (side !== undefined && c.max[1] > top + WALL) {
        const along = side === 0 ? 2 : 0
        const solid: LaneSolid = { link: l.name, deck: d.name, surfaceY, topY, inset: side === 0 ? ix : iz, ...(hang !== undefined ? { hang } : {}), wall: true }
        walls.push({ solid, deck: d, axis: side, edge: edgeOf(side) as -1 | 1, from: c.min[along], to: c.max[along] })
        continue
      }
      blocked.set(l.name, { link: l.name, deck: d.name, surfaceY, topY, inset: Math.min(ix, iz), ...(hang !== undefined ? { hang } : {}) })
      break
    }
  }
  // the lane each wall leaves, less the walls from the other side that stand beside it
  const passed = new Map<string, LaneSolid>()
  for (const w of walls) {
    if (blocked.has(w.solid.link)) continue
    let other = 0
    for (const o of walls) {
      if (o.deck !== w.deck || o.axis !== w.axis || o.edge === w.edge || o.solid.link === w.solid.link) continue
      if (Math.min(o.to, w.to) - Math.max(o.from, w.from) > 0) other = Math.max(other, o.solid.inset)
    }
    const lane = 2 * w.deck.half[w.axis]
    const free = Math.max(0, lane - w.solid.inset - other)
    const solid: LaneSolid = { ...w.solid, free }
    if (load ? free < load.width : free < lane / 2) {
      delete solid.wall
      const was = blocked.get(w.solid.link)
      if (!was || (was.free ?? Infinity) > free) blocked.set(w.solid.link, solid)
      continue
    }
    const was = passed.get(w.solid.link)
    if (!was || (was.free ?? Infinity) > free) passed.set(w.solid.link, solid)
  }
  return order.flatMap((name) => {
    const s = blocked.get(name) ?? passed.get(name)
    return s ? [s] : []
  })
}
