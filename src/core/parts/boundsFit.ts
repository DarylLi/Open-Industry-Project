// A rig's declared bounds brought to the model it draws. Bounds are what placement, snapping and selection use, and
// the import measures them from the model (simReadyRig, urdfRig); an edit that moves or grows the links (a stand under
// a robot, a tool on its flange) leaves them behind. `boundsHolding` widens each side the model passes and keeps the
// rest, so a margin the author gave stays; `exact` fits every side to the model. The model box is what check-part
// measures at rest (partAdvice `measured.model`).

import type { PartBounds } from './partPackage'

/** A box in the part's frame, each axis `[min, max]` (partAdvice's AdviceBox). */
export interface MeasuredBox {
  x: [number, number]
  y: [number, number]
  z: [number, number]
}

/** how far the model may pass a side before it is moved, m: partAdvice's tolerance, so a fit clears its warning */
const TOL = 0.02
const r3 = (n: number): number => {
  const v = Math.round(n * 1000) / 1000
  return Object.is(v, -0) ? 0 : v
}

/**
 * `bounds` holding `model`: each side the model passes by more than the tolerance moved out to it (`exact`: every
 * side on the model), or null when nothing changes. Bounds whose fields follow params (`params`) are left as they
 * are: they are the params' to set.
 */
export function boundsHolding(bounds: PartBounds | undefined, model: MeasuredBox, exact = false): PartBounds | null {
  if (bounds?.params?.length) return null
  const cx = bounds?.centerX ?? 0
  const cz = bounds?.centerZ ?? 0
  const had = {
    x: bounds ? [cx - bounds.length / 2, cx + bounds.length / 2] : null,
    y: bounds ? [bounds.bottom ?? 0, bounds.top] : null,
    z: bounds ? [cz - bounds.width / 2, cz + bounds.width / 2] : null,
  }
  let moved = false
  const side = (axis: 'x' | 'y' | 'z'): [number, number] => {
    const m = model[axis]
    const h = had[axis]
    if (exact || !h) return [m[0], m[1]]
    const lo = m[0] < h[0]! - TOL
    const hi = m[1] > h[1]! + TOL
    if (lo || hi) moved = true
    return [lo ? m[0] : h[0]!, hi ? m[1] : h[1]!]
  }
  const [x0, x1] = side('x')
  const [y0, y1] = side('y')
  const [z0, z1] = side('z')
  if (bounds && !exact && !moved) return null
  const next: PartBounds = { ...(bounds ?? {}), length: r3(x1 - x0), width: r3(z1 - z0), top: r3(y1) }
  delete next.bottom
  delete next.centerX
  delete next.centerZ
  // the optional fields when they say something (a floor-standing part's bottom is 0, a centred one's centre too), or
  // when the bounds already wrote them
  const opt = (k: 'bottom' | 'centerX' | 'centerZ', v: number): void => {
    if (r3(v) !== 0 || bounds?.[k] !== undefined) next[k] = r3(v)
  }
  opt('bottom', y0)
  opt('centerX', (x0 + x1) / 2)
  opt('centerZ', (z0 + z1) / 2)
  const same = bounds && (['length', 'width', 'top', 'bottom', 'centerX', 'centerZ'] as const).every((k) => (bounds[k] ?? 0) === (next[k] ?? 0))
  return same ? null : next
}
