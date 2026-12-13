// What each cargo body is touching, by name: the scene parts, other cargo and the floor its shape is within a few
// millimetres of. For a test run's cargo snapshots (test-project --cargo, run_test's `cargo`), where an author tuning
// a pusher or a transfer needs to know what a launched or tipped box was pressed against.
//
// Run only when a snapshot is taken, never per step: each body's own shape is collided, where it stands, against the
// world (the narrow phase). Jolt's contact record (WereBodiesInContact) is not used: a sleeping or pinned body keeps
// no contacts, so a box lying on the floor would read as touching nothing. A stall's flow fact asks the same of one
// body when it stops (stallContacts), to name the solid that holds it back.
//
// Jolt measures the distance between shapes with their edges rounded by the convex radius, but its solver builds a
// contact from their square faces. Where a corner meets an edge the two differ by more than the touch gap: a
// collider whose square corner reached 4 mm into a pallet's top board, and stopped it, measured 12 mm away. So the
// query reaches as far as the rounding can hide, and a shape further than the touch gap counts when its square
// supporting faces are within it (faceGap).

import type Jolt from 'jolt-physics'
import type { FlowContact, FlowOverlap } from '../core/flow/flowFacts'
import type { JoltModule, LiveBox, PartGroup } from './worldTypes'

/** how far apart two shapes may be and still count as touching, m: resting contact sits within the collision margin */
const TOUCH_GAP = 0.005
/** how far (m) a spawned body may reach into a solid before it counts as started inside it: more than a resting
 *  contact's overlap, less than any placement mistake worth naming */
const INSIDE_DEPTH = 0.005
/** how far the query reaches, m: the touch gap plus the most two shapes' rounding can hide, a convex radius each
 *  (a box's is at most 0.02, a hull's Jolt's default 0.05) */
const REACH = TOUCH_GAP + 2 * 0.05

type V3 = readonly [number, number, number]
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

/** The gap between two supporting faces along `n` (from face 1 towards face 2), over the part where they overlap seen
 *  along `n`, as Jolt's solver builds a contact from them: negative where they overlap. Undefined when either face is
 *  not a polygon, stands edge-on to `n`, or the two do not overlap seen along `n`. */
export function faceGap(n: V3, face1: readonly V3[], face2: readonly V3[]): number | undefined {
  if (face1.length < 3 || face2.length < 3) return undefined
  const len = Math.hypot(n[0], n[1], n[2])
  if (len === 0) return undefined
  const d: V3 = [n[0] / len, n[1] / len, n[2] / len]
  const u0: V3 = Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
  const u = norm(cross(d, u0))
  const w = cross(d, u)
  const plane = (face: readonly V3[]): { m: V3; c: number } | undefined => {
    let m: V3 = [0, 0, 0]
    for (let i = 0; i < face.length; i++) {
      const a = face[i]!
      const b = face[(i + 1) % face.length]!
      m = [m[0] + (a[1] - b[1]) * (a[2] + b[2]), m[1] + (a[2] - b[2]) * (a[0] + b[0]), m[2] + (a[0] - b[0]) * (a[1] + b[1])]
    }
    const ml = Math.hypot(m[0], m[1], m[2])
    if (ml === 0 || Math.abs(dot(m, d)) < 1e-4 * ml) return undefined
    return { m, c: dot(m, face[0]!) }
  }
  const p1 = plane(face1)
  const p2 = plane(face2)
  if (p1 === undefined || p2 === undefined) return undefined
  const flat = (face: readonly V3[]): [number, number][] => {
    const pts = face.map((v): [number, number] => [dot(v, u), dot(v, w)])
    let area = 0
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!
      const b = pts[(i + 1) % pts.length]!
      area += a[0] * b[1] - b[0] * a[1]
    }
    return area < 0 ? pts.reverse() : pts
  }
  const overlap = clip(flat(face2), flat(face1))
  if (overlap.length === 0) return undefined
  // where the line through (x, y) along d meets a face's plane, as a distance along d
  const along = (p: { m: V3; c: number }, x: number, y: number): number => (p.c - x * dot(p.m, u) - y * dot(p.m, w)) / dot(p.m, d)
  let gap = Infinity
  for (const [x, y] of overlap) gap = Math.min(gap, along(p2, x, y) - along(p1, x, y))
  return gap
}

function norm(a: V3): V3 {
  const l = Math.hypot(a[0], a[1], a[2])
  return [a[0] / l, a[1] / l, a[2] / l]
}

/** `subject` clipped to the convex, anticlockwise polygon `clipper` (Sutherland-Hodgman) */
function clip(subject: [number, number][], clipper: readonly [number, number][]): [number, number][] {
  let out = subject
  for (let i = 0; i < clipper.length && out.length > 0; i++) {
    const a = clipper[i]!
    const b = clipper[(i + 1) % clipper.length]!
    const side = (p: readonly [number, number]): number => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
    const input = out
    out = []
    for (let j = 0; j < input.length; j++) {
      const p = input[j]!
      const q = input[(j + 1) % input.length]!
      const sp = side(p)
      const sq = side(q)
      if (sp >= 0) out.push(p)
      if ((sp >= 0) !== (sq >= 0)) {
        const t = sp / (sp - sq)
        out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t])
      }
    }
  }
  return out
}

export interface ContactSources {
  system: Jolt.PhysicsSystem
  boxes: readonly LiveBox[]
  groups: ReadonlyMap<string, PartGroup>
  ground: readonly Jolt.Body[]
  /** changes whenever `groups` or `ground` may hold other bodies (PartBodies.rev); the parts' owners are kept while it
   *  stands. Absent: they are made again on every call */
  rev?: number
}

/** What owns a body: a part (with its link when the part has several solids, and whether that link is a conveying
 *  deck), a cargo body, or the floor. */
export interface Owner {
  name: string
  part?: string
  link?: string
  deck?: boolean
  cargo?: boolean
}

/** every body's owner by its BodyID bits. Cargo is named by its frame id, as the snapshot rows are, even when an
 *  authored cargo part files its body; a joined unit load's pieces share one body, named by its first piece */
export function owners(src: ContactSources): Map<number, Owner> {
  const owner = new Map(partOwners(src))
  for (const box of src.boxes) if (!owner.has(box.key) || !owner.get(box.key)!.cargo) owner.set(box.key, { name: `cargo ${box.id}`, cargo: true })
  return owner
}

/** {@link owners} as a lookup, made for one query: the parts' and the floor's owners are kept between calls while
 *  `src.rev` stands, and the cargo's are filed on the first lookup. A part spawns cargo on many steps, and filing
 *  every body of a 4,000-part line for each spawn was a twentieth of the step. */
function ownerLookup(src: ContactSources): OwnerLookup {
  const parts = partOwners(src)
  let cargo: Map<number, Owner> | null = null
  return {
    get(key: number): Owner | undefined {
      if (cargo === null) {
        cargo = new Map()
        for (const box of src.boxes) if (!cargo.has(box.key)) cargo.set(box.key, { name: `cargo ${box.id}`, cargo: true })
      }
      return cargo.get(key) ?? parts.get(key)
    },
  }
}

/** a body's owner by its BodyID bits */
interface OwnerLookup {
  get(key: number): Owner | undefined
}

/** the parts' owners of each world's part groups, as of the rev they were made at */
const keptOwners = new WeakMap<ReadonlyMap<string, PartGroup>, { rev: number; owner: Map<number, Owner> }>()

/** the owners of every part's bodies and the floor's, by BodyID bits */
function partOwners(src: ContactSources): ReadonlyMap<number, Owner> {
  const kept = keptOwners.get(src.groups)
  if (src.rev !== undefined && kept !== undefined && kept.rev === src.rev) return kept.owner
  const owner = new Map<number, Owner>()
  for (const [partId, g] of src.groups) {
    for (const b of g.bodies) owner.set(b.GetID().GetIndexAndSequenceNumber(), { name: partId, part: partId })
    if (g.bodies.length < 2) continue
    for (const rig of g.rigs ?? []) {
      for (const rb of rig.bodies) owner.set(rb.body.GetID().GetIndexAndSequenceNumber(), { name: `${partId} (${rb.name})`, part: partId, link: rb.name })
    }
    for (const rec of g.behaviors ?? []) {
      rec.deckBodies?.forEach((b, i) => {
        const link = rec.deckLinks?.[i]
        if (link !== undefined) owner.set(b.GetID().GetIndexAndSequenceNumber(), { name: `${partId} (${link})`, part: partId, link, deck: true })
      })
    }
  }
  for (const b of src.ground) owner.set(b.GetID().GetIndexAndSequenceNumber(), { name: 'floor' })
  if (src.rev !== undefined) keptOwners.set(src.groups, { rev: src.rev, owner })
  return owner
}

/** A body found by the query, with how far (m) the two shapes overlap: negative while they stand apart. */
interface Hit {
  owner: Owner
  depth: number
}

/** The owners of every body within TOUCH_GAP of each of `boxes`' shapes, where it stands, measured by the rounded
 *  shapes or by their square faces (faceGap), whichever is nearer. */
function collide(J: JoltModule, src: ContactSources, boxes: readonly LiveBox[], owner: OwnerLookup, each: (box: LiveBox, hits: Hit[]) => void): void {
  const settings = new J.CollideShapeSettings()
  settings.mMaxSeparationDistance = REACH
  settings.mCollectFacesMode = J.ECollectFacesMode_CollectFaces
  const scale = new J.Vec3(1, 1, 1)
  const offset = new J.RVec3(0, 0, 0)
  const anyBroadPhase = new J.BroadPhaseLayerFilter()
  const anyObject = new J.ObjectLayerFilter()
  const anyShape = new J.ShapeFilter()
  const query = src.system.GetNarrowPhaseQuery()
  try {
    for (const box of boxes) {
      const collector = new J.CollideShapeAllHitCollisionCollector()
      const notSelf = new J.IgnoreSingleBodyFilter(box.body.GetID())
      query.CollideShape(box.body.GetShape(), scale, box.body.GetCenterOfMassTransform(), settings, offset, collector, anyBroadPhase, anyObject, notSelf, anyShape)
      const hits: Hit[] = []
      for (let i = 0; i < collector.mHits.size(); i++) {
        const h = collector.mHits.at(i)
        let depth = h.mPenetrationDepth
        if (depth < -TOUCH_GAP) {
          const gap = faceGap(vec(h.mPenetrationAxis), faceOf(h.mShape1Face), faceOf(h.mShape2Face))
          if (gap === undefined || gap > TOUCH_GAP) continue
          depth = -gap
        }
        hits.push({ owner: owner.get(h.mBodyID2.GetIndexAndSequenceNumber()) ?? UNNAMED, depth })
      }
      J.destroy(notSelf)
      J.destroy(collector)
      each(box, hits)
    }
  } finally {
    J.destroy(settings)
    J.destroy(scale)
    J.destroy(offset)
    J.destroy(anyBroadPhase)
    J.destroy(anyObject)
    J.destroy(anyShape)
  }
}

const UNNAMED: Owner = { name: 'an unnamed body' }

const vec = (v: Jolt.Vec3): V3 => [v.GetX(), v.GetY(), v.GetZ()]
function faceOf(face: Jolt.CollideShapeResultFace): V3[] {
  const out: V3[] = []
  for (let i = 0; i < face.size(); i++) out.push(vec(face.at(i)))
  return out
}

/** By cargo frame id: what that body touches, as part ids, `cargo <id>` and `floor`, sorted. A rig part with more
 *  than one solid is named with the link touched, `<part id> (<link>)`: a load jammed in a machine of sixty
 *  collision boxes is otherwise found by listing every box. A body touching nothing has an empty list. */
export function cargoContacts(J: JoltModule, src: ContactSources): Map<number, string[]> {
  const out = new Map<number, string[]>()
  collide(J, src, src.boxes, ownerLookup(src), (box, hits) => out.set(box.id, [...new Set(hits.map((h) => h.owner.name))].sort()))
  return out
}

/** The parts one cargo body touches other than `conveyor`'s decks (or `conveyor` itself when it is one solid), the
 *  floor and other cargo, for a stall's flow fact (FlowStepInput.touching). Asked when a body starts to stall, which
 *  is rare, so the owner table is built for the call. */
export function stallContacts(J: JoltModule, src: ContactSources, box: LiveBox, conveyor: string): FlowContact[] {
  const out: FlowContact[] = []
  const seen = new Set<string>()
  collide(J, src, [box], ownerLookup(src), (_, hits) => {
    for (const { owner: h } of hits) {
      if (h.part === undefined || h.cargo) continue
      if (h.part === conveyor && (h.deck || h.link === undefined)) continue
      if (seen.has(h.name)) continue
      seen.add(h.name)
      out.push(h.link === undefined ? { part: h.part } : { part: h.part, link: h.link })
    }
  })
  return out.sort((a, b) => (a.part === b.part ? (a.link ?? '').localeCompare(b.link ?? '') : a.part.localeCompare(b.part)))
}

/** The solids other than cargo that `boxes` (just spawned) reach more than INSIDE_DEPTH into, by body: each body is
 *  asked once, though a spawned unit load's pieces share one. The deepest overlap per solid is kept. Asked when a
 *  part spawns, so the owner table is built for the call. */
export function spawnOverlaps(J: JoltModule, src: ContactSources, boxes: readonly LiveBox[]): Map<LiveBox, FlowOverlap[]> {
  const out = new Map<LiveBox, FlowOverlap[]>()
  const seen = new Set<number>()
  const once = boxes.filter((b) => !seen.has(b.key) && (seen.add(b.key), true))
  if (once.length === 0) return out
  collide(J, src, once, ownerLookup(src), (box, hits) => {
    const deepest = new Map<string, FlowOverlap>()
    for (const { owner: h, depth } of hits) {
      if (h.cargo || h === UNNAMED || depth <= INSIDE_DEPTH) continue
      const prev = deepest.get(h.name)
      if (prev && prev.depth >= depth) continue
      deepest.set(h.name, h.part === undefined ? { floor: true, depth } : h.link === undefined ? { part: h.part, depth } : { part: h.part, link: h.link, depth })
    }
    if (deepest.size > 0) out.set(box, [...deepest.values()])
  })
  return out
}
