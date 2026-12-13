// A part built from a sim-ready glTF model: a model whose nodes carry `extras.oip`, the rig manifest's own fields
// written onto them (docs/sim-ready-models.md). The node tree and transforms give each link's parent and pose; the
// fields give what the link is. Pure: it reads the parsed glTF JSON and returns the rig, bounds, ports and conveyor,
// or the problems that stop it. The model itself is the part's one asset, carved into links by `keepNode` and
// `hideNodes`.
import type { ConveyorDecl, MeshNodeSlide, MeshNodeSpin, PartMaterial, PartPort, RigGeometry, RigJoint, RigLink } from './partPackage'
import { apply, emptyBox, growBox, isEmpty, mul, nodeMatrix, type Box3Like } from '../glbBox'

/** The convention's version this reader knows. */
export const SIM_READY_VERSION = 1

type Vec3 = [number, number, number]
type Quat = [number, number, number, number]

/* eslint-disable @typescript-eslint/no-explicit-any -- glTF JSON, read as the spec lays it out */
type GltfJson = any
type GltfNode = any
/* eslint-enable @typescript-eslint/no-explicit-any */

/** The fields a node's `extras.oip` may hold. Each but `link`, `flow`, `joint` and `port` is a RigLink field;
 *  `lamps` go on the mesh link that draws the node, and `spinNodes` and `slideNodes` on that link's mesh shape. */
const LINK_FIELDS = ['shape', 'hidden', 'collision', 'conveys', 'bed', 'friction', 'sideGuard', 'sideRail', 'beam', 'zone', 'grip', 'loadCell', 'camera', 'array'] as const
const NODE_FIELDS = new Set<string>(['link', 'flow', 'joint', 'port', 'lamps', 'spinNodes', 'slideNodes', ...LINK_FIELDS])
const SCENE_FIELDS = new Set(['v', 'id', 'name', 'description', 'category', 'attribution', 'origin', 'conveyor', 'materials'])
/** a material's fields that name an image asset, which an imported part has none of: its one asset is the model */
const TEXTURE_FIELDS = ['albedo', 'orm', 'normal'] as const

/** What the scene's `extras.oip` says about the part. */
export interface SimReadyHeader {
  v: number
  id?: string
  name?: string
  description?: string
  category?: string
  attribution?: string
  origin?: string | Vec3
  conveyor?: ConveyorDecl
  /** the package's materials, which a mesh link, a dressing or a unit load names by id (a stretch wrapper's film) */
  materials?: PartMaterial[]
}

/** A part read from a sim-ready model. */
export interface SimReadyPart {
  header: SimReadyHeader
  geometry: RigGeometry
  ports: PartPort[]
  /** the straight bed's length and width (m), from the decks that no joint moves; null without a straight bed */
  bed: { length: number; width: number } | null
  /** the turntable bed's round deck: the link carrying the joint that turns it, and how far its decks reach from the
   *  axis (m); null without a turntable bed */
  turntable: { deck: string; joint: string; radius: number } | null
  /** what the behavior can drive and read, for the script's comment: decks in the order setSurfaceVelocity takes them */
  handles: { joints: string[]; beams: string[]; zones: string[]; decks: string[]; lamps: string[] }
  /** what was read other than as written, one line each */
  notes: string[]
}

export type SimReadyResult = { ok: true; part: SimReadyPart } | { ok: false; problems: string[] }

/** The scene's `extras.oip`, or null when the model is not sim-ready (it imports as one mesh). */
export function simReadyHeader(json: GltfJson): unknown {
  const scene = json?.scenes?.[json.scene ?? 0]
  return scene?.extras?.oip ?? null
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isVec3 = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
const r6 = (n: number): number => {
  const v = Math.round(n * 1e6) / 1e6
  return Object.is(v, -0) ? 0 : v
}
const v6 = (a: readonly number[]): Vec3 => [r6(a[0]!), r6(a[1]!), r6(a[2]!)]
// a pose keeps nine decimals: a turn rounded to six moves a piece 10 µm at 10 m from its frame
const r9 = (n: number): number => {
  const v = Math.round(n * 1e9) / 1e9
  return Object.is(v, -0) ? 0 : v
}
const v9 = (a: readonly number[]): Vec3 => [r9(a[0]!), r9(a[1]!), r9(a[2]!)]
const q9 = (q: Quat): Quat => [r9(q[0]), r9(q[1]), r9(q[2]), r9(q[3])]

function qMul(a: Quat, b: Quat): Quat {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
}
const qInv = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]]
function qApply(q: Quat, v: readonly number[]): Vec3 {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2]! - z * v[1]!)
  const ty = 2 * (z * v[0]! - x * v[2]!)
  const tz = 2 * (x * v[1]! - y * v[0]!)
  return [v[0]! + w * tx + (y * tz - z * ty), v[1]! + w * ty + (z * tx - x * tz), v[2]! + w * tz + (x * ty - y * tx)]
}
const isIdentity = (q: Quat): boolean => Math.abs(Math.abs(q[3]) - 1) < 1e-9

/** A world matrix taken apart: position, rotation and the scale on each local axis. Shear is not kept. */
function decompose(m: readonly number[]): { pos: Vec3; quat: Quat; scale: Vec3 } {
  const sx = Math.hypot(m[0]!, m[1]!, m[2]!)
  const sy = Math.hypot(m[4]!, m[5]!, m[6]!)
  const sz = Math.hypot(m[8]!, m[9]!, m[10]!)
  const r00 = m[0]! / sx, r10 = m[1]! / sx, r20 = m[2]! / sx
  const r01 = m[4]! / sy, r11 = m[5]! / sy, r21 = m[6]! / sy
  const r02 = m[8]! / sz, r12 = m[9]! / sz, r22 = m[10]! / sz
  const tr = r00 + r11 + r22
  let q: Quat
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2
    q = [(r21 - r12) / s, (r02 - r20) / s, (r10 - r01) / s, s / 4]
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2
    q = [s / 4, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s]
  } else if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2
    q = [(r01 + r10) / s, s / 4, (r12 + r21) / s, (r02 - r20) / s]
  } else {
    const s = Math.sqrt(1 + r22 - r00 - r11) * 2
    q = [(r02 + r20) / s, (r12 + r21) / s, s / 4, (r10 - r01) / s]
  }
  if (q[3] < 0) q = [-q[0], -q[1], -q[2], -q[3]]
  return { pos: [m[12]!, m[13]!, m[14]!], quat: q, scale: [sx, sy, sz] }
}

/** A link name from a node's: what the rig accepts (letters, digits, `_` and `-`). */
export function simReadyLinkName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_') || 'link'
}

/** The turn that carries a deck's +X onto `flow` (an axis of the node's frame in its plan: ±X or ±Z), or null. */
function flowTurn(flow: Vec3): { quat: Quat; swap: boolean } | null {
  const [x, y, z] = flow
  if (Math.abs(y) > 1e-9) return null
  const h = Math.SQRT1_2
  if (Math.abs(x - 1) < 1e-9 && Math.abs(z) < 1e-9) return { quat: [0, 0, 0, 1], swap: false }
  if (Math.abs(x + 1) < 1e-9 && Math.abs(z) < 1e-9) return { quat: [0, 1, 0, 0], swap: false }
  // a turn of +90 degrees about Y carries +X to -Z
  if (Math.abs(z + 1) < 1e-9 && Math.abs(x) < 1e-9) return { quat: [0, h, 0, h], swap: true }
  if (Math.abs(z - 1) < 1e-9 && Math.abs(x) < 1e-9) return { quat: [0, -h, 0, h], swap: true }
  return null
}

interface NodeInfo {
  index: number
  name: string
  node: GltfNode
  parent: number | null
  world: number[]
  oip: Record<string, unknown> | null
}

/**
 * The part a sim-ready model describes. `asset` is the id the model takes in the part's assets. Every problem is
 * collected and returned together, each naming the node and the field.
 */
export function simReadyPart(json: GltfJson, asset = 'model'): SimReadyResult {
  const problems: string[] = []
  const notes: string[] = []
  const head = simReadyHeader(json)
  if (!isObj(head)) return { ok: false, problems: ['the scene has no extras.oip: the model is not sim-ready (docs/sim-ready-models.md)'] }
  for (const k of Object.keys(head)) if (!SCENE_FIELDS.has(k)) problems.push(`scene extras.oip: unknown field "${k}"`)
  if (head.v !== SIM_READY_VERSION) return { ok: false, problems: [`scene extras.oip.v is ${JSON.stringify(head.v)}; this import reads version ${SIM_READY_VERSION}`] }
  for (const k of ['id', 'name', 'description', 'category', 'attribution'] as const)
    if (head[k] !== undefined && typeof head[k] !== 'string') problems.push(`scene extras.oip.${k}: a string`)
  const o0 = head.origin
  if (o0 !== undefined && typeof o0 !== 'string' && !(Array.isArray(o0) && o0.length === 3 && o0.every((v) => typeof v === 'number' && Number.isFinite(v))))
    problems.push('scene extras.oip.origin: a node\'s name, or a point [x, y, z] in the model\'s axes')
  if (head.conveyor !== undefined && !isObj(head.conveyor)) problems.push('scene extras.oip.conveyor: an object, the manifest\'s conveyor declaration')
  if (head.materials !== undefined) {
    if (!Array.isArray(head.materials) || !head.materials.every((m) => isObj(m) && typeof m.id === 'string' && m.id !== ''))
      problems.push('scene extras.oip.materials: a list of the manifest\'s materials, each with an id')
    else
      for (const m of head.materials as Record<string, unknown>[])
        for (const k of TEXTURE_FIELDS)
          if (m[k] !== undefined) problems.push(`scene extras.oip.materials "${String(m.id)}": ${k} names an image, and the model is the part's one asset; give color, metalness, roughness or a pattern`)
  }
  const header = head as unknown as SimReadyHeader

  // the node tree, with each node's world matrix and parent
  const nodes: GltfNode[] = json.nodes ?? []
  const info: NodeInfo[] = []
  const byName = new Map<string, NodeInfo>()
  const visit = (i: number, parent: number | null, parentWorld: number[]): void => {
    const n = nodes[i]
    if (!n) return
    const world = mul(parentWorld, nodeMatrix(n))
    const name = typeof n.name === 'string' && n.name !== '' ? n.name : `node ${i}`
    const oip = n.extras?.oip
    const ni: NodeInfo = { index: i, name, node: n, parent, world, oip: isObj(oip) ? oip : null }
    if (oip !== undefined && !isObj(oip)) problems.push(`node "${name}": extras.oip is not an object`)
    info[i] = ni
    if (byName.has(name) && (ni.oip || byName.get(name)!.oip)) problems.push(`node "${name}": two nodes have this name; a carved model needs each named node once`)
    if (!byName.has(name)) byName.set(name, ni)
    for (const c of n.children ?? []) visit(c, i, world)
  }
  const scene = json.scenes?.[json.scene ?? 0]
  const ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  for (const root of scene?.nodes ?? []) visit(root, null, ident)
  const all = info.filter(Boolean)
  if (json.extensionsUsed?.includes?.('KHR_physics_rigid_bodies') || json.extensionsUsed?.includes?.('KHR_implicit_shapes'))
    notes.push('the glTF physics extensions (KHR_physics_rigid_bodies, KHR_implicit_shapes) are not read: write colliders and joints in extras.oip')

  // the part's origin: a point in the model's axes, or a node's position, unturned
  let origin: Vec3 = [0, 0, 0]
  if (Array.isArray(header.origin)) {
    if (header.origin.length === 3 && header.origin.every((v) => typeof v === 'number' && Number.isFinite(v))) origin = [header.origin[0], header.origin[1], header.origin[2]]
  } else if (typeof header.origin === 'string') {
    const o = byName.get(header.origin)
    if (!o) problems.push(`scene extras.oip.origin: no node named "${header.origin}"`)
    else {
      const d = decompose(o.world)
      if (!isIdentity(d.quat)) problems.push(`node "${o.name}": the origin node is turned; the part's axes are the model's, so leave it unturned`)
      origin = d.pos
    }
  }

  // each node's own fields, checked
  const marked = all.filter((n) => n.oip)
  for (const n of marked) {
    for (const k of Object.keys(n.oip!)) if (!NODE_FIELDS.has(k)) problems.push(`node "${n.name}": extras.oip has an unknown field "${k}"`)
    const o = n.oip!
    if (o.link !== undefined && (typeof o.link !== 'string' || o.link === '')) problems.push(`node "${n.name}": extras.oip.link is a name`)
    if (o.joint !== undefined && !isObj(o.joint)) problems.push(`node "${n.name}": extras.oip.joint is an object, a RigJoint without its link`)
    if (o.port !== undefined && !isObj(o.port)) problems.push(`node "${n.name}": extras.oip.port is an object, a PartPort without its "at"`)
    if (o.flow !== undefined && (!isVec3(o.flow) || !flowTurn(o.flow))) problems.push(`node "${n.name}": extras.oip.flow is [1, 0, 0], [-1, 0, 0], [0, 0, 1] or [0, 0, -1] in the node's frame`)
    if (o.flow !== undefined && o.conveys !== true) problems.push(`node "${n.name}": extras.oip.flow is for a conveys deck`)
    if (o.lamps !== undefined && !Array.isArray(o.lamps)) problems.push(`node "${n.name}": extras.oip.lamps is a list of RigLamp`)
    if (o.spinNodes !== undefined && (!Array.isArray(o.spinNodes) || !o.spinNodes.every(isObj)))
      problems.push(`node "${n.name}": extras.oip.spinNodes is a list of MeshNodeSpin`)
    if (o.slideNodes !== undefined && (!Array.isArray(o.slideNodes) || !o.slideNodes.every(isObj)))
      problems.push(`node "${n.name}": extras.oip.slideNodes is a list of MeshNodeSlide`)
    if (o.shape !== undefined && !isObj(o.shape)) problems.push(`node "${n.name}": extras.oip.shape is a RigShape object`)
    if (o.joint !== undefined && o.hidden === true && n.node.mesh != null)
      problems.push(`node "${n.name}": a node that moves cannot be hidden while it draws; put the hidden collider on a child node`)
  }
  if (problems.length) return { ok: false, problems }

  const isMover = (n: NodeInfo): boolean => isObj(n.oip?.joint)
  /** the nearest ancestor that moves, whose frame the node's link hangs from; null = the part's root */
  const moverOf = (n: NodeInfo): NodeInfo | null => {
    for (let p = n.parent; p !== null; p = info[p]!.parent) if (isMover(info[p]!)) return info[p]!
    return null
  }
  const linkName = (n: NodeInfo): string => simReadyLinkName((n.oip?.link as string | undefined) ?? n.name)

  const usedNames = new Set<string>()
  const claim = (name: string, n: NodeInfo): string => {
    if (usedNames.has(name)) problems.push(`node "${n.name}": the link name "${name}" is taken by another node; give extras.oip.link`)
    usedNames.add(name)
    return name
  }
  // the frame a node's link hangs from: its world pose (unscaled) in the raw model's coordinates
  const frameOf = (m: NodeInfo | null): { pos: Vec3; quat: Quat } => (m ? (({ pos, quat }) => ({ pos, quat }))(decompose(m.world)) : { pos: origin, quat: [0, 0, 0, 1] })
  /** `pos`, `quat` (model coordinates) in the frame of `m` */
  const inFrame = (m: NodeInfo | null, pos: readonly number[], quat: Quat): { offset: Vec3; quat: Quat } => {
    const f = frameOf(m)
    const inv = qInv(f.quat)
    return { offset: qApply(inv, [pos[0]! - f.pos[0], pos[1]! - f.pos[1], pos[2]! - f.pos[2]]), quat: qMul(inv, quat) }
  }
  const placed = (link: RigLink, at: { offset: Vec3; quat: Quat }, parent: string | null): RigLink => {
    link.offset = v9(at.offset)
    if (!isIdentity(at.quat)) link.quat = q9(at.quat)
    if (parent) link.parent = parent
    return link
  }

  const links: RigLink[] = []
  const joints: RigJoint[] = []
  const ports: PartPort[] = []
  const handles: SimReadyPart['handles'] = { joints: [], beams: [], zones: [], decks: [], lamps: [] }

  // the frame names first, so a child placed before its mover's link still finds its parent
  const frameName = new Map<NodeInfo, string>()
  const hasFeatures = (o: Record<string, unknown>): boolean => LINK_FIELDS.some((k) => o[k] !== undefined)
  for (const n of marked) {
    if (!isMover(n)) continue
    frameName.set(n, claim(hasFeatures(n.oip!) ? `${linkName(n)}_frame` : linkName(n), n))
  }

  // the model: one whole-scene link for what nothing moves, one keepNode link per moving node
  // the whole-scene link is "body", or "model" when a node already takes that name
  const bodyName = usedNames.has('body') || marked.some((n) => linkName(n) === 'body') ? 'model' : 'body'
  usedNames.add(bodyName)
  const body: RigLink = { name: bodyName, shape: { kind: 'mesh', asset }, offset: v9([-origin[0], -origin[1], -origin[2]]), collision: 'none' }
  links.push(body)
  const meshLinkOf = new Map<NodeInfo | null, RigLink>([[null, body]])
  for (const n of marked) {
    if (!isMover(n)) continue
    const f = frameOf(n)
    const frame = frameName.get(n)!
    links.push(placed({ name: frame, shape: { kind: 'frame' }, offset: [0, 0, 0] }, inFrame(moverOf(n), f.pos, f.quat), frameName.get(moverOf(n)!) ?? null))
    // the mesh link re-bases the whole model under the frame, so its node lands where it was modelled
    const inv = qInv(f.quat)
    const model: RigLink = placed({ name: claim(`${linkName(n)}_model`, n), shape: { kind: 'mesh', asset, keepNode: n.name }, offset: [0, 0, 0], collision: 'none' }, { offset: qApply(inv, f.pos).map((v) => -v) as Vec3, quat: inv }, frame)
    links.push(model)
    meshLinkOf.set(n, model)
    const j = n.oip!.joint as Record<string, unknown>
    const joint = { ...j, name: simReadyLinkName(typeof j.name === 'string' ? j.name : linkName(n)), link: frame } as unknown as RigJoint
    joints.push(joint)
    handles.joints.push(joint.name)
  }
  const hide = (n: NodeInfo): void => {
    const shape = meshLinkOf.get(moverOf(n))!.shape as { hideNodes?: string[] }
    ;(shape.hideNodes ??= []).push(n.name)
  }

  // each node's link: a box from its own mesh, or what its shape says, at the node's pose
  for (const n of marked) {
    const o = n.oip!
    if (o.lamps !== undefined) {
      const drawn = meshLinkOf.get(isMover(n) ? n : moverOf(n))!
      ;(drawn.lamps ??= []).push(...(o.lamps as NonNullable<RigLink['lamps']>))
      for (const l of o.lamps as { name?: string }[]) handles.lamps.push(l.name ?? drawn.name)
    }
    for (const key of ['spinNodes', 'slideNodes'] as const) {
      if (o[key] === undefined) continue
      // each entry moves nodes the same mesh link draws; without `nodes` it moves this node
      const owner = isMover(n) ? n : moverOf(n)
      const drawn = meshLinkOf.get(owner)!
      const shape = drawn.shape as { spinNodes?: MeshNodeSpin[]; slideNodes?: MeshNodeSlide[] }
      for (const s of o[key] as Record<string, unknown>[]) {
        const names = s.nodes === undefined ? [n.name] : s.nodes
        if (!Array.isArray(names) || !names.every((x) => typeof x === 'string')) {
          problems.push(`node "${n.name}": extras.oip.${key}[].nodes is a list of node names`)
          continue
        }
        for (const name of names) {
          const t = byName.get(name)
          if (!t) problems.push(`node "${n.name}": extras.oip.${key} names "${name}", which is not a node of the model`)
          else if ((isMover(t) ? t : moverOf(t)) !== owner)
            problems.push(`node "${n.name}": extras.oip.${key} names "${name}", which ${drawn.name} does not draw (a joint moves one of them)`)
        }
        ;((shape[key] ??= []) as unknown[]).push({ ...s, nodes: names })
      }
    }
    if (isObj(o.port)) {
      const at = decompose(n.world).pos
      ports.push({ ...(o.port as object), name: typeof o.port.name === 'string' ? o.port.name : linkName(n), at: v6([at[0] - origin[0], at[1] - origin[1], at[2] - origin[2]]) } as PartPort)
    }
    const features = hasFeatures(o)
    if (!features && (isMover(n) || o.link === undefined)) continue
    const name = claim(linkName(n), n)
    const parent = isMover(n) ? frameName.get(n)! : (frameName.get(moverOf(n)!) ?? null)
    const pose = decompose(n.world)
    const frameOwner = isMover(n) ? n : moverOf(n)
    const link: RigLink = { name, shape: { kind: 'frame' }, offset: [0, 0, 0] }
    for (const k of LINK_FIELDS) if (o[k] !== undefined) (link as unknown as Record<string, unknown>)[k] = o[k]
    let pos: readonly number[] = pose.pos
    let quat: Quat = pose.quat
    if (o.shape === undefined && o.hidden === true && n.node.mesh != null) {
      // a collider or a deck exported as a box mesh: the box of its own mesh, in its own frame
      const local = emptyBox()
      for (const prim of json.meshes?.[n.node.mesh]?.primitives ?? []) {
        const a = json.accessors?.[prim.attributes?.POSITION]
        if (a?.min && a?.max) {
          growBox(local, a.min)
          growBox(local, a.max)
        }
      }
      if (isEmpty(local)) problems.push(`node "${n.name}": its mesh has no POSITION bounds to size a box from; give extras.oip.shape`)
      else {
        const size: Vec3 = [0, 1, 2].map((k) => (local.max[k]! - local.min[k]!) * pose.scale[k]!) as Vec3
        // the box's centre, in the mesh's own coordinates, carried by the node's world matrix
        pos = apply(n.world, [0, 1, 2].map((k) => (local.max[k]! + local.min[k]!) / 2))
        link.shape = { kind: 'box', size: v6(size) }
      }
    }
    if (o.conveys === true) {
      const turn = flowTurn((o.flow as Vec3 | undefined) ?? [1, 0, 0])!
      quat = qMul(quat, turn.quat)
      if (turn.swap && link.shape.kind === 'box') link.shape = { ...link.shape, size: [link.shape.size[2], link.shape.size[1], link.shape.size[0]] }
      handles.decks.push(name)
    }
    if (o.hidden === true && n.node.mesh != null) hide(n)
    if (o.beam !== undefined) handles.beams.push(name)
    if (o.zone !== undefined) handles.zones.push(name)
    links.push(placed(link, inFrame(frameOwner, pos, quat), parent))
  }
  if (problems.length) return { ok: false, problems }

  // the drawn model's box (hidden nodes left out), in the part's frame
  const box = emptyBox()
  const hiddenSelf = (n: NodeInfo): boolean => n.oip?.hidden === true && n.node.mesh != null
  const underHidden = (n: NodeInfo): boolean => {
    for (let p: number | null = n.index; p !== null; p = info[p]!.parent) if (hiddenSelf(info[p]!)) return true
    return false
  }
  for (const n of all) {
    if (n.node.mesh == null || underHidden(n)) continue
    for (const prim of json.meshes?.[n.node.mesh]?.primitives ?? []) {
      const a = json.accessors?.[prim.attributes?.POSITION]
      if (!a?.min || !a?.max) continue
      for (let i = 0; i < 8; i++) growBox(box, apply(n.world, [i & 1 ? a.max[0] : a.min[0], i & 2 ? a.max[1] : a.min[1], i & 4 ? a.max[2] : a.min[2]]))
    }
  }
  const bounds = boundsOf(box, origin)
  if (!bounds) return { ok: false, problems: ['the model draws nothing: no mesh with POSITION bounds outside hidden nodes'] }

  // the straight bed: the decks no joint moves, measured along X and across Z in the part's frame
  let bed: SimReadyPart['bed'] = null
  if (header.conveyor?.bed === 'straight') {
    const decks = links.filter((l) => l.conveys === true && !l.parent && l.shape.kind === 'box')
    if (decks.length === 0)
      problems.push(
        `scene extras.oip.conveyor: a straight bed needs a conveys deck that no joint moves${links.some((l) => l.conveys === true) ? '; a deck that turns about Y on its joint is a turntable bed: "bed": "turntable"' : ''}`,
      )
    else {
      const b = emptyBox()
      for (const l of decks) {
        const s = (l.shape as { size: Vec3 }).size
        const q = (l.quat ?? [0, 0, 0, 1]) as Quat
        for (let i = 0; i < 8; i++) {
          const c = qApply(q, [(i & 1 ? 0.5 : -0.5) * s[0], (i & 2 ? 0.5 : -0.5) * s[1], (i & 4 ? 0.5 : -0.5) * s[2]])
          growBox(b, [c[0] + l.offset[0], c[1] + l.offset[1], c[2] + l.offset[2]])
        }
      }
      bed = { length: r6(b.max[0]! - b.min[0]!), width: r6(b.max[2]! - b.min[2]!) }
      const mid = (b.max[0]! + b.min[0]!) / 2
      if (Math.abs(mid) > 0.005 || Math.abs(b.max[1]!) > 0.005)
        notes.push(`the decks run x ${r6(b.min[0]!)}..${r6(b.max[0]!)} with their top at y ${r6(b.max[1]!)}: a straight bed's origin is mid-deck on the deck top, so move extras.oip.origin there`)
    }
  }
  // the turntable bed: a conveys deck under a node that turns about Y. The turning frame becomes the round deck the bed
  // is read from (conveyorBeds rotatingDeckView), its rim where the decks' ends reach, so neighbours butt it there
  let turntable: SimReadyPart['turntable'] = null
  if (header.conveyor?.bed === 'turntable') {
    const turnsAboutY = (n: NodeInfo): boolean => {
      const j = n.oip!.joint as { type?: unknown; axis?: unknown }
      if (j.type !== 'revolute' || !isVec3(j.axis)) return false
      const a = qApply(frameOf(n).quat, j.axis)
      const len = Math.hypot(a[0], a[1], a[2])
      return len > 0 && Math.abs(Math.abs(a[1]) / len - 1) < 1e-6
    }
    const decksOf = (n: NodeInfo): RigLink[] => links.filter((l) => l.conveys === true && l.parent === frameName.get(n) && l.shape.kind === 'box')
    const turning = marked.filter((n) => isMover(n) && turnsAboutY(n) && decksOf(n).length > 0)
    if (turning.length !== 1) {
      problems.push(
        turning.length === 0
          ? 'scene extras.oip.conveyor: a turntable bed needs a conveys deck under a node whose joint turns about Y (a revolute extras.oip.joint with axis [0, 1, 0])'
          : `scene extras.oip.conveyor: a turntable bed turns one deck, and ${turning.map((n) => `"${n.name}"`).join(' and ')} each turn one`,
      )
    } else {
      const n = turning[0]!
      const decks = decksOf(n)
      // how far the decks reach from the axis: each deck's end, the middle of its end face along its flow
      let radius = 0
      let height = 0
      for (const l of decks) {
        const s = (l.shape as { size: Vec3 }).size
        const flow = qApply((l.quat ?? [0, 0, 0, 1]) as Quat, [s[0] / 2, 0, 0])
        for (const k of [1, -1]) radius = Math.max(radius, Math.hypot(l.offset[0] + k * flow[0], l.offset[2] + k * flow[2]))
        height = Math.max(height, s[1])
      }
      const frame = links.find((l) => l.name === frameName.get(n))!
      // drawn by the model and solid through the decks, so the round deck is the bed's outline alone
      frame.shape = { kind: 'cylinder', radius: r6(radius), height: r6(height) }
      frame.hidden = true
      frame.collision = 'none'
      // the bed reads the rig's first revolute joint as its deck's
      const deckJoint = joints.find((j) => j.link === frame.name)!
      joints.splice(joints.indexOf(deckJoint), 1)
      joints.unshift(deckJoint)
      turntable = { deck: frame.name, joint: deckJoint.name, radius: r6(radius) }
      // the deck top in the part's frame, where the bed's surface is read (at the origin's height)
      const f = frameOf(n)
      let top = -Infinity
      for (const l of decks) top = Math.max(top, f.pos[1] - origin[1] + qApply(f.quat, l.offset)[1] + (l.shape as { size: Vec3 }).size[1] / 2)
      const ax = f.pos[0] - origin[0]
      const az = f.pos[2] - origin[2]
      if (Math.hypot(ax, az) > 0.005 || Math.abs(top) > 0.005)
        notes.push(`the deck turns about x ${r6(ax)}, z ${r6(az)} with its top at y ${r6(top)}: a turntable's origin is on its axis at the deck top, so move extras.oip.origin there`)
    }
  }
  if (problems.length) return { ok: false, problems }

  const geometry: RigGeometry = { kind: 'rig', links, joints, bounds }
  return { ok: true, part: { header, geometry, ports, bed, turntable, handles, notes } }
}

/** What an author added to an imported part, carried onto the rig a re-exported model makes. */
export type SimReadyKeep =
  | { ok: true; geometry: RigGeometry; ports: PartPort[]; materials: PartMaterial[]; kept: { links: string[]; joints: string[]; ports: string[]; materials: string[] }; notes: string[] }
  | { ok: false; problems: string[] }

/** equal as JSON, whatever order the keys were written in */
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]))
  if (isObj(a)) {
    if (!isObj(b)) return false
    const ka = Object.keys(a).filter((k) => a[k] !== undefined)
    const kb = Object.keys(b).filter((k) => b[k] !== undefined)
    return ka.length === kb.length && ka.every((k) => same(a[k], b[k]))
  }
  return a === b
}

/**
 * The rig, ports and materials a re-exported model makes, with what the author added to the part kept. `before` is the part as
 * its folder holds it, `beforeModel` what the folder's earlier model makes when read again, and `next` what the new
 * model makes. A link, joint, port or material of `before` that `beforeModel` does not make is the author's: it is kept, after
 * the new model's own. One the model makes is the model's, and the new model's version replaces it; when the author
 * had changed it, a note says so, since that change has to go into the model. A kept name that the new model now
 * makes too is a problem, as the two cannot both be kept.
 */
export function keepAuthored(
  before: { geometry: RigGeometry; ports?: readonly PartPort[]; materials?: readonly PartMaterial[] },
  beforeModel: { geometry: RigGeometry; ports: readonly PartPort[]; materials?: readonly PartMaterial[] },
  next: { geometry: RigGeometry; ports: readonly PartPort[]; materials?: readonly PartMaterial[] },
): SimReadyKeep {
  const problems: string[] = []
  const notes: string[] = []
  const pick = <T extends { name: string }>(what: string, mine: readonly T[], model: readonly T[], made: readonly T[]): T[] => {
    const fromModel = new Map(model.map((x) => [x.name, x]))
    const madeNow = new Set(made.map((x) => x.name))
    const out: T[] = []
    for (const x of mine) {
      const was = fromModel.get(x.name)
      if (was) {
        if (!same(was, x)) notes.push(`${what} ${x.name}: your change to it was replaced by the model's ${what}; make the change in the model`)
        continue
      }
      if (madeNow.has(x.name)) problems.push(`${what} ${x.name} is yours, and the new model now makes a ${what} of that name too: rename one`)
      else out.push(x)
    }
    return out
  }
  const links = pick('link', before.geometry.links, beforeModel.geometry.links, next.geometry.links)
  const joints = pick('joint', before.geometry.joints, beforeModel.geometry.joints, next.geometry.joints)
  const ports = pick('port', before.ports ?? [], beforeModel.ports, next.ports)
  // a material is named by its id
  const named = (ms: readonly PartMaterial[] | undefined) => (ms ?? []).map((m) => ({ ...m, name: m.id }))
  const materials = pick('material', named(before.materials), named(beforeModel.materials), named(next.materials)).map(({ name: _, ...m }) => m as PartMaterial)
  if (problems.length) return { ok: false, problems }

  const allLinks = new Set([...next.geometry.links, ...links].map((l) => l.name))
  for (const l of links) if (l.parent !== undefined && !allLinks.has(l.parent)) notes.push(`link ${l.name}: its parent ${l.parent} is no longer in the model`)
  for (const j of joints) if (!allLinks.has(j.link)) notes.push(`joint ${j.name}: its link ${j.link} is no longer in the model`)
  return {
    ok: true,
    geometry: { ...next.geometry, links: [...next.geometry.links, ...links], joints: [...next.geometry.joints, ...joints] },
    ports: [...next.ports, ...ports],
    materials: [...(next.materials ?? []), ...materials],
    kept: { links: links.map((l) => l.name), joints: joints.map((j) => j.name), ports: ports.map((p) => p.name), materials: materials.map((m) => m.id) },
    notes,
  }
}

/** The part's bounds from the drawn model's box (model coordinates) and the origin. */
function boundsOf(box: Box3Like, origin: Vec3): RigGeometry['bounds'] | null {
  if (isEmpty(box)) return null
  const bottom = r6(box.min[1]! - origin[1])
  const centerX = r6((box.max[0]! + box.min[0]!) / 2 - origin[0])
  const centerZ = r6((box.max[2]! + box.min[2]!) / 2 - origin[2])
  return {
    length: r6(box.max[0]! - box.min[0]!),
    width: r6(box.max[2]! - box.min[2]!),
    top: r6(box.max[1]! - origin[1]),
    ...(bottom < -0.001 ? { bottom } : {}),
    ...(Math.abs(centerX) > 0.0005 ? { centerX } : {}),
    ...(Math.abs(centerZ) > 0.0005 ? { centerZ } : {}),
  }
}

/** The behavior an imported model starts with: New part's empty script, with the bed's locked params when it has
 *  one, and a comment listing what the script can drive and read. */
export function simReadyBehavior(part: SimReadyPart, name: string): string {
  const oneLine = (s: string): string => s.replace(/[\r\n\u2028\u2029]+/g, ' ')
  const h = part.handles
  const list = (label: string, xs: string[]): string[] => (xs.length ? [`//   ${label}: ${xs.join(', ')}`] : [])
  const lines = [
    `// ${oneLine(name)} - imported from a sim-ready model. Its rig is in manifest.json; this script is the behavior.`,
    ...(h.joints.length || h.beams.length || h.zones.length || h.decks.length || h.lamps.length ? ['// What it can drive and read:'] : []),
    ...list('joints (ctx.setJoint)', h.joints),
    ...list('beams (ctx.sense)', h.beams),
    ...list('zones (ctx.zone)', h.zones),
    ...list('decks, in the order ctx.setSurfaceVelocity takes them', h.decks),
    ...list('lamps (ctx.lamps)', h.lamps),
    `definePart({`,
  ]
  const params: string[] = []
  const declared = new Set<string>()
  const param = (key: string, spec: string): void => {
    if (declared.has(key)) return
    declared.add(key)
    params.push(`    ${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${spec},`)
  }
  if (part.bed) {
    param('length', `{ type: 'number', default: ${part.bed.length}, min: ${part.bed.length}, max: ${part.bed.length}, hidden: true, handle: { kind: 'face', axis: 'x' }, desc: 'Bed length, fixed by the model.' }`)
    param('width', `{ type: 'number', default: ${part.bed.width}, min: ${part.bed.width}, max: ${part.bed.width}, hidden: true, handle: { kind: 'face', axis: 'z' }, desc: 'Bed width, fixed by the model.' }`)
  }
  // the params the model's conveyor declaration names, which the part must declare to load. The speed starts at 0,
  // as this script runs nothing; the friction at what the surface kind grips without one.
  const c = part.header.conveyor
  if (typeof c?.speedParam === 'string')
    param(c.speedParam, `{ type: 'number', default: 0, min: -3, max: 3, step: 0.01, unit: 'm/s', label: 'Speed', desc: 'The conveying speed the host shows before the behavior runs (belt scroll, roller spin, the flow arrow). Set it to the machine\\'s speed, and drive the decks with ctx.setSurfaceVelocity.' }`)
  if (typeof c?.frictionParam === 'string')
    param(c.frictionParam, `{ type: 'number', default: ${c.surface === 'roller' ? 0.42 : 0.59}, min: 0, step: 0.01, label: 'Friction', desc: 'Grip between the running surface and a standard carton, the figure a belt datasheet quotes.' }`)
  if (typeof c?.reverseParam === 'string') param(c.reverseParam, `{ type: 'boolean', default: false, hidden: true, desc: 'Set by the snap to turn the flow around.' }`)
  lines.push(...(params.length ? [`  params: {`, ...params, `  },`] : [`  params: {},`]))
  lines.push(`  step(ctx) {`, `  },`, `})`, ``)
  return lines.join('\n')
}
