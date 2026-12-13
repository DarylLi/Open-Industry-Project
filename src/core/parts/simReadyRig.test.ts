import { describe, expect, it } from 'vitest'
import { keepAuthored, simReadyBehavior, simReadyPart, type SimReadyPart } from './simReadyRig'
import { qApply, rigWorldPoses, type Quat } from '../rig/rigPose'
import { validatePartPackage } from './partValidate'
import { clearPackages, registerPackage } from './partRegistry'
import { bedOf, conveyorLocalEnds } from '../conveyor/conveyorBeds'
import type { PartInstance } from '../types'

// A glTF JSON built in the test: each mesh is a unit-free box given by its POSITION accessor's min and max, which is
// all the import reads of a mesh.
function model(nodes: Record<string, unknown>[], sceneOip: Record<string, unknown> | null, boxes: [number[], number[]][], roots?: number[]) {
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: roots ?? [0], ...(sceneOip ? { extras: { oip: sceneOip } } : {}) }],
    nodes,
    meshes: boxes.map((_, i) => ({ primitives: [{ attributes: { POSITION: i } }] })),
    accessors: boxes.map(([min, max]) => ({ type: 'VEC3', componentType: 5126, count: 8, min, max })),
  }
}

const h = Math.SQRT1_2
/** a quarter turn about +Y */
const QY90: Quat = [0, h, 0, h]

/**
 * A small machine. Root "Machine" draws the frame (mesh 0). "Origin" marks mid-deck on the deck top. "COL_Deck" is a
 * hidden deck exported as a box mesh, its travel along the node's -Z. "Pusher" slides along its own +Z, is turned a
 * quarter about Y, and carries a hidden collider. "PE_In" is a beam, "PortSide" a port.
 */
function machine(over: { deck?: Record<string, unknown>; pusher?: Record<string, unknown>; scene?: Record<string, unknown> } = {}) {
  const nodes: Record<string, unknown>[] = [
    { name: 'Machine', mesh: 0, translation: [10, 0, 5], children: [1, 2, 3, 5, 6] },
    { name: 'Origin', translation: [0, 0.8, 0] },
    { name: 'COL_Deck', mesh: 1, translation: [0, 0.79, 0], scale: [2, 1, 1], extras: { oip: { hidden: true, conveys: true, flow: [0, 0, -1], ...over.deck } } },
    {
      name: 'Pusher',
      mesh: 2,
      translation: [0.3, 0.9, 0.4],
      rotation: QY90,
      children: [4],
      extras: { oip: { joint: { name: 'push', type: 'prismatic', axis: [0, 0, 1], min: 0, max: 0.5 }, ...over.pusher } },
    },
    { name: 'COL_Pusher', mesh: 3, translation: [0, 0, 0.05], extras: { oip: { hidden: true } } },
    { name: 'PE_In', translation: [-0.4, 0.85, 0.3], extras: { oip: { beam: { range: 0.6 } } } },
    { name: 'PortSide', translation: [0, 0.8, -0.3], extras: { oip: { port: { out: [0, -1], flow: 'out', width: 0.4 } } } },
  ]
  return model(
    nodes,
    { v: 1, id: 'acme.pusher', name: 'Pusher conveyor', origin: 'Origin', conveyor: { bed: 'straight', surface: 'belt' }, ...over.scene },
    [
      [[-0.6, 0, -0.3], [0.6, 1.2, 0.3]],
      [[-0.25, -0.01, -0.2], [0.25, 0.01, 0.2]],
      [[-0.05, -0.05, -0.05], [0.05, 0.05, 0.05]],
      [[-0.02, -0.02, -0.04], [0.02, 0.02, 0.04]],
    ],
  )
}

function read(json: unknown): SimReadyPart {
  const r = simReadyPart(json)
  if (!r.ok) throw new Error(r.problems.join('\n'))
  return r.part
}

const near = (a: readonly number[], b: readonly number[]): void => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 7))

describe('simReadyPart', () => {
  it('leaves a model without the scene mark to the plain import', () => {
    const r = simReadyPart(model([{ name: 'a', mesh: 0 }], null, [[[0, 0, 0], [1, 1, 1]]]))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.problems[0]).toMatch(/not sim-ready/)
  })

  it('refuses a version it does not read', () => {
    const r = simReadyPart(machine({ scene: { v: 2 } }))
    expect(!r.ok && r.problems[0]).toMatch(/version 1/)
  })

  it('draws every carved piece where the model has it', () => {
    const part = read(machine())
    const poses = rigWorldPoses(part.geometry, {})
    // the part's frame is the model's, moved so the origin node is at 0: Machine (10, 0, 5) + Origin (0, 0.8, 0)
    const origin = [10, 0.8, 5]
    for (const name of ['body', 'Pusher_model']) {
      const p = poses.get(name)!
      near(p.pos, origin.map((v) => -v))
      near(p.quat, [0, 0, 0, 1])
    }
    expect(part.geometry.links.find((l) => l.name === 'Pusher_model')!.shape).toMatchObject({ keepNode: 'Pusher' })
  })

  it('takes the origin as a point in the model\'s axes as well as a node', () => {
    const byPoint = rigWorldPoses(read(machine({ scene: { origin: [10, 0.8, 5] } })).geometry, {})
    near(byPoint.get('body')!.pos, [-10, -0.8, -5])
    for (const bad of [[1, 2], [1, 'a', 3], 7]) {
      const r = simReadyPart(machine({ scene: { origin: bad } }))
      expect(!r.ok && r.problems.join('\n')).toMatch(/origin: a node's name, or a point/)
    }
  })

  it('makes a hidden box mesh a box link, centred and sized as drawn', () => {
    const part = read(machine())
    const poses = rigWorldPoses(part.geometry, {})
    const col = part.geometry.links.find((l) => l.name === 'COL_Pusher')!
    expect(col).toMatchObject({ hidden: true, parent: 'Pusher', shape: { kind: 'box', size: [0.04, 0.04, 0.08] } })
    // Pusher sits at (10.3, 0.9, 5.4) turned a quarter about Y, which carries its +Z to world +X
    near(poses.get('COL_Pusher')!.pos, [0.3 + 0.05, 0.1, 0.4])
    // a hidden node is left out of the piece that would draw it
    expect(part.geometry.links.find((l) => l.name === 'Pusher_model')!.shape).toMatchObject({ hideNodes: ['COL_Pusher'] })
    expect(part.geometry.links.find((l) => l.name === 'body')!.shape).toMatchObject({ hideNodes: ['COL_Deck'] })
  })

  it('turns a deck so its +X runs along the flow the node names', () => {
    const part = read(machine())
    const deck = part.geometry.links.find((l) => l.name === 'COL_Deck')!
    // the node is scaled 2 along X, so its box is 1.0 x 0.02 x 0.4; a quarter turn swaps X and Z
    expect(deck.shape).toEqual({ kind: 'box', size: [0.4, 0.02, 1] })
    expect(deck.conveys).toBe(true)
    const pose = rigWorldPoses(part.geometry, {}).get('COL_Deck')!
    near(qApply(pose.quat as Quat, [1, 0, 0]), [0, 0, -1])
    near(pose.pos, [0, -0.01, 0])
    expect(part.handles.decks).toEqual(['COL_Deck'])
  })

  it('moves a joint along the axis in the node frame', () => {
    const part = read(machine())
    expect(part.geometry.joints).toEqual([{ name: 'push', type: 'prismatic', axis: [0, 0, 1], min: 0, max: 0.5, link: 'Pusher' }])
    const at0 = rigWorldPoses(part.geometry, { push: 0 }).get('COL_Pusher')!.pos.slice()
    const at1 = rigWorldPoses(part.geometry, { push: 0.2 }).get('COL_Pusher')!.pos
    near([at1[0]! - at0[0]!, at1[1]! - at0[1]!, at1[2]! - at0[2]!], [0.2, 0, 0])
  })

  it('reads beams, ports, the bed and the bounds in the part frame', () => {
    const part = read(machine())
    expect(part.geometry.links.find((l) => l.name === 'PE_In')).toMatchObject({ shape: { kind: 'frame' }, offset: [-0.4, 0.05, 0.3], beam: { range: 0.6 } })
    expect(part.ports).toEqual([{ name: 'PortSide', out: [0, -1], flow: 'out', width: 0.4, at: [0, 0, -0.3] }])
    expect(part.bed).toEqual({ length: 1, width: 0.4 })
    // the pusher's own mesh reaches 0.45 past the origin in Z, past the frame's 0.3
    expect(part.geometry.bounds).toEqual({ length: 1.2, width: 0.75, top: 0.4, bottom: -0.8, centerZ: 0.075 })
    expect(part.handles).toMatchObject({ joints: ['push'], beams: ['PE_In'] })
  })

  it('names the frame apart from the link when a moving node also carries a link of its own', () => {
    const part = read(machine({ pusher: { zone: { size: [0.1, 0.1, 0.1] } } }))
    expect(part.geometry.joints[0]!.link).toBe('Pusher_frame')
    expect(part.geometry.links.find((l) => l.name === 'Pusher')).toMatchObject({ parent: 'Pusher_frame', offset: [0, 0, 0], zone: { size: [0.1, 0.1, 0.1] } })
  })

  it('names the node and the field of each thing it refuses', () => {
    const r = simReadyPart(machine({ deck: { flow: [1, 0, 1], colour: 1 }, pusher: { hidden: true } }))
    expect(r.ok).toBe(false)
    const problems = !r.ok ? r.problems.join('\n') : ''
    expect(problems).toMatch(/node "COL_Deck": extras.oip has an unknown field "colour"/)
    expect(problems).toMatch(/node "COL_Deck": extras.oip.flow/)
    expect(problems).toMatch(/node "Pusher": a node that moves cannot be hidden/)
  })

  it('puts spinNodes on the mesh shape that draws the node, the node itself when it names none', () => {
    const json = machine({ pusher: { spinNodes: [{ axis: [0, 0, -1], radius: 0.05, speed: 'pushSpeed' }] } })
    json.nodes.push({ name: 'Drum', translation: [0.5, 0.75, 0], extras: { oip: { spinNodes: [{ axis: [0, 0, -1], radius: 0.06 }, { nodes: ['Machine'], axis: [1, 0, 0], radius: 1 }] } } })
    ;(json.nodes[0] as { children: number[] }).children.push(json.nodes.length - 1)
    const part = read(json)
    const shape = (name: string): unknown => part.geometry.links.find((l) => l.name === name)!.shape
    expect(shape('Pusher_model')).toMatchObject({ spinNodes: [{ nodes: ['Pusher'], axis: [0, 0, -1], radius: 0.05, speed: 'pushSpeed' }] })
    expect(shape('body')).toMatchObject({ spinNodes: [{ nodes: ['Drum'], axis: [0, 0, -1], radius: 0.06 }, { nodes: ['Machine'], axis: [1, 0, 0], radius: 1 }] })
    // the drum is no link of its own: spinNodes is not a link field
    expect(part.geometry.links.some((l) => l.name === 'Drum')).toBe(false)
  })

  it('puts slideNodes on the mesh shape that draws the node, as it puts spinNodes', () => {
    const json = machine({})
    json.nodes.push({ name: 'Belt', translation: [0, 0.75, 0], extras: { oip: { slideNodes: [{ axis: [1, 0, 0], pitch: 0.0253 }] } } })
    ;(json.nodes[0] as { children: number[] }).children.push(json.nodes.length - 1)
    const part = read(json)
    expect(part.geometry.links.find((l) => l.name === 'body')!.shape).toMatchObject({ slideNodes: [{ nodes: ['Belt'], axis: [1, 0, 0], pitch: 0.0253 }] })
    expect(part.geometry.links.some((l) => l.name === 'Belt')).toBe(false)
  })

  it('refuses a spinNodes entry naming a node another link draws', () => {
    const r = simReadyPart(machine({ deck: { spinNodes: [{ nodes: ['Pusher'], axis: [0, 0, 1], radius: 0.1 }] } }))
    expect(!r.ok && r.problems.join('\n')).toMatch(/node "COL_Deck": extras.oip.spinNodes names "Pusher", which body does not draw/)
  })

  it('carries an array onto the link, a row of beams from one node', () => {
    const part = read(machine())
    const json = machine()
    ;(json.nodes[5] as { extras: { oip: Record<string, unknown> } }).extras.oip.array = { copies: 4, step: [0, 0.03, 0] }
    const rows = read(json).geometry.links.find((l) => l.name === 'PE_In')!
    expect(rows).toMatchObject({ beam: { range: 0.6 }, array: { copies: 4, step: [0, 0.03, 0] } })
    expect(part.geometry.links.find((l) => l.name === 'PE_In')!.array).toBeUndefined()
  })

  it('makes a package the validator accepts with spinNodes and an array', () => {
    const json = machine({ deck: { spinNodes: [{ nodes: ['Machine'], axis: [0, 0, -1], radius: 0.05, speed: 'speed' }] } })
    ;(json.nodes[5] as { extras: { oip: Record<string, unknown> } }).extras.oip.array = { copies: 4, step: [0, 0.03, 0] }
    const part = read(json)
    const problems = validatePartPackage({
      format: 7,
      id: 'acme.pusher',
      name: 'Pusher conveyor',
      params: { speed: { type: 'number', default: 0.4 } },
      behavior: 'definePart({ params: { speed: { type: "number", default: 0.4 } }, step(ctx) {} })',
      geometry: part.geometry,
      ports: part.ports,
      assets: [{ id: 'model', mime: 'model/gltf-binary', data: 'Z2xURg==' }],
    })
    expect(problems).toEqual([])
  })

  it('refuses two nodes that would make links of one name', () => {
    const r = simReadyPart(machine({ deck: { link: 'PE_In' } }))
    expect(!r.ok && r.problems.join('\n')).toMatch(/link name "PE_In" is taken/)
  })

  it('says it does not read the glTF physics extensions', () => {
    const json = { ...machine(), extensionsUsed: ['KHR_physics_rigid_bodies'] }
    expect(read(json).notes.join('\n')).toMatch(/not read/)
  })

  it('says when the origin is not mid-deck on the deck top', () => {
    const json = machine()
    ;(json.nodes[1] as { translation: number[] }).translation = [0.1, 0.8, 0]
    expect(read(json).notes.join('\n')).toMatch(/mid-deck/)
  })

  it('makes a package the validator accepts, its bed params in the behavior', () => {
    const part = read(machine())
    const behavior = simReadyBehavior(part, 'Pusher conveyor')
    expect(behavior).toMatch(/length: \{ type: 'number', default: 1, min: 1, max: 1/)
    expect(behavior).toMatch(/decks, in the order ctx.setSurfaceVelocity takes them: COL_Deck/)
    const problems = validatePartPackage({
      format: 7,
      id: 'acme.pusher',
      name: 'Pusher conveyor',
      // what the bake reads from the behavior's definePart
      params: {
        length: { type: 'number', default: 1, min: 1, max: 1, hidden: true, handle: { kind: 'face', axis: 'x' } },
        width: { type: 'number', default: 0.4, min: 0.4, max: 0.4, hidden: true, handle: { kind: 'face', axis: 'z' } },
      },
      behavior,
      geometry: part.geometry,
      conveyor: { bed: 'straight', surface: 'belt' },
      ports: part.ports,
      assets: [{ id: 'model', mime: 'model/gltf-binary', data: 'Z2xURg==' }],
    })
    expect(problems).toEqual([])
  })
})

/**
 * A pallet turntable: "Table" draws the frame, "Origin" is on the axis at the deck top, "Deck" turns about Y and
 * carries the hidden lane, a 1.2 x 0.02 x 0.8 m roller deck. A pinion turns on the table, geared to the deck.
 */
function turntable(over: { scene?: Record<string, unknown>; deck?: Record<string, unknown> } = {}) {
  return model(
    [
      { name: 'Table', mesh: 0, children: [1, 2, 4, 5] },
      { name: 'Origin', translation: [0, 0.5, 0] },
      { name: 'Deck', translation: [0, 0.48, 0], children: [3], extras: { oip: { joint: { name: 'turn', type: 'revolute', axis: [0, 1, 0], min: -3.2, max: 3.2 }, ...over.deck } } },
      { name: 'COL_Lane', mesh: 1, translation: [0, 0.01, 0], extras: { oip: { hidden: true, conveys: true } } },
      { name: 'Pinion', mesh: 2, translation: [0.7, 0.3, 0], extras: { oip: { joint: { name: 'pinion', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 } } } },
      { name: 'PortW', translation: [-0.6, 0.5, 0], extras: { oip: { port: { out: [-1, 0], width: 0.8 } } } },
    ],
    { v: 1, id: 'acme.turntable', name: 'Pallet turntable', origin: 'Origin', conveyor: { bed: 'turntable', surface: 'roller', speedParam: 'speed' }, ...over.scene },
    [
      [[-0.65, 0, -0.65], [0.65, 0.5, 0.65]],
      [[-0.6, -0.01, -0.4], [0.6, 0.01, 0.4]],
      [[-0.05, -0.05, -0.05], [0.05, 0.05, 0.05]],
    ],
  )
}

describe('simReadyPart: a turntable bed', () => {
  it('makes the turning node the round deck the bed is read from, its rim where the lane ends', () => {
    const part = read(turntable())
    const deck = part.geometry.links.find((l) => l.name === 'Deck')!
    expect(deck).toMatchObject({ shape: { kind: 'cylinder', radius: 0.6, height: 0.02 }, hidden: true, collision: 'none' })
    // the bed reads the first revolute joint as its deck's, though the model lists the pinion's too
    expect(part.geometry.joints[0]).toMatchObject({ name: 'turn', link: 'Deck' })
    expect(part.turntable).toEqual({ deck: 'Deck', joint: 'turn', radius: 0.6 })
    // the lane turns with the deck
    expect(part.geometry.links.find((l) => l.name === 'COL_Lane')).toMatchObject({ parent: 'Deck', conveys: true })
    expect(part.notes).toEqual([])
  })

  it('makes a package the validator accepts, which snaps as a turntable: its ends on the rim at plus and minus X', () => {
    const part = read(turntable())
    const params = { speed: { type: 'number' as const, default: 0, min: -3, max: 3 } }
    const pkg = {
      format: 7 as const,
      id: 'acme.turntable',
      name: 'Pallet turntable',
      params,
      behavior: simReadyBehavior(part, 'Pallet turntable'),
      geometry: part.geometry,
      conveyor: part.header.conveyor,
      ports: part.ports,
      assets: [{ id: 'model', mime: 'model/gltf-binary', data: 'Z2xURg==' }],
    }
    expect(validatePartPackage(pkg)).toEqual([])
    registerPackage(pkg as never)
    try {
      const placed = { id: 't', type: 'part', packageId: 'acme.turntable', position: [0, 0, 0], rotationY: 0, params: {} } as unknown as PartInstance
      expect(bedOf(placed)?.kind).toBe('turntable')
      expect(conveyorLocalEnds(placed).map((e) => [e.end, e.x, e.z])).toEqual([['front', 0.6, 0], ['back', -0.6, 0]])
    } finally {
      clearPackages()
    }
  })

  it('says when the origin is off the axis or the deck top, and refuses a turntable with no turning deck', () => {
    expect(read(turntable({ scene: { origin: [0.1, 0.5, 0] } })).notes.join('\n')).toMatch(/turns about x -0.1, z 0 with its top at y 0: a turntable's origin is on its axis at the deck top/)
    const flat = turntable()
    ;(flat.nodes[2] as { extras: { oip: Record<string, unknown> } }).extras.oip.joint = { name: 'turn', type: 'revolute', axis: [1, 0, 0], min: -1, max: 1 }
    const r = simReadyPart(flat)
    expect(!r.ok && r.problems.join('\n')).toMatch(/a turntable bed needs a conveys deck under a node whose joint turns about Y/)
    // a straight bed on a turning deck says what the bed is
    const straight = simReadyPart(turntable({ scene: { conveyor: { bed: 'straight', surface: 'roller' } } }))
    expect(!straight.ok && straight.problems.join('\n')).toMatch(/is a turntable bed: "bed": "turntable"/)
  })
})

describe('simReadyPart: zones and materials', () => {
  it('reads a zone from an empty node and the package materials from the scene, for dress, join and mark', () => {
    const json = machine({ scene: { materials: [{ id: 'film', color: [0.8, 0.85, 0.9], roughness: 0.2 }] } })
    json.nodes.push({ name: 'station', translation: [0, 1.2, 0], extras: { oip: { zone: { size: [1, 0.8, 1.9] } } } })
    ;(json.nodes[0] as { children: number[] }).children.push(json.nodes.length - 1)
    const part = read(json)
    expect(part.geometry.links.find((l) => l.name === 'station')).toMatchObject({ shape: { kind: 'frame' }, offset: [0, 0.4, 0], zone: { size: [1, 0.8, 1.9] } })
    expect(part.handles.zones).toEqual(['station'])
    expect(part.header.materials).toEqual([{ id: 'film', color: [0.8, 0.85, 0.9], roughness: 0.2 }])
  })

  it('refuses a material that names an image, or one without an id', () => {
    const r = simReadyPart(machine({ scene: { materials: [{ id: 'film', albedo: 'tex' }] } }))
    expect(!r.ok && r.problems.join('\n')).toMatch(/materials "film": albedo names an image/)
    const r2 = simReadyPart(machine({ scene: { materials: [{ color: [1, 1, 1] }] } }))
    expect(!r2.ok && r2.problems.join('\n')).toMatch(/materials: a list of the manifest's materials, each with an id/)
  })

  it('keeps a material the author added through a re-export, and takes the model\'s own from the new model', () => {
    const was = read(machine({ scene: { materials: [{ id: 'film', color: [1, 1, 1] }] } }))
    const next = read(machine({ scene: { materials: [{ id: 'film', color: [0.5, 0.5, 0.5] }] } }))
    const k = keepAuthored(
      { geometry: was.geometry, ports: was.ports, materials: [{ id: 'film', color: [1, 1, 1] }, { id: 'tape', color: [0.6, 0.4, 0.2] }] },
      { ...was, materials: was.header.materials },
      { geometry: next.geometry, ports: next.ports, materials: next.header.materials },
    )
    if (!k.ok) throw new Error(k.problems.join('\n'))
    expect(k.materials).toEqual([{ id: 'film', color: [0.5, 0.5, 0.5] }, { id: 'tape', color: [0.6, 0.4, 0.2] }])
    expect(k.kept.materials).toEqual(['tape'])
  })
})

describe('keepAuthored', () => {
  // the part as its folder holds it: the import's rig, then a zone link, a joint on it and a port the author added,
  // and a change to the model's beam
  function authored(): { geometry: SimReadyPart['geometry']; ports: SimReadyPart['ports'] } {
    const p = read(machine())
    const links = p.geometry.links.map((l) => (l.name === 'PE_In' ? { ...l, beam: { range: 0.9 } } : l))
    return {
      geometry: {
        ...p.geometry,
        links: [...links, { name: 'WrapZone', shape: { kind: 'frame' }, offset: [0, 1.1, 0], zone: { size: [1.5, 2.2, 1.1] } }],
        joints: [...p.geometry.joints, { name: 'lift', link: 'WrapZone', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 1 }],
      },
      ports: [...p.ports, { name: 'extra', x: 0, y: 0, z: 0, out: [1, 0], flow: 'in', width: 0.4 }],
    } as never
  }

  it('keeps what the author added to the part and takes the rest from the re-exported model', () => {
    const next = read(machine({ pusher: { joint: { name: 'push', type: 'prismatic', axis: [0, 0, 1], min: 0, max: 0.6 } } }))
    const k = keepAuthored(authored(), read(machine()), next)
    if (!k.ok) throw new Error(k.problems.join('\n'))
    expect(k.kept).toEqual({ links: ['WrapZone'], joints: ['lift'], ports: ['extra'], materials: [] })
    expect(k.geometry.links.map((l) => l.name)).toEqual([...next.geometry.links.map((l) => l.name), 'WrapZone'])
    expect(k.geometry.joints.find((j) => j.name === 'push')?.max).toBe(0.6)
    expect(k.geometry.links.find((l) => l.name === 'PE_In')?.beam).toEqual(next.geometry.links.find((l) => l.name === 'PE_In')?.beam)
    expect(k.notes).toEqual(["link PE_In: your change to it was replaced by the model's link; make the change in the model"])
    expect(k.ports.map((p) => p.name)).toEqual([...next.ports.map((p) => p.name), 'extra'])
  })

  it('refuses a name of the author that the new model now makes too, and notes a kept link whose parent is gone', () => {
    const before = read(machine())
    const next = read(machine())
    const clash = { ...next.geometry, links: [...next.geometry.links, { name: 'WrapZone', shape: { kind: 'frame' }, offset: [0, 0, 0] }] } as never
    const k = keepAuthored(authored(), before, { geometry: clash, ports: next.ports })
    expect(k.ok).toBe(false)
    expect(!k.ok && k.problems).toEqual(['link WrapZone is yours, and the new model now makes a link of that name too: rename one'])

    const mine = authored()
    const orphan = { ...mine, geometry: { ...mine.geometry, links: [...mine.geometry.links, { name: 'Probe', parent: 'Gone', shape: { kind: 'frame' }, offset: [0, 0, 0] }] } } as never
    const k2 = keepAuthored(orphan, before, next)
    expect(k2.ok && k2.notes).toContain('link Probe: its parent Gone is no longer in the model')
  })
})