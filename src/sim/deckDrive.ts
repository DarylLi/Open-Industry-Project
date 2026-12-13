// A behavior's conveying command, folded into its deck's conveyor entries in place each tick (SimWorld
// tickBehaviors): the entries are the same objects the contact listener and the native facet sync read.
import type Jolt from 'jolt-physics'
import type { DeckCurve } from './deckCurve'
import type { BehaviorOutput, DeckDriveOut } from './embeddedBehavior'
import type { BehaviorRecord } from './worldTypes'

/** a deck's entry as the drive writes it: either kind's fields, since a command can turn one kind into the other */
type LooseEntry = {
  kind: 'linear' | 'arc'
  vx?: number; vy?: number; vz?: number
  cx?: number; cz?: number; omega?: number
  rise?: number
  tan?: { x: number; y: number }
  dir?: { x: number; y: number; z: number }
  omegaPerSpeed?: number
}

/** a deck run at `speed` along its way: the turn of the curve it lies in (deckCurve.ts), else its own local +X, read
 *  off its body now (a hinged section's orientation is whatever its joints put it in this tick), so each section
 *  carries its own way */
function runAlong(m: LooseEntry, speed: number, deck: Jolt.Body, curve: DeckCurve | null): void {
  if (curve) {
    m.kind = 'arc'
    m.cx = curve.cx
    m.cz = curve.cz
    m.omega = speed * curve.omegaPerSpeed
    m.rise = curve.rise
    return
  }
  const q = deck.GetRotation()
  const qx = q.GetX(), qy = q.GetY(), qz = q.GetZ(), qw = q.GetW()
  m.kind = 'linear'
  m.vx = speed * (1 - 2 * (qy * qy + qz * qz))
  m.vy = speed * 2 * (qx * qy + qw * qz)
  m.vz = speed * 2 * (qx * qz - qw * qy)
}

/** what a deck's own drive reads as for the spawner interlock and the stopped->running wake: its speed, its velocity
 *  along the part's forward, or its turn rate. Only whether it is 0 matters to either. */
export function ownDriveSpeed(d: DeckDriveOut, fwd: readonly number[]): number {
  if (d.kind === 'speed') return d.speed
  if (d.kind === 'arc') return d.omega
  const along = d.vx * fwd[0]! + d.vz * fwd[2]!
  // a deck driven across the part (a sorter's centre deck pushing to a spur) runs, though not along the forward
  return along !== 0 ? along : Math.hypot(d.vx, d.vy, d.vz)
}

function turnAbout(m: LooseEntry, cx: number, cz: number, omega: number): void {
  m.kind = 'arc'
  m.cx = cx
  m.cz = cz
  m.omega = omega
}

/** drive every conveying deck of `b` from this tick's output; `sv` is `parsed.surfaceVelocity` */
export function driveDeckEntries(b: BehaviorRecord, parsed: BehaviorOutput, sv: BehaviorOutput['surfaceVelocity']): void {
  // a posable conveying array's copies: each runs only at the speed set for it this tick, along its own local +X
  if (b.copyDecks) {
    for (const cd of b.copyDecks) {
      const speeds = parsed.copySpeeds?.[cd.link]
      for (let i = 0; i < cd.entries.length; i++) {
        const m = cd.entries[i]!
        const s = speeds?.[i] ?? 0
        if (s === 0) {
          m.vx = 0
          m.vy = 0
          m.vz = 0
          continue
        }
        const q = cd.bodies[i]!.GetRotation()
        const qx = q.GetX(), qy = q.GetY(), qz = q.GetZ(), qw = q.GetW()
        m.vx = s * (1 - 2 * (qy * qy + qz * qz))
        m.vy = s * 2 * (qx * qy + qw * qz)
        m.vz = s * 2 * (qx * qz - qw * qy)
      }
    }
  }
  // C-convey: drive all of this part's conveying decks in place, with an arc field (curved conveyor) or a
  // linear velocity (belt/roller). Mutating each entry's kind+fields updates what the live contact
  // listener reads (the entry objects are the same references the conveyors map holds).
  // Precedence, per deck: its own drive (ctx.setDeckDrive), then the part-wide arc, then the deck speed
  // (ctx.setSurfaceSpeed), then the surface velocity.
  if (b.conveyorEntries) {
    const ces = b.conveyorEntries
    const own = parsed.deckDrives
    const links = own ? b.deckLinks : undefined
    for (let i = 0; i < ces.length; i++) {
      const m = ces[i] as LooseEntry
      const deck = b.deckBodies?.[i]
      const curve = b.deckCurves?.[i] ?? null
      const mine = links ? own![links[i]!] : undefined
      if (mine) {
        if (mine.kind === 'speed') {
          if (deck) runAlong(m, mine.speed, deck, curve)
        } else if (mine.kind === 'velocity') {
          m.kind = 'linear'
          m.vx = mine.vx
          m.vy = mine.vy
          m.vz = mine.vz
        } else {
          turnAbout(m, mine.cx, mine.cz, mine.omega)
          if (curve) m.rise = undefined
        }
        continue
      }
      const speed = parsed.deckSpeed === undefined ? undefined : typeof parsed.deckSpeed === 'number' ? parsed.deckSpeed : (parsed.deckSpeed[i] ?? 0)
      if (!parsed.arc && speed !== undefined && (m.dir || m.omegaPerSpeed !== undefined)) {
        // a swept deck's row: the host worked out its drive from the row's own radius, pitch and heading
        // (sweepRowDrive), so the part commands a belt speed and never a direction or a rotation rate. Both are
        // in world space, as a static deck's facets are.
        if (m.omegaPerSpeed !== undefined) {
          m.kind = 'arc'
          m.omega = speed * m.omegaPerSpeed
        } else {
          m.kind = 'linear'
          m.vx = speed * m.dir!.x
          m.vy = speed * m.dir!.y
          m.vz = speed * m.dir!.z
        }
      } else if (!parsed.arc && speed !== undefined && deck) {
        runAlong(m, speed, deck, curve)
      } else if (parsed.arc) {
        turnAbout(m, parsed.arc.cx, parsed.arc.cz, parsed.arc.omega)
        // a curve's climb belongs to its own turn, not to the one the part commands
        if (curve) m.rise = undefined
      } else if (sv) {
        m.kind = 'linear'
        if (m.tan) {
          // per-segment belt facet: project the commanded surface velocity onto this run/prism's own
          // tangent (rotated by the part forward) so cargo is carried up/over the incline, not pushed flat.
          const s = sv[0] * b.fwd[0] + sv[2] * b.fwd[2] // belt speed = sv · forward (signed)
          m.vx = s * b.fwd[0] * m.tan.x
          m.vy = s * m.tan.y
          m.vz = s * b.fwd[2] * m.tan.x
        } else {
          m.vx = sv[0]
          m.vy = sv[1]
          m.vz = sv[2]
        }
      }
    }
  } else if (b.entry && (parsed.deckSpeed !== undefined || sv)) {
    // a plain deck part: a deck speed is along the part's forward, like any other surface velocity
    const ds = parsed.deckSpeed === undefined ? undefined : typeof parsed.deckSpeed === 'number' ? parsed.deckSpeed : (parsed.deckSpeed[0] ?? 0)
    const v = ds !== undefined ? [ds * b.fwd[0], 0, ds * b.fwd[2]] : sv!
    b.entry.vx = v[0]!
    b.entry.vy = v[1]!
    b.entry.vz = v[2]!
  }
}
