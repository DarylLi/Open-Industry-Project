// What the sim moves directly, reaching into another part's solid (core/flow/flowFacts.ts `through`).
//
// A driven rig link is a kinematic body, and a load a gripper holds is made kinematic for as long as it is held
// (bodyHolds.ts). Jolt resolves no contact between a kinematic body and a static or another kinematic one, so an arm
// swung through a guard, or a case carried through it, passes without a trace. This asks, after each step, what each
// body that moved on that step overlaps, and hands the tracker every overlap deeper than a resting contact.
//
// It reads, never writes, against the world as the last step left it. A body that did not move since it was last
// asked is not asked again, so an idle machine costs a pose read per link of the rigs RigDriver drove, and a line at
// rest costs nothing. The solids of every part are kept in a grid by their world boxes, made once per scene (a moved
// link's box is kept up to date), and only a body whose box meets another part's solid there gets the narrow-phase
// query: a loop of 100 carriers touches its own track on every step and another part's solid almost never.
// Querying each carrier against the world measured +60% on the whole step (bench-sim, Cross Belt Loop), and asking
// the broad phase for the box around the whole loop on each step cost more than that.
//
// A link marked `throughDeck` is left out in another part's conveying deck: a chain transfer's chains rise between a
// roller conveyor's rollers, and the roller deck's collider is one box. Not gated on the line graph: a chain transfer
// set into a roller bed is not seated on it. Only decks, so the same link in a guard, a wall or a fixture is a hit.
import type Jolt from 'jolt-physics'
import type { FlowThrough } from '../core/flow/flowFacts'
import type { PartInstance } from '../core/types'
import type { BodyHolds } from './bodyHolds'
import { owners } from './cargoContacts'
import type { ContactSources, Owner } from './cargoContacts'
import type { JoltModule, LiveBox, RigInstance } from './worldTypes'

/** how far (m) a moving body may reach into a solid and still be a resting contact: as cargoContacts' INSIDE_DEPTH */
const THROUGH_DEPTH = 0.005
/** the grid's cell, m (XZ): about a conveyor's width, so a link meets a handful of cells */
const CELL = 1

interface Mover {
  body: Jolt.Body
  /** its world bounds now */
  box: Float64Array
  part: string
  link?: string
  cargo?: number
  /** a part whose solids this mover may stand in without a report: the holder of a held load */
  skip?: string
}

/** one part's solid in the grid */
interface Solid {
  owner: Owner
  box: Float64Array
  /** the grid cells it is filed under, as [x0, z0, x1, z1] */
  cells: [number, number, number, number]
  /** the last query that looked at it (so a solid in several cells is looked at once) */
  seen: number
}

export class DrivenContacts {
  /** each asked body's pose when it was last asked, by its BodyID bits */
  private readonly last = new Map<number, Float64Array>()
  private parents = new Map<string, string>()
  private parts: readonly PartInstance[] = []
  /** `part|link` of the links declared `throughDeck`, and of every conveying deck (made with the grid) */
  private readonly throughDeck = new Set<string>()
  private readonly decks = new Set<string>()
  /** every part's solid by its BodyID bits, and the grid of them; made when first needed after a scene change */
  private solids: Map<number, Solid> | null = null
  private readonly grid = new Map<number, Solid[]>()
  /** the floor's top, m (a mover reaching below it is in the floor) */
  private floorTop = -Infinity
  private stamp = 0

  constructor(
    private readonly J: JoltModule,
    private readonly src: () => ContactSources,
    /** the rigs RigDriver posed on its last drive (RigDriver.moved) */
    private readonly moved: readonly RigInstance[],
    private readonly holds: BodyHolds,
    private readonly boxes: readonly LiveBox[],
  ) {}

  /** the scene's parts, for which part is seated on which (their `parent`); a live edit hands them again, and the
   *  grid is made again from the bodies the edit built */
  setParts(parts: readonly PartInstance[]): void {
    this.parents = new Map()
    for (const p of parts) if (p.parent) this.parents.set(p.id, p.parent)
    this.parts = parts
    this.solids = null
    this.grid.clear()
    this.last.clear()
  }

  /** every overlap deeper than a resting contact of a body that moved since it was last asked */
  hits(): FlowThrough[] {
    if (this.moved.length === 0 && this.holds.holders.size === 0) return []
    const solids = this.solids ?? this.makeGrid()
    let out: FlowThrough[] | null = null
    let close: Mover[] | null = null
    for (const rig of this.moved) {
      const part = rig.rec.partId
      if (!part) continue
      for (const rb of rig.bodies) {
        const box = this.movedSince(rb.body)
        if (!box) continue
        const key = rb.body.GetID().GetIndexAndSequenceNumber()
        const own = solids.get(key)
        if (own) this.refile(own, box)
        if (this.meetsAny(box, part, undefined, rb.name)) (close ??= []).push({ body: rb.body, box, part, link: rb.name })
      }
    }
    if (this.holds.holders.size > 0) {
      let byId: Map<number, LiveBox> | null = null
      for (const [id, h] of this.holds.holders) {
        if (h.kind !== 'grip' || !h.rig) continue
        const part = (h.rig as RigInstance).rec?.partId
        if (!part) continue
        byId ??= new Map(this.boxes.map((b) => [b.id, b]))
        const live = byId.get(id)
        const box = live && this.movedSince(live.body)
        if (box && this.meetsAny(box, part, part, undefined)) (close ??= []).push({ body: live.body, box, part, cargo: id, skip: part })
      }
    }
    if (close) out = this.collide(close)
    return out ?? []
  }

  /** the body's world bounds when it moved since it was last asked, else undefined */
  private movedSince(body: Jolt.Body): Float64Array | undefined {
    const key = body.GetID().GetIndexAndSequenceNumber()
    const p = body.GetPosition()
    const q = body.GetRotation()
    const x = p.GetX(), y = p.GetY(), z = p.GetZ(), qx = q.GetX(), qy = q.GetY(), qz = q.GetZ(), qw = q.GetW()
    const was = this.last.get(key)
    if (!was) {
      // first seen: where it was built, or where it was picked up. Only a move from there is asked about.
      this.last.set(key, Float64Array.of(x, y, z, qx, qy, qz, qw))
      return undefined
    }
    if (was[0] === x && was[1] === y && was[2] === z && was[3] === qx && was[4] === qy && was[5] === qz && was[6] === qw) return undefined
    was[0] = x; was[1] = y; was[2] = z; was[3] = qx; was[4] = qy; was[5] = qz; was[6] = qw
    return boundsOf(body)
  }

  /** every part's solid, filed in the grid by its world box; the floor is kept as its top */
  private makeGrid(): Map<number, Solid> {
    const src = this.src()
    const table = owners(src)
    const solids = new Map<number, Solid>()
    this.grid.clear()
    this.floorTop = -Infinity
    for (const b of src.ground) this.floorTop = Math.max(this.floorTop, b.GetWorldSpaceBounds().mMax.GetY())
    this.throughDeck.clear()
    this.decks.clear()
    for (const [partId, g] of src.groups) {
      for (const rig of g.rigs ?? []) {
        for (const l of rig.geo.links) {
          const key = `${partId}|${l.name}`
          if (l.throughDeck) this.throughDeck.add(key)
          if (l.conveys) this.decks.add(key)
        }
      }
    }
    for (const g of src.groups.values()) {
      const all: Jolt.Body[] = [...g.bodies]
      for (const rig of g.rigs ?? []) for (const rb of rig.bodies) all.push(rb.body)
      for (const rec of g.behaviors ?? []) if (rec.deckBodies) all.push(...rec.deckBodies)
      for (const body of all) {
        const key = body.GetID().GetIndexAndSequenceNumber()
        const owner = table.get(key)
        if (!owner || owner.cargo || owner.part === undefined || solids.has(key)) continue
        const box = boundsOf(body)
        const solid: Solid = { owner, box, cells: cellsOf(box), seen: 0 }
        solids.set(key, solid)
        this.file(solid)
      }
    }
    this.solids = solids
    return solids
  }

  private file(s: Solid): void {
    const [x0, z0, x1, z1] = s.cells
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const k = cellKey(x, z)
      const list = this.grid.get(k)
      if (list) list.push(s)
      else this.grid.set(k, [s])
    }
  }

  private unfile(s: Solid): void {
    const [x0, z0, x1, z1] = s.cells
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const list = this.grid.get(cellKey(x, z))
      if (!list) continue
      const i = list.indexOf(s)
      if (i >= 0) list.splice(i, 1)
    }
  }

  /** a moved solid's new box, filed again when it left its cells */
  private refile(s: Solid, box: Float64Array): void {
    s.box = box
    const c = cellsOf(box)
    if (c[0] === s.cells[0] && c[1] === s.cells[1] && c[2] === s.cells[2] && c[3] === s.cells[3]) return
    this.unfile(s)
    s.cells = c
    this.file(s)
  }

  /** whether `box` meets the box of a solid of a part other than `part` and `skip` (the floor included) that its
   *  link (none for a held load) may not stand in by a declaration */
  private meetsAny(box: Float64Array, part: string, skip: string | undefined, link: string | undefined): boolean {
    if (box[1]! < this.floorTop - THROUGH_DEPTH) return true
    const stamp = ++this.stamp
    const [x0, z0, x1, z1] = cellsOf(box)
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const list = this.grid.get(cellKey(x, z))
      if (!list) continue
      for (const s of list) {
        if (s.seen === stamp) continue
        s.seen = stamp
        const o = s.owner
        if (o.part === part || (skip !== undefined && o.part === skip)) continue
        if (meets(box, s.box) && !this.declared(part, link, o)) return true
      }
    }
    return false
  }

  /** a part's driven link in solid `o` is declared: a `throughDeck` link in another part's conveying deck */
  private declared(part: string, link: string | undefined, o: Owner): boolean {
    if (o.part === undefined || link === undefined || !this.throughDeck.has(`${part}|${link}`)) return false
    return o.deck === true || (o.link !== undefined && this.decks.has(`${o.part}|${o.link}`))
  }

  private seated(a: string, b: string): boolean {
    return this.parents.get(a) === b || this.parents.get(b) === a
  }

  private collide(movers: readonly Mover[]): FlowThrough[] {
    const J = this.J
    const src = this.src()
    const solids = this.solids!
    const out: FlowThrough[] = []
    const settings = new J.CollideShapeSettings()
    settings.mMaxSeparationDistance = 0
    const scale = new J.Vec3(1, 1, 1)
    const offset = new J.RVec3(0, 0, 0)
    const anyBroadPhase = new J.BroadPhaseLayerFilter()
    const anyObject = new J.ObjectLayerFilter()
    const anyShape = new J.ShapeFilter()
    const query = src.system.GetNarrowPhaseQuery()
    try {
      for (const m of movers) {
        const collector = new J.CollideShapeAllHitCollisionCollector()
        const notSelf = new J.IgnoreSingleBodyFilter(m.body.GetID())
        query.CollideShape(m.body.GetShape(), scale, m.body.GetCenterOfMassTransform(), settings, offset, collector, anyBroadPhase, anyObject, notSelf, anyShape)
        const deepest = new Map<string, FlowThrough>()
        for (let i = 0; i < collector.mHits.size(); i++) {
          const h = collector.mHits.at(i)
          const depth = h.mPenetrationDepth
          if (depth <= THROUGH_DEPTH) continue
          const key = h.mBodyID2.GetIndexAndSequenceNumber()
          const floor = src.ground.some((g) => g.GetID().GetIndexAndSequenceNumber() === key)
          const o: Owner | undefined = floor ? FLOOR : solids.get(key)?.owner
          if (!o) continue
          if (o.part === m.part || (m.skip !== undefined && o.part === m.skip)) continue
          if (this.declared(m.part, m.link, o)) continue
          const prev = deepest.get(o.name)
          if (prev && prev.depth >= depth) continue
          const p = m.body.GetPosition()
          deepest.set(o.name, {
            part: m.part,
            ...(m.link !== undefined ? { link: m.link } : {}),
            ...(m.cargo !== undefined ? { cargo: m.cargo } : {}),
            against: o.part === undefined ? {} : o.link === undefined ? { part: o.part } : { part: o.part, link: o.link },
            depth,
            at: [p.GetX(), p.GetY(), p.GetZ()],
            ...(o.part !== undefined && this.seated(m.part, o.part) ? { seated: true } : {}),
          })
        }
        J.destroy(notSelf)
        J.destroy(collector)
        for (const t of deepest.values()) out.push(t)
      }
    } finally {
      J.destroy(settings)
      J.destroy(scale)
      J.destroy(offset)
      J.destroy(anyBroadPhase)
      J.destroy(anyObject)
      J.destroy(anyShape)
    }
    return out
  }
}

const FLOOR: Owner = { name: 'floor' }

function boundsOf(body: Jolt.Body): Float64Array {
  const b = body.GetWorldSpaceBounds()
  return Float64Array.of(b.mMin.GetX(), b.mMin.GetY(), b.mMin.GetZ(), b.mMax.GetX(), b.mMax.GetY(), b.mMax.GetZ())
}

function cellsOf(box: Float64Array): [number, number, number, number] {
  return [Math.floor(box[0]! / CELL), Math.floor(box[2]! / CELL), Math.floor(box[3]! / CELL), Math.floor(box[5]! / CELL)]
}

/** a cell's key: x and z packed into one number (a line spans far less than 2^20 cells each way) */
function cellKey(x: number, z: number): number {
  return (x + 0x80000) * 0x100000 + (z + 0x80000)
}

/** two world boxes (min xyz, max xyz) overlap by more than a resting contact */
function meets(a: Float64Array, b: Float64Array): boolean {
  return a[0]! < b[3]! - THROUGH_DEPTH && b[0]! < a[3]! - THROUGH_DEPTH && a[1]! < b[4]! - THROUGH_DEPTH && b[1]! < a[4]! - THROUGH_DEPTH && a[2]! < b[5]! - THROUGH_DEPTH && b[2]! < a[5]! - THROUGH_DEPTH
}
