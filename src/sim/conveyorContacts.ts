// The conveyor contact path: the constants of the ghost-collision gates, the running-surface and flank tests, and
// the native listener's facet table. ConveyorFacets (conveyorFacets.ts) owns the conveyor maps and the table;
// everything here reads or writes what it is handed.
import type { ConveyorEntry } from '../core/geometry/collisionShapes'

// Ghost (internal-edge) collision filtering. Each conveyor's running surface is many separate static convex
// bodies (run boxes, bend prisms, curve chord boxes), so as cargo slides across a seam Jolt reports a spurious
// contact with the next facet's leading edge that snags/lifts the box. Our chord facets produce ghosts a single
// trimesh would not, so there are two complementary gates:
//
//   1. Speculative gate - the box has not reached the facet yet (penetration well below zero) and the contact
//      faces sideways-ish. Catches chord-facet / straight->curve speculative ghosts (aggressive at 0.98 because
//      those normals tilt only slightly off vertical).
//   2. Shallow-ram gate - a shallow contact (<= the 2 mm depth threshold) whose normal faces clearly sideways
//      (<= cos 45deg): the *positive-penetration* leading-edge ram between two separate conveyor bodies (belts
//      butted end-to-end, where enhanced internal-edge removal does not apply), which would pop cargo upward onto
//      the downstream belt.
//
// "Vertical" and "sideways" are measured from the running surface the facet declares, and from world +Y for a body
// that declares none (a frame rail). So support on a tilted deck faces up as it does on a level one, and a box landing
// on a 30 to 50 degree belt is caught by its speculative contacts instead of sinking 8 to 28 mm into the deck
// (cargoLanding.test.ts). A real wall clears the 2 mm gate by settling deeper than the slop.
//
// A conveying rig's 'frame' links (side rails at/under the deck plane) opt into the same gates: cargo sits a hair
// sunk into the deck, so a box pushed sideways off the bed (a diverter onto a takeaway) rams the rail's near-flush
// top edge and pops. buildRigBodies registers them in `conveyors` with an empty entry list (plain collision, no
// surface velocity), which admits them here. Guard links stay unfiltered: a guard stops cargo, and junction
// crossings open them for real (rigGuardSide).
export const GHOST_MIN_SEPARATION = 0.001 // speculative gate: separated by > 1 mm
export const GHOST_SPEC_UP_DOT = 0.98 // speculative gate: normal more than ~11deg off the running surface's normal
export const GHOST_RAM_DEPTH = 0.002 // shallow-ram gate: <= 2 mm deep
export const GHOST_RAM_UP_DOT = Math.cos(Math.PI / 4) // shallow-ram gate: <= cos 45deg off the running surface's normal

// The seam-edge gate. A box lying flat on a bed reaches the next bed corner first, and the collision test pairs that
// corner with the next bed's top edge: a contact that nearly touches, with a normal leaning 2 to 11 degrees off the
// surface. It is too close for the speculative gate and too upright for the shallow-ram gate, so it resolved, and
// lifted the corner 3-4 mm at every seam a turned box crossed. A body lying flat on a surface can only be supported
// along the surface normal, so for such a body a shallow contact that leans is a ghost.
//
// A box coming off an incline onto the next bed is not flat on that bed, and meets its edge the same way: it rides
// a few millimetres into the incline, so its leading edge clips the next bed's end. Measured on a 0.6 m carton
// cresting from a 10 degree belt onto a level one that is a separate body: 17% slower for that step. Support for a
// body that is not flat pushes along the surface normal, or along one of the body's own axes where the bed's edge
// bears on one of its faces, which is how a box tipping over a bed's end is held. A shallow contact along neither
// is edge against edge, and is a ghost too.
export const SEAM_EDGE_NORMAL_COS = 0.9995 // a normal within 1.8 deg of the surface normal is real support
// How deep a contact the seam-edge gate may drop. Deeper than the shallow-ram gate's 2 mm: a box entering a dip between
// two beds lands on the next one 2 to 3 mm in on its first step there, with a normal that leans until the step
// after. At 2 mm that first contact resolved, and took 3 to 8% off the speed of a carton crossing from one belt to
// another. Keep it under the height of a lip that should stop cargo: a deck 1 cm proud of the bed it sits in does (at
// 5 mm it depends on where the deck's edge falls among the rollers).
export const SEAM_EDGE_DEPTH = 0.003
// the body lies flat: one of its axes within 2 deg of the surface normal. Also how close a contact's normal must be
// to one of the body's axes to count as the bed's edge bearing on one of its faces.
export const SEAM_EDGE_FLAT_COS = 0.9994

// Friction at the centre of pressure (forked Jolt, ContactSettings::mFrictionAtPressureCenter; see the fork's
// patches/README.md). Stock Jolt applies a contact's friction at the plain average of its points, and clamps the
// friction against spinning apart from the friction against sliding. So a box the belt slides under resists yaw as
// hard as a parked one, and a box whose corner catches a hard edge stops dead instead of pivoting off it. With this
// on, each deck carries the share of the weight it bears, its friction acts where that share bears, and sliding and
// spinning draw on one limit, so the box pivots off the catch and carries on. Applied to driven deck facets only.
// false restores stock Jolt exactly.
export const FRICTION_AT_PRESSURE_CENTER = true

// Stack mass factor (forked Jolt, ConveyorContactListener::SetStackMassFactor). Where one dynamic body rests on
// another, the lower one takes that contact as if it weighed this many times the upper one. A pallet stands on nine
// small blocks under a load up to a hundred times its own 20 kg. With the true masses the solver's passes run out
// before the contacts under the pallet balance the ones on top, and the blocks sink into the deck until the top
// board rests on it, where the rollers can no longer drive it. Scaled, the contact under the pallet only has to hold
// the pallet. Measured on a running roller deck at 60 Hz over 24 placements: 1500 kg and 3000 kg in fifteen cases
// and 2000 kg in one case all ride within 0.1 mm of the deck top, where the true masses sink them 7 to 10 cm into it.
// A factor of 1 left 12 mm, 2 left 0.3 mm, and 4, 15 and a lower body that does not yield at all gave the same.
// The lower body answers a push from its load as the heavier body would, so a load does not shove its carrier.
// It applies to any dynamic body resting on another (a box on a box too), not only to pallets. The motion stays
// consistent, but the contact under the carrier bears about the carrier's own weight times (1 + 1 / factor), not the
// load's. Nothing reads contact impulses today (load cells weigh from masses and accelerations, loadCells.ts). A
// reading taken from the solver's contact forces, such as a motor's load or a force sensor, would miss the load.
// 0 restores stock Jolt exactly. palletLoad.test.ts guards it, with a control that sinks without it.
export const STACK_MASS_FACTOR = 4

/** {@link SEAM_EDGE_NORMAL_COS}, or -1 (the gate off) when a probe switched it off for a comparison */
export function seamEdgeNormalCos(): number {
  return (globalThis as { __oipNoSeamGate?: boolean }).__oipNoSeamGate === true ? -1 : SEAM_EDGE_NORMAL_COS
}

/** {@link FRICTION_AT_PRESSURE_CENTER}, unless a probe switched it off for a comparison */
export function pressureCenterOn(): boolean {
  return FRICTION_AT_PRESSURE_CENTER && (globalThis as { __oipNoPressureCenter?: boolean }).__oipNoPressureCenter !== true
}

// Native ConveyorContactListener facet table (forked jolt-physics build). Layout per slot:
// [kind (0 unused / 1 linear / 2 arc), vx, vy, vz, omega, cx, cz, nx, ny, nz, fx, fy, fz, friction, x2] - 16
// float64s. The velocity and friction fields are mirrored from ConveyorEntry by ConveyorFacets.sync each step
// (friction 0 = none: the body's applies);
// the axes (surface normal, flow) are body-local and therefore static, so they are written once at
// registration. A conveyor body advertises its block in its 32-bit user data: bit 31 tag, bits
// 12..30 base slot, bits 0..11 entry count (count 0 = gates only, e.g. a conveying rig's frame rail).
export const FACET_CAPACITY = 4096
export const FACET_STRIDE = 16
export const CONVEYOR_TAG = 0x80000000

// Running-surface gate: how far a contact's outward normal may sit from the facet's declared
// running-surface normal and still be conveyed. Surface velocity belongs to the surface cargo rides,
// so a box that rams a deck's flank must be walled, not dragged along the flow. Unlike the ghost gates
// this never disables a contact: a rejected one still resolves, without surface velocity or friction at the
// centre of pressure.
//
// 65 degrees is fitted empirically, and the working band is narrow on both sides: against the demo acceptance
// run the fork truck's putaway leg passes at 60 and 70 and fails at 45, 80, 85 and 89. Too tight and cargo riding
// a surface's edge (normal well off vertical) stops being driven; too loose and the flank conveys again.
// Move it only with that sweep re-run: either edge is a real failure mode, not a safety margin.
// A facet with no declared normal is never gated (it conveys every contact).
export const SURFACE_GATE_COS = Math.cos((65 * Math.PI) / 180)

// Flank protection: how close to perpendicular a contact must be to both the facet's surface
// normal and its flow axis to count as a side wall, which the ghost gates then leave alone. The
// gates are aimed at contacts cargo drives into along its travel (a speculative seam, a leading
// edge at a junction). A wall shares their signature (horizontal normal, shallow penetration),
// and lift alone cannot tell the two apart. Without this, a registered body's flank is gated away,
// and a conveying deck would have to be a slab nested inside a plain housing.
// 20 degrees off perpendicular, kept tight: mistaking an end face for a flank brings back
// the leading-edge ram the gates exist to prevent, while being too strict merely leaves a contact
// gated as it would be without this check. Only facets declaring both axes are eligible.
export const FLANK_PROTECT_COS = Math.cos((70 * Math.PI) / 180)

/** a facet's body-local axes: the running-surface normal and the flow direction along it */
export interface FacetAxes {
  n: readonly [number, number, number]
  f: readonly [number, number, number]
}

/**
 * The axes of a deck built axis-aligned within its own body - a rig's `conveys` box link, a spur's
 * sheared prism, a scripted flat deck. All three place the body at the part pose and then lay the
 * deck out in part-local space, where cargo rides +Y and runs along +X. Facets assembled into a
 * compound derive theirs per sub-shape instead (runningSurfaceNormal / runningSurfaceFlow).
 */
export const DECK_AXES: readonly FacetAxes[] = [{ n: [0, 1, 0], f: [1, 0, 0] }]

/** do two facets face the same way? Flow sign is ignored: a reversed belt runs the same surface. */
export function axesAgree(a: FacetAxes | null | undefined, b: FacetAxes): boolean {
  if (!a) return false
  const dn = a.n[0] * b.n[0] + a.n[1] * b.n[1] + a.n[2] * b.n[2]
  const df = a.f[0] * b.f[0] + a.f[1] * b.f[1] + a.f[2] * b.f[2]
  return dn >= 0.999 && Math.abs(df) >= 0.999
}

/** first-fit block allocation in the native facet table */
export function allocFacets(free: { base: number; count: number }[], count: number): number | null {
  for (let i = 0; i < free.length; i++) {
    const b = free[i]
    if (!b || b.count < count) continue
    const base = b.base
    b.base += count
    b.count -= count
    if (b.count === 0) free.splice(i, 1)
    return base
  }
  return null
}

/** return a block to the free list (kept sorted; neighbours coalesced) */
export function freeFacets(list: { base: number; count: number }[], base: number, count: number): void {
  let i = 0
  while (i < list.length) {
    const b = list[i]
    if (!b || b.base >= base) break
    i++
  }
  const cur = { base, count }
  list.splice(i, 0, cur)
  const next = list[i + 1]
  if (next && cur.base + cur.count === next.base) {
    cur.count += next.count
    list.splice(i + 1, 1)
  }
  const prev = i > 0 ? list[i - 1] : undefined
  if (prev && prev.base + prev.count === cur.base) {
    prev.count += cur.count
    list.splice(i, 1)
  }
}

/** mirror a body's ConveyorEntry list into its native facet-table block */
export function syncFacetBlock(t: Float64Array | null, entries: readonly ConveyorEntry[], base: number): void {
  if (!t) return
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e) syncFacet(t, e, base + i)
  }
}

/** One entry's live values into its slot of the facet table. */
export function syncFacet(t: Float64Array, e: ConveyorEntry, slot: number): void {
  const o = slot * FACET_STRIDE
  t[o + 13] = e.friction ?? 0
  if (e.kind === 'linear') {
    t[o] = 1
    t[o + 1] = e.vx
    t[o + 2] = e.vy
    t[o + 3] = e.vz
  } else {
    t[o] = 2
    // The native listener adds an arc facet's linear slots to its turn (vendor/jolt-physics-src patch 0009), which
    // is how a facet that turns and climbs carries cargo up the slope: slot 2 is the climb, and the horizontal
    // slots stay zero because the turn already has the horizontal motion. Both are written rather than left, since
    // a freed slot block is reused first-fit and a released linear facet's velocity would otherwise ride on this one.
    t[o + 1] = 0
    t[o + 2] = e.omega * (e.rise ?? 0)
    t[o + 3] = 0
    t[o + 4] = e.omega
    t[o + 5] = e.cx
    t[o + 6] = e.cz
  }
}

/**
 * Write a body's body-local facet axes (running-surface normal, flow direction) into its facet
 * block. They are static (the listener rotates them by the body's live orientation), so this runs once at
 * registration rather than per step. A facet with no axes is left zeroed, which the listener
 * reads as "undeclared": conveyed on every contact and flank-protected on none.
 */
export function writeFacetAxes(t: Float64Array | null, count: number, axes: readonly (FacetAxes | null)[] | undefined, base: number): void {
  if (!t) return
  for (let i = 0; i < count; i++) {
    const a = axes?.[i]
    const o = (base + i) * FACET_STRIDE
    t[o + 7] = a ? a.n[0] : 0
    t[o + 8] = a ? a.n[1] : 0
    t[o + 9] = a ? a.n[2] : 0
    t[o + 10] = a ? a.f[0] : 0
    t[o + 11] = a ? a.f[1] : 0
    t[o + 12] = a ? a.f[2] : 0
  }
}
