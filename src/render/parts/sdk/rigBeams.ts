// Sensor beam visuals for a rig (buildRig in rig.ts): a link with a `beam` draws the live beam line the built-in
// sensors draw, aimed and tinted per probe pass. Refresh resolves each beam's range and show params; dispose
// hands the beams back to the scene-level bank.

import { Group, Quaternion, Vector3 } from 'three'
import type { Matrix4 } from 'three'
import { copyGripName } from '../../../core/parts/partPackage'
import type { PartPackage, RigLink } from '../../../core/parts/partPackage'
import { beamCopyOffsets } from '../../../core/rig/rigPose'
import type { RigParams } from '../../../core/rig/rigPose'
import { BEAM_GREEN, BEAM_RED } from '../sensor'
import type { BeamProbe } from '../sensor'
import { addSensorBeam, removeSensorBeam } from '../../sensorBeamOverlay'
import type { SensorBeam } from '../../sensorBeamOverlay'

// reused by beamAim (single-threaded render loop, like sensor.ts's temps); never retained across frames
const _beamQ = new Quaternion()
const _beamPos = new Vector3()
const _beamScale = new Vector3()

/**
 * Bring a beam's world origin and direction (bv.origin, bv.dir) up to date with its link, and say whether they
 * moved. A frozen link (a matrix-static part, viewMatrices.ts) already has a current matrixWorld, because the
 * view re-bakes it before the probe (probeSensor's ensureFreshPose), so it is read as it stands. Any other link
 * brings its ancestors current once. The aim is worked out again only when the world matrix differs from the
 * one it was worked out from: a sensor that stands still is probed every running frame, and walking its
 * ancestors twice and decomposing the matrix each time was 0.67 ms a frame at 400 sensors.
 */
function beamPlacement(bv: BeamVisual): boolean {
  const g = bv.group
  if (g.matrixAutoUpdate) g.updateWorldMatrix(true, false)
  const e = g.matrixWorld.elements
  const seen = bv.aimWorld
  let same = true
  for (let i = 0; i < 16; i++) {
    if (seen[i] !== e[i]) {
      same = false
      seen[i] = e[i]!
    }
  }
  if (same) return false
  beamAim(g.matrixWorld, bv.axis, bv.offset, bv.origin, bv.dir)
  return true
}

/**
 * A beam's world origin (`offset`, or the frame's own origin, through `world`) and direction (`axis` turned by
 * the rotation decompose finds in `world`, as getWorldQuaternion does).
 */
export function beamAim(world: Matrix4, axis: Vector3, offset: Vector3 | null, origin: Vector3, dir: Vector3): void {
  world.decompose(_beamPos, _beamQ, _beamScale)
  if (offset) origin.copy(offset).applyMatrix4(world)
  else origin.copy(_beamPos)
  dir.copy(axis).applyQuaternion(_beamQ)
}

/**
 * `offset`: for one ray of a row of beams (a beam link with an `array`), where it leaves from in the link's frame.
 * `origin` / `dir`: the world aim, worked out from the link's matrixWorld as it was in `aimWorld` (NaN until the
 * first probe, and again after the offset moves). `aimDist`: the length last handed to the bank's `aim`.
 */
export type BeamVisual = { name: string; link: RigLink; offset: Vector3 | null; group: Group; beam: SensorBeam; axis: Vector3; range: number; rangeParam?: string; showParam?: string; paramRange: number | null; shown: boolean; tintHit: boolean; lastDist: number; origin: Vector3; dir: Vector3; aimWorld: Float64Array; aimDist: number }

export function createRigBeams(geo: Extract<PartPackage['geometry'], { kind: 'rig' }>, root: Group, linkGroups: ReadonlyMap<string, Group>): { beamVisuals: BeamVisual[]; syncBeamRows: (params: RigParams) => void; probeTick: ((probe: BeamProbe) => boolean) | undefined } {
  // C-sensing beam visual: a link with a `beam` draws the same live beam line as the built-in sensors
  // (sensor.ts) and publishes the guard-hole segment each frame - probeTick, driven by view.ts's per-entry
  // probe loop. The line runs to the link's `beam.rangeParam` (default-resolved, the same length the sim senses
  // to; else its declared range) and hides when its `beam.showParam` is false; `beam.tint:'hit'` colours a
  // blocked beam with the detected cargo's tint instead of red (the colour sensor). `paramRange` / `shown` are
  // those two, resolved in refresh.
  const beamVisuals: BeamVisual[] = []
  const rows: { link: RigLink; visual: (name: string, offset: Vector3 | null) => BeamVisual }[] = []
  for (const link of geo.links) {
    const beam = link.beam
    if (!beam) continue
    const g = linkGroups.get(link.name)!
    const axis = new Vector3(beam.axis?.[0] ?? 0, beam.axis?.[1] ?? 0, beam.axis?.[2] ?? 1).normalize()
    // Not a mesh under g: the part's rig is bundled under WebGPU, and a beam re-aims every probe, so
    // inside it the bundle would re-record continuously. Every beam in the scene is one instance of a
    // shared bank instead: probeTick writes its world aim + tint below, and `root` is passed so the
    // bank can mirror the part's visibility each frame. It stays undrawn until that first probe, so an
    // unprobed thumbnail rig draws no beam. See sensorBeamOverlay.ts.
    const visual = (name: string, offset: Vector3 | null): BeamVisual => ({ name, link, offset, group: g, beam: addSensorBeam(root), axis, range: beam.range, ...(beam.rangeParam !== undefined ? { rangeParam: beam.rangeParam } : {}), ...(beam.showParam !== undefined ? { showParam: beam.showParam } : {}), paramRange: null, shown: true, tintHit: beam.tint === 'hit', lastDist: -1, origin: new Vector3(), dir: new Vector3(), aimWorld: new Float64Array(16).fill(NaN), aimDist: -1 })
    // a row of beams has a visual a ray, made in syncBeamRows once the params say how many
    if (link.array && !link.array.posable) rows.push({ link, visual })
    else beamVisuals.push(visual(link.name, null))
  }
  // The rays of each row, as the params give them: a curtain's height sets how many. Rays are added and handed back
  // to the bank as the count changes, and each takes its place from the same offsets the run casts from.
  const syncBeamRows = (params: RigParams): void => {
    for (const row of rows) {
      const offsets = beamCopyOffsets(row.link, params) ?? []
      const mine = beamVisuals.filter((bv) => bv.link === row.link)
      for (let i = offsets.length; i < mine.length; i++) {
        removeSensorBeam(mine[i]!.beam)
        beamVisuals.splice(beamVisuals.indexOf(mine[i]!), 1)
      }
      offsets.forEach((o, i) => {
        const bv = mine[i] ?? row.visual(copyGripName(row.link.name, i), new Vector3())
        bv.offset!.set(o[0], o[1], o[2])
        bv.aimWorld[0] = NaN // the aim was worked out from the old offset
        if (!mine[i]) beamVisuals.push(bv)
      })
    }
  }
  const probeTick = beamVisuals.length || rows.length
    ? (probe: BeamProbe): boolean => {
        // hidden part: no beam (mirrors the built-in sensors). The guard holes a beam cuts are not drawn from here:
        // they are geometry, worked out from the scene (core/guards/guardHoles.ts), so hiding a sensor leaves them. The show flags are
        // left alone - syncSensorBeams ANDs them with root.visible every frame, so
        // the beams come back with the part without needing another probe seam (WebGPU's staged
        // compile hides parts outside any seam; see sensorBeamOverlay.ts).
        if (!root.visible) return false
        let mutated = false // whether a beam visual changed (stretch/tint) - the view's bundle activity mark
        for (const bv of beamVisuals) {
          if (!bv.shown) {
            bv.beam.setShow(false)
            continue
          }
          const moved = beamPlacement(bv)
          const range = bv.paramRange ?? bv.range
          const hit = probe(bv.origin, bv.dir, range, bv.name)
          const dist = hit ? Math.min(hit.distance, range) : range
          // tint only on a real change, so a steady beam doesn't mark its part dirty every probe pass
          const tint = bv.tintHit ? (hit ? hit.color : BEAM_GREEN) : hit ? BEAM_RED : BEAM_GREEN
          if (bv.beam.tint(tint)) mutated = true
          bv.beam.setShow(true)
          // World aim, handed to the bank whenever the link moved or the hit distance changed: the beam is an
          // instance of the scene-level bank, so it inherits nothing from the part. The beam is outside the
          // matrix-frozen rig and outside the bundle, so this needs no poseRev bump and no per-frame re-bake.
          if (moved || dist !== bv.aimDist) {
            bv.aimDist = dist
            bv.beam.aim(bv.origin, bv.dir, dist)
          }
          // still change-gated: `mutated` is the view's activity mark, not the transform write
          if (dist !== bv.lastDist) {
            bv.lastDist = dist
            mutated = true
          }
        }
        return mutated
      }
    : undefined
  return { beamVisuals, syncBeamRows, probeTick }
}
