// The agent tools for part definitions, the program by POU, seeing the scene, and the agent's own history
// (partTools.ts, programTools.ts, viewTools.ts). tools.test.ts covers the original list and the shared rules.
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentImageResult, callAgentTool, type AgentController, type AgentToolContext } from './tools'
import { EditorStore } from '../store/store'
import { getPackage, onPackagesChanged, registerPackage, registryRevision, unregisterPackage } from '../../core/parts/partRegistry'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { CARGO_KIND_BOX } from '../../core/frame'
import type { BoxFrame } from '../../core/frame'
import type { SdkPart } from '../../core/types'
import { parseGlb } from '../../core/glbBox'

const LIFT_BEHAVIOR = "definePart({\n  params: { height: { type: 'number', default: 0.5, min: 0, max: 2 } },\n  step(ctx) {},\n})\n"

const LIFT: PartPackage = {
  format: PACKAGE_FORMAT,
  id: 'agent.lift',
  name: 'Agent Lift',
  category: 'Equipment',
  params: { height: { type: 'number', default: 0.5, min: 0, max: 2 } },
  behavior: LIFT_BEHAVIOR,
  geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [1, 0.4, 1] }, offset: [0, 0.2, 0] }], joints: [] },
}

function ctx(controller: AgentController | null = null): AgentToolContext {
  const store = new EditorStore()
  store.setBundledPackages([LIFT])
  return { store, controller }
}

async function ok(c: AgentToolContext, name: string, args: unknown = {}): Promise<unknown> {
  const r = await callAgentTool(c, name, args)
  if (!r.ok) throw new Error(`${name} refused: ${r.error}`)
  return r.value
}

async function refused(c: AgentToolContext, name: string, args: unknown = {}): Promise<string> {
  const r = await callAgentTool(c, name, args)
  if (r.ok) throw new Error(`${name} was expected to refuse`)
  return r.error
}

const created: string[] = []
beforeEach(() => registerPackage(LIFT))
afterEach(() => {
  unregisterPackage(LIFT.id)
  for (const id of created.splice(0)) unregisterPackage(id)
})

describe('agent tools: the Part SDK', () => {
  it('lists the guide, reads a section and finds a declaration', async () => {
    const c = ctx()
    const toc = (await ok(c, 'get_part_sdk')) as { sections: string[] }
    expect(toc.sections).toContain('Params')
    const params = (await ok(c, 'get_part_sdk', { section: 'params' })) as string
    expect(params.startsWith('## Params')).toBe(true)
    expect(params).not.toMatch(/\n## Behavior/)
    expect(await ok(c, 'get_part_sdk', { symbol: 'definePart' })).toMatch(/definePart/)
    expect(await refused(c, 'get_part_sdk', { section: 'no such heading at all' })).toMatch(/no section matching/)
  })

  it('a declaration too long to send answers with its members, and one member reads whole', async () => {
    const c = ctx()
    const list = (await ok(c, 'get_part_sdk', { symbol: 'PartContext' })) as string
    expect(list).toMatch(/so this is its member list/)
    expect(list).toMatch(/\n {2}sense: /)
    expect(list).toMatch(/\n {2}conveyorRunning/)
    expect(list.length).toBeLessThan(12000)
    const sense = (await ok(c, 'get_part_sdk', { symbol: 'PartContext.sense' })) as string
    expect(sense).toMatch(/An unknown beam reads as clear/)
    expect(sense).toMatch(/sense\(beam: string, index\?: number\): \{[\s\S]*hit: boolean[\s\S]*\};$/)
    expect(sense).not.toMatch(/weight\(link/)
    expect(await ok(c, 'get_part_sdk', { symbol: 'zoneAge' })).toMatch(/PartContext\.zoneAge\n[\s\S]*zoneAge\(zone: string/)
    expect(await refused(c, 'get_part_sdk', { symbol: 'PartContext.nope' })).toMatch(/PartContext has no member 'nope' \(it has: dt, simTime, /)
    expect(await refused(c, 'get_part_sdk', { symbol: 'NoSuchThing' })).toMatch(/no declaration or member/)
    const toc = (await ok(c, 'get_part_sdk')) as { large: Record<string, number> }
    expect(toc.large['Geometry, tier by tier']).toBeGreaterThan(15000)
  })
})

describe('agent tools: part definitions', () => {
  it('get_part_source reads a definition as its folder holds it, with its footprint and where it is used', async () => {
    const c = ctx()
    const src = (await ok(c, 'get_part_source', { id: 'agent.lift' })) as Record<string, unknown>
    expect(src).toMatchObject({ id: 'agent.lift', behavior: LIFT_BEHAVIOR, placed: [] })
    expect(src.kind).toMatch(/^built-in/)
    expect(src.manifest).toMatchObject({ id: 'agent.lift', geometry: { kind: 'rig' } })
    expect(src.footprint).toMatchObject({ length: 1, width: 1, top: 0.4 })
  })

  it('get_part_source reads one piece, and outlines a definition too large to send whole', async () => {
    const c = ctx()
    expect(await ok(c, 'get_part_source', { id: 'agent.lift', part: 'behavior' })).toBe(LIFT_BEHAVIOR)
    expect(await ok(c, 'get_part_source', { id: 'agent.lift', part: 'behavior', lines: [2, 3] })).toBe(LIFT_BEHAVIOR.split('\n').slice(1, 3).join('\n'))
    expect(await ok(c, 'get_part_source', { id: 'agent.lift', part: 'manifest' })).toMatchObject({ id: 'agent.lift', geometry: { kind: 'rig' } })
    expect(await ok(c, 'get_part_source', { id: 'agent.lift', part: 'outline' })).toMatchObject({
      manifest: { name: 'Agent Lift', geometry: { kind: 'rig', links: ['body (box)'], joints: [] } },
      behavior: { lines: 5, characters: LIFT_BEHAVIOR.length },
    })
    expect(await refused(c, 'get_part_source', { id: 'agent.lift', lines: [1, 2] })).toMatch(/goes with part: 'behavior'/)
    // a script past the limit: the default answer is the outline, and 'all' still sends it whole
    const long = LIFT_BEHAVIOR + `// ${'x'.repeat(30000)}\n`
    await ok(c, 'edit_part_definition', { id: 'agent.lift', behavior: long })
    const big = (await ok(c, 'get_part_source', { id: 'agent.lift' })) as { outline?: string; behavior: unknown }
    expect(big.outline).toMatch(/part: 'behavior' reads the script/)
    expect(big.behavior).toEqual({ lines: 6, characters: long.length })
    expect(((await ok(c, 'get_part_source', { id: 'agent.lift', part: 'all' })) as { behavior: string }).behavior).toBe(long)
  })

  it('edit_part_definition changes a script by the text that differs and a rig by the link that differs', async () => {
    const c = ctx()
    const r = (await ok(c, 'edit_part_definition', {
      id: 'agent.lift',
      behaviorEdits: [
        { old: 'max: 2 }', new: 'max: 3 }' },
        { old: 'step(ctx) {}', new: 'step(ctx) { ctx.clamp(0, 0, 1) }' },
      ],
      links: [
        { name: 'body', offset: [0, 0.5, 0] },
        { name: 'post', shape: { kind: 'box', size: [0.1, 1, 0.1] }, offset: [0, 0.5, 0] },
      ],
    })) as { params: string[] }
    expect(r.params).toEqual(['height'])
    expect(getPackage('agent.lift')?.params.height).toMatchObject({ max: 3 })
    const now = getPackage('agent.lift')!
    expect(now.behavior).toBe(LIFT_BEHAVIOR.replace('max: 2 }', 'max: 3 }').replace('step(ctx) {}', 'step(ctx) { ctx.clamp(0, 0, 1) }'))
    expect(now.geometry).toMatchObject({ links: [{ name: 'body', shape: { kind: 'box', size: [1, 0.4, 1] }, offset: [0, 0.5, 0] }, { name: 'post' }] })
    expect(c.store.getEditHistory().events).toHaveLength(1)
    expect(await refused(c, 'edit_part_definition', { id: 'agent.lift', behaviorEdits: [{ old: 'no such text', new: '' }] })).toMatch(/behaviorEdits\[0\].old is not in the script/)
    expect(await refused(c, 'edit_part_definition', { id: 'agent.lift', behaviorEdits: [{ old: 'e', new: '' }] })).toMatch(/occurs \d+ times/)
    expect(await refused(c, 'edit_part_definition', { id: 'agent.lift', links: [{ name: 'bdy', offset: [0, 0, 0] }] })).toMatch(/the rig has no link 'bdy' \(it has: body, post\)/)
    expect(await refused(c, 'edit_part_definition', { id: 'agent.lift', behavior: 'x', behaviorEdits: [{ old: 'a', new: 'b' }] })).toMatch(/not both/)
    // check_part takes the same pieces and keeps nothing
    const draft = (await ok(c, 'check_part', { id: 'agent.lift', links: [{ name: 'post', shape: null }] })) as { ok: boolean }
    expect(draft.ok).toBe(false)
    expect(getPackage('agent.lift')).toBe(now)
  })

  it('check_part says what the check-part CLI would of a draft that bakes, and leaves the registry alone', async () => {
    const c = ctx()
    const heard = vi.fn()
    const off = onPackagesChanged(heard)
    const rev = registryRevision()
    const turned = (await ok(c, 'check_part', { id: 'agent.lift', links: [{ name: 'body', rotation: [0, 90, 0] }] })) as { ok: boolean; warnings?: string[] }
    expect(turned.ok).toBe(true)
    expect(turned.warnings).toEqual([expect.stringContaining('link "body": rotation [0, 90, 0] turns more than a full turn; rotation is in radians')])
    // a draft with no id is in no registry, and is still measured
    const geometry = { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [2, 1, 1] }, offset: [0, 0.5, 0] }], joints: [] }
    const fresh = (await ok(c, 'check_part', { manifest: { geometry }, behavior: 'definePart({ step(ctx) {} })' })) as Record<string, unknown>
    expect(fresh).toMatchObject({ ok: true, footprint: { length: 2, width: 1, bottom: 0, top: 1 }, measured: { model: { x: [-1, 1], y: [0, 1], z: [-0.5, 0.5] } } })
    expect(fresh.warnings).toBeUndefined()
    // a hidden link hides the links under it too, so none of them is model; they are still colliders
    const under = { kind: 'rig', links: [...geometry.links, { name: 'aux', shape: { kind: 'frame' }, offset: [1, 0, 0], hidden: true }, { name: 'stop', parent: 'aux', shape: { kind: 'box', size: [0.2, 1, 1] }, offset: [0, 0.5, 0] }], joints: [] }
    const hid = (await ok(c, 'check_part', { manifest: { geometry: under }, behavior: 'definePart({ step(ctx) {} })' })) as Record<string, unknown>
    expect(hid).toMatchObject({ ok: true, measured: { model: { x: [-1, 1] }, colliders: { x: [-1, 1.1] } } })
    off()
    expect(heard).not.toHaveBeenCalled()
    expect(registryRevision()).toBe(rev)
  })

  it('check_part judges the lanes for the load it is given', async () => {
    const c = ctx()
    // a deck 0.6 m wide with a guide 0.1 m into its lane: 0.5 m left
    const deck = { name: 'deck', shape: { kind: 'box', size: [2, 0.1, 0.6] }, offset: [0, 0.35, 0], conveys: true }
    const guide = { name: 'guide', shape: { kind: 'box', size: [0.4, 0.2, 0.2] }, offset: [0, 0.5, 0.3] }
    const draft = { manifest: { geometry: { kind: 'rig', links: [deck, guide], joints: [] } }, behavior: 'definePart({ step(ctx) {} })' }
    const lane = (r: Record<string, unknown>): string[] => ((r.warnings as string[] | undefined) ?? []).filter((w) => w.includes('"guide"'))
    expect(lane((await ok(c, 'check_part', draft)) as Record<string, unknown>)).toEqual([])
    expect(lane((await ok(c, 'check_part', { ...draft, load: [0.4, 0.45, 0.3] })) as Record<string, unknown>)).toEqual([])
    expect(lane((await ok(c, 'check_part', { ...draft, load: [0.4, 0.55, 0.3] })) as Record<string, unknown>)).toEqual([expect.stringContaining('leaves 0.5 m of it: the 0.55 m wide, 0.3 m high load does not fit')])
    expect(await refused(c, 'check_part', { ...draft, load: [0.4, 0, 0.3] })).toMatch(/'load' must be/)
  })

  it('check_part reports a misspelt manifest field and a script error, and keeps nothing', async () => {
    const c = ctx()
    const typo = (await ok(c, 'check_part', { id: 'agent.lift', manifest: { categry: 'Equipment' } })) as { ok: boolean; schema?: { path: string; message: string }[] }
    expect(typo.ok).toBe(false)
    expect(typo.schema?.[0]).toMatchObject({ path: 'manifest.categry', message: expect.stringMatching(/did you mean "category"/) })
    const broken = (await ok(c, 'check_part', { id: 'agent.lift', behavior: 'definePart({ step(ctx) { Math.random() } })' })) as { ok: boolean; diagnostics?: { kind: string }[] }
    expect(broken.ok).toBe(false)
    expect(broken.diagnostics?.[0]?.kind).toBe('determinism')
    const fine = (await ok(c, 'check_part', { id: 'agent.lift' })) as { ok: boolean; params: Record<string, unknown> }
    expect(fine.ok).toBe(true)
    expect(fine.params).toEqual(['height'])
    expect(c.store.getEditHistory().events).toHaveLength(0)
  })

  it('create_part adds a checked definition to the library, then add_part places it', async () => {
    const c = ctx()
    const r = (await ok(c, 'create_part', { name: 'Lift Table', behavior: LIFT_BEHAVIOR })) as { id: string; footprint: Record<string, number> }
    created.push(r.id)
    expect(r.id).toBe('user.lift-table')
    expect(r.footprint).toMatchObject({ length: 0.6, top: 0.6 })
    expect(c.store.getState().userPackages.map((p) => p.id)).toContain('user.lift-table')
    await ok(c, 'add_part', { package: 'user.lift-table', position: [0, 0, 0] })
    expect(await refused(c, 'create_part', { name: 'Again', id: 'user.lift-table' })).toMatch(/already exists/)
    expect(await refused(c, 'create_part', { name: 'Bad', behavior: 'definePart({ step() { Date.now() } })' })).toMatch(/was not kept:\n- determinism/)
    expect(await refused(c, 'create_part', { name: 'Owned', manifest: { assets: [] } })).toMatch(/'assets' is the app's to write/)
  })

  it("edit_part_definition is one undo step, and a built-in becomes this project's own version", async () => {
    const c = ctx()
    const behavior = LIFT_BEHAVIOR.replace("height: { type: 'number', default: 0.5, min: 0, max: 2 }", "height: { type: 'number', default: 0.5, min: 0, max: 2 }, speed: { type: 'number', default: 1 }")
    const r = (await ok(c, 'edit_part_definition', { id: 'agent.lift', behavior, manifest: { name: 'Lift 2' } })) as { params: Record<string, unknown>; note?: string }
    expect(r.params).toEqual(['height', 'speed'])
    expect(r.note).toMatch(/its own version/)
    expect(getPackage('agent.lift')?.name).toBe('Lift 2')
    expect(c.store.getState().userPackages.some((p) => p.id === 'agent.lift')).toBe(true)
    expect(c.store.getEditHistory().events.at(-1)?.label).toBe('Agent: edit part Lift 2')
    c.store.undo()
    expect(getPackage('agent.lift')?.behavior).toBe(LIFT_BEHAVIOR)
    expect(await refused(c, 'edit_part_definition', { id: 'agent.lift', behavior: 'definePart(' })).toMatch(/was not kept/)
    expect(await refused(c, 'edit_part_definition', { id: 'agent.lift' })).toMatch(/give a change/)
  })

  it('import_model fits a part that is just the model, and measures any other against its footprint', async () => {
    // a tracked part asset: 0.5 x 0.136 x 0.5 m, its underside at y -0.105 in its own frame
    const bytes = new Uint8Array(readFileSync(new URL('../../../public/part-assets/929d5eae36c065f460ac5bb80c287977bcf7c7d5596680a56ab2946d483cdb32.glb', import.meta.url)))
    const shell = { readModel: async () => ({ name: 'm.glb', bytes }) }
    const c = { ...ctx(), shell }
    // the default new part: one 0.6 m box node at y 0.3. The model replaces it whole, so the part is fitted to it:
    // it stands on the floor, with bounds and a collider of its size
    const single = (await ok(c, 'create_part', { name: 'Single' })) as { id: string }
    created.push(single.id)
    const r0 = (await ok(c, 'import_model', { id: single.id, link: 'body', path: 'C:/m.glb' })) as { fitted?: boolean; model: { min: number[] }; boundsHint?: string }
    expect(r0.fitted).toBe(true)
    expect(r0.model.min[1]).toBeCloseTo(0, 3)
    expect(r0.boundsHint).toBeUndefined()
    const geometry = getPackage(single.id)!.geometry as { links: { name: string; hidden?: boolean }[]; bounds?: { top: number } }
    expect(geometry.links.map((l) => l.name)).toEqual(['body', 'collider'])
    expect(geometry.bounds?.top).toBeCloseTo(0.136, 2)
    // a part with more than the model is the author's arrangement: left as it is, and measured against its footprint
    const loose = (await ok(c, 'create_part', {
      name: 'Loose',
      manifest: {
        geometry: {
          kind: 'rig',
          links: [
            { name: 'body', shape: { kind: 'box', size: [0.6, 0.6, 0.6] }, offset: [0, 0.3, 0] },
            { name: 'lamp', parent: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.35, 0] },
          ],
          joints: [],
          // declared smaller than the model, which then sticks out of it
          bounds: { length: 0.2, width: 0.2, top: 0.2 },
        },
      },
    })) as { id: string }
    created.push(loose.id)
    const r1 = (await ok(c, 'import_model', { id: loose.id, link: 'body', path: 'C:/m.glb' })) as { fitted?: boolean; model: { min: number[]; max: number[] }; boundsHint?: string }
    expect(r1.fitted).toBeUndefined()
    expect(r1.model.min[1]).toBeCloseTo(0.195, 2)
    expect(r1.boundsHint).toMatch(/underside is at y 0\.195/)
    // a part whose link and bounds already fit the model gets no hint
    const fitted = (await ok(c, 'create_part', {
      name: 'Fitted',
      manifest: { geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.5, 0.14, 0.5] }, offset: [0, 0.105, 0] }], joints: [], bounds: { length: 0.5, width: 0.5, top: 0.14 } } },
    })) as { id: string }
    created.push(fitted.id)
    const r2 = (await ok(c, 'import_model', { id: fitted.id, link: 'body', path: 'C:/m.glb' })) as { boundsHint?: string }
    expect(r2.boundsHint).toBeUndefined()
  })

  it('import_model needs the desktop shell, and names the links a part has', async () => {
    const c = ctx()
    expect(await refused(c, 'import_model', { id: 'agent.lift', link: 'body', path: 'C:/m.glb' })).toMatch(/needs the desktop app/)
    const shell = { readModel: async () => ({ error: 'unused' }) }
    expect(await refused({ ...c, shell }, 'import_model', { id: 'agent.lift', link: 'deck', path: 'C:/m.glb' })).toMatch(/no link 'deck' \(it has: body\)/)
    expect(await refused({ ...c, shell }, 'import_model', { id: 'agent.lift', link: 'body', path: 'C:/m.glb' })).toBe('unused')
  })

  it('import_model makes a sim-ready .glb a new part when no part is named', async () => {
    // the tracked asset, its JSON chunk rewritten: the scene says it is sim-ready, its first node is a beam
    const source = new Uint8Array(readFileSync(new URL('../../../public/part-assets/929d5eae36c065f460ac5bb80c287977bcf7c7d5596680a56ab2946d483cdb32.glb', import.meta.url)))
    const json = parseGlb(source).json
    json.scenes[json.scene ?? 0].extras = { oip: { v: 1, name: 'Ready crate', description: 'A crate that says what it is.' } }
    json.nodes[json.scenes[json.scene ?? 0].nodes[0]].extras = { oip: { link: 'eye', beam: { range: 0.5 } } }
    const bytes = withGlbJson(source, json)
    const c = { ...ctx(), shell: { readModel: async () => ({ name: 'crate.glb', bytes }) } }
    const r = (await ok(c, 'import_model', { path: 'C:/crate.glb' })) as { id: string; name: string; handles: { beams: string[] } }
    created.push(r.id)
    expect(r.name).toBe('Ready crate')
    expect(r.handles.beams).toEqual(['eye'])
    const pkg = getPackage(r.id)!
    expect(pkg.description).toBe('A crate that says what it is.')
    expect((pkg.geometry as { links: { name: string }[] }).links.map((l) => l.name)).toEqual(['body', 'eye'])
    // a plain model with no part named is refused, and one of the two names alone too
    const plain = { ...ctx(), shell: { readModel: async () => ({ name: 'm.glb', bytes: source }) } }
    expect(await refused(plain, 'import_model', { path: 'C:/m.glb' })).toMatch(/not sim-ready/)
    expect(await refused(plain, 'import_model', { id: 'agent.lift', path: 'C:/m.glb' })).toMatch(/give both id and link/)
  })

  it('import_model refuses a .glb that is not a model, and changes nothing', async () => {
    const shell = { readModel: async () => ({ name: 'm.glb', bytes: new TextEncoder().encode('a text file renamed to .glb') }) }
    const c = { ...ctx(), shell }
    const before = getPackage('agent.lift')
    const steps = c.store.getEditHistory().events.length
    expect(await refused(c, 'import_model', { id: 'agent.lift', link: 'body', path: 'C:/m.glb' })).toMatch(/m\.glb is not a model this importer can read/)
    expect(getPackage('agent.lift')).toBe(before)
    expect(c.store.getEditHistory().events.length).toBe(steps)
  })
})

describe('agent tools: the program by POU', () => {
  const PROGRAM = 'FUNCTION_BLOCK Lane\nVAR_INPUT\n  Go : BOOL;\nEND_VAR\nEND_FUNCTION_BLOCK\n\nPROGRAM Main\nVAR\n  Run : BOOL;\nEND_VAR\nRun := TRUE;\nEND_PROGRAM\n'

  it('lists, reads, replaces, adds and deletes one POU, each as one undo step', async () => {
    const c = ctx()
    await ok(c, 'set_program', { source: PROGRAM })
    expect(await ok(c, 'list_pous')).toEqual([
      { name: 'Lane', language: 'st', lines: 5 },
      { name: 'Main', language: 'st', lines: 6 },
    ])
    expect(await ok(c, 'get_pou', { name: 'main' })).toMatch(/^PROGRAM Main/)
    const edited = (await ok(c, 'set_pou', { name: 'Main', source: 'PROGRAM Main\nVAR\n  Run : BOOL;\nEND_VAR\nRun := FALSE;\nEND_PROGRAM' })) as { pous: string[]; problems: unknown[] }
    expect(edited).toEqual({ pous: ['Lane', 'Main'], problems: [] })
    expect(c.store.getState().stProgram).toMatch(/END_FUNCTION_BLOCK\n\nPROGRAM Main[\s\S]*Run := FALSE;/)
    expect(c.store.getEditHistory().events.at(-1)?.label).toBe('Agent: edit Main')
    await ok(c, 'set_pou', { name: 'Limits', source: 'TYPE\n  Level : INT;\nEND_TYPE', before: 'Lane' })
    expect(((await ok(c, 'list_pous')) as { name: string }[]).map((p) => p.name)).toEqual(['type', 'Lane', 'Main'])
    await ok(c, 'set_pou', { name: 'type', source: '' })
    expect(((await ok(c, 'list_pous')) as { name: string }[]).map((p) => p.name)).toEqual(['Lane', 'Main'])
    c.store.undo()
    expect(((await ok(c, 'list_pous')) as { name: string }[]).map((p) => p.name)).toEqual(['type', 'Lane', 'Main'])
    expect(await refused(c, 'get_pou', { name: 'Nope' })).toMatch(/the POUs are: type, Lane, Main/)
  })

  it('adds a new POU above the code outside every POU, where a declaration can go', async () => {
    const c = ctx()
    await ok(c, 'set_program', { source: 'VAR\n  Run : BOOL;\nEND_VAR\nRun := TRUE;\n' })
    const r = (await ok(c, 'set_pou', { name: 'Debounce', source: 'FUNCTION_BLOCK Debounce\nVAR_INPUT\n  In : BOOL;\nEND_VAR\nEND_FUNCTION_BLOCK' })) as { pous: string[]; problems: unknown[] }
    expect(r).toEqual({ pous: ['Debounce', 'program'], problems: [] })
  })

  it('places a compile error in its POU, and check_program keeps nothing', async () => {
    const c = ctx()
    await ok(c, 'set_program', { source: PROGRAM })
    const bad = (await ok(c, 'set_pou', { name: 'Main', source: 'PROGRAM Main\nVAR\n  Run : BOOL;\nEND_VAR\nRun := ;\nEND_PROGRAM' })) as { problems: Record<string, unknown>[] }
    expect(bad.problems.find((p) => p.severity === 'error')).toMatchObject({ pou: 'Main', pouLine: 5 })
    c.store.undo()
    const program = c.store.getState().stProgram
    const checked = (await ok(c, 'check_program', { source: 'VAR\n  X : INT;\nEND_VAR\nX := ;\n' })) as { ok: boolean; problems: { line?: number }[] }
    expect(checked.ok).toBe(false)
    expect(checked.problems.some((p) => p.line === 4)).toBe(true)
    expect(c.store.getState().stProgram).toBe(program)
  })
})

describe('agent tools: scene groups, history and tests', () => {
  it('duplicate_parts copies a group by an offset, as one undo step', async () => {
    const c = ctx()
    const { id } = (await ok(c, 'add_part', { package: 'agent.lift', position: [0, 0, 0] })) as { id: string }
    const r = (await ok(c, 'duplicate_parts', { ids: [id], offset: [0, 0, 3] })) as { copies: Record<string, string> }
    const copy = c.store.getState().scene.parts.find((p) => p.id === r.copies[id]) as SdkPart
    expect(copy.position).toEqual([0, 0, 3])
    expect(c.store.getEditHistory().events.at(-1)?.label).toBe('Agent: duplicate part')
    expect(await refused(c, 'duplicate_parts', { ids: ['ghost'], offset: [1, 0, 0] })).toMatch(/no part "ghost"/)
  })

  it("undo takes back the agent's own step and refuses the user's", async () => {
    const c = ctx()
    await ok(c, 'add_part', { package: 'agent.lift', position: [0, 0, 0] })
    expect(await ok(c, 'undo')).toEqual({ undone: 'Agent: place Agent Lift' })
    expect(c.store.getState().scene.parts).toHaveLength(0)
    expect(await ok(c, 'undo', { redo: true })).toEqual({ redone: 'Agent: place Agent Lift' })
    const s = c.store.getState().scene
    c.store.commit('Move part', { ...s, parts: s.parts.map((p) => ({ ...p, position: [1, 0, 0] as [number, number, number] })) })
    expect(await refused(c, 'undo')).toMatch(/the user's \("Move part"\)/)
    expect(c.store.getState().scene.parts[0]?.position).toEqual([1, 0, 0])
  })

  it('delete_test drops a kept test by name', async () => {
    const c = ctx()
    await ok(c, 'save_test', { spec: { name: 'runs', duration: 1, checks: [{ tag: 'Run', at: 1, equals: true }] } })
    expect(await ok(c, 'delete_test', { name: 'runs' })).toEqual({ tests: [] })
    expect(await refused(c, 'delete_test', { name: 'runs' })).toMatch(/no test named 'runs'/)
  })
})

describe('agent tools: seeing the scene', () => {
  it('capture_view needs the desktop shell', async () => {
    expect(await refused(ctx(), 'capture_view')).toMatch(/needs the desktop app/)
  })

  it('capture_view refuses while the user walks the scene, which owns the camera', async () => {
    const view = { pilotPose: () => ({ position: [0, 0, 0], yaw: 0 }), isVRPresenting: () => false }
    const c = { ...ctx({ view, plcFault: null } as unknown as AgentController), shell: { capture: async () => null } }
    expect(await refused(c, 'capture_view')).toMatch(/walking the scene/)
  })

  it("capture_view from 'window' takes the whole window and leaves the camera alone", async () => {
    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 720 })
    try {
      const rects: unknown[] = []
      // walking owns the camera, but a window picture never touches it
      const view = { pilotPose: () => ({ position: [0, 0, 0], yaw: 0 }), isVRPresenting: () => false }
      const shell = { capture: async (rect: unknown) => (rects.push(rect), { data: 'AA==', mimeType: 'image/jpeg' }) }
      const c = { ...ctx({ view, plcFault: null } as unknown as AgentController), shell }
      const r = (await ok(c, 'capture_view', { from: 'window' })) as unknown as AgentImageResult
      expect(rects).toEqual([{ x: 0, y: 0, width: 1280, height: 720 }])
      expect(r.images).toHaveLength(1)
      expect(await refused(c, 'capture_view', { from: 'window', parts: ['belt'] })).toMatch(/does not go with/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('get_cargo lists the last frame’s bodies with their tilt and heading, filtered to a box', async () => {
    const tipped = Math.SQRT1_2 // 90° about X
    const s = Math.sin(Math.PI / 8) // 45° about Y
    const frame = {
      count: 2,
      ids: new Uint32Array([7, 8]),
      positions: new Float32Array([1, 0.9, 0, 5, 0.1, 0]),
      quats: new Float32Array([0, s, 0, Math.cos(Math.PI / 8), tipped, 0, 0, tipped]),
      halfExtents: new Float32Array([0.2, 0.15, 0.2, 0.2, 0.15, 0.2]),
      colors: new Float32Array([1, 0, 0, 1, 1, 1]),
      kinds: new Uint8Array([CARGO_KIND_BOX, CARGO_KIND_BOX]),
      partIds: [null, 'box_3'],
      simTime: 12.5,
    } as unknown as BoxFrame
    const c = ctx({ lastFrame: frame, plcFault: null } as unknown as AgentController)
    expect(await ok(c, 'get_cargo')).toEqual({ running: false, count: 0, cargo: [] })
    c.store.setState({ running: true })
    const all = (await ok(c, 'get_cargo')) as { count: number; cargo: Record<string, unknown>[] }
    expect(all.count).toBe(2)
    expect(all.cargo[0]).toEqual({ id: 7, kind: 'box', position: [1, 0.9, 0], size: [0.4, 0.3, 0.4], color: '#ff0000', tiltDeg: 0, yawDeg: 45 })
    expect(all.cargo[1]).toMatchObject({ id: 8, tiltDeg: 90, yawDeg: 0, part: 'box_3' })
    const near = (await ok(c, 'get_cargo', { within: { min: [0, 0, -1], max: [2, 2, 1] } })) as { count: number }
    expect(near.count).toBe(1)
  })

  it('an image result keeps its info apart from its images', () => {
    const r = new AgentImageResult({ from: 'iso' }, [{ data: 'AA==', mimeType: 'image/jpeg' }])
    expect(r.info).toEqual({ from: 'iso' })
    expect(r.images).toHaveLength(1)
  })
})

/** `glb` with its JSON chunk replaced by `json` (the binary chunk kept as it is). */
function withGlbJson(glb: Uint8Array, json: unknown): Uint8Array {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength)
  const jsonLen = dv.getUint32(12, true)
  const rest = glb.subarray(20 + jsonLen)
  const raw = new TextEncoder().encode(JSON.stringify(json))
  const text = new Uint8Array(Math.ceil(raw.length / 4) * 4).fill(0x20)
  text.set(raw)
  const out = new Uint8Array(20 + text.length + rest.length)
  const o = new DataView(out.buffer)
  out.set(glb.subarray(0, 12))
  o.setUint32(8, out.length, true)
  o.setUint32(12, text.length, true)
  o.setUint32(16, 0x4e4f534a, true)
  out.set(text, 20)
  out.set(rest, 20 + text.length)
  return out
}
