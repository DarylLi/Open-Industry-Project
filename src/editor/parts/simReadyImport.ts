// A sim-ready model (a GLB whose nodes carry `extras.oip`, docs/sim-ready-models.md) as a new part: the rig, bounds,
// ports, conveyor and materials core/parts/simReadyRig.ts reads from it, the model as the part's one asset, and a behavior that
// does nothing yet. Import part and the import_model agent tool both call it; scripts/import-model.mjs writes the same
// part to a folder.
import { parseGlb } from '../../core/glbBox'
import { bytesToBase64 } from '../../core/parts/partAssets'
import { simReadyBehavior, simReadyHeader, simReadyPart, type SimReadyPart } from '../../core/parts/simReadyRig'
import type { ImportedPart } from '../controller/partAuthoring'

export type SimReadyImport = { ok: true; part: ImportedPart; read: SimReadyPart } | { ok: false; problems: string[] }

/** Is `bytes` a sim-ready GLB? False for any other file, a GLB that does not parse included. */
export function isSimReadyGlb(bytes: Uint8Array): boolean {
  try {
    return simReadyHeader(parseGlb(bytes).json) !== null
  } catch {
    return false
  }
}

/** The part a sim-ready GLB makes, or what stops it. `fileName` names the part when the model does not. */
export function simReadyImport(bytes: Uint8Array, fileName: string): SimReadyImport {
  let json: unknown
  try {
    json = parseGlb(bytes).json
  } catch (e) {
    return { ok: false, problems: [`not a GLB: ${(e as Error).message}`] }
  }
  const r = simReadyPart(json, 'model')
  if (!r.ok) return r
  const h = r.part.header
  const name = h.name ?? fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim()
  return {
    ok: true,
    read: r.part,
    part: {
      name,
      geometry: r.part.geometry,
      assets: [{ id: 'model', mime: 'model/gltf-binary', data: bytesToBase64(bytes) }],
      behavior: simReadyBehavior(r.part, name),
      ...(h.id ? { id: h.id } : {}),
      ...(h.category ? { category: h.category } : {}),
      ...(h.description ? { description: h.description } : {}),
      ...(h.attribution ? { attribution: h.attribution } : {}),
      ...(h.conveyor ? { conveyor: h.conveyor } : {}),
      ...(h.materials?.length ? { materials: h.materials } : {}),
      ...(r.part.ports.length ? { ports: r.part.ports } : {}),
    },
  }
}
