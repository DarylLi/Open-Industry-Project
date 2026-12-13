/**
 * A custom part's commands (commands.ts part.*), in the order the Inspector header lists them. The Scene dock's
 * right-click menu keeps only the first, the Part Editor: the rest act on the part's definition, and the header shows
 * them for the part it selects. The Part Editor entry is the one that applies: Close while this part is open in it.
 */
export function partCommandIds(openInEditor: boolean): readonly string[] {
  return [
    openInEditor ? 'part.closeScene' : 'part.openScene',
    'part.editBehavior',
    'part.saveAsNew',
    'part.openExternal',
    'part.reveal',
    'part.publish',
    'part.putOnShelf',
  ]
}
