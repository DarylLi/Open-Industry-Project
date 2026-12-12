// What the simulator runs now, as the live link tells it (links/liveLink.ts, docs/live-link.md).

import { keySetOf } from '../../core/watchKeys'
import { watchIsEmpty, type WatchValue } from '../../core/watchTable'
import type { EditorController } from '../controller'
import type { LiveSource } from '../links/liveLink'
import type { PublishedProgram } from '../links/opcUaServer'
import type { ProgramState } from './program'

type Deps = Pick<EditorController, 'store' | 'sim' | 'lastFrame' | 'plcForces'>

export class LiveSourceState {
  /** the attach this was last asked about, and what is said of it */
  private link: PublishedProgram | null = null
  private program: LiveSource['program'] = null
  /** the key set of the table last given out, and the one the attach before this had */
  private keys: object | null = null
  private before: object | null = null

  read(p: ProgramState, ec: Deps): LiveSource {
    const s = ec.store.getState()
    // null while something other than this app's program runs the default controller
    const link = p.plcAttached ? p.uaProgram : null
    if (link !== this.link) {
      this.link = link
      // (with none between, nothing of the last one is still to come, and a new worker numbers its sets from the start)
      this.before = this.keys
      if (!link) this.keys = null
      this.program = link && {
        text: p.runningSource ?? '',
        // not the document's, nor the last attach's: a refused Reload leaves the program before it running
        module: p.runningModule && { id: p.runningModule.hash, source: p.runningModule.manifest.source ?? null },
        typeOf: (name) => link.varInfo(name)?.type ?? link.memberType?.(name),
      }
    }
    // The worker scans the program before a reload until the new one has compiled, and its frames arrive after the
    // reload. Every attach has a key set of its own, so those are told from this program's and left out.
    let watch: Readonly<Record<string, WatchValue>> | null = link ? (ec.sim.plcState?.watch ?? null) : null
    if (watch && (watchIsEmpty(watch) || keySetOf(watch) === this.before)) watch = null
    if (watch) this.keys = keySetOf(watch)
    const time = s.running ? (ec.lastFrame?.simTime ?? 0) : 0
    return { program: this.program, watch, scan: ec.sim.plcState?.watchScans ?? 0, forced: ec.plcForces, state: { running: s.running, paused: s.running && s.paused, speed: s.timeScale, time, fault: p.lastFault?.message ?? null } }
  }
}
