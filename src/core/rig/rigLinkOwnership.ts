// Who decides each field of a rig link (its offset, rest rotation, size, visibility) when it is not the link's own
// authored value, read with the same param resolution as the pose resolver in rigPose.ts.

import type { PartPackageGeometry, SizeParamRef } from '../parts/partPackage'
import type { ParamSchema, ParamValue } from '../parts/partApi'
import { resolvePartParams } from '../parts/partScript'
import { resolvedRef, type RigParams } from './rigPose'

type RigGeometry = Extract<PartPackageGeometry, { kind: 'rig' }>

//
// A link's authored offset, rest rotation, size and visibility are not always what the part shows: a param can
// replace an axis (offsetParams, sizeParams), an aim constraint replaces the rotation, a showParam owns the
// visibility. An editor that offers those fields as editable accepts an edit that the next refresh silently
// overwrites, which shows up as "the node won't move" bugs. So the question "is this field the author's?" has one
// answer, here, beside the resolver whose rules it describes (rigWorldPosesInto / resolvedOffset / resolvedBoxSize
// / resolvedCylinder), and it uses the same param resolution (a param that does not resolve for this instance
// leaves the authored value in force, exactly as those do). editor/linkOwnership.test.ts holds every first-party
// part to it by perturbing each field through the resolver.
//
// The rule the editor follows from it (the "allow real flaws" principle): lock a field only when an edit to it
// would be overwritten. A field whose edit works but has a consequence gets a note, never a lock.

/** Who decides one field of a rig link, when it is not the link's own authored value. */
export type LinkFieldOwner = { by: 'param'; param: string } | { by: 'aim'; target: string }

/** Something true of a link that an author should know, though none of its fields is taken from them. */
export type LinkNote =
  /** a joint moves the link from its authored rest pose (the pose at joint value 0) */
  | { kind: 'joint'; joint: string; type: 'revolute' | 'prismatic' }
  /** the link is repeated into copies; `worldPhase`: they lock to a world-wide pitch along X, so moving the link
   *  along X pulls them off it (butted beds stop lining up) */
  | { kind: 'array'; worldPhase: boolean }
  /** the part's script draws on this link (geometry() names it): the drawing moves with it; its shape is the script's */
  | { kind: 'drawn' }

export interface LinkFieldOwnership {
  /** per position axis (parent-local, as `offset` is stored) */
  offset: [LinkFieldOwner | null, LinkFieldOwner | null, LinkFieldOwner | null]
  /** the rest rotation, as one field */
  rotation: LinkFieldOwner | null
  /** a box's size per axis; null for any other shape */
  boxSize: [LinkFieldOwner | null, LinkFieldOwner | null, LinkFieldOwner | null] | null
  /** a cylinder's radius and height; null for any other shape */
  cylinder: { radius: LinkFieldOwner | null; height: LinkFieldOwner | null } | null
  /** whether the link shows (the Scene tree's eye) */
  visible: LinkFieldOwner | null
  notes: LinkNote[]
}

/** an offset/size param ref takes its field over when it resolves for these params (sizes only when positive) */
function refOwner(sp: SizeParamRef, params: RigParams, positive: boolean): LinkFieldOwner | null {
  const r = resolvedRef(sp, params)
  return r !== null && (!positive || r > 0) ? { by: 'param', param: sp.param } : null
}

/** a script names a link it draws on as a whole string literal (`link: 'roller'`), as setSubPose names do */
function behaviorDrawsOn(behavior: string, name: string): boolean {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`\\blink\\s*:\\s*(['"\`])${esc}\\1`).test(behavior)
}

/**
 * {@link linkFieldOwnership} for a placed part: its own params resolved against the package's first, as the renderer
 * resolves them. A setting the part never set (one added to the part after it was placed) owns its field at its
 * default, so the panel and the gizmo lock what the setting draws.
 */
export function partLinkOwnership(pkg: { geometry: PartPackageGeometry; params: ParamSchema; behavior: string }, linkName: string, partParams: Record<string, unknown>): LinkFieldOwnership | null {
  if (pkg.geometry.kind !== 'rig') return null
  return linkFieldOwnership(pkg.geometry, linkName, resolvePartParams(pkg.params, partParams as Record<string, ParamValue>) as RigParams, pkg.behavior)
}

/**
 * Who decides each editable field of the link `linkName`, for an instance with these `params`; null when there is
 * no such link. `behavior` (the part's script) lets it note a link the script draws on. A placed part's params go
 * through {@link partLinkOwnership}, which fills in the defaults of the ones it never set.
 */
export function linkFieldOwnership(geo: RigGeometry, linkName: string, params: RigParams, behavior = ''): LinkFieldOwnership | null {
  const link = geo.links.find((l) => l.name === linkName)
  if (!link) return null
  const offset: LinkFieldOwnership['offset'] = [null, null, null]
  // the last resolving ref for an axis owns it, since resolvedOffset applies them in order. A `plus` ref adds to the
  // value before it, so it leaves the owner as it was: the authored offset still moves the link when nothing set it.
  for (const sp of link.offsetParams ?? []) if (!sp.plus) offset[sp.axis] = refOwner(sp, params, false) ?? offset[sp.axis]
  let rotation: LinkFieldOwner | null = link.aim ? { by: 'aim', target: link.aim.target } : null
  if (!rotation && !link.quat) for (const sp of link.rotationParams ?? []) rotation = refOwner(sp, params, false) ?? rotation
  let boxSize: LinkFieldOwnership['boxSize'] = null
  let cylinder: LinkFieldOwnership['cylinder'] = null
  const shape = link.shape
  if (shape.kind === 'box') {
    boxSize = [null, null, null]
    for (const sp of shape.sizeParams ?? []) boxSize[sp.axis] = refOwner(sp, params, true) ?? boxSize[sp.axis]
  } else if (shape.kind === 'cylinder') {
    cylinder = { radius: null, height: null }
    for (const sp of shape.sizeParams ?? []) {
      const o = refOwner(sp, params, true)
      if (!o) continue
      if (sp.axis === 1) cylinder.height = o
      else cylinder.radius = o
    }
  }
  const visible: LinkFieldOwner | null = link.showParam ? { by: 'param', param: link.showParam } : null
  const notes: LinkNote[] = []
  const joint = geo.joints.find((j) => j.link === link.name)
  if (joint) notes.push({ kind: 'joint', joint: joint.name, type: joint.type })
  if (link.array) notes.push({ kind: 'array', worldPhase: link.array.distribute?.worldPhase === true })
  if (behavior && behaviorDrawsOn(behavior, link.name)) notes.push({ kind: 'drawn' })
  return { offset, rotation, boxSize, cylinder, visible, notes }
}
