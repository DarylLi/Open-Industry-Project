// The live cargo: every dynamic cargo body (SimWorld's `boxes`), the unit loads joined from them, the dressings on
// loads, and the per-step caches read over them - the batched pose snapshot and the rows-by-floor-cell grid. Cargo
// is created, removed, joined and split only here, and every add/remove bumps `boxesRev`, which is what keys the
// caches: nothing outside can change the list behind them. SimWorld owns one.
import type Jolt from 'jolt-physics'
import { CARGO_CAP_SEPARATE_CONTACTS, CARGO_KIND_PALLET, CARGO_KIND_TOTE, capsOfKind, cargoKindProduct } from '../core/frame'
import type { CargoShapeRef, FrameDressing } from '../core/frame'
import { composePose, relativePose } from '../core/cargoAssembly'
import type { ParamValue } from '../core/parts/partApi'
import type { CargoMarkValue } from '../core/parts/partPackage'
import type { WrapBody } from '../core/cargoWrap'
import { qApply, qConjugate, qMul } from '../core/rig/rigPose'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { buildPalletShape, buildPartCargoShape, buildToteShape, destroyBody, makeCargoBody } from './bodyFactory'
import { cargoKindPieces } from '../core/beamCast'
import type { CargoPiece } from '../core/cargoBody'
import { registryRevision } from '../core/parts/partRegistry'
import { anyAssembly, assemblyMarkNames, cargoLayer, seatedCollides } from './assemblyBodies'
import type { BodyHolds } from './bodyHolds'
import { composeUnitRows, refreshWrapBodies, wrapBodies } from './cargoLoads'
import { LAYER_MOVING } from './layers'
import { bodyKey } from './worldTypes'
import type { JoltModule, LiveBox, PartGroup, StepClock, UnitLoad } from './worldTypes'

/** rowsNear's floor cell (m), and the sizes below which / above which the plain row scan runs instead */
const GRID_CELL = 2
export const GRID_MIN_ROWS = 64
const GRID_MAX_CELLS = 256
/** the bucket of floor cell (ix, iz) in a table of `mask + 1` buckets */
const cellBucket = (ix: number, iz: number, mask: number): number => (Math.imul(ix, 73856093) ^ Math.imul(iz, 19349663)) & mask
const ascending = (a: number, b: number): number => a - b

export class CargoRegistry {
  /** every live cargo body, in creation order (the frame's row order); read anywhere, written only here */
  readonly boxes: LiveBox[]
  /** bumped on every boxes add/remove so a cached beam snapshot can't outlive the list it indexes */
  private boxesRev = 0
  private nextBoxId = 1
  /** every live unit load (ctx.join) */
  readonly units = new Set<UnitLoad>()
  /**
   * Dressings on loads (ctx.dress), by the frame id of the anchor body (the pallet the load stands on) and then by
   * the dressing's id. A machine grows one (CargoFlow.fulfillCargoOps); an authored unit load gets its own at the first
   * step (CargoFlow.seedAuthoredUnits). It is the load's from then on, so it goes where the anchor goes, and
   * removeBox drops it with the anchor. Run state, like the cargo it is on.
   */
  readonly dressings = new Map<number, Map<string, FrameDressing>>()
  /** the Jolt build's batched pos/quat reader for the frame walk + beam casts */
  private bodySnapshot: Jolt.BodySnapshot | null = null
  private snapIds: Uint32Array | null = null
  private snapOut: Float32Array | null = null
  /** (step, boxesRev) the cached step snapshot was taken at - see stepSnapshot() */
  private stepSnapStep = -1
  private stepSnapRev = -1
  private stepSnap: Float32Array | null = null
  /** counts the snapshots kept as the step's, so what is derived from one can be kept with it */
  private stepSnapGen = 0
  /** wrapBodies' answer, kept while the snapshot it was read from is the step's, with the row each entry was read
   *  for and the step it was made on */
  private wrapKept: { gen: number; step: number; bodies: WrapBody[]; boxes: LiveBox[] } | null = null
  /** a step is running (beginStep..endStep): a pose write then leaves the step's snapshot as it is (placeBody) */
  private stepping = false
  /** the pallet colliders (bodyFactory buildPalletShape), built once per size (mm) and shared by every pallet body
   *  of that size */
  private readonly palletShapes = new Map<string, Jolt.Shape>()
  /** the tote colliders (bodyFactory buildToteShape), built once per size (half-mm) and shared the same way */
  private readonly toteShapes = new Map<string, Jolt.Shape>()
  /** a part's own body shape per shape key (core/cargoBody.ts), built on its first body and shared like the pallet's */
  private readonly partShapes = new Map<string, Jolt.Shape>()
  /** what each body is (its product and params) by key, for the frame: the view draws a part's own visual from it, and
   *  the editor makes a selected spawned body that part */
  readonly shapeRefs = new Map<string, CargoShapeRef>()
  /** set by removeAll: a disposing world lets go of each unit's body with its last piece instead of splitting it */
  private disposing = false
  /** some body has been put on an assembly layer (relayer), so one may still be on it when no part is an assembly */
  private layered = false
  /** the part registry's revision the bodies' layers were last read at (beginStep) */
  private layerRev = registryRevision()

  // Cargo rows by floor cell, so a zone count or beam run (per behavior per tick) need not scan every row. A scene
  // with hundreds of cargo rows (a stocked rack line, unit loads at a dock) would otherwise cost rows x queries.
  // Built from the batched snapshot on first use in a step and kept while the step / boxesRev key holds. A query
  // returns ascending row indices, so it visits rows in the scan's own order: every sum, count and
  // tie-break comes out exactly as the full scan's (the golden trace does not move). Below GRID_MIN_ROWS, or for a
  // query spanning more than GRID_MAX_CELLS, the plain scan is cheaper and is what runs.
  // The rows are filed by a hash of their cell into flat arrays (a counting sort, so a bucket lists its rows in
  // ascending order), and a query keeps only the rows whose own cell is the one asked. Made again every step, so it
  // allocates nothing at a steady row count, and an area the cargo has left costs nothing.
  private gridMask = 0
  /** bucket b's rows are gridRows[gridStart[b] .. gridStart[b + 1]) */
  private gridStart = new Int32Array(0)
  private gridRows = new Int32Array(0)
  /** each row's floor cell; a row whose centre is not finite is in no bucket */
  private rowCellX = new Int32Array(0)
  private rowCellZ = new Int32Array(0)
  private rowBucket = new Int32Array(0)
  private rowGridStep = -1
  private rowGridRev = -1
  /** the largest bounding radius of any row this step: how far a beam can reach into a neighbouring cell */
  private rowGridMaxR = 0
  private readonly nearRows: number[] = []

  /**
   * `boxes` is the list this registry fills (the holds read it too); `clock` + `hz` stamp spawn times and key the
   * caches by step; `holds` lets go of a piece before its unit is taken apart and forgets a body that leaves;
   * `partGroups` is the world's, kept accurate when a part's cargo body is removed.
   */
  constructor(
    private readonly J: JoltModule,
    private readonly system: Jolt.PhysicsSystem,
    private readonly bodyInterface: Jolt.BodyInterface,
    private readonly axisY: Jolt.Vec3,
    private readonly clock: StepClock,
    private readonly hz: number,
    boxes: LiveBox[],
    private readonly holds: BodyHolds,
    private readonly partGroups: ReadonlyMap<string, PartGroup>,
  ) {
    this.boxes = boxes
  }

  /** how many cargo bodies this world has created (measurements' spawnedTotal) */
  get spawnedTotal(): number {
    return this.nextBoxId - 1
  }

  /** the new box's frame id, or -1 when the physics system has no room left for another body */
  createDynamicBox(
    x: number,
    y: number,
    z: number,
    hx: number,
    hy: number,
    hz: number,
    rotation: number | [number, number, number, number], // yaw, or a full orientation quat (tilted authored cargo)
    mass: number,
    friction: number,
    kind: number,
    partId: string | null,
    color: [number, number, number] = [1, 1, 1],
    // what the body is (its product and params, keyed for the frame), and for a part with its own body its pieces
    own?: { key: string; pieces?: readonly CargoPiece[]; product: string; params: Readonly<Record<string, ParamValue>> },
    // CARGO_CAP_* bits; a body that declares none has its kind's (a box, pallet or tote as it always was)
    caps: number = capsOfKind(kind),
  ): number {
    if (own && !this.shapeRefs.has(own.key)) {
      if (own.pieces) this.partShapes.set(own.key, this.keep(buildPartCargoShape(this.J, own.pieces)))
      this.shapeRefs.set(own.key, { packageId: own.product, params: own.params })
    }
    const body = makeCargoBody(this.J, this.bodyInterface, this.axisY, this.cargoShape(kind, hx, hy, hz, own?.key), x, y, z, rotation, mass, friction, (caps & CARGO_CAP_SEPARATE_CONTACTS) !== 0)
    if (!body) return -1
    const id = this.nextBoxId++
    this.boxesRev++
    this.boxes.push({ id, body, key: bodyKey(body), hx, hy, hz, kind, partId, color, spawnTime: this.clock.step / this.hz, mass, friction, unit: null, local: null, marks: null, attrTypes: null, ownerId: null, load: null, product: own?.product ?? cargoKindProduct(kind), ...(own ? { shapeKey: own.key } : {}), caps, pieces: own?.pieces ?? cargoKindPieces(kind, hx, hy, hz) })
    this.relayer(this.boxes[this.boxes.length - 1]!)
    return id
  }

  /** Put the body `box` is in on the object layer its load and its holder call for (assemblyBodies.ts cargoLayer):
   *  called for every cargo body made, and when a hold on one begins or ends. Nothing to do in a run with no assembly. */
  relayer(box: LiveBox): void {
    if (!this.layered && !anyAssembly()) return
    const layer = cargoLayer(box, this.holds.holders.has(box.id))
    if (layer !== LAYER_MOVING) this.layered = true
    const id = box.body.GetID()
    if (this.bodyInterface.GetObjectLayer(id) !== layer) this.bodyInterface.SetObjectLayer(id, layer)
  }

  /** Take a reference for the cache on a shape it is about to share. Jolt frees a shape with the last body that
   *  uses it. Without a reference of its own the cache would hand the freed shape to the next body once every
   *  body of that shape had been removed, and that body is then built on memory Jolt has given to something else. */
  private keep(shape: Jolt.Shape): Jolt.Shape {
    shape.AddRef()
    return shape
  }

  private palletShape(hx: number, hy: number, hz: number): Jolt.Shape {
    const key = `${Math.round(hx * 2000)}x${Math.round(hy * 2000)}x${Math.round(hz * 2000)}`
    let shape = this.palletShapes.get(key)
    if (!shape) {
      shape = this.keep(buildPalletShape(this.J, hx * 2, hz * 2, hy * 2))
      this.palletShapes.set(key, shape)
    }
    return shape
  }

  private toteShape(hx: number, hy: number, hz: number): Jolt.Shape {
    const key = `${Math.round(hx * 2000)}x${Math.round(hy * 2000)}x${Math.round(hz * 2000)}`
    let shape = this.toteShapes.get(key)
    if (!shape) {
      shape = this.keep(buildToteShape(this.J, hx * 2, hy * 2, hz * 2))
      this.toteShapes.set(key, shape)
    }
    return shape
  }

  /** a cargo piece's collider. A pallet's and a tote's are not their bounding boxes: a pallet carries its fork pockets,
   *  so a truck can put its blades in it (see palletShape), and a tote is open at the top, so cargo can go in it and it
   *  stacks on its foot (toteShape). A part with its own body is its shape by key (partShapes). Every other cargo body
   *  is the box it looks like. */
  private cargoShape(kind: number, hx: number, hy: number, hz: number, shapeKey?: string): Jolt.Shape {
    const own = shapeKey !== undefined ? this.partShapes.get(shapeKey) : undefined
    if (own) return own
    if (kind === CARGO_KIND_PALLET) return this.palletShape(hx, hy, hz)
    if (kind === CARGO_KIND_TOTE) return this.toteShape(hx, hy, hz)
    const J = this.J
    const halfExtent = new J.Vec3(hx, hy, hz)
    const shape = new J.BoxShape(halfExtent, Math.min(0.02, 0.4 * Math.min(hx, hy, hz)))
    J.destroy(halfExtent)
    return shape
  }

  /** `spent`: the body goes because its product became one body, so its part is not built again this run */
  removeBox(index: number, spent = false): void {
    const box = this.boxes[index]
    if (!box) return
    // a piece of a unit load leaves it first: taken apart into loose pieces (a disposing world just lets go of the
    // unit's body with its last piece), so the body removed below is this piece's own
    if (box.unit) {
      if (this.disposing) this.detachFromUnit(box)
      else this.splitUnit(box.unit)
    }
    this.boxesRev++
    this.boxes.splice(index, 1)
    this.dressings.delete(box.id) // a dressing goes with the pallet it was on
    this.holds.forget(box.id)
    // keep the owning part group's boxIds accurate when a cargo body is culled/despawned
    if (box.partId) {
      const group = this.partGroups.get(box.partId)
      const at = group?.boxIds.indexOf(box.id) ?? -1
      if (group && at >= 0) group.boxIds.splice(at, 1)
      // its last body gone into a finished product, the part is not built again by an edit of the running scene
      if (spent && group && group.boxIds.length === 0 && !this.disposing) group.spent = true
    }
    if (this.disposing && box.local) return // the unit's body went with its last piece (detachFromUnit)
    destroyBody(this.bodyInterface, box.body)
  }

  /** the world is going: remove every cargo body, last first */
  removeAll(): void {
    this.disposing = true
    while (this.boxes.length > 0) this.removeBox(this.boxes.length - 1)
  }

  /**
   * ctx.join: make the pieces at `rows` (anchor first) one unit load. The unit's body is a static compound of each
   * piece's own collider at its offset from the anchor, placed where the anchor stands and carrying on at its
   * speed; the pieces' own bodies go, and each piece rides the unit's from here (LiveBox.unit / local). Refused
   * (null) while something holds a piece, or when Jolt cannot build it. A load already joined as exactly these
   * pieces is returned as it is; pieces of other units are taken apart first, so a load re-joined with more on it
   * becomes one unit.
   */
  joinRows(rows: number[]): UnitLoad | null {
    const pieces = rows.map((i) => this.boxes[i]!)
    if (pieces.some((p) => this.holds.holders.has(p.id))) return null
    const already = new Set<UnitLoad>()
    for (const p of pieces) if (p.unit) already.add(p.unit)
    if (already.size === 1 && pieces.every((p) => p.unit) && [...already][0]!.members.length === pieces.length) return [...already][0]!
    for (const u of already) this.splitUnit(u)
    const J = this.J
    const bodies = this.wrapBodies()
    const a = bodies[rows[0]!]!
    const anchor = pieces[0]!
    const inv = qConjugate(a.quat)
    const settings = new J.StaticCompoundShapeSettings()
    const locals: { p: Vec3; q: Quat }[] = []
    let mass = 0
    for (let k = 0; k < pieces.length; k++) {
      const piece = pieces[k]!
      const b = bodies[rows[k]!]!
      const lp = qApply(inv, [b.pos[0] - a.pos[0], b.pos[1] - a.pos[1], b.pos[2] - a.pos[2]])
      const lq = qMul(inv, b.quat)
      locals.push({ p: lp, q: lq })
      const pos = new J.Vec3(lp[0], lp[1], lp[2])
      const rot = new J.Quat(lq[0], lq[1], lq[2], lq[3])
      settings.AddShapeShape(pos, rot, this.cargoShape(piece.kind, piece.hx, piece.hy, piece.hz, piece.shapeKey), 0)
      J.destroy(pos)
      J.destroy(rot)
      mass += piece.mass
    }
    const result = settings.Create()
    if (result.HasError()) {
      J.destroy(settings)
      return null
    }
    const shape = result.Get()
    J.destroy(settings)
    const lv = anchor.body.GetLinearVelocity()
    const vel: Vec3 = [lv.GetX(), lv.GetY(), lv.GetZ()]
    const av = anchor.body.GetAngularVelocity()
    const spin: Vec3 = [av.GetX(), av.GetY(), av.GetZ()]
    // the loose bodies go before the unit is added, or it would be created overlapping all of them
    for (const p of pieces) destroyBody(this.bodyInterface, p.body)
    const body = makeCargoBody(this.J, this.bodyInterface, this.axisY, shape, a.pos[0], a.pos[1], a.pos[2], a.quat, mass, anchor.friction)
    if (!body) {
      // Jolt's body table is full: put the pieces back as they were rather than lose them
      for (let k = 0; k < pieces.length; k++) {
        const piece = pieces[k]!
        const b = bodies[rows[k]!]!
        const own = makeCargoBody(this.J, this.bodyInterface, this.axisY, this.cargoShape(piece.kind, piece.hx, piece.hy, piece.hz, piece.shapeKey), b.pos[0], b.pos[1], b.pos[2], b.quat, piece.mass, piece.friction, (piece.caps & CARGO_CAP_SEPARATE_CONTACTS) !== 0)
        if (own) {
          piece.body = own
          piece.key = bodyKey(own)
          this.relayer(piece)
        }
      }
      this.boxesRev++
      return null
    }
    this.setBodyVelocity(body, vel, spin)
    const unit: UnitLoad = { body, key: bodyKey(body), members: pieces, marks: {} }
    for (let k = 0; k < pieces.length; k++) {
      const piece = pieces[k]!
      piece.body = body
      piece.key = unit.key
      piece.unit = unit
      piece.local = locals[k]!
    }
    this.units.add(unit)
    this.relayer(anchor)
    this.boxesRev++
    return unit
  }

  /**
   * Put the piece at `pieceRow` in slot `seat` of the assembly base at `baseRow`: at `local` in the base's frame, one
   * rigid body with the base's load (reassemble). The piece comes with its own load when it anchors one (a product
   * set in a fixture with what is assembled on it): every piece of it comes on, each where it stood on the piece. The
   * base may itself be seated in a load (a product in a fixture taking its next component); the load's anchor stays
   * the anchor. Null, and nothing changed, when the piece is held or rides in a load it does not anchor, or when the
   * base rides in a load it is neither the anchor of nor seated in.
   */
  seatRow(baseRow: number, pieceRow: number, seat: string, local: { p: Vec3; q: Quat }): UnitLoad | null {
    const base = this.boxes[baseRow]
    const piece = this.boxes[pieceRow]
    if (!base || !piece || piece === base) return null
    const old = base.unit
    const anchor = old ? old.members[0]! : base
    if (old && anchor !== base && base.seat === undefined) return null
    if (piece.unit && (piece.unit === old || piece.unit.members[0] !== piece)) return null
    const coming = piece.unit ? piece.unit.members : [piece]
    if (coming.some((m) => this.holds.holders.has(m.id))) return null
    const keep = new Map<LiveBox, { p: Vec3; q: Quat }>()
    for (const m of old?.members ?? []) if (m !== anchor && m.local) keep.set(m, m.local)
    const onAnchor = base === anchor || !base.local ? local : composePose(base.local, local)
    for (const m of coming) keep.set(m, m === piece || !m.local ? onAnchor : composePose(onAnchor, m.local))
    // in its slot before the body is built: which pieces collide is read off the seats (assemblyBodies.ts)
    piece.seat = seat
    piece.seatOn = base.id
    if (!this.reassemble(anchor, keep)) {
      delete piece.seat
      delete piece.seatOn
      return null
    }
    return anchor.unit
  }

  /**
   * Put the loose body at `row` at a pose and give it a velocity: a piece set exactly in its place on a loose assembly
   * (CargoFlow.snapAssemblies), moving as its base does so it is not left behind or thrown.
   */
  putRow(row: number, at: Vec3, turn: Quat, velocity: Vec3): void {
    const box = this.boxes[row]
    if (!box || box.unit) return
    const J = this.J
    const pos = new J.RVec3(at[0], at[1], at[2])
    const rot = new J.Quat(turn[0], turn[1], turn[2], turn[3])
    this.placeBody(box.body.GetID(), pos, rot)
    J.destroy(pos)
    J.destroy(rot)
    this.setBodyVelocity(box.body, velocity, [0, 0, 0])
  }

  /** the linear velocity of the body at `row` (m/s) */
  rowVelocity(row: number): Vec3 {
    const v = this.boxes[row]?.body.GetLinearVelocity()
    return v ? [v.GetX(), v.GetY(), v.GetZ()] : [0, 0, 0]
  }

  /**
   * Take pieces out of the load they are seated in (a hand lifting one out): each gets its own body back where it
   * sits, and the load keeps the rest, or its anchor stands alone again. False when `of` is in no load.
   */
  unseat(of: LiveBox, pieces: readonly LiveBox[]): boolean {
    const old = of.unit
    if (!old) return false
    const anchor = old.members[0]!
    const gone = new Set(pieces)
    if (gone.has(anchor)) return false
    const keep = new Map<LiveBox, { p: Vec3; q: Quat }>()
    for (const m of old.members) if (m !== anchor && !gone.has(m) && m.local) keep.set(m, m.local)
    return this.reassemble(anchor, keep)
  }

  /**
   * Take `root` out of the load it is seated in together with `riders`, the pieces seated on it (a product lifted
   * out of its fixture with everything assembled on it): they leave as one load of their own, `root` its anchor,
   * each rider where it was on it and still in its slot. The load they leave keeps the rest. The new load starts with
   * a copy of the old one's marks. False, and nothing changed, when `root` is in no load or anchors it.
   */
  liftOut(root: LiveBox, riders: readonly LiveBox[]): boolean {
    const old = root.unit
    if (!old || old.members[0] === root || !root.local) return false
    const marks = { ...old.marks }
    const from = root.local
    const seats = riders.map((m) => ({ m, seat: m.seat, seatOn: m.seatOn, local: m.local ? relativePose(from, m.local) : null }))
    if (!this.unseat(root, [root, ...riders])) return false
    const keep = new Map<LiveBox, { p: Vec3; q: Quat }>()
    for (const s of seats) if (s.local) keep.set(s.m, s.local)
    // each rider back in its slot before the load is built: which of them collide is read off the seats
    const seated = (on: boolean): void => {
      for (const s of seats) {
        if (on && s.local && s.seat !== undefined) s.m.seat = s.seat
        else delete s.m.seat
        if (on && s.local && s.seatOn !== undefined) s.m.seatOn = s.seatOn
        else delete s.m.seatOn
      }
    }
    if (keep.size > 0) {
      seated(true)
      if (!this.reassemble(root, keep)) seated(false)
    }
    if (root.unit) Object.assign(root.unit.marks, marks)
    else if (Object.keys(marks).length) root.marks = { ...(root.marks ?? {}), ...marks }
    return true
  }

  /**
   * Rebuild the body of an assembly base as the base and exactly the pieces of `keep`, each at its given place in the
   * base's frame. A piece of the base's load that `keep` leaves out gets its own body back where it sits; a piece of
   * `keep` that had its own body gives it up. The body is built here, not by joinRows and splitUnit, for three
   * reasons. A seated piece goes where its slot is, not where it stands. The pieces already seated keep their exact
   * places and the load its marks, where a split and a join would measure them again. And a base something holds
   * stays held (a fixture clamped on a carrier, a product being dragged): the new body takes the hold over
   * (BodyHolds.rehold), where joinRows refuses a held piece and a split makes the holder let go.
   *
   * A piece seated on a product that is not whole yet is in the load without a collider (assemblyBodies.ts
   * seatedCollides), read off the seats as they are when this is called. Its mass counts all the same.
   *
   * False, and nothing changed, when Jolt cannot build the shape.
   */
  private reassemble(base: LiveBox, keep: ReadonlyMap<LiveBox, { p: Vec3; q: Quat }>): boolean {
    const J = this.J
    const old = base.unit
    const members = [base, ...keep.keys()]
    const own: { p: Vec3; q: Quat } = { p: [0, 0, 0], q: [0, 0, 0, 1] }
    const locals = members.map((m) => (m === base ? own : keep.get(m)!))
    const dropped = (old?.members ?? []).filter((m) => m !== base && !keep.has(m))
    let shape: Jolt.Shape | null = null
    let mass = 0
    if (members.length > 1) {
      const solid = members.map((m) => seatedCollides(m, base, members))
      for (const m of members) mass += m.mass
      if (solid.filter(Boolean).length === 1) {
        // the base alone collides: its own shape is the load's
        shape = this.cargoShape(base.kind, base.hx, base.hy, base.hz, base.shapeKey)
      } else {
        const settings = new J.StaticCompoundShapeSettings()
        for (let k = 0; k < members.length; k++) {
          if (!solid[k]) continue
          const m = members[k]!
          const l = locals[k]!
          const pos = new J.Vec3(l.p[0], l.p[1], l.p[2])
          const rot = new J.Quat(l.q[0], l.q[1], l.q[2], l.q[3])
          settings.AddShapeShape(pos, rot, this.cargoShape(m.kind, m.hx, m.hy, m.hz, m.shapeKey), 0)
          J.destroy(pos)
          J.destroy(rot)
        }
        const result = settings.Create()
        if (result.HasError()) {
          J.destroy(settings)
          return false
        }
        shape = result.Get()
        J.destroy(settings)
      }
      shape.AddRef() // kept across the old bodies' removal, released once the new body has it
    }
    // the base's body as it is now, not as the step's snapshot has it: a gripper may have moved it this step
    const bp = base.body.GetPosition()
    const bq = base.body.GetRotation()
    const at: Vec3 = [bp.GetX(), bp.GetY(), bp.GetZ()]
    const turn: Quat = [bq.GetX(), bq.GetY(), bq.GetZ(), bq.GetW()]
    const lv = base.body.GetLinearVelocity()
    const vel: Vec3 = [lv.GetX(), lv.GetY(), lv.GetZ()]
    const av = base.body.GetAngularVelocity()
    const spin: Vec3 = [av.GetX(), av.GetY(), av.GetZ()]
    const droppedAt = dropped.map((m) => m.local ?? own)
    // the old bodies go first, or the new ones would be made overlapping them: the load's (or the bare base's), and
    // the own body of each piece coming on
    // (a piece that comes on with a load of its own brings that load's body, and its marks)
    const going = new Set<Jolt.Body>([base.body])
    const joining = new Set<UnitLoad>()
    for (const m of keep.keys()) {
      if (m.unit && m.unit !== old) joining.add(m.unit)
      if (!old || m.unit !== old) going.add(m.body)
    }
    for (const b of going) destroyBody(this.bodyInterface, b)
    if (old) this.units.delete(old)
    const marks: Record<string, CargoMarkValue> = old ? old.marks : {}
    for (const u of joining) {
      this.units.delete(u)
      Object.assign(marks, u.marks)
    }
    // Seated pieces sit inside one another (a housing in its fixture's pocket), so some sub-shape always hovers just
    // over what the product stands on. Merged manifolds would read the product as barely touching and sink it, as
    // they did a tote (bodyFactory makeCargoBody), so an assembled load keeps its contacts apart.
    const body = shape
      ? makeCargoBody(J, this.bodyInterface, this.axisY, shape, at[0], at[1], at[2], turn, mass, base.friction, true)
      : makeCargoBody(J, this.bodyInterface, this.axisY, this.cargoShape(base.kind, base.hx, base.hy, base.hz, base.shapeKey), at[0], at[1], at[2], turn, base.mass, base.friction, (base.caps & CARGO_CAP_SEPARATE_CONTACTS) !== 0)
    shape?.Release()
    // Jolt's body table cannot be full here when a piece came on (two bodies left for one). Taking pieces off needs
    // more bodies than it frees, so on a full table a piece that gets none is put back loose below, as splitUnit does.
    const unit: UnitLoad | null = body && shape ? { body, key: bodyKey(body), members, marks } : null
    if (unit && old?.attrTypes) unit.attrTypes = old.attrTypes
    if (unit && old?.partId !== undefined) unit.partId = old.partId
    const loose = unit ? dropped : [...new Set([...dropped, ...keep.keys()])]
    const looseAt = unit ? droppedAt : loose.map((m) => keep.get(m) ?? m.local ?? own)
    if (unit) {
      for (let k = 0; k < members.length; k++) {
        const m = members[k]!
        m.body = unit.body
        m.key = unit.key
        m.unit = unit
        m.local = locals[k]!
      }
      this.units.add(unit)
    } else {
      base.unit = null
      base.local = null
      if (old && Object.keys(old.marks).length) base.marks = { ...(base.marks ?? {}), ...old.marks }
      if (body) {
        base.body = body
        base.key = bodyKey(body)
      }
    }
    if (body) this.setBodyVelocity(body, vel, spin)
    for (let k = 0; k < loose.length; k++) {
      const m = loose[k]!
      const l = looseAt[k]!
      m.unit = null
      m.local = null
      delete m.seat
      delete m.seatOn
      this.holds.forget(m.id)
      const d = qApply(turn, l.p)
      const mine = makeCargoBody(J, this.bodyInterface, this.axisY, this.cargoShape(m.kind, m.hx, m.hy, m.hz, m.shapeKey), at[0] + d[0], at[1] + d[1], at[2] + d[2], qMul(turn, l.q), m.mass, m.friction, (m.caps & CARGO_CAP_SEPARATE_CONTACTS) !== 0)
      if (!mine) continue
      m.body = mine
      m.key = bodyKey(mine)
      this.relayer(m)
      this.setBodyVelocity(mine, vel, [0, 0, 0])
    }
    this.holds.rehold(base, unit ? [...keep.keys()] : [])
    if (body) this.relayer(base)
    this.boxesRev++
    return true
  }

  /**
   * Take a unit load apart (a piece removed from it, a hand taking hold of one): every piece gets its own body back,
   * where it stands and at the unit's speed. The unit's marks are left on each piece,
   * so a split load is still known to have been wrapped; a machine that cuts the film marks it otherwise. The marks
   * an assembly in the load kept on it are not: they say what is on a base, and each base that is left reads its own
   * slots again (CargoFlow.snapAssemblies).
   */
  splitUnit(unit: UnitLoad): void {
    if (!this.units.has(unit)) return
    for (const m of unit.members) if (this.holds.holders.has(m.id)) this.holds.letGo(m.id)
    const bodies = this.wrapBodies()
    const rowOf = new Map(this.boxes.map((b, i) => [b.id, i]))
    const lv = unit.body.GetLinearVelocity()
    const vel: Vec3 = [lv.GetX(), lv.GetY(), lv.GetZ()]
    const poses = unit.members.map((m) => bodies[rowOf.get(m.id) ?? -1])
    const assembly = assemblyMarkNames(unit.members)
    const left = Object.fromEntries(Object.entries(unit.marks).filter(([k]) => !assembly.has(k)))
    // the unit goes before the pieces are added, or each would be created inside it
    this.units.delete(unit)
    destroyBody(this.bodyInterface, unit.body)
    for (let k = 0; k < unit.members.length; k++) {
      const m = unit.members[k]!
      const pose = poses[k]
      m.unit = null
      m.local = null
      delete m.seat
      delete m.seatOn
      if (Object.keys(left).length) m.marks = { ...(m.marks ?? {}), ...left }
      if (!pose) continue
      const own = makeCargoBody(this.J, this.bodyInterface, this.axisY, this.cargoShape(m.kind, m.hx, m.hy, m.hz, m.shapeKey), pose.pos[0], pose.pos[1], pose.pos[2], pose.quat, m.mass, m.friction, (m.caps & CARGO_CAP_SEPARATE_CONTACTS) !== 0)
      if (!own) continue
      m.body = own
      m.key = bodyKey(own)
      this.relayer(m)
      this.setBodyVelocity(own, vel, [0, 0, 0])
    }
    this.boxesRev++
  }

  /** a disposing world lets go of a unit piece by piece: its body goes with its last piece (see removeBox) */
  private detachFromUnit(box: LiveBox): void {
    const u = box.unit
    if (!u) return
    u.members = u.members.filter((m) => m !== box)
    if (u.members.length === 0 && this.units.delete(u)) destroyBody(this.bodyInterface, u.body)
  }

  private setBodyVelocity(body: Jolt.Body, v: Vec3, w: Vec3): void {
    const J = this.J
    const lv = new J.Vec3(v[0], v[1], v[2])
    const av = new J.Vec3(w[0], w[1], w[2])
    this.bodyInterface.SetLinearAndAngularVelocity(body.GetID(), lv, av)
    J.destroy(lv)
    J.destroy(av)
  }

  setDressing(d: FrameDressing): void {
    let m = this.dressings.get(d.anchor)
    if (!m) this.dressings.set(d.anchor, (m = new Map()))
    m.set(d.id, d)
  }

  /** every live cargo body as the load measure sees it (core/cargoWrap), row for row with this.boxes. Kept while the
   *  step's snapshot stands (a body's half extents never change), so every product-state op of a step shares one:
   *  a wrapper dressing its load on every step otherwise made four arrays for each cargo body in the scene. Read
   *  only, and only within the call that asked: on a later step the same entries hold the new poses. */
  wrapBodies(): WrapBody[] {
    const snap = this.stepSnapshot()
    const kept = this.wrapKept
    if (kept !== null && kept.gen === this.stepSnapGen) return kept.bodies
    const step = this.clock.step
    // A list from an earlier step is held by nobody (every op reads it within its call), so its entries are updated
    // in place for the rows that hold the same body. One made again within this step is new, since an op may still
    // hold the one it replaces (a join re-reads the list while the op that asked for it runs).
    if (kept !== null && kept.step !== step) {
      refreshWrapBodies(kept.bodies, kept.boxes, this.boxes, snap)
      kept.gen = this.stepSnapGen
      kept.step = step
      return kept.bodies
    }
    this.wrapKept = { gen: this.stepSnapGen, step, bodies: wrapBodies(this.boxes, snap), boxes: [...this.boxes] }
    return this.wrapKept.bodies
  }

  /**
   * Set a cargo body's position, rotation or both, and wake it: a gizmo drag, a gripper carrying its load, the pilot
   * turning what it holds. Every cargo pose write outside the solver goes through here (eslint bans the raw calls
   * elsewhere in src/sim). A write between steps makes the cached snapshot stale, so the next step fills afresh (see
   * frameSnapshot). A write during a step leaves it as it is: the step's consumers all read the poses the step began
   * with.
   */
  placeBody(id: Jolt.BodyID, pos: Jolt.RVec3 | null, rot: Jolt.Quat | null): void {
    const J = this.J
    if (pos && rot) this.bodyInterface.SetPositionAndRotation(id, pos, rot, J.EActivation_Activate)
    else if (pos) this.bodyInterface.SetPosition(id, pos, J.EActivation_Activate)
    else if (rot) this.bodyInterface.SetRotation(id, rot, J.EActivation_Activate)
    if (!this.stepping) this.stepSnapStep = -1
  }

  /** SimWorld.step brackets the step with these, so placeBody knows which side of one a write is on */
  beginStep(): void {
    this.stepping = true
    // a part made an assembly, or no longer one, while the run goes on: every body's layer is read again
    if (this.layerRev !== registryRevision()) {
      this.layerRev = registryRevision()
      if (this.layered || anyAssembly()) {
        const seen = new Set<number>()
        for (const box of this.boxes) {
          if (seen.has(box.key)) continue
          seen.add(box.key)
          this.relayer(box)
        }
      }
    }
  }

  endStep(): void {
    this.stepping = false
  }

  /** grow-on-demand accessors for the native snapshot's shared buffers */
  private ensureSnapshot(count: number): { ids: Uint32Array; out: Float32Array } {
    const J = this.J
    const Snapshot = (J as unknown as { BodySnapshot: new (cap: number) => Jolt.BodySnapshot }).BodySnapshot
    if (!this.bodySnapshot || this.bodySnapshot.GetCapacity() < count) {
      if (this.bodySnapshot) J.destroy(this.bodySnapshot)
      let cap = 4096
      while (cap < count) cap *= 2
      this.bodySnapshot = new Snapshot(cap)
      const heap = J as unknown as { HEAPU32: Uint32Array; HEAPF32: Float32Array }
      this.snapIds = new Uint32Array(heap.HEAPU32.buffer, this.bodySnapshot.GetIdsPtr(), cap)
      this.snapOut = new Float32Array(heap.HEAPF32.buffer, this.bodySnapshot.GetOutPtr(), cap * 7)
    }
    return { ids: this.snapIds as Uint32Array, out: this.snapOut as Float32Array }
  }

  /** One WASM call reads every live box's pos+quat (7 floats each, box-list order). It replaces the
   *  ~9 getter crossings per box the frame walk / beam casts would otherwise make (~1 µs per box). */
  snapshotBoxes(): Float32Array {
    const n = this.boxes.length
    const s = this.ensureSnapshot(n)
    for (let i = 0; i < n; i++) s.ids[i] = (this.boxes[i] as LiveBox).key
    ;(this.bodySnapshot as Jolt.BodySnapshot).Fill(this.system, n)
    const out = s.out
    // a unit load's pieces all read the unit's pose above; compose each with its fixed offset in the unit
    if (this.units.size) composeUnitRows(this.boxes, out, n)
    return out
  }

  /**
   * The snapshot every per-box consumer before the solver shares in one step: cull, beam casts, zone counts and
   * despawns, load cells, cargo ops, flow facts, the gripper's grab search. Keyed by (step, boxesRev), so a spawn or
   * despawn mid-step re-reads rows for the shifted list, and a pose written between steps re-reads them (placeBody).
   */
  stepSnapshot(): Float32Array {
    const kept = this.stepSnap
    if (kept === null || this.stepSnapStep !== this.clock.step || this.stepSnapRev !== this.boxesRev) return this.keepAsStepSnapshot(this.snapshotBoxes())
    return kept
  }

  /**
   * The frame's snapshot, taken after the solver. The step counter has already moved on, so these are the poses the
   * next step begins with, unless something moves a body (placeBody) or changes the list (boxesRev) first. Kept as
   * that step's snapshot, which saves the next step a second fill of every body.
   */
  frameSnapshot(): Float32Array {
    return this.keepAsStepSnapshot(this.snapshotBoxes())
  }

  private keepAsStepSnapshot(snap: Float32Array): Float32Array {
    this.stepSnap = snap
    this.stepSnapGen++
    this.stepSnapStep = this.clock.step
    this.stepSnapRev = this.boxesRev
    return snap
  }

  ensureRowGrid(snap: Float32Array): void {
    if (this.rowGridStep === this.clock.step && this.rowGridRev === this.boxesRev) return
    this.rowGridStep = this.clock.step
    this.rowGridRev = this.boxesRev
    const boxes = this.boxes
    const n = boxes.length
    let buckets = 64
    while (buckets < 2 * n) buckets *= 2
    if (this.gridStart.length < buckets + 1) this.gridStart = new Int32Array(buckets + 1)
    if (this.rowCellX.length < n) {
      const cap = Math.max(n, this.rowCellX.length * 2)
      this.rowCellX = new Int32Array(cap)
      this.rowCellZ = new Int32Array(cap)
      this.rowBucket = new Int32Array(cap)
      this.gridRows = new Int32Array(cap)
    }
    const mask = buckets - 1
    this.gridMask = mask
    const start = this.gridStart
    start.fill(0, 0, buckets + 1)
    const cellX = this.rowCellX
    const cellZ = this.rowCellZ
    const bucketOf = this.rowBucket
    let maxRSq = 0
    for (let i = 0; i < n; i++) {
      const box = boxes[i]!
      const o = i * 7
      const x = snap[o] as number
      const z = snap[o + 2] as number
      const rSq = box.hx * box.hx + box.hy * box.hy + box.hz * box.hz
      if (rSq > maxRSq) maxRSq = rSq
      if (!Number.isFinite(x) || !Number.isFinite(z)) {
        bucketOf[i] = -1 // not finite: no query reaches it
        continue
      }
      const ix = Math.floor(x / GRID_CELL) | 0
      const iz = Math.floor(z / GRID_CELL) | 0
      cellX[i] = ix
      cellZ[i] = iz
      const b = cellBucket(ix, iz, mask)
      bucketOf[i] = b
      start[b + 1] = start[b + 1]! + 1
    }
    for (let b = 0; b < buckets; b++) start[b + 1] = start[b + 1]! + start[b]!
    // filled in row order, so each bucket's rows come out ascending; the fill moves each bucket's start to its end,
    // and walking back down puts the starts back
    const rows = this.gridRows
    for (let i = 0; i < n; i++) {
      const b = bucketOf[i]!
      if (b < 0) continue
      const k = start[b]!
      rows[k] = i
      start[b] = k + 1
    }
    for (let b = buckets; b > 0; b--) start[b] = start[b - 1]!
    start[0] = 0
    this.rowGridMaxR = Math.sqrt(maxRSq)
  }

  /** changes whenever a body is added to the list or removed from it */
  get listRev(): number {
    return this.boxesRev
  }

  /** the largest bounding radius of any row, as of the last ensureRowGrid */
  get maxRowRadius(): number {
    return this.rowGridMaxR
  }

  /** the rows whose centre may lie in world XZ box [x0, x1] x [z0, z1], ascending; null = scan every row */
  rowsNear(snap: Float32Array, x0: number, z0: number, x1: number, z1: number): number[] | null {
    if (this.boxes.length < GRID_MIN_ROWS) return null
    const ix0 = Math.floor(x0 / GRID_CELL)
    const ix1 = Math.floor(x1 / GRID_CELL)
    const iz0 = Math.floor(z0 / GRID_CELL)
    const iz1 = Math.floor(z1 / GRID_CELL)
    if (!((ix1 - ix0 + 1) * (iz1 - iz0 + 1) <= GRID_MAX_CELLS)) return null // huge, or not finite
    this.ensureRowGrid(snap)
    const out = this.nearRows
    out.length = 0
    const { gridMask: mask, gridStart: start, gridRows: rows, rowCellX: cellX, rowCellZ: cellZ } = this
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const b = cellBucket(ix, iz, mask)
        for (let k = start[b]!, end = start[b + 1]!; k < end; k++) {
          const i = rows[k]!
          if (cellX[i] === ix && cellZ[i] === iz) out.push(i)
        }
      }
    }
    return out.sort(ascending)
  }

  /** Whether {@link rowsNear} would answer with no rows, and null where it answers null. It stops at the first cell
   *  that holds a row and lists none: a sensor beside a full rack asks this on every step, and listing and sorting
   *  the rack's rows to learn there is one cost more than every beam cast of the step. */
  noRowsNear(snap: Float32Array, x0: number, z0: number, x1: number, z1: number): boolean | null {
    if (this.boxes.length < GRID_MIN_ROWS) return null
    const ix0 = Math.floor(x0 / GRID_CELL)
    const ix1 = Math.floor(x1 / GRID_CELL)
    const iz0 = Math.floor(z0 / GRID_CELL)
    const iz1 = Math.floor(z1 / GRID_CELL)
    if (!((ix1 - ix0 + 1) * (iz1 - iz0 + 1) <= GRID_MAX_CELLS)) return null // huge, or not finite
    this.ensureRowGrid(snap)
    const { gridMask: mask, gridStart: start, gridRows: rows, rowCellX: cellX, rowCellZ: cellZ } = this
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const b = cellBucket(ix, iz, mask)
        for (let k = start[b]!, end = start[b + 1]!; k < end; k++) {
          const i = rows[k]!
          if (cellX[i] === ix && cellZ[i] === iz) return false
        }
      }
    }
    return true
  }

  /** free the snapshot reader; after the world's JoltInterface is gone */
  dispose(): void {
    // the cache's own references (keep): the bodies are gone, so this frees the shapes
    for (const shapes of [this.palletShapes, this.toteShapes, this.partShapes]) {
      for (const shape of shapes.values()) shape.Release()
      shapes.clear()
    }
    if (this.bodySnapshot) {
      this.J.destroy(this.bodySnapshot)
      this.bodySnapshot = null
      this.snapIds = this.snapOut = this.stepSnap = null
    }
  }
}
