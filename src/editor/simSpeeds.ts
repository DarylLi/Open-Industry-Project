// The simulation's speeds: the toolbar's cycle (commands.ts) and a client of the live link (controller/liveChanges.ts).

/**
 * The sim-speed ladder, in one place. The toolbar cycles it from a single button; each rung is also a
 * command of its own, because cycling is the wrong shape for the surfaces that aren't that button - a
 * menu item or a palette hit that silently advances a setting tells you nothing about where you
 * landed, and getting from 1x to 8x meant clicking four times with no way to ask for 8x directly.
 *
 * 8x is the top rung. Fidelity is not the limit - the loop feeds Jolt the scene's fixed
 * step dt and just runs more steps (sim/worker.ts), so a boosted run is exact at any rung - CPU is:
 * holding Nx needs hz*N steps/s, and the demo scene's ~1.3 ms/step at 60 Hz puts 8x at roughly two
 * thirds of the worker (a 240 Hz scene gets there at 2x). Past that the worker saturates on any real scene and quietly sheds backlog, so a higher
 * rung would be a number the machine can't honour. For "simulate a whole shift as fast as possible",
 * the unclocked path (projectTestRunner) is the right tool, not a bigger multiple of real time.
 */
export const SIM_SPEEDS = [0.5, 1, 2, 4, 8] as const
export type SimSpeed = (typeof SIM_SPEEDS)[number]

/**
 * The rung one step up (+1) or down (-1) from `current`, held at the ends: null at the top going up or at the
 * bottom going down, so a held key stops there and does not wrap. A speed between rungs (a live-link client may
 * set one) steps to the next rung in that direction.
 */
export function steppedSpeed(current: number, dir: 1 | -1): SimSpeed | null {
  if (dir > 0) return SIM_SPEEDS.find((v) => v > current) ?? null
  return [...SIM_SPEEDS].reverse().find((v) => v < current) ?? null
}
