// A conveying part tried alone (check-part's `trial` notes): a case, then a pallet, is set on the part where cargo
// comes in and the part runs with nothing around it, so the load crosses the whole machine. What the cargo did is
// reported as facts with numbers, never as a problem: a part alone has no neighbour to hand cargo to, and some parts
// wait for a signal.
//
// The load comes in where the part says cargo enters: the infeed end of a straight bed (its -X end), else a port of
// flow `in`. It is set just inside that point, square to the way the port faces, and the run ends when it leaves by
// an outfeed (the bed's +X end, or a port of flow `out` or `both`), which is the part working. A part with no infeed
// has the load set on the centre of its largest fixed level deck, as before there were ports.
//
// Each load runs with nothing wired first. When the cargo does not move, it runs again once per BOOL signal the
// program would drive, with that one signal wired and held TRUE, so a part that waits for a run command still shows
// what it does. One at a time, because signals held together can cancel (run with reverse, run with stop). A small
// program holds the signal, not a test input: a part that asks `ctx.tagDriven` answers only to a program's output.

import { formatFlowFact } from '../../core/flow/flowFacts'
import { partFootprint } from '../../core/parts/partGeometry'
import type { PartPackage, RigGeometry } from '../../core/parts/partPackage'
import { partLocalPorts } from '../../core/parts/partPorts'
import { registerPackage, withProbePackage } from '../../core/parts/partRegistry'
import { resolvePartParams } from '../../core/parts/partScript'
import { PROJECT_VERSION, type ProjectJSON } from '../../core/project/project'
import { cargoRows, type CargoRow } from '../../core/project/projectProbe'
import { laneSolids, restDecks, type LaneLoad } from '../../core/rig/rigDecks'
import { linkHalfExtents, qApply, qConjugate, rigWorldPoses, type RigParams } from '../../core/rig/rigPose'
import { rigSolids } from '../../core/rig/rigSolids'
import { createSdkPart } from '../../core/scene/scene'
import { SCENE_VERSION } from '../../core/types'
import { runProjectTest } from './projectTestRunner'

/** the shortest a trial runs, s */
const SECONDS = 5
/** the longest a trial runs, s: a load still on its way after this is reported where it is */
const MAX_SECONDS = 40
/** the slowest conveying speed a trial waits for, to set how long a part's path may take (m/s) */
const SLOWEST = 0.25
/** when the load is taken to have come to rest on the deck, s */
const SETTLE = 0.5
/** the load is set down this far above the deck top, m */
const DROP = 0.002
/** the deck stands at least this far above the floor, so a load on it is not also on the floor, m */
const CLEAR = 0.5
/** plan travel under this is standing still, m */
const MOVED = 0.05
/** a load this close to a solid still fits beside it, m */
const SLACK = 0.002
/** the load is set this far inside the infeed, past its trailing edge, m */
const INSIDE = 0.03
/** how far in from an infeed the trial looks for the deck to set the load on, m */
const REACH = 0.5
/** a load this far to the side of an outfeed's width, as it crosses it, still left by it, m */
const EXIT_SLACK = 0.1

export interface PartTrialNote {
  kind: 'trial'
  text: string
}

/** where cargo crosses into or out of the part, in its own frame */
interface Gate {
  /** what the notes call it: `the infeed "Infeed"`, `the outfeed end` */
  label: string
  at: [number, number, number]
  /** the way out of the part, in plan, unit */
  out: [number, number]
  width: number
}

let trials = 0

/** the bottom of a part's footprint at default params, in its own frame (m) */
function partFootprintOf(pkg: PartPackage): number {
  return withProbePackage(pkg, (probe) => partFootprint(createSdkPart(probe, 'size', [0, 0, 0])).y0)
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000
const mm = (v: number): number => Math.round(v * 1000)

/** Where cargo comes into the part and where it may leave: a straight bed's two ends first, then its ports. */
function gatesOf(pkg: PartPackage): { entry: Gate | null; exits: Gate[] } {
  return withProbePackage(pkg, (probe) => {
    const part = createSdkPart(probe, 'gates', [0, 0, 0])
    const exits: Gate[] = []
    let entry: Gate | null = null
    if (pkg.conveyor?.bed === 'straight') {
      const fp = partFootprint(part)
      const cx = fp.cx ?? 0
      const cz = fp.cz ?? 0
      entry = { label: 'the infeed end', at: [cx - fp.hx, 0, cz], out: [-1, 0], width: 2 * fp.hz }
      exits.push({ label: 'the outfeed end', at: [cx + fp.hx, 0, cz], out: [1, 0], width: 2 * fp.hz })
    }
    for (const p of partLocalPorts(part)) {
      const gate: Gate = { label: `the ${p.flow === 'in' ? 'infeed' : 'outfeed'} "${p.name}"`, at: [p.x, p.y, p.z], out: [p.outX, p.outZ], width: p.width }
      if (p.flow === 'in') entry ??= gate
      else exits.push(gate)
    }
    return { entry, exits }
  })
}

/** The conveying links over a plan point at rest, highest top first: each link's name and its top there (part frame, m). */
function conveyingAt(geo: RigGeometry, params: RigParams, x: number, z: number): { name: string; top: number }[] {
  const poses = rigWorldPoses(geo, {}, undefined, 1, params)
  const out: { name: string; top: number }[] = []
  for (const l of geo.links) {
    const pose = poses.get(l.name)
    if (!l.conveys || l.array || l.shape.kind !== 'box' || !pose) continue
    if (qApply(pose.quat, [0, 1, 0])[1] < 0.5) continue
    const half = linkHalfExtents(l, params)
    const local = qApply(qConjugate(pose.quat), [x - pose.pos[0], 0, z - pose.pos[2]])
    if (Math.abs(local[0]) > half[0] + 1e-6 || Math.abs(local[2]) > half[2] + 1e-6) continue
    // a pitched deck's top along the vertical through the point, near enough for a set-down 2 mm above it
    const top = qApply(pose.quat, [local[0], half[1], local[2]])[1] + pose.pos[1]
    out.push({ name: l.name, top })
  }
  return out.sort((a, b) => b.top - a.top)
}

/** thrown from a run's frame to end it once the load has left by an outfeed: the rest of the run says nothing more */
class LeftBy {
  constructor(
    readonly gate: Gate,
    readonly t: number,
  ) {}
}

/**
 * Try `pkg` alone. `cargo` are the loads to set on it, in order (the app's case and pallet). Returns no note for a
 * part with nowhere to set a load down: no infeed on a conveying surface, and no fixed level deck.
 */
export function trialPart(Jolt: Parameters<typeof runProjectTest>[0], pkg: PartPackage, cargo: readonly { name: string; pkg: PartPackage }[]): PartTrialNote[] {
  const geo = pkg.geometry
  if (geo.kind !== 'rig') return []
  const defaults = resolvePartParams(pkg.params, {}) as unknown as RigParams
  const { entry, exits } = gatesOf(pkg)
  // a straight bed's or port's infeed is used when a conveying link is there to set the load on
  const inward: [number, number] | null = entry ? [-entry.out[0], -entry.out[1]] : null
  // the first conveying link in from the infeed, and how far in it starts (a port may stand a little off the deck's end)
  let entryDeck: { name: string; top: number } | undefined
  let reach = 0
  for (let d = 0.01; entry && inward && !entryDeck && d <= REACH; d += 0.01) {
    entryDeck = conveyingAt(geo, defaults, entry.at[0] + inward[0] * d, entry.at[2] + inward[1] * d)[0]
    reach = d - 0.01
  }
  // where the load is set down: the deck, its top, the room on it along and across the way cargo runs (m), and the
  // point a load of a given plan size is centred on
  let place: { deck: string; top: number; where: string; along: 0 | 2; room: [number, number]; spot: (hx: number, hz: number) => [number, number] }
  if (entry && inward && entryDeck) {
    const along: 0 | 2 = Math.abs(entry.out[0]) >= Math.abs(entry.out[1]) ? 0 : 2
    place = {
      deck: entryDeck.name,
      top: entryDeck.top,
      where: ` at ${entry.label}`,
      along,
      room: [Infinity, entry.width],
      // its trailing edge just inside the infeed, its length along the way the port faces
      spot: (hx, hz) => {
        const back = (along === 0 ? hx : hz) + INSIDE + reach
        return [entry.at[0] + inward[0] * back, entry.at[2] + inward[1] * back]
      },
    }
  } else {
    const decks = restDecks(geo, defaults)
    if (decks.length === 0) return []
    const area = (d: (typeof decks)[number]): number => (d.box.max[0] - d.box.min[0]) * (d.box.max[2] - d.box.min[2])
    const deck = decks.reduce((a, b) => (area(b) > area(a) ? b : a))
    const lx = deck.box.max[0] - deck.box.min[0]
    const lz = deck.box.max[2] - deck.box.min[2]
    const along = lx >= lz ? 0 : 2
    place = { deck: deck.name, top: deck.box.max[1], where: '', along, room: along === 0 ? [lx, lz] : [lz, lx], spot: () => [(deck.box.min[0] + deck.box.max[0]) / 2, (deck.box.min[2] + deck.box.max[2]) / 2] }
  }
  const top = place.top
  // How long the load may take to cross: every conveying link end to end, at the slowest speed waited for.
  let path = 0
  for (const l of geo.links) if (l.conveys && l.shape.kind === 'box') path += 2 * Math.max(...linkHalfExtents(l, defaults).filter((_, i) => i !== 1))
  const seconds = Math.min(MAX_SECONDS, Math.max(SECONDS, Math.ceil(path / SLOWEST)))
  // the part under an id of its own, so the copy tried is never the one a scene runs
  const tried: PartPackage = { ...pkg, id: `__trial.${++trials}` }
  // The part's fixed solids as boxes along its axes, to tell a load that does not fit between them (guides, an
  // arch) from one the part fails to carry. The moving copies of a posable row are left out.
  const solids = rigSolids(geo, defaults, defaults as unknown as Record<string, unknown>)
    .filter((b) => !b.posable)
    .map((b) => {
      const axes = [qApply(b.quat, [b.he[0], 0, 0]), qApply(b.quat, [0, b.he[1], 0]), qApply(b.quat, [0, 0, b.he[2]])]
      const half = [0, 1, 2].map((i) => Math.abs(axes[0]![i]!) + Math.abs(axes[1]![i]!) + Math.abs(axes[2]![i]!))
      return { link: b.link, min: b.pos.map((v, i) => v - half[i]!), max: b.pos.map((v, i) => v + half[i]!) }
    })
  /** the solids a load of this plan size and height stands in when set down at [x, z], by link */
  const inTheWay = (at: [number, number], hx: number, hz: number, height: number): string[] => {
    const lo = [at[0] - hx + SLACK, top + 0.005, at[1] - hz + SLACK]
    const hi = [at[0] + hx - SLACK, top + height, at[1] + hz - SLACK]
    return [...new Set(solids.filter((b) => [0, 1, 2].every((i) => b.min[i]! < hi[i]! && b.max[i]! > lo[i]!)).map((b) => b.link))]
  }
  // The solids in a conveying lane for a load of this size, walls from one side included, to say of a link the load
  // stopped against where it stands in the lane
  const lanePorts = [entry, ...exits].flatMap((g) => (g ? [{ at: g.at, out: g.out, width: g.width }] : []))
  const laneNote = (load: LaneLoad): ((touched: string) => string) => {
    const inLane = new Map(laneSolids(geo, defaults, lanePorts, load).map((s) => [`part (${s.link})`, s]))
    return (touched) => {
      const s = inLane.get(touched)
      if (!s) return touched
      const where = s.free !== undefined ? `${mm(s.inset)} mm into the lane of "${s.deck}" from its side, ${s.free < 0.001 ? 'closing it' : `leaving ${mm(s.free)} mm`}` : `in the lane of "${s.deck}"`
      return `${touched}, ${where}${s.hang !== undefined ? `, ${mm(s.hang)} mm over its top` : ''}`
    }
  }
  const signals = Object.entries(pkg.params ?? {}).flatMap(([key, s]) => (s.type === 'tag' && s.dir === 'in' && (s.stType === undefined || s.stType === 'BOOL') ? [key] : []))
  // The part stands on the floor, raised further when that leaves its deck near the floor (a deck-top origin with
  // drawn legs). Positions are reported in the part's own frame.
  let lift = Math.max(0, CLEAR - top)
  try {
    lift = Math.max(lift, -partFootprintOf(pkg))
  } catch {
    // no footprint: the deck clearance alone
  }
  const notes: PartTrialNote[] = []
  const say = (text: string): void => void notes.push({ kind: 'trial', text })
  /** the outfeed a load centred at [x, z] has crossed, if any */
  const crossed = (x: number, z: number): Gate | undefined =>
    exits.find((g) => {
      const dx = x - g.at[0]
      const dz = z - g.at[2]
      return dx * g.out[0] + dz * g.out[1] > 0 && Math.abs(-dx * g.out[1] + dz * g.out[0]) <= g.width / 2 + EXIT_SLACK
    })

  for (const load of cargo) {
    try {
      registerPackage(load.pkg, true)
      const fp = partFootprint(createSdkPart(load.pkg, 'size', [0, 0, 0]))
      // set down with its length along the way the cargo runs, turned a quarter when only that way fits the deck it
      // is set on, or stands clear of the solids
      const ways = ([[0, fp.hx, fp.hz], [Math.PI / 2, fp.hz, fp.hx]] as const).map(([turn, hx, hz]) => ({ turn, hx, hz, at: place.spot(hx, hz) }))
      const ordered = place.along === 0 ? ways : [ways[1]!, ways[0]!]
      // across the way it runs it has to fit the infeed's width, or the deck it is set on when there is no infeed
      const roomy = ordered.filter((w) => (place.along === 0 ? w.hz : w.hx) <= place.room[1] / 2 + 0.02 && (place.along === 0 ? w.hx : w.hz) <= place.room[0] / 2 + 0.02 && conveyingAt(geo, defaults, w.at[0], w.at[1]).length > 0)
      if (roomy.length === 0) {
        say(`a ${load.name} (${r3(fp.hx * 2)} x ${r3(fp.hz * 2)} m) does not fit the deck "${place.deck}" (${r3(place.room[place.along === 0 ? 0 : 1])} x ${r3(place.room[place.along === 0 ? 1 : 0])} m)${place.where}, so it was not tried`)
        continue
      }
      const height = fp.y1 - fp.y0
      const clear = roomy.find((w) => inTheWay(w.at, w.hx, w.hz, height).length === 0)
      if (!clear) {
        const w = roomy[0]!
        const links = inTheWay(w.at, w.hx, w.hz, height)
        const named = `${links.slice(0, 4).map((l) => `"${l}"`).join(', ')}${links.length > 4 ? ` and ${links.length - 4} more` : ''}`
        say(`a ${load.name} (${r3(fp.hx * 2)} x ${r3(fp.hz * 2)} x ${r3(height)} m) does not fit on the deck "${place.deck}"${place.where}: set down there it stands in ${named}, so it was not tried. Try the load the part is made for with --load <length>x<width>x<height>`)
        continue
      }
      const start = clear.at
      const lane = laneNote({ width: 2 * (place.along === 0 ? clear.hz : clear.hx), height })
      const once = (held: readonly string[]): { text: string; moved: boolean } => {
        const part = createSdkPart(tried, 'part', [0, lift, 0])
        const tags = held.map((key, i) => {
          const tag = `Trial${i}` // i18n-ok: a tag name
          part.params[key] = tag
          return tag
        })
        // i18n-ok: IEC program text
        const stProgram = tags.length === 0 ? undefined : ['PROGRAM Main', 'VAR_OUTPUT', ...tags.map((t) => `  ${t} : BOOL;`), 'END_VAR', ...tags.map((t) => `${t} := TRUE;`), 'END_PROGRAM'].join(String.fromCharCode(10))
        const item = createSdkPart(load.pkg, 'load', [start[0], lift + top - fp.y0 + DROP, start[1]], clear.turn)
        const project: ProjectJSON = { version: PROJECT_VERSION, name: 'trial', scene: { version: SCENE_VERSION, parts: [part, item] }, packages: [tried], ...(stProgram ? { stProgram } : {}) }
        let rest: CargoRow | null = null
        let last: CargoRow | null = null
        let lowest = Infinity
        let travelled = 0
        let touching: readonly string[] = []
        let facts: string[] = []
        let left: LeftBy | null = null
        try {
          const outcome = runProjectTest(
            Jolt,
            project,
            { duration: seconds, checks: [] },
            {
              onFrame: (frame, extras) => {
                const found = cargoRows(frame).find((r) => r.part === 'load')
                if (!found) return
                const row: CargoRow = { ...found, pos: [found.pos[0], r3(found.pos[1] - lift), found.pos[2]] }
                if (!rest && frame.simTime + 1e-9 >= SETTLE) rest = row
                if (last) travelled += Math.hypot(row.pos[0] - last.pos[0], row.pos[2] - last.pos[2])
                last = row
                lowest = Math.min(lowest, row.pos[1])
                if (frame.simTime + 1e-9 >= seconds - 2 / 60) touching = extras.contacts?.().get(row.id) ?? touching
                const gate = rest ? crossed(row.pos[0], row.pos[2]) : undefined
                if (gate) throw new LeftBy(gate, frame.simTime)
              },
            },
          )
          facts = outcome.facts.map((f) => formatFlowFact({ ...f, at: [f.at[0], r3(f.at[1] - lift), f.at[2]] }))
        } catch (e) {
          if (!(e instanceof LeftBy)) throw e
          left = e
        }
        return describe(rest, last, lowest, travelled, touching, facts, left)
      }
      /** what one run showed, in words */
      const describe = (rest: CargoRow | null, last: CargoRow | null, lowest: number, travelled: number, touching: readonly string[], facts: string[], left: LeftBy | null): { text: string; moved: boolean } => {
        if (!rest || !last) return { text: 'was gone before it came to rest', moved: true }
        const bottom = (y: number): number => y + fp.y0
        const gap = bottom(rest.pos[1]) - top
        const seat = Math.abs(gap) <= 0.003 ? `rested on the deck top (y = ${r3(top)})` : gap < 0 ? `sank ${mm(-gap)} mm into the deck top (y = ${r3(top)})` : `rested ${mm(gap)} mm above the deck top (y = ${r3(top)})`
        // travel from where it was set down
        const dx = last.pos[0] - start[0]
        const dz = last.pos[2] - start[1]
        const dist = Math.hypot(dx, dz)
        const moved = travelled > MOVED
        const toward = Math.abs(dx) >= Math.abs(dz) ? (dx > 0 ? '+X' : '-X') : dz > 0 ? '+Z' : '-Z'
        const winding = travelled > 1.2 * dist + MOVED ? ` along a path of ${r3(travelled)} m` : ''
        if (left) return { text: `${seat}, moved ${r3(dist)} m toward ${toward}${winding} and left by ${left.gate.label} after ${r3(left.t)} s`, moved: true }
        const travel = moved ? `moved ${r3(dist)} m toward ${toward}${winding} in ${seconds} s` : 'did not move'
        const under = conveyingAt(geo, defaults, last.pos[0], last.pos[2])
        const deck = under.find((d) => Math.abs(bottom(last!.pos[1]) - d.top) <= 0.05) ?? under[0]
        const through = deck !== undefined && bottom(lowest) < deck.top - 0.05
        const others = touching.filter((t) => !/^part \(/.test(t) || !under.some((d) => t === `part (${d.name})`))
        const at = `[${last.pos.join(', ')}]`
        const end = through
          ? `went ${mm(deck.top - bottom(lowest))} mm down through the deck "${deck.name}"`
          : deck
            ? `ended on the deck "${deck.name}" at ${at}${exits.length > 0 ? ', short of every outfeed' : ''}`
            : `ended off the decks at ${at}${touching.includes('floor') ? ', on the floor' : ''}${exits.length > 0 ? ', not by an outfeed' : ''}`
        const tilt = last.tiltDeg >= 5 ? `, tilted ${last.tiltDeg} deg` : ''
        const also = others.length > 0 && deck ? `, touching ${others.map(lane).join('; ')}` : ''
        return { text: `${seat}, ${travel}, ${end}${tilt}${also}${facts.length > 0 ? `. Flow facts: ${facts.join('; ')}` : ''}`, moved }
      }

      const head = `a ${load.name} set on the deck "${place.deck}"${place.where}`
      const plain = once([])
      say(`${head} with nothing wired ${plain.text}`)
      if (!plain.moved && signals.length > 0) {
        const moving = signals.map((key) => ({ key, run: once([key]) })).filter((x) => x.run.moved)
        for (const x of moving) say(`${head} with ${x.key} held TRUE ${x.run.text}`)
        if (moving.length === 0) say(`${head} did not move with any one of ${signals.join(', ')} held TRUE either: the part may need more than one signal, or a program`)
      }
    } catch (e) {
      say(`a ${load.name} could not be tried: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return notes
}
