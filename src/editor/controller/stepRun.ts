// Advancing a run that is held: the toolbar's Step, as an agent (agent/simTools.ts) and a live link client
// (links/liveLink.ts) ask for it. A running sim pauses first, so a step always ends paused.

import type { StepDone } from '../../sim/client'

/** the most sim time one step may cover: at a few ms a step, a minute or two answers well inside a client's timeout,
 *  and a longer look is a project test */
export const STEP_MAX_SECONDS = 120

/** How far to go: `steps` physics steps, `seconds` of sim time, or `until` a sim time. None is one step. */
export interface StepAsk {
  steps?: number
  seconds?: number
  until?: number
}

/** What a step needs of the controller. */
export interface StepTarget {
  setPaused(paused: boolean): void
  stepBy(opts: { steps?: number; until?: number }): Promise<StepDone | null>
  readonly lastFrame?: { readonly simTime: number } | null
  readonly sim?: { readonly runHz?: number | null } | null
}

/** The run as a step reads it: whether it runs and is held, and the step rate the store holds for the next run. */
export interface StepRunState {
  running: boolean
  paused: boolean
  simHz: number
}

/** Pause, and wait until the view shows where the sim stopped (a zero-step request comes back after that frame). */
export function pauseAndSettle(c: StepTarget): Promise<StepDone | null> {
  c.setPaused(true)
  return c.stepBy({ steps: 0 })
}

/** Why `ask` cannot be stepped, before anything is done, or null. */
export function stepAskProblem(ask: StepAsk): string | null {
  const { steps, seconds, until } = ask
  if ([steps, seconds, until].filter((v) => v !== undefined).length > 1) return "give one of 'steps', 'seconds' or 'until'"
  if (steps !== undefined && (!Number.isInteger(steps) || steps < 1)) return "'steps' must be a whole number of at least 1"
  if (seconds !== undefined && !(seconds > 0 && Number.isFinite(seconds))) return "'seconds' must be more than 0"
  if (until !== undefined && !(until >= 0 && Number.isFinite(until))) return "'until' must be a sim time of at least 0"
  return null
}

const round = (v: number): number => Math.round(v * 1000) / 1000

/**
 * Advance the run by `ask`, pausing it first, and leave it paused. Resolves to where it stopped, to the reason it was
 * not stepped, or to null when the run ended first.
 */
export async function stepRun(c: StepTarget, state: () => StepRunState, ask: StepAsk): Promise<StepDone | string | null> {
  if (!state().running) return 'the sim is not running'
  const problem = stepAskProblem(ask)
  if (problem !== null) return problem
  const { steps, seconds, until } = ask
  const at = state().paused ? (c.lastFrame?.simTime ?? 0) : ((await pauseAndSettle(c))?.simTime ?? 0)
  const hz = c.sim?.runHz ?? state().simHz
  if (until !== undefined && until < at - 1e-9) return `the sim is already at ${round(at)} s; it only runs forward (stop and run again to start over)`
  const span = until !== undefined ? until - at : seconds !== undefined ? seconds : (steps ?? 1) / hz
  if (span > STEP_MAX_SECONDS + 1e-9) return `that is ${round(span)} s of sim time; one step covers at most ${STEP_MAX_SECONDS} s`
  return c.stepBy(until !== undefined ? { until } : { steps: seconds !== undefined ? Math.max(1, Math.round(seconds * hz)) : (steps ?? 1) })
}
