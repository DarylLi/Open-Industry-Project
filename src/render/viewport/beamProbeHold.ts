// While the sim runs, every sensor's beam is probed on every frame, and a sensor almost never moves. A running
// probe reads three things: the sensor's matrices, its params (through its visual), and the worker's hits for
// it. When none of them changed since the last probe, it would draw the same beam, so it is skipped. At 400
// sensors the probes cost about 1 ms a frame.
//
// Each input has an O(1) test:
//  - matrices: a frozen part's matrices change only when they are baked again, and every bake counts
//    (Entry.bakeCount). A part that is not frozen is always probed.
//  - params: an edit makes a new part object, and a rebuild a new visual.
//  - hits: the client keeps an unchanged part's entry in the frame's beamHits as the same object (frameWire.ts
//    RecordDecoder), so a part whose hits did not change has the same object.
// A hidden sensor's probe draws nothing, so a sensor is held only while it is shown.

import type { FrameBeamHit } from '../../core/frame'
import type { PartInstance } from '../../core/types'
import type { PartVisual } from '../parts/registry'
import type { Entry } from './viewTypes'

type Hits = Readonly<Record<string, FrameBeamHit>> | undefined

interface BeamProbeHeld {
  hits: Hits
  part: PartInstance
  visual: PartVisual
  bakeCount: number
}

/** a sensor in the view's probe registry, with what its last running probe read */
export interface BeamProbeRef {
  entry: Entry
  held?: BeamProbeHeld | undefined
  /** the hits the last running pass had for it, probed or not: the audit's test that a frame is not still to draw */
  seen?: Hits
}

/** whether the sensor's running probe would draw what its last one did. Called once a running pass per sensor. */
export function beamProbeHeld(ref: BeamProbeRef, hits: Hits): boolean {
  ref.seen = hits
  const h = ref.held
  if (!h) return false
  const e = ref.entry
  const obj = e.visual.object
  return obj.visible && !obj.matrixAutoUpdate && h.hits === hits && h.part === e.part && h.visual === e.visual && h.bakeCount === e.bakeCount
}

/** record what a running probe just read, or forget it when the sensor cannot be held */
export function holdBeamProbe(ref: BeamProbeRef, hits: Hits): void {
  const e = ref.entry
  const obj = e.visual.object
  if (!obj.visible || obj.matrixAutoUpdate) {
    ref.held = undefined
    return
  }
  const h = (ref.held ??= { hits, part: e.part, visual: e.visual, bakeCount: e.bakeCount })
  h.hits = hits
  h.part = e.part
  h.visual = e.visual
  h.bakeCount = e.bakeCount
}

/** forget it: a stopped probe casts against the authored cargo, not the worker's hits */
export function releaseBeamProbe(ref: BeamProbeRef): void {
  ref.held = undefined
  ref.seen = undefined
}

/** whether the last running pass saw these hits for this held sensor, so its beam must already show them */
export function beamProbeAuditable(ref: BeamProbeRef, hits: Hits): boolean {
  return ref.held !== undefined && 'seen' in ref && ref.seen === hits
}
