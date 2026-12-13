// What a storing part holds (PartPackage.holds): a magazine's pallets, a buffer's totes. The stored items are real
// cargo parts, authored at the holder's gripper positions and parented to it, so the stopped scene shows exactly
// what a run starts with and the behavior grips what it finds there. This module is where those positions are, which
// of them are filled, and the Fill / Empty edits the Inspector offers. Pure: scene in, scene out.

import { isCargoPackage, magazineStockKey } from './parts/partPackage'
import type { HoldsDecl, PartPackage, RigLink } from './parts/partPackage'
import { getPackage } from './parts/partRegistry'
import { visibleWhenHolds } from './packageParams'
import { partFootprint } from './parts/partGeometry'
import { arrayInstanceDeltas, copyGripName, parseCopyGripName, qApply, resolvedGrabZone, rigWorldPoses } from './rig/rigPose'
import type { Quat, RigParams, Vec3 } from './rig/rigPose'
import { resolvePartParams } from './parts/partScript'
import { createSdkPart, nextId } from './scene/scene'
import type { PartInstance, SceneJSON, SdkPart, SdkPartParams } from './types'

/** One position a part holds an item at: its gripper link, the item's centre in the world, and the zone it grips in. */
export interface HoldPosition {
  gripper: string
  centre: Vec3
  /** half extents of the gripper's zone, in the holder's frame: an item whose centre is inside is in this position */
  half: Vec3
}

const yawQuat = (rotationY: number): Quat => [0, Math.sin(rotationY / 2), 0, Math.cos(rotationY / 2)]

/** the most positions a magazine link is given in the Inspector */
const MAX_POSITIONS = 200

/** the most copies a posable array can have: its count, or the top of the param that sets it */
function arrayMax(pkg: PartPackage, count: number | string): number {
  if (typeof count === 'number') return Math.max(0, Math.round(count))
  const spec = pkg.params[count]
  // a count param with no top of its own may be set to any number: positions up to the Inspector's own limit
  const top = spec?.type === 'number' ? (spec.max ?? MAX_POSITIONS) : 0
  return Math.max(0, Math.min(MAX_POSITIONS, Math.round(top)))
}

/** The magazine link a part's stock is: the first one that makes its own stock, else the first one. A part with
 *  more than one has the others start full: the Inspector's Stock section is for one. */
function stockLink(pkg: PartPackage): RigLink | undefined {
  if (pkg.geometry.kind !== 'rig') return undefined
  const mags = pkg.geometry.links.filter((l) => l.magazine && l.array?.posable === true)
  return mags.find((l) => l.magazine?.startsFull) ?? mags[0]
}

/**
 * What a magazine link stores, as a holds declaration ({@link RigLink.magazine}): its product, one position per
 * copy, and the param that sets how many copies there are. So the Inspector's Fill and Empty work on a part with a
 * magazine node as they do on one that declares `holds`.
 */
export function magazineHolds(pkg: PartPackage): HoldsDecl | null {
  if (pkg.geometry.kind !== 'rig') return null
  const link = stockLink(pkg)
  if (!link?.magazine || !link.array) return null
  const count = link.array.count ?? link.array.copies
  if (count === undefined) return null
  const n = arrayMax(pkg, count)
  const positions: string[] = []
  for (let i = 0; i < n; i++) positions.push(copyGripName(link.name, i))
  return {
    part: link.magazine.part,
    positions,
    ...(typeof count === 'string' ? { limitParam: count } : {}),
    ...(link.magazine.partParam ? { partParam: link.magazine.partParam } : {}),
  }
}

/**
 * A part whose magazine makes its own stock as a run starts (RigMagazine.startsFull): the magazine link's name, and
 * how many of its positions a run starts with an item in on this placed copy. Null for any other part. The stock of
 * such a part is that number, not parts placed in the scene.
 */
export function madeStock(part: PartInstance | undefined): { link: string; amount: number; positions: number } | null {
  const h = holdsOf(part)
  if (!h || part?.type !== 'part') return null
  // the link the part's positions are copies of: a part that declares `holds` of its own may name another link's
  const link = stockLink(h.pkg)
  if (!link?.magazine?.startsFull || parseCopyGripName(h.holds.positions[0] ?? '')?.link !== link.name) return null
  const positions = holdPositions(part, h.pkg, h.holds).length
  const set = (part.params as Record<string, unknown>)[magazineStockKey(link.name)]
  const amount = typeof set === 'number' && Number.isFinite(set) ? Math.max(0, Math.min(positions, Math.round(set))) : positions
  return { link: link.name, amount, positions }
}

/** Set how many items a magazine that makes its own stock starts a run with ({@link madeStock}). Null when the
 *  part has no such magazine or already starts with that many. Full is the default, so it is not written. */
export function setMadeStock(scene: SceneJSON, partId: string, amount: number): SceneJSON | null {
  const part = scene.parts.find((p) => p.id === partId)
  const made = madeStock(part)
  if (!made || part?.type !== 'part') return null
  const n = Math.max(0, Math.min(made.positions, Math.round(amount)))
  if (n === made.amount) return null
  const params = { ...part.params } as Record<string, unknown>
  if (n >= made.positions) delete params[magazineStockKey(made.link)]
  else params[magazineStockKey(made.link)] = n
  return { ...scene, parts: scene.parts.map((p) => (p.id === partId ? ({ ...part, params } as SdkPart) : p)) }
}

/** the holds declaration of a placed part, with its package, or null when the part holds nothing. A part that
 *  declares none but has a magazine link holds what that magazine stores ({@link magazineHolds}). */
export function holdsOf(part: PartInstance | undefined): { pkg: PartPackage; holds: HoldsDecl } | null {
  if (!part || part.type !== 'part') return null
  const pkg = getPackage(part.packageId)
  if (!pkg || pkg.geometry.kind !== 'rig') return null
  const holds = pkg.holds ?? magazineHolds(pkg)
  return holds ? { pkg, holds } : null
}

/** The positions in use (bottom first, capped by the limit param), where an item stands in each at the rest pose. */
export function holdPositions(part: SdkPart, pkg: PartPackage, holds: HoldsDecl): HoldPosition[] {
  if (pkg.geometry.kind !== 'rig') return []
  const params = part.params as Record<string, number | boolean | string>
  const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
  const limit = holds.limitParam !== undefined && typeof params[holds.limitParam] === 'number' ? Math.max(0, Math.round(params[holds.limitParam] as number)) : holds.positions.length
  const poses = rigWorldPoses(pkg.geometry, {}, undefined, scale, params)
  const q = yawQuat(part.rotationY)
  const out: HoldPosition[] = []
  for (const gripper of holds.positions.slice(0, limit)) {
    // a plain gripper link, or copy i of a posable gripper array (`link#i`), standing at its rest place in the row
    const copy = pkg.geometry.links.some((l) => l.name === gripper) ? null : parseCopyGripName(gripper)
    const name = copy ? copy.link : gripper
    const link = pkg.geometry.links.find((l) => l.name === name)
    const pose = poses.get(name)
    const zone = link ? resolvedGrabZone(link, params) : null
    if (!pose || !zone) continue
    let rest: Vec3 = [0, 0, 0]
    if (copy) {
      // counted with the defaults filled in, as the sim builds the row: a capacity left at its default is still 10
      const delta = link?.array?.posable ? arrayInstanceDeltas(link.array, resolvePartParams(pkg.params, params) as RigParams, undefined, link.showParam)[copy.index] : undefined
      if (!delta) continue
      rest = [delta[0] * scale, delta[1] * scale, delta[2] * scale]
    }
    // the zone centre in the part's frame (the link's pose carrying its zone offset), then into the world
    const off = qApply(pose.quat, [rest[0] + zone.offset[0] * scale, rest[1] + zone.offset[1] * scale, rest[2] + zone.offset[2] * scale])
    const local: Vec3 = [pose.pos[0] + off[0], pose.pos[1] + off[1], pose.pos[2] + off[2]]
    const w = qApply(q, local)
    out.push({ gripper, centre: [part.position[0] + w[0], part.position[1] + w[1], part.position[2] + w[2]], half: [zone.half[0] * scale, zone.half[1] * scale, zone.half[2] * scale] })
  }
  return out
}

/** is a world point inside a position's zone (in the holder's frame, which turns only about Y) */
function inPosition(p: readonly [number, number, number], pos: HoldPosition, rotationY: number): boolean {
  const d = qApply(yawQuat(-rotationY), [p[0] - pos.centre[0], p[1] - pos.centre[1], p[2] - pos.centre[2]])
  return Math.abs(d[0]) <= pos.half[0] && Math.abs(d[1]) <= pos.half[1] && Math.abs(d[2]) <= pos.half[2]
}

/** A product param's settings, stored as one JSON object (ParamSpec.settings); {} when empty or malformed. */
export function productSettingsOf(v: unknown): SdkPartParams {
  if (typeof v !== 'string' || !v) return {}
  try {
    const o: unknown = JSON.parse(v)
    if (!o || typeof o !== 'object' || Array.isArray(o)) return {}
    const out: SdkPartParams = {}
    for (const [k, x] of Object.entries(o as Record<string, unknown>)) if (typeof x === 'number' || typeof x === 'string' || typeof x === 'boolean') out[k] = x
    return out
  } catch {
    return {}
  }
}

/**
 * What a part holds: the package id and the params each item gets. With `partParam` it is the product that param
 * picks, with that product's settings; otherwise `holds.part`. The holder's own params named by `holds.params` are
 * handed on in both cases.
 */
export function heldProduct(part: SdkPart, pkg: PartPackage, holds: HoldsDecl): { id: string; params: SdkPartParams } {
  const own = part.params as Record<string, unknown>
  let id = holds.part
  let params: SdkPartParams = {}
  if (holds.partParam) {
    const v = own[holds.partParam] ?? pkg.params[holds.partParam]?.default
    if (typeof v === 'string' && v) {
      id = v
      const spec = pkg.params[holds.partParam]
      const key = spec?.type === 'string' ? spec.settings : undefined
      if (key) params = productSettingsOf(own[key] ?? pkg.params[key]?.default)
    }
  }
  for (const [itemParam, mine] of Object.entries(holds.params ?? {})) {
    // any value, a list too: a holder may hand its items a list param
    const v = part.params[mine] ?? pkg.params[mine]?.default
    if (v !== undefined) params = { ...params, [itemParam]: v }
  }
  return { id, params }
}

/** The items a part holds in the scene: its children of the held package (the ones Fill made, or the author parented). */
export function heldItems(scene: SceneJSON, part: SdkPart, holds: HoldsDecl): PartInstance[] {
  const pkg = getPackage(part.packageId)
  const id = pkg ? heldProduct(part, pkg, holds).id : holds.part
  return scene.parts.filter((p) => p.parent === part.id && p.type === 'part' && p.packageId === id)
}

/**
 * Stock of another product a part still holds: its cargo children that are not the product it stores now. Only a
 * part whose product is picked by a param (`holds.partParam`) has any: they are what Fill placed before the param
 * was changed. Another part's cargo children are the author's own and are left alone.
 */
export function otherStock(scene: SceneJSON, part: SdkPart, holds: HoldsDecl): PartInstance[] {
  if (!holds.partParam) return []
  const pkg = getPackage(part.packageId)
  const id = pkg ? heldProduct(part, pkg, holds).id : holds.part
  return scene.parts.filter((p) => {
    if (p.parent !== part.id || p.type !== 'part' || p.packageId === id) return false
    const cargo = getPackage(p.packageId)
    return cargo !== undefined && isCargoPackage(cargo)
  })
}

/**
 * The size of one item a part holds, [x, y, z] in m in the item's own frame, as it would be placed with the params
 * Fill gives it. Null when the part holds nothing or the product isn't loaded.
 */
export function heldItemSize(part: SdkPart): [number, number, number] | null {
  const h = holdsOf(part)
  if (!h) return null
  const product = heldProduct(part, h.pkg, h.holds)
  return itemSize(product.id, product.params)
}

/** The size of one item of a cargo package with these params over its defaults, [x, y, z] in m, or null when it
 *  isn't loaded. */
export function itemSize(packageId: string, params: SdkPartParams = {}): [number, number, number] | null {
  const cargo = getPackage(packageId)
  if (!cargo) return null
  const made = createSdkPart(cargo, 'item-size', [0, 0, 0], 0)
  const fp = partFootprint({ ...made, params: { ...made.params, ...params } })
  const size: [number, number, number] = [fp.hx * 2, fp.y1 - fp.y0, fp.hz * 2]
  return size.every((v) => v > 0) ? size : null
}

/** The products a part's product params name, each with the settings stored beside it ({@link ParamSpec.settings}):
 *  what a spawner makes or a magazine holds. Its own values, else the defaults. A param of the part shown only while
 *  that product is chosen, and named as one of the product's own params, sets it too: the box spawner's Box length,
 *  width and height size the box it makes. */
export function namedProducts(part: PartInstance, pkg: PartPackage): { id: string; params: SdkPartParams }[] {
  const own = (part.params ?? {}) as Record<string, unknown>
  const out: { id: string; params: SdkPartParams }[] = []
  for (const [key, spec] of Object.entries(pkg.params)) {
    if (spec.type !== 'string' || spec.product !== true) continue
    const v = own[key] ?? spec.default
    if (typeof v !== 'string' || !v || v === pkg.id) continue
    const params: SdkPartParams = spec.settings ? productSettingsOf(own[spec.settings] ?? pkg.params[spec.settings]?.default) : {}
    const productParams = getPackage(v)?.params ?? {}
    for (const [k, s] of Object.entries(pkg.params)) {
      if (s.visibleWhen?.param !== key || !visibleWhenHolds(s.visibleWhen, v) || !(k in productParams) || k in params) continue
      const value = own[k] ?? s.default
      if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') params[k] = value
    }
    out.push({ id: v, params })
  }
  return out
}

/** The size of one item of a cargo package at its default settings, [x, y, z] in m, or null when it isn't loaded. */
export function productSize(packageId: string): [number, number, number] | null {
  return itemSize(packageId)
}

/**
 * The params the Inspector's Fit sets ({@link HoldsDecl.fit}): each one from the stored item's size, rounded to the
 * millimetre and kept inside the param's min and max. Only the ones that change. Null when the part declares no fit
 * or its product isn't loaded. `size` is the stored item's size when the caller has it already ({@link heldItemSize}).
 */
export function holdsFitParams(part: SdkPart, size: [number, number, number] | null = heldItemSize(part)): Record<string, number> | null {
  const h = holdsOf(part)
  if (!h?.holds.fit?.length) return null
  if (!size) return null
  const out: Record<string, number> = {}
  for (const f of h.holds.fit) {
    const spec = h.pkg.params[f.param]
    if (spec?.type !== 'number') continue
    let v = size[f.axis] * (f.scale ?? 1) + (f.add ?? 0)
    if (spec.min !== undefined) v = Math.max(spec.min, v)
    if (spec.max !== undefined) v = Math.min(spec.max, v)
    v = Math.round(v * 1000) / 1000
    const now = part.params[f.param] ?? spec.default
    if (typeof now !== 'number' || Math.abs(now - v) > 1e-9) out[f.param] = v
  }
  return out
}

/**
 * Set the part's fit params from its stored item's size. The positions move with those params, so every item
 * standing in a position moves with it to where that position is now. Null when nothing changes.
 */
export function fitHolds(scene: SceneJSON, partId: string): SceneJSON | null {
  const part = scene.parts.find((p) => p.id === partId)
  const h = holdsOf(part)
  if (!h || part?.type !== 'part') return null
  const fit = holdsFitParams(part)
  if (!fit || Object.keys(fit).length === 0) return null
  const fitted: SdkPart = { ...part, params: { ...part.params, ...fit } }
  const before = holdPositions(part, h.pkg, h.holds)
  const after = holdPositions(fitted, h.pkg, h.holds)
  // each stored item, by the first position it stands in
  const moved = new Map<string, Vec3>()
  for (const it of [...heldItems(scene, part, h.holds), ...otherStock(scene, part, h.holds)]) {
    const i = before.findIndex((pos) => inPosition(it.position, pos, part.rotationY))
    const to = i >= 0 ? after[i] : undefined
    if (to) moved.set(it.id, to.centre)
  }
  return {
    ...scene,
    parts: scene.parts.map((p) => {
      if (p.id === partId) return fitted
      const to = moved.get(p.id)
      return to ? { ...p, position: [to[0], to[1], to[2]] } : p
    }),
  }
}

/** Per position in use, bottom first: does an item stand in it. Empty when the part holds nothing. */
export function holdFilled(scene: SceneJSON, part: SdkPart): boolean[] {
  const h = holdsOf(part)
  if (!h) return []
  const items = heldItems(scene, part, h.holds)
  const made = madeStock(part)
  return holdPositions(part, h.pkg, h.holds).map((pos, i) => (made !== null && i < made.amount) || items.some((it) => inPosition(it.position, pos, part.rotationY)))
}

/** Per position in use, bottom first: does stock of another product stand in it ({@link otherStock}). */
export function holdOther(scene: SceneJSON, part: SdkPart): boolean[] {
  const h = holdsOf(part)
  if (!h) return []
  const items = otherStock(scene, part, h.holds)
  return holdPositions(part, h.pkg, h.holds).map((pos) => items.some((it) => inPosition(it.position, pos, part.rotationY)))
}

/** How full a holder is: positions in use, and how many of them hold an item. */
export function holdCount(scene: SceneJSON, part: SdkPart): { filled: number; positions: number } | null {
  if (!holdsOf(part)) return null
  const filled = holdFilled(scene, part)
  return { filled: filled.filter(Boolean).length, positions: filled.length }
}

/**
 * Fill every empty position in use with a new item of the held package, parented to the holder and turned with it.
 * Returns the new scene, or null when there is nothing to add (full, or the held package isn't loaded). The held
 * package is embedded in the scene's packages if it isn't yet, as placing it by hand would.
 */
export function fillHolds(scene: SceneJSON, partId: string): SceneJSON | null {
  const part = scene.parts.find((p) => p.id === partId)
  const h = holdsOf(part)
  if (!h || part?.type !== 'part') return null
  // a magazine that makes its own stock: full is a number on the placed copy, and nothing is placed
  if (madeStock(part)) return setMadeStock(scene, partId, Number.MAX_SAFE_INTEGER)
  // the product it holds, with the params the holder hands its items: a magazine's pallet size, a product's settings
  const product = heldProduct(part, h.pkg, h.holds)
  const cargo = getPackage(product.id)
  if (!cargo) return null
  // a position stock of another product stands in is not empty: Empty clears it first
  const items = [...heldItems(scene, part, h.holds), ...otherStock(scene, part, h.holds)]
  const empty = holdPositions(part, h.pkg, h.holds).filter((pos) => !items.some((it) => inPosition(it.position, pos, part.rotationY)))
  if (empty.length === 0) return null
  const handed = product.params
  let next: SceneJSON = { ...scene, parts: [...scene.parts] }
  for (const pos of empty) {
    const made = createSdkPart(cargo, nextId(next, 'part'), pos.centre, part.rotationY)
    const item: SdkPart = { ...made, params: { ...made.params, ...handed }, name: cargo.name, parent: part.id }
    next = { ...next, parts: [...next.parts, item] }
  }
  if (!(next.packages ?? []).some((p) => p.id === cargo.id)) next = { ...next, packages: [...(next.packages ?? []), cargo] }
  return next
}

/**
 * Remove every item the part holds: its children of the held package and, where a param picks the product, its
 * stock of a product picked before ({@link otherStock}). Null when it holds none.
 */
export function emptyHolds(scene: SceneJSON, partId: string): SceneJSON | null {
  const part = scene.parts.find((p) => p.id === partId)
  const h = holdsOf(part)
  if (!h || part?.type !== 'part') return null
  const gone = new Set([...heldItems(scene, part, h.holds), ...otherStock(scene, part, h.holds)].map((p) => p.id))
  // a magazine that makes its own stock starts the run with none, as well
  const emptied = madeStock(part) ? setMadeStock(scene, partId, 0) : null
  if (gone.size === 0) return emptied
  const base = emptied ?? scene
  return { ...base, parts: base.parts.filter((p) => !gone.has(p.id)) }
}
