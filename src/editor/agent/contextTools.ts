// The tools for working beside a person (docs/agent-tools.md): what they are looking at, and what has become of the
// agent's own edits. "This conveyor" or "the rung I'm on" needs the first. The second lets the agent learn that the
// person reverted its work, rather than building on edits that are gone. sync_folder is the same question for edits
// the agent made as files in the project folder: whether they are in the editor yet.

import { getPackage } from '../../core/parts/partRegistry'
import { partDisplayNames } from '../../core/parts/partDisplayName'
import type { SdkPart } from '../../core/types'
import { readPlcReading } from '../program/plcReading'
import { syncFolderAndReport } from '../project/projectFolderSync'
import { reviewChanges } from './agentReview'
import { walkthroughContext } from './tutorialTools'
import { round, type AgentTool } from './toolKit'

/** a selection this long is summarised past this many parts: the ids an agent acts on fit, a box-select of a hall does not */
const SELECTION_SHOWN = 25

export const getContext: AgentTool = {
  name: 'get_context',
  description:
    'What the person is looking at, so "this part", "these conveyors" or "the line I am on" can be resolved: the ' +
    "selected parts (a part with no name has the `label` the Scene dock shows for it), the part isolated for editing, the PLC panel's open POU and cursor line and word, whether the " +
    'sim runs, and the active tool. Also the review of your own edits: the steps the person has not yet kept or ' +
    'reverted, what they changed, and how the person last answered (a "reverted" answer means your edits are gone). ' +
    '`walkthrough` is the one show_walkthrough put up: the step the person is on and what it waits for, or how it ended. ' +
    '`camera` is where the 3D view looks from and at, in metres, and its projection (capture_view from "current" shows it).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ({ store, session, controller }) => {
    const s = store.getState()
    const view = controller?.view
    // where the camera comes to rest: a step's framing eases it there over a quarter second
    const pose = view?.restingPose()
    const camera = pose && view ? { position: [pose.px, pose.py, pose.pz].map(round), target: [pose.tx, pose.ty, pose.tz].map(round), projection: view.projectionMode() } : null
    const byId = new Map(s.scene.parts.map((p) => [p.id, p]))
    const labels = s.selectedIds.length > 0 ? partDisplayNames(s.scene.parts) : null
    const selected = s.selectedIds.flatMap((id) => {
      const p = byId.get(id)
      if (!p) return []
      const pkg = p.type === 'part' ? (p as SdkPart).packageId : undefined
      return [{ id, ...(p.name?.trim() ? { name: p.name } : { label: labels?.get(id) }), ...(pkg ? { package: pkg, packageName: getPackage(pkg)?.name } : { type: p.type }), position: p.position.map(round) }]
    })
    const activity = session?.getSnapshot()
    const pending = session?.pending() ?? []
    return {
      selection: selected.slice(0, SELECTION_SHOWN),
      ...(selected.length > SELECTION_SHOWN ? { selectionCount: selected.length } : {}),
      ...(s.focusedPartId ? { isolatedPart: s.focusedPartId } : {}),
      ...(s.selectedRigNode ? { selectedRigNode: s.selectedRigNode } : {}),
      ...(s.packageEdit ? { editingDefinition: s.packageEdit.packageId } : {}),
      plcPanel: readPlcReading(),
      running: s.running,
      ...(s.running ? { paused: s.paused } : {}),
      tool: s.tool,
      mode: s.mode,
      readOnly: s.readOnly,
      review:
        activity?.baseline && pending.length > 0
          ? {
              steps: pending.map((e) => e.label),
              personStepsInRun: session!.userStepsInRun().map((e) => e.label),
              changes: reviewChanges(activity.baseline, store),
            }
          : null,
      lastAnswer: activity?.answer ?? null,
      walkthrough: walkthroughContext(),
      camera,
    }
  },
}

export const syncFolder: AgentTool = {
  name: 'sync_folder',
  description:
    "Bring the project folder and the editor into step now, and answer once it is done: call it after writing files " +
    "in the project's folder, before the next tool, instead of waiting for the once-a-second poll. `loaded` lists the " +
    'files that came into the editor (empty: nothing had changed). `stoppedRun` is true when loading them stopped the ' +
    'run: a change to the scene, the program or a part rebuilds the scene, so `run` again after it. `conflict` lists ' +
    'files changed both in the folder and in the editor, which nothing moves until the person picks a side; ' +
    '`heldWhileShared` lists folder files not loaded because the project is shared, until the person stops sharing ' +
    'or overwrites them; ' +
    "`folderError` is why the folder did not load (often a file still being written). Edits made with this door's " +
    'tools are written to the folder too, a moment after.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: async ({ store }) => {
    const report = await syncFolderAndReport()
    if (report === null) return { folder: null, note: 'this project is not kept in a folder' }
    const { folderPath, folderConflict, folderHeldWhileShared, folderError } = store.getState()
    return {
      folder: folderPath,
      ...report,
      ...(folderConflict && folderConflict.length > 0 ? { conflict: folderConflict } : {}),
      ...(folderHeldWhileShared && folderHeldWhileShared.length > 0 ? { heldWhileShared: folderHeldWhileShared } : {}),
      ...(folderError ? { folderError } : {}),
    }
  },
}

