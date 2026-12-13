// What committing a snap writes to the scene, in one place: the editor's drop (controller/snapRest.ts
// withSnapOverrides), the agent door's snap_part and the headless `npm run snap-part --write` all apply a
// findSnap candidate through this, so the three cannot drift.
//
// A committed snap writes four things and only these: the mover's pose (with its tilt, when the snap sets one, and a
// legged deck's stand carried with its height), the params the snap fits on the mover
// (`paramOverrides`, e.g. an eye's range across the belt), the params it fits on the host
// (`targetParamOverrides`, e.g. a barrier's corner-partner post), and, for an `attach` mount, the soft parent
// (skipped where it would make a hierarchy cycle). Everything else a snap "does" (a guard opening where a conveyor
// meets another's side, a railing gap, a deck notch, an edge-mounted guest's lift) is derived from the scene by
// the seam resolvers each time it resolves (core/scene/sceneResolve.ts), so it is never written.

import { wouldCreateCycle } from '../scene/hierarchy'
import { carryStand } from '../parts/partStand'
import type { SnapCandidate, SnapPose } from './snapFeatures'
import type { PartInstance } from '../types'

export interface CommitSnapOptions {
  /** also write the candidate's pose onto the mover (default true). The editor's live drag leaves it off: its
   *  gesture already moved the part to the pose it previews. */
  pose?: boolean
}

/**
 * `part` at `pose`. A pose that carries a tilt writes it, and a tilt of 0 clears the part's own (a device moved from
 * a host's top to its side stands upright again). A pose with no tilt leaves the part's as it is.
 */
export function withSnapPose<T extends PartInstance>(part: T, pose: SnapPose): T {
  const next = { ...part, position: [...pose.position] as [number, number, number], rotationY: pose.rotationY }
  if (pose.rotationX !== undefined) {
    if (pose.rotationX !== 0) next.rotationX = pose.rotationX
    else delete next.rotationX
  }
  if (pose.rotationZ !== undefined) {
    if (pose.rotationZ !== 0) next.rotationZ = pose.rotationZ
    else delete next.rotationZ
  }
  return next
}

/** Whether committing `c` for `movingId` soft-parents it under the snap target (an `attach` mount, no cycle). */
export function snapAttaches(parts: readonly PartInstance[], movingId: string, c: SnapCandidate): boolean {
  return (c.attach ?? false) && !wouldCreateCycle(parts, movingId, c.targetId)
}

/**
 * `parts` with the snap `c` committed for the part `movingId`: a new array, the parts it does not touch kept by
 * identity. Returns `parts` itself when the candidate changes nothing beyond what `opts.pose: false` leaves out.
 */
export function commitSnap(parts: readonly PartInstance[], movingId: string, c: SnapCandidate, opts: CommitSnapOptions = {}): readonly PartInstance[] {
  const pose = opts.pose ?? true
  const attach = snapAttaches(parts, movingId, c)
  if (!pose && !c.paramOverrides && !c.targetParamOverrides && !attach) return parts
  return parts.map((p) => {
    if (p.id === movingId) {
      let next = p
      // a legged deck keeps its legs on the surface they reached (partStand.ts). The editor's drop passes pose: false
      // and re-rests from the drawn scene instead.
      if (pose) next = carryStand(withSnapPose(next, c.pose), c.pose.position[1] - p.position[1], c.paramOverrides)
      if (c.paramOverrides) next = { ...next, params: { ...(next as { params?: object }).params, ...c.paramOverrides } } as PartInstance
      if (attach && next.parent !== c.targetId) next = { ...next, parent: c.targetId } as PartInstance
      return next
    }
    if (p.id === c.targetId && c.targetParamOverrides) {
      return { ...p, params: { ...(p as { params?: object }).params, ...c.targetParamOverrides } } as PartInstance
    }
    return p
  })
}
