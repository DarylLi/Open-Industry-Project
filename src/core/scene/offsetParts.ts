// A typed relative transform on a selection ("+= 1.2" in an Inspector Position field, "+= 90" in Rotation Y).
// It moves the parts the way the gizmo's move and yaw drags do: the selection's descendants ride along
// (soft parenting, see hierarchy.subtreeIds), and a yaw orbits everything about the selection's footprint centre.

import { normalizeAngle, quatFromYXZ, quatToYXZ } from '../math'
import { partFootprint } from '../parts/partGeometry'
import { qApply, qConjugate, qMul } from '../rig/rigPose'
import { toWorldXZ, yawAboutPivot } from '../transforms'
import type { PartInstance } from '../types'
import { subtreeIds } from './hierarchy'

/** The yaw pivot of a selection: the mean of its parts' footprint centres, as the gizmo's rotate drag uses. */
export function selectionPivotXZ(parts: readonly PartInstance[], ids: readonly string[]): [number, number] {
  const want = new Set(ids)
  let x = 0
  let z = 0
  let n = 0
  for (const p of parts) {
    if (!want.has(p.id)) continue
    const fp = partFootprint(p)
    const c = fp.cx || fp.cz ? toWorldXZ(p, fp.cx ?? 0, fp.cz ?? 0) : { x: p.position[0], z: p.position[2] }
    x += c.x
    z += c.z
    n++
  }
  return n > 0 ? [x / n, z / n] : [0, 0]
}

/** `parts` with the selection and its descendants moved by `delta` (world metres). */
export function translateParts(parts: readonly PartInstance[], ids: readonly string[], delta: readonly [number, number, number]): PartInstance[] {
  const moved = new Set(subtreeIds(parts, ids))
  return parts.map((p) =>
    moved.has(p.id)
      ? { ...p, position: [p.position[0] + delta[0], p.position[1] + delta[1], p.position[2] + delta[2]] as [number, number, number] }
      : p,
  )
}

/** `parts` with the selection and its descendants turned by `yaw` radians about the selection's pivot. */
export function yawParts(parts: readonly PartInstance[], ids: readonly string[], yaw: number): PartInstance[] {
  const [px, pz] = selectionPivotXZ(parts, ids)
  const moved = new Set(subtreeIds(parts, ids))
  return parts.map((p) => {
    if (!moved.has(p.id)) return p
    const o = yawAboutPivot(p.position[0], p.position[2], px, pz, yaw)
    return { ...p, position: [o.x, p.position[1], o.z] as [number, number, number], rotationY: normalizeAngle(p.rotationY + yaw) }
  })
}

/**
 * `parts` with each selected part set to `pose(part)` (a typed absolute Position or Rotation) and its descendants
 * carried rigidly: they keep their place and turn relative to it, so a group's children move with it. A descendant
 * that is itself selected takes its own typed value, and its descendants follow it.
 */
export function poseParts(parts: readonly PartInstance[], ids: readonly string[], pose: (p: PartInstance) => PartInstance): PartInstance[] {
  const want = new Set(ids)
  const byId = new Map(parts.map((p) => [p.id, p]))
  const moved = new Set(subtreeIds(parts, ids))
  // the nearest selected part at or above `p` (cycle-safe)
  const leaderOf = (p: PartInstance): PartInstance | undefined => {
    const seen = new Set<string>()
    let cur: PartInstance | undefined = p
    while (cur && !seen.has(cur.id)) {
      if (want.has(cur.id)) return cur
      seen.add(cur.id)
      cur = cur.parent === undefined ? undefined : byId.get(cur.parent)
    }
    return undefined
  }
  const posed = new Map<string, PartInstance>()
  for (const p of parts) if (want.has(p.id)) posed.set(p.id, pose(p))
  return parts.map((p) => {
    if (!moved.has(p.id)) return p
    const own = posed.get(p.id)
    if (own) return own
    const from = leaderOf(p)
    const to = from && posed.get(from.id)
    if (!from || !to) return p
    const turned = (from.rotationX ?? 0) !== (to.rotationX ?? 0) || from.rotationY !== to.rotationY || (from.rotationZ ?? 0) !== (to.rotationZ ?? 0)
    if (!turned) {
      const d = [to.position[0] - from.position[0], to.position[1] - from.position[1], to.position[2] - from.position[2]]
      return { ...p, position: [p.position[0] + d[0]!, p.position[1] + d[1]!, p.position[2] + d[2]!] as [number, number, number] }
    }
    // the leader's turn, from its old orientation to its new one, applied about its old position
    const turn = qMul(quatFromYXZ(to.rotationX ?? 0, to.rotationY, to.rotationZ ?? 0), qConjugate(quatFromYXZ(from.rotationX ?? 0, from.rotationY, from.rotationZ ?? 0)))
    const off = qApply(turn, [p.position[0] - from.position[0], p.position[1] - from.position[1], p.position[2] - from.position[2]])
    const position: [number, number, number] = [to.position[0] + off[0], to.position[1] + off[1], to.position[2] + off[2]]
    const tilted = !!(p.rotationX || p.rotationZ || to.rotationX || to.rotationZ || from.rotationX || from.rotationZ)
    if (!tilted) return { ...p, position, rotationY: normalizeAngle(p.rotationY + to.rotationY - from.rotationY) }
    const [rx, ry, rz] = quatToYXZ(...qMul(turn, quatFromYXZ(p.rotationX ?? 0, p.rotationY, p.rotationZ ?? 0)))
    return { ...p, position, rotationX: rx, rotationY: ry, rotationZ: rz }
  })
}
